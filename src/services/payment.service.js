// Core payments. One rule everywhere: a payment becomes "successful" only from what PayPal itself reports
// (capture response, order lookup, or a verified webhook followed by an order lookup). Never from the browser.
//
// Locking order is always: reservation row first, then payment row. No database lock is held during a PayPal call.
const crypto = require('crypto');
const { query, withTransaction } = require('../database/pool');
const config = require('../config/payments');
const appConfig = require('../config/env');
const gateway = require('./paypal/gateway');
const earnings = require('./earnings.service');
const refunds = require('./refund.service');
const P = require('../utils/paymentRules');
const { AppError, notFound, conflict, unprocessable } = require('../utils/errors');

const CAPTURE_GRACE_MS = 2 * 60 * 1000; // a capture started this recently may still be in flight
const ORDER_LIFETIME_MS = 6 * 60 * 60 * 1000; // an order PayPal no longer knows after this long has expired

const assertEnabled = () => {
  if (!config.enabled) throw new AppError('Online payments are not available right now', 503);
};
const assertSameEnvironment = (p) => {
  if (p.gatewayEnvironment !== config.environment) throw conflict('This payment was made in a different PayPal environment');
};
const gatewayFailure = (err, message) => {
  console.error(`PayPal error: status=${err.status} issue=${err.issue} debugId=${err.debugId}`); // no bodies, no secrets
  return new AppError(message, 502);
};

// ------------------------------------------------------------------------------------------------ views
const view = (p) => ({
  id: p.id,
  reference: p.reference,
  reservationId: p.reservationId,
  bookingReference: p.bookingReference,
  customerId: p.customerId,
  purpose: p.purpose,
  amount: p.amount,
  currency: String(p.currency).trim(),
  method: p.method,
  status: p.status,
  gateway: p.gateway,
  gatewayOrderId: p.gatewayOrderId,
  gatewayCaptureId: p.gatewayCaptureId,
  gatewayStatus: p.gatewayStatus,
  failureCode: p.failureCode,
  refundedAmount: p.refundedAmount,
  refundStatus: P.paymentRefundState(p.amount, p.refundedAmount),
  paidAt: p.paidAt,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});
const adminView = (p) => ({
  ...view(p),
  partnerId: p.partnerId,
  platformFeeAmount: p.platformFeeAmount,
  gatewayEnvironment: p.gatewayEnvironment,
  sellerMerchantId: p.sellerMerchantId,
  needsReview: p.needsReview,
  reviewReason: p.reviewReason,
  customerName: p.customerName,
  customerEmail: p.customerEmail,
  partnerCompanyName: p.partnerCompanyName,
  reservationStatus: p.reservationStatus,
});

const SELECT = `SELECT p.*, r.booking_reference, r.status AS reservation_status,
    cu.name AS customer_name, cu.email AS customer_email, pa.company_name AS partner_company_name
  FROM payments p
  JOIN reservations r ON r.id = p.reservation_id
  JOIN users cu ON cu.id = p.customer_id
  JOIN partners pa ON pa.id = p.partner_id`;

async function load(id, customerId = null) {
  const { rows } = await query(
    `${SELECT} WHERE p.id = $1 ${customerId ? 'AND p.customer_id = $2' : ''}`,
    customerId ? [id, customerId] : [id]
  );
  if (!rows[0]) throw notFound('Payment not found'); // someone else's payment looks exactly like a missing one
  return rows[0];
}

async function totalsOf(q, reservationId) {
  const { rows } = await q(
    `SELECT COALESCE(SUM(amount), 0) AS paid, COALESCE(SUM(platform_fee_amount), 0) AS fees, COALESCE(SUM(refunded_amount), 0) AS refunded
       FROM payments WHERE reservation_id = $1 AND status = 'successful'`,
    [reservationId]
  );
  return rows[0];
}

async function summary(reservation) {
  const { paid, refunded } = await totalsOf(query, reservation.id);
  return {
    reservationId: reservation.id,
    total: reservation.totalPrice,
    paid,
    refunded,
    netPaid: P.fromCents(P.toCents(paid) - P.toCents(refunded)),
    // What is still to be paid counts what was captured, not what was later returned: a refund never re-opens the bill.
    outstanding: P.fromCents(Math.max(P.toCents(reservation.totalPrice) - P.toCents(paid), 0)),
    currency: String(reservation.currency || '').trim(),
    paymentStatus: P.bookingPaymentStatus(reservation.totalPrice, paid, refunded),
  };
}

