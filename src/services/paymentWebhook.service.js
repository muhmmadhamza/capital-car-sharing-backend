// PayPal webhooks: verify the signature with PayPal, ignore repeats, then ask PayPal for the order's real state.
const { query, withTransaction } = require('../database/pool');
const config = require('../config/payments');
const gateway = require('./paypal/gateway');
const payments = require('./payment.service');
const refunds = require('./refund.service');
const { AppError, badRequest } = require('../utils/errors');

const ORDER_EVENTS = new Set([
  'CHECKOUT.ORDER.APPROVED',
  'PAYMENT.CAPTURE.COMPLETED',
  'PAYMENT.CAPTURE.PENDING',
  'PAYMENT.CAPTURE.DENIED',
  'PAYMENT.CAPTURE.DECLINED',
  'PAYMENT.CAPTURE.REVERSED',
]);
// The event's resource is the refund. We never trust the payload: the refund is re-read from PayPal.
const REFUND_EVENTS = new Set(['PAYMENT.CAPTURE.REFUNDED', 'PAYMENT.REFUND.COMPLETED', 'PAYMENT.REFUND.PENDING', 'PAYMENT.REFUND.FAILED', 'PAYMENT.REFUND.CANCELLED']);

// Which of our payments is this about? The ids differ by event type.
async function findPayment(event) {
  const resource = event.resource || {};
  if (REFUND_EVENTS.has(event.event_type)) {
    const upLink = (resource.links || []).find((l) => l.rel === 'up' && /\/captures\//.test(l.href || ''));
    const capture = upLink ? upLink.href.split('/captures/')[1].split(/[/?]/)[0] : null;
    const { rows } = await query(
      `SELECT p.* FROM payments p WHERE p.gateway_environment = $1 AND (p.gateway_capture_id = $2
         OR p.id = (SELECT payment_id FROM refunds WHERE gateway_refund_id = $3))`,
      [config.environment, capture, resource.id || null]
    );
    return rows[0] || null;
  }
  const orderId = event.event_type.startsWith('CHECKOUT.ORDER.') ? resource.id : resource.supplementary_data?.related_ids?.order_id;
  // For refunds / reversals the resource may be the refund itself; its "up" link points at the capture.
  const up = (resource.links || []).find((l) => l.rel === 'up' && /\/captures\//.test(l.href || ''));
  const captureId = up ? up.href.split('/captures/')[1].split(/[/?]/)[0] : resource.id;
  const { rows } = await query(
    `SELECT * FROM payments WHERE gateway_environment = $1 AND (gateway_order_id = $2 OR gateway_capture_id = $3) LIMIT 1`,
    [config.environment, orderId || null, captureId || null]
  );
  return rows[0] || null;
}

async function handle(headers, rawBody) {
  if (!config.enabled || !config.webhookId) throw new AppError('Webhooks are not configured', 503);

  let text;
  let event;
  try {
    text = rawBody.toString('utf8');
    event = JSON.parse(text);
  } catch {
    throw badRequest('Invalid webhook body');
  }
  if (!event || typeof event.id !== 'string' || typeof event.event_type !== 'string' || event.id.length > 80 || event.event_type.length > 80) {
    throw badRequest('Invalid webhook body');
  }

  let genuine;
  try {
    genuine = await gateway.verifyWebhook(headers, text);
  } catch (err) {
    console.error(`Webhook verification failed: status=${err.status} issue=${err.issue} debugId=${err.debugId}`);
    throw new AppError('Could not verify the webhook', 502); // PayPal delivers it again
  }
  if (!genuine) throw badRequest('Webhook signature verification failed');

  const seen = await query('SELECT 1 FROM payment_webhook_events WHERE event_id = $1', [event.id]);
  if (seen.rows[0]) return { duplicate: true };

  let payment = null;
  let order = null;
  let refund = null;
  if (REFUND_EVENTS.has(event.event_type) && event.resource && event.resource.id) {
    payment = await findPayment(event);
    if (payment) {
      try {
        refund = await gateway.getRefund({ refundId: event.resource.id, sellerMerchantId: payment.sellerMerchantId });
      } catch (err) {
        console.error(`Webhook refund lookup failed: status=${err.status} issue=${err.issue} debugId=${err.debugId}`);
        throw new AppError('Could not confirm the event with PayPal', 502); // not recorded, so the retry is processed
      }
    }
  } else if (ORDER_EVENTS.has(event.event_type)) {
    payment = await findPayment(event);
    if (payment && payment.gatewayOrderId) {
      try {
        order = await gateway.getOrder({ orderId: payment.gatewayOrderId, sellerMerchantId: payment.sellerMerchantId });
      } catch (err) {
        console.error(`Webhook order lookup failed: status=${err.status} issue=${err.issue} debugId=${err.debugId}`);
        throw new AppError('Could not confirm the event with PayPal', 502); // not recorded, so the retry is processed
      }
    }
  }

  // The event is recorded and applied in ONE transaction: both happen or neither does.
  return withTransaction(async (q) => {
    const { rowCount } = await q(
      `INSERT INTO payment_webhook_events (event_id, event_type, payment_id, outcome) VALUES ($1, $2, $3, $4) ON CONFLICT (event_id) DO NOTHING`,
      [event.id, event.event_type, payment ? payment.id : null, order || refund || event.event_type === 'MERCHANT.PARTNER-CONSENT.REVOKED' ? 'processed' : 'ignored']
    );
    if (!rowCount) return { duplicate: true };
    if (event.event_type === 'MERCHANT.PARTNER-CONSENT.REVOKED') {
      await q('UPDATE partner_paypal_accounts SET ready = FALSE, updated_at = NOW() WHERE environment = $1 AND merchant_id = $2', [config.environment, event.resource?.merchant_id || null]);
    }
    if (refund) await refunds.reconcileGatewayRefund(q, payment, refund);
    if (order) {
      await payments.applyOrder(q, payment.id, order);
      if (event.event_type === 'PAYMENT.CAPTURE.REVERSED') {
        // A reversal (chargeback / dispute) takes money back outside our refund flow: a person must decide what it means.
        await q(`UPDATE payments SET needs_review = TRUE, review_reason = $2, updated_at = NOW() WHERE id = $1`,
          [payment.id, 'PayPal sent PAYMENT.CAPTURE.REVERSED (dispute or reversal). Reversals are not recorded by this system.']);
      }
    }
    return { duplicate: false };
  });
}

module.exports = { handle };