async function ownReservation(q, customerId, reservationId, { lock = false } = {}) {
  const { rows } = await q(`SELECT * FROM reservations WHERE id = $1 AND customer_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [reservationId, customerId]);
  if (!rows[0]) throw notFound('Reservation not found');
  return rows[0];
}

async function sellerFor(q, partnerId) {
  const { rows } = await q(
    `SELECT a.* FROM partner_paypal_accounts a JOIN partners p ON p.id = a.partner_id
      WHERE a.partner_id = $1 AND a.environment = $2 AND a.ready AND p.status = 'active'`,
    [partnerId, config.environment]
  );
  return rows[0] || null;
}

const methodsFor = (seller) =>
  !seller ? [] : [
    'paypal',
    ...(config.cardsEnabled && seller.cardEnabled ? ['card'] : []),
    ...(config.applePayEnabled && seller.applePayEnabled ? ['apple_pay'] : []),
  ];

/** What the signed-in customer may pay for one of their bookings, computed entirely on the server. */
async function options(customerId, reservationId) {
  const r = await ownReservation(query, customerId, reservationId);
  const base = await summary(r);
  const seller = config.enabled ? await sellerFor(query, r.partnerId) : null;
  const share = P.platformShare(r, config);
  const payable = !!seller && share.ok && base.currency === 'USD';
  return {
    ...base,
    available: payable,
    options: !payable ? [] : P.PURPOSES.map((purpose) => ({ purpose, ...P.amountFor(purpose, { total: r.totalPrice, paid: base.paid, status: r.status, depositPercent: config.depositPercent }) }))
      .filter((o) => o.ok).map(({ purpose, amount }) => ({ purpose, amount })),
    methods: payable ? methodsFor(seller) : [],
    // Public values the PayPal browser SDK needs. The client secret is never sent anywhere near the browser.
    paypal: payable ? { clientId: config.clientId, merchantId: seller.merchantId, environment: config.environment } : null,
  };
}

// ------------------------------------------------------------------------------------------------ initiate
async function initiate(customerId, reservationId, { purpose, method, idempotencyKey }) {
  assertEnabled();

  const { id, replayed } = await withTransaction(async (q) => {
    const r = await ownReservation(q, customerId, reservationId, { lock: true });

    const again = (await q('SELECT * FROM payments WHERE customer_id = $1 AND idempotency_key = $2', [customerId, idempotencyKey])).rows[0];
    if (again) {
      if (again.reservationId !== r.id || again.purpose !== purpose || again.method !== method) {
        throw conflict('This Idempotency-Key was already used for a different payment');
      }
      return { id: again.id, replayed: true };
    }

    if (String(r.currency || '').trim() !== 'USD') throw unprocessable('Online payment is only available for bookings priced in USD');
    const seller = await sellerFor(q, r.partnerId);
    if (!seller) throw conflict('Online payment is not available for this car yet');
    if (!methodsFor(seller).includes(method)) throw unprocessable('This payment method is not available for this booking');

    const open = (await q(`SELECT reference FROM payments WHERE reservation_id = $1 AND status = 'pending'`, [r.id])).rows[0];
    if (open) throw conflict(`A payment is already in progress for this booking (${open.reference}). Finish or cancel it first.`);

    const { paid, fees } = await totalsOf(q, r.id);
    const due = P.amountFor(purpose, { total: r.totalPrice, paid, status: r.status, depositPercent: config.depositPercent });
    if (!due.ok) throw conflict(due.message);
    const share = P.platformShare(r, config);
    if (!share.ok) throw conflict(share.message);
    const platformFee = P.platformFeeFor({ share: share.amount, total: r.totalPrice, paid, amount: due.amount, feesTaken: fees });

    const reference = `PAY-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
    const { rows } = await q(
      `INSERT INTO payments (reference, reservation_id, customer_id, partner_id, purpose, amount, currency, platform_fee_amount,
                             method, gateway_environment, seller_merchant_id, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, 'USD', $7, $8, $9, $10, $11) RETURNING id`,
      [reference, r.id, customerId, r.partnerId, purpose, due.amount, platformFee, method, config.environment, seller.merchantId, idempotencyKey]
    );
    return { id: rows[0].id, replayed: false };
  }).catch((err) => {
    if (err.code === '23505') throw conflict('A payment is already being started for this booking');
    throw err;
  });

  let p = await load(id, customerId);
  let approvalUrl = null;
  if (p.status === 'pending') {
    assertSameEnvironment(p);
    let order;
    try {
      // New attempt, or a retry of one whose order creation had an unknown outcome. The same PayPal-Request-Id is
      // sent every time, so PayPal returns the same order instead of making a second one.
      order = p.gatewayOrderId
        ? await gateway.getOrder({ orderId: p.gatewayOrderId, sellerMerchantId: p.sellerMerchantId })
        : await gateway.createOrder({
          reference: p.reference, bookingReference: p.bookingReference, amount: p.amount, currency: 'USD',
          platformFee: p.platformFeeAmount, sellerMerchantId: p.sellerMerchantId, method: p.method,
          returnUrl: `${appConfig.frontendUrl}/payments/return?paymentId=${p.id}`,
          cancelUrl: `${appConfig.frontendUrl}/payments/cancelled?paymentId=${p.id}`,
        });
    } catch (err) {
      if (!(err instanceof gateway.GatewayError)) throw err;
      if (err.definitive && !p.gatewayOrderId) {
        await query(`UPDATE payments SET status = 'failed', failure_code = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending'`, [p.id, String(err.issue || 'ORDER_REJECTED').slice(0, 80)]);
        throw gatewayFailure(err, 'PayPal did not accept this payment');
      }
      throw gatewayFailure(err, 'PayPal did not respond. Retry with the same Idempotency-Key.');
    }
    await query(
      `UPDATE payments SET gateway_order_id = $2, gateway_status = $3, updated_at = NOW() WHERE id = $1 AND gateway_order_id IS NULL`,
      [p.id, order.id, order.status || null]
    );
    approvalUrl = ((order.links || []).find((l) => l.rel === 'payer-action' || l.rel === 'approve') || {}).href || null;
    p = await load(id, customerId);
  }
  return { payment: view(p), orderId: p.gatewayOrderId, approvalUrl, replayed };
}

// ------------------------------------------------------------------------------------------------ applying PayPal's answer
/**
 * Writes what PayPal says about an order into our record. Safe to run any number of times.
 * `q` must be inside a transaction.
 */
async function applyOrder(q, paymentId, order) {
  const { rows: found } = await q('SELECT reservation_id FROM payments WHERE id = $1', [paymentId]);
  const r = (await q('SELECT * FROM reservations WHERE id = $1 FOR UPDATE', [found[0].reservationId])).rows[0];
  const p = (await q('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId])).rows[0];

  const unit = (order.purchaseUnits || [])[0] || {};
  const captures = (unit.payments && unit.payments.captures) || [];
  const capture = captures.find((c) => c.id === p.gatewayCaptureId) || captures.find((c) => ['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(c.status)) || captures[captures.length - 1];

  const flag = (reason) =>
    q(`UPDATE payments SET needs_review = TRUE, review_reason = $2, updated_at = NOW() WHERE id = $1`, [p.id, reason.slice(0, 300)]);

  if (!capture) {
    if (p.status !== 'pending') return;
    const status = order.status === 'VOIDED' ? 'cancelled' : 'pending';
    await q('UPDATE payments SET status = $2, gateway_status = $3, updated_at = NOW() WHERE id = $1', [p.id, status, order.status || null]);
    return;
  }

  // The money must be exactly what we asked for, for this payment, to this seller.
  const mismatch =
    order.id !== p.gatewayOrderId ? 'order id' :
    (capture.customId || unit.customId) !== p.reference ? 'reference' :
    !capture.amount || capture.amount.currencyCode !== String(p.currency).trim() || P.toCents(capture.amount.value) !== P.toCents(p.amount) ? 'amount or currency' :
    unit.payee && unit.payee.merchantId && unit.payee.merchantId !== p.sellerMerchantId ? 'seller' : null;
  if (mismatch) {
    console.error(`Payment ${p.reference}: PayPal result does not match (${mismatch})`);
    await flag(`PayPal result does not match this payment: ${mismatch}`);
    return;
  }

  if (['REFUNDED', 'PARTIALLY_REFUNDED'].includes(capture.status) && p.status === 'successful') {
    await q('UPDATE payments SET gateway_status = $2 WHERE id = $1', [p.id, capture.status]);
    // Refunds are recorded from the refund itself (refund.service). Only a refund we have no record of needs a person.
    if (P.toCents(p.refundedAmount) === 0) await flag('PayPal reports a refund that is not recorded here yet. It is recorded when its webhook arrives or the refund is verified.');
    return;
  }

  if (['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(capture.status)) {
    if (p.status === 'successful') return;
    const before = await totalsOf(q, r.id);
    await q(
      `UPDATE payments SET status = 'successful', gateway_capture_id = $2, gateway_status = $3, failure_code = NULL,
              paid_at = COALESCE($4::timestamptz, NOW()), updated_at = NOW() WHERE id = $1`,
      [p.id, capture.id, capture.status, capture.createTime || null]
    );
    // The partner's earnings entry is written in the same transaction as the payment itself (one per payment, ever).
    await earnings.recordPayment(q, { ...p, status: 'successful' });
    // The money has moved, so it is recorded. Anything unexpected is flagged for a person to look at.
    const reasons = [];
    if (p.status !== 'pending') reasons.push(`captured after the attempt was ${p.status}`);
    if (['cancelled', 'rejected'].includes(r.status)) reasons.push(`the booking is ${r.status}`);
    if (P.toCents(before.paid) + P.toCents(p.amount) > P.toCents(r.totalPrice)) reasons.push('the booking is now overpaid');
    if (capture.status !== 'COMPLETED') reasons.push('PayPal reports a refund');
    if (reasons.length) await flag(`Money received: ${reasons.join('; ')}`);
    return;
  }

  if (p.status === 'successful') {
    await flag(`PayPal now reports this capture as ${capture.status}`);
    return;
  }
  if (['DECLINED', 'FAILED'].includes(capture.status)) {
    await q(
      `UPDATE payments SET status = 'failed', gateway_capture_id = $2, gateway_status = $3, failure_code = 'CAPTURE_DECLINED', updated_at = NOW() WHERE id = $1`,
      [p.id, capture.id, capture.status]
    );
    return;
  }
  // PENDING (eCheck, risk review): stays pending until a webhook or a later check says otherwise.
  await q('UPDATE payments SET gateway_capture_id = $2, gateway_status = $3, updated_at = NOW() WHERE id = $1', [p.id, capture.id, capture.status]);
}

const apply = (paymentId, order) => withTransaction((q) => applyOrder(q, paymentId, order));

const fail = (paymentId, code) =>
  query(`UPDATE payments SET status = 'failed', failure_code = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending'`, [paymentId, String(code).slice(0, 80)]);

async function result(paymentId, customerId) {
  const p = await load(paymentId, customerId);
  const r = (await query('SELECT * FROM reservations WHERE id = $1', [p.reservationId])).rows[0];
  return { payment: view(p), booking: await summary(r) };
}

// What a customer may see of the refunds on their payment: amounts, status and the reason given.
const customerRefundView = (f) => ({ reference: f.reference, amount: f.amount, currency: f.currency, status: f.status, reason: f.reason, completedAt: f.completedAt, createdAt: f.createdAt });

// ------------------------------------------------------------------------------------------------ capture
/** Takes the money for an order the buyer has approved. Repeating the call never charges twice. */
async function capture(customerId, paymentId) {
  assertEnabled();
  const p = await load(paymentId, customerId);
  assertSameEnvironment(p);
  if (p.status === 'successful') return result(p.id, customerId);
  if (p.status !== 'pending') throw conflict(`This payment is ${p.status}. Start a new payment.`);
  if (!p.gatewayOrderId) throw conflict('This payment has no PayPal order yet. Retry starting it.');

  const call = { orderId: p.gatewayOrderId, reference: p.reference, sellerMerchantId: p.sellerMerchantId };
  let order;
  try {
    order = await gateway.getOrder(call);
  } catch (err) {
    if (!(err instanceof gateway.GatewayError)) throw err;
    throw gatewayFailure(err, 'PayPal did not respond. Please try again.');
  }

  const captures = ((order.purchaseUnits || [])[0] || {}).payments?.captures || [];
  if (captures.length) { // already captured (an earlier call, or its answer was lost)
    await apply(p.id, order);
    return result(p.id, customerId);
  }
  const card = order.paymentSource && order.paymentSource.card;
  if (card && !P.cardAuthenticationAllows(card.authenticationResult)) {
    await fail(p.id, 'CARD_AUTHENTICATION_FAILED');
    return result(p.id, customerId);
  }

  // Last check before money moves: the booking is still payable and nothing else has paid it meanwhile.
  await withTransaction(async (q) => {
    const r = (await q('SELECT * FROM reservations WHERE id = $1 FOR UPDATE', [p.reservationId])).rows[0];
    const current = (await q('SELECT status, amount FROM payments WHERE id = $1 FOR UPDATE', [p.id])).rows[0];
    if (current.status !== 'pending') throw conflict(`This payment is ${current.status}`);
    if (!P.PAYABLE_IN[p.purpose].includes(r.status)) throw conflict(`The booking is now ${r.status}, so it was not charged`);
    const { paid } = await totalsOf(q, r.id);
    if (P.toCents(paid) + P.toCents(current.amount) > P.toCents(r.totalPrice)) throw conflict('This would pay more than the booking total');
    await q('UPDATE payments SET capture_started_at = NOW(), updated_at = NOW() WHERE id = $1', [p.id]);
  });

  let captured;
  try {
    captured = await gateway.captureOrder(call);
  } catch (err) {
    if (!(err instanceof gateway.GatewayError)) throw err;
    if (err.issue === 'ORDER_NOT_APPROVED') {
      await query('UPDATE payments SET capture_started_at = NULL WHERE id = $1', [p.id]);
      throw conflict('The payment has not been approved yet');
    }
    if (err.definitive && err.issue !== 'ORDER_ALREADY_CAPTURED') {
      await fail(p.id, err.issue || 'CAPTURE_REJECTED');
      return result(p.id, customerId);
    }
    // Unknown outcome: ask PayPal what happened. If that fails too, stay pending.
    try {
      await apply(p.id, await gateway.getOrder(call));
    } catch (again) {
      if (!(again instanceof gateway.GatewayError)) throw again;
      throw gatewayFailure(err, 'The payment result is not known yet. Check its status before trying again.');
    }
    return result(p.id, customerId);
  }
  await apply(p.id, captured);
  return result(p.id, customerId);
}

// ------------------------------------------------------------------------------------------------ verify / cancel
/** Re-reads the order from PayPal and updates our record. */
async function verify(customerId, paymentId) {
  assertEnabled();
  const p = await load(paymentId, customerId);
  if (!p.gatewayOrderId) return result(p.id, customerId);
  assertSameEnvironment(p);
  try {
    await apply(p.id, await gateway.getOrder({ orderId: p.gatewayOrderId, sellerMerchantId: p.sellerMerchantId }));
  } catch (err) {
    if (!(err instanceof gateway.GatewayError)) throw err;
    if (err.status === 404 && p.status === 'pending' && Date.now() - new Date(p.createdAt).getTime() > ORDER_LIFETIME_MS) {
      await fail(p.id, 'ORDER_EXPIRED');
    } else {
      throw gatewayFailure(err, 'PayPal did not respond. Please try again.');
    }
  }
  return result(p.id, customerId);
}

/** The customer abandons an open attempt, which frees the booking for a new one. */
async function cancel(customerId, paymentId) {
  let p = await load(paymentId, customerId);
  if (p.status === 'cancelled') return result(p.id, customerId);
  if (p.status !== 'pending') throw conflict(`A ${p.status} payment cannot be cancelled`);
  if (p.gatewayOrderId) {
    await verify(customerId, paymentId); // never cancel something PayPal has already taken
    p = await load(paymentId, customerId);
    if (p.status === 'cancelled') return result(p.id, customerId);
    if (p.status !== 'pending' || p.gatewayCaptureId) throw conflict('PayPal is already processing this payment');
  }
  const { rowCount } = await query(
    `UPDATE payments SET status = 'cancelled', updated_at = NOW()
      WHERE id = $1 AND status = 'pending' AND gateway_capture_id IS NULL
        AND (capture_started_at IS NULL OR capture_started_at < NOW() - ($2::int * INTERVAL '1 millisecond'))`,
    [p.id, CAPTURE_GRACE_MS]
  );
  if (!rowCount) throw conflict('This payment is being processed. Check its status in a moment.');
  return result(p.id, customerId);
}

// ------------------------------------------------------------------------------------------------ history and admin
const paging = ({ page, limit }) => {
  const pg = Math.max(parseInt(page, 10) || 1, 1);
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  return { pg, lim, offset: (pg - 1) * lim };
};

// "refunded" and "partially_refunded" are states of a successful payment, derived from refunded_amount.
const REFUND_FILTERS = {
  refunded: `p.status = 'successful' AND p.refunded_amount >= p.amount`,
  partially_refunded: `p.status = 'successful' AND p.refunded_amount > 0 AND p.refunded_amount < p.amount`,
};

async function list(filters, opts, shape) {
  const { pg, lim, offset } = paging(opts);
  const params = [];
  const where = [];
  for (const [column, value] of filters) {
    if (value === undefined || value === null || value === '') continue;
    if (column === 'p.status' && REFUND_FILTERS[value]) { where.push(REFUND_FILTERS[value]); continue; }
    params.push(value);
    where.push(`${column} = $${params.length}`);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await query(`SELECT COUNT(*) AS total FROM payments p ${clause}`, params)).rows[0].total;
  const { rows } = await query(`${SELECT} ${clause} ORDER BY p.created_at DESC, p.id DESC LIMIT ${lim} OFFSET ${offset}`, params);
  return { payments: rows.map(shape), meta: { page: pg, limit: lim, total, totalPages: Math.ceil(total / lim) } };
}

const listForCustomer = (customerId, o = {}) =>
  list([['p.customer_id', customerId], ['p.reservation_id', o.reservationId], ['p.status', o.status]], o, view);
async function detailForCustomer(customerId, id) {
  const out = await result(id, customerId);
  out.refunds = (await refunds.forPayment(id)).map(customerRefundView);
  return out;
}
const listForAdmin = (o = {}) =>
  list(
    [['p.status', o.status], ['p.method', o.method], ['p.reservation_id', o.reservationId], ['p.customer_id', o.customerId], ['p.partner_id', o.partnerId],
      ['p.needs_review', o.needsReview === undefined || o.needsReview === '' ? undefined : o.needsReview === 'true'], ['p.reference', o.reference]],
    o, adminView
  );

async function detailForAdmin(id) {
  const p = await load(id);
  const r = (await query('SELECT * FROM reservations WHERE id = $1', [p.reservationId])).rows[0];
  const events = (await query('SELECT event_id, event_type, outcome, received_at FROM payment_webhook_events WHERE payment_id = $1 ORDER BY received_at', [id])).rows;
  const ledger = (await query('SELECT id, entry_type, gross_amount, commission_amount, partner_amount, payout_status, created_at FROM partner_earnings WHERE payment_id = $1 ORDER BY id', [id])).rows;
  return { payment: adminView(p), booking: await summary(r), refunds: await refunds.forPayment(id), earnings: ledger, webhookEvents: events };
}

/** Payment records of one booking, for the existing admin booking screen. */
async function recordsForReservation(reservationId) {
  try {
    const { rows } = await query(`${SELECT} WHERE p.reservation_id = $1 ORDER BY p.id`, [reservationId]);
    return rows.map(view);
  } catch (err) {
    if (err.code === '42P01') return []; // migration 010 not applied yet: the booking screen must keep working
    throw err;
  }
}

module.exports = { options, initiate, capture, verify, cancel, listForCustomer, detailForCustomer, listForAdmin, detailForAdmin, recordsForReservation, applyOrder };
