// Refunds. Money is returned only through PayPal, and a refund counts as "successful" only when PayPal itself says it is
// COMPLETED (its answer, a re-read of the refund, or a verified webhook followed by a re-read). Never from the request.
//
// Locking order is the same everywhere: reservation row, then payment row, then refund row.
// No database lock is held during a PayPal call.
const crypto = require('crypto');
const { query, withTransaction } = require('../database/pool');
const config = require('../config/payments');
const gateway = require('./paypal/gateway');
const earnings = require('./earnings.service');
const P = require('../utils/paymentRules');
const { AppError, notFound, conflict, unprocessable } = require('../utils/errors');

const REVIEW_PREFIX = 'PayPal reports a refund';

const view = (f) => ({
  id: f.id,
  reference: f.reference,
  paymentId: f.paymentId,
  paymentReference: f.paymentReference,
  reservationId: f.reservationId,
  bookingReference: f.bookingReference,
  amount: f.amount,
  currency: String(f.currency).trim(),
  platformFeeRefundAmount: f.platformFeeRefundAmount,
  reason: f.reason,
  status: f.status,
  source: f.source,
  gatewayRefundId: f.gatewayRefundId,
  gatewayStatus: f.gatewayStatus,
  failureCode: f.failureCode,
  requestedBy: f.requestedBy ? { id: f.requestedBy, name: f.requestedByName || null } : null,
  completedAt: f.completedAt,
  createdAt: f.createdAt,
  updatedAt: f.updatedAt,
});

const SELECT = `SELECT f.*, p.reference AS payment_reference, r.booking_reference, u.name AS requested_by_name
  FROM refunds f
  JOIN payments p ON p.id = f.payment_id
  JOIN reservations r ON r.id = f.reservation_id
  LEFT JOIN users u ON u.id = f.requested_by`;

async function load(id) {
  const { rows } = await query(`${SELECT} WHERE f.id = $1`, [id]);
  if (!rows[0]) throw notFound('Refund not found');
  return rows[0];
}

const gatewayFailure = (err, message) => {
  console.error(`PayPal error: status=${err.status} issue=${err.issue} debugId=${err.debugId}`); // no bodies, no secrets
  return new AppError(message, 502);
};

async function lockPayment(q, paymentId) {
  const first = (await q('SELECT reservation_id FROM payments WHERE id = $1', [paymentId])).rows[0];
  if (!first) throw notFound('Payment not found');
  const r = (await q('SELECT * FROM reservations WHERE id = $1 FOR UPDATE', [first.reservationId])).rows[0];
  const p = (await q('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId])).rows[0];
  return { r, p };
}

const flag = (q, paymentId, reason) =>
  q('UPDATE payments SET needs_review = TRUE, review_reason = $2, updated_at = NOW() WHERE id = $1', [paymentId, reason.slice(0, 300)]);

const feeRefundedBefore = async (q, paymentId) =>
  (await q(`SELECT COALESCE(SUM(platform_fee_refund_amount), 0) AS fees FROM refunds WHERE payment_id = $1 AND status = 'successful'`, [paymentId])).rows[0].fees;

// ------------------------------------------------------------------------------------------------ apply PayPal's answer
/**
 * Writes what PayPal says about a refund into our records. Safe to run any number of times and from any path.
 * `q` must be inside a transaction. When the refund completes, the payment's refunded total and the partner's earnings
 * ledger are updated in this same transaction, so they can never disagree.
 */
async function applyGatewayRefund(q, refundId, gw) {
  const first = (await q('SELECT payment_id FROM refunds WHERE id = $1', [refundId])).rows[0];
  const { p } = await lockPayment(q, first.paymentId);
  const f = (await q('SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [refundId])).rows[0];
  if (f.status !== 'pending') return f;

  const amountOk = gw.amount && gw.amount.currencyCode === String(f.currency).trim() && P.toCents(gw.amount.value) === P.toCents(f.amount);
  if (!amountOk) {
    console.error(`Refund ${f.reference}: PayPal result does not match`);
    await flag(q, p.id, `PayPal's refund ${gw.id || ''} does not match refund ${f.reference} (amount or currency)`);
    return f;
  }
  if (gw.id && f.gatewayRefundId && gw.id !== f.gatewayRefundId) {
    await flag(q, p.id, `PayPal refund id does not match refund ${f.reference}`);
    return f;
  }

  if (gw.status === 'COMPLETED') {
    if (P.toCents(p.refundedAmount) + P.toCents(f.amount) > P.toCents(p.amount)) {
      await flag(q, p.id, `Refund ${f.reference} completed at PayPal but would exceed the captured amount`);
      return f;
    }
    const { rows } = await q(
      `UPDATE refunds SET status = 'successful', gateway_refund_id = $2, gateway_status = 'COMPLETED', failure_code = NULL,
              completed_at = COALESCE($3::timestamptz, NOW()), updated_at = NOW() WHERE id = $1 RETURNING *`,
      [f.id, gw.id, gw.updateTime || gw.createTime || null]
    );
    await q('UPDATE payments SET refunded_amount = refunded_amount + $2, updated_at = NOW() WHERE id = $1', [p.id, f.amount]);
    await earnings.recordRefund(q, rows[0]);
    // A "PayPal reports a refund" flag raised before this refund was known is resolved by recording it.
    await q(`UPDATE payments SET needs_review = FALSE, review_reason = NULL WHERE id = $1 AND review_reason LIKE $2`, [p.id, `${REVIEW_PREFIX}%`]);
    return rows[0];
  }
  if (gw.status === 'FAILED' || gw.status === 'CANCELLED') {
    const code = (gw.statusDetails && gw.statusDetails.reason) || gw.status;
    const { rows } = await q(
      `UPDATE refunds SET status = 'failed', gateway_refund_id = COALESCE($2, gateway_refund_id), gateway_status = $3, failure_code = $4, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [f.id, gw.id || null, gw.status, String(code).slice(0, 80)]
    );
    return rows[0];
  }
  // PENDING: remember PayPal's id; a webhook or a verify call completes it later.
  const { rows } = await q(
    `UPDATE refunds SET gateway_refund_id = COALESCE($2, gateway_refund_id), gateway_status = $3, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [f.id, gw.id || null, gw.status || 'PENDING']
  );
  return rows[0];
}

const platformFeesOf = (gw) => {
  const fees = gw.sellerPayableBreakdown && gw.sellerPayableBreakdown.platformFees;
  return Array.isArray(fees) ? fees.reduce((sum, x) => sum + P.toCents(x.amount && x.amount.value), 0) : null;
};

/**
 * A refund PayPal reports through a webhook. Ours (matched by id or by the reference we sent) is completed; one made
 * outside this system (for example in the PayPal dashboard) is recorded as source 'external' so the books stay right.
 * `p` is the payments row.
 */
async function reconcileGatewayRefund(q, p, gw) {
  const ref = gw.invoiceId || gw.customId || null;
  const ours = (await q(
    'SELECT id FROM refunds WHERE payment_id = $1 AND (gateway_refund_id = $2 OR reference = $3)', [p.id, gw.id || null, ref]
  )).rows[0];
  if (ours) {
    await q('UPDATE refunds SET gateway_refund_id = COALESCE(gateway_refund_id, $2) WHERE id = $1', [ours.id, gw.id || null]);
    return applyGatewayRefund(q, ours.id, gw);
  }
  if (gw.status !== 'COMPLETED' || !gw.id || !gw.amount) return null; // an outside refund is recorded once it is complete

  const { p: locked } = await lockPayment(q, p.id);
  const amount = P.toCents(gw.amount.value);
  if (gw.amount.currencyCode !== String(locked.currency).trim() || P.toCents(locked.refundedAmount) + amount > P.toCents(locked.amount)) {
    await flag(q, locked.id, `${REVIEW_PREFIX} (${gw.id}) that does not fit the recorded payment`);
    return null;
  }
  const fromPayPal = platformFeesOf(gw);
  const feeCents = fromPayPal !== null ? fromPayPal : P.toCents(P.platformFeeRefundFor({
    fee: locked.platformFeeAmount, paymentAmount: locked.amount, refundedBefore: locked.refundedAmount,
    feeRefundedBefore: await feeRefundedBefore(q, locked.id), amount: P.fromCents(amount), enabled: config.refundCommission,
  }));
  const reference = `REF-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
  const { rows } = await q(
    `INSERT INTO refunds (reference, payment_id, reservation_id, customer_id, partner_id, amount, currency, platform_fee_refund_amount,
                          reason, status, source, gateway_refund_id, gateway_status, completed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Refunded outside this system (PayPal)', 'successful', 'external', $9, 'COMPLETED', COALESCE($10::timestamptz, NOW()))
     ON CONFLICT (gateway_refund_id) DO NOTHING RETURNING *`,
    [reference, locked.id, locked.reservationId, locked.customerId, locked.partnerId, P.fromCents(amount), String(locked.currency).trim(),
     P.fromCents(Math.min(feeCents, amount)), gw.id, gw.updateTime || gw.createTime || null]
  );
  if (!rows[0]) return null;
  await q('UPDATE payments SET refunded_amount = refunded_amount + $2, updated_at = NOW() WHERE id = $1', [locked.id, rows[0].amount]);
  await earnings.recordRefund(q, rows[0]);
  await q(`UPDATE payments SET needs_review = FALSE, review_reason = NULL WHERE id = $1 AND review_reason LIKE $2`, [locked.id, `${REVIEW_PREFIX}%`]);
  return rows[0];
}

// ------------------------------------------------------------------------------------------------ talk to PayPal
/** Sends the refund (or re-reads it, once PayPal has an id for it) and records the answer. Repeating it is always safe. */
async function resolve(id) {
  let f = await load(id);
  if (f.status !== 'pending') return f;
  const p = (await query('SELECT * FROM payments WHERE id = $1', [f.paymentId])).rows[0];
  let gw;
  try {
    gw = f.gatewayRefundId
      ? await gateway.getRefund({ refundId: f.gatewayRefundId, sellerMerchantId: p.sellerMerchantId })
      : await gateway.refundCapture({
        captureId: p.gatewayCaptureId, reference: f.reference, amount: f.amount, currency: String(f.currency).trim(),
        platformFeeRefund: f.platformFeeRefundAmount, sellerMerchantId: p.sellerMerchantId, reason: f.reason,
      });
  } catch (err) {
    if (!(err instanceof gateway.GatewayError)) throw err;
    if (err.definitive && !f.gatewayRefundId) {
      // PayPal clearly refused it: nothing was refunded, so the payment can be refunded again.
      await query(`UPDATE refunds SET status = 'failed', failure_code = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending'`, [f.id, String(err.issue || 'REFUND_REJECTED').slice(0, 80)]);
      throw gatewayFailure(err, `PayPal did not accept this refund (${err.issue || 'rejected'})`);
    }
    throw gatewayFailure(err, 'PayPal did not respond. The refund is still pending: verify it, or retry with the same Idempotency-Key.');
  }
  await withTransaction((q) => applyGatewayRefund(q, f.id, gw));
  return load(id);
}

// ------------------------------------------------------------------------------------------------ admin API
async function initiate(admin, paymentId, { amount, reason, idempotencyKey }) {
  if (!config.enabled) throw new AppError('Online payments are not available right now', 503);
  const { id, replayed } = await withTransaction(async (q) => {
    const { p } = await lockPayment(q, paymentId);

    const again = (await q('SELECT * FROM refunds WHERE requested_by = $1 AND idempotency_key = $2', [admin.id, idempotencyKey])).rows[0];
    if (again) {
      if (again.paymentId !== p.id || (amount !== undefined && P.toCents(amount) !== P.toCents(again.amount))) {
        throw conflict('This Idempotency-Key was already used for a different refund');
      }
      return { id: again.id, replayed: true };
    }

    if (p.status !== 'successful' || !p.gatewayCaptureId) throw conflict('Only a successful payment can be refunded');
    if (p.gatewayEnvironment !== config.environment) throw conflict('This payment was made in a different PayPal environment');
    const open = (await q(`SELECT reference FROM refunds WHERE payment_id = $1 AND status = 'pending'`, [p.id])).rows[0];
    if (open) throw conflict(`A refund is already in progress for this payment (${open.reference})`);

    const due = P.refundAmount({ paymentAmount: p.amount, refunded: p.refundedAmount, requested: amount });
    if (!due.ok) throw (due.status === 422 ? unprocessable : conflict)(due.message);
    const fee = P.platformFeeRefundFor({
      fee: p.platformFeeAmount, paymentAmount: p.amount, refundedBefore: p.refundedAmount,
      feeRefundedBefore: await feeRefundedBefore(q, p.id), amount: due.amount, enabled: config.refundCommission,
    });
    const reference = `REF-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
    const { rows } = await q(
      `INSERT INTO refunds (reference, payment_id, reservation_id, customer_id, partner_id, amount, currency, platform_fee_refund_amount,
                            reason, requested_by, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [reference, p.id, p.reservationId, p.customerId, p.partnerId, due.amount, String(p.currency).trim(), fee, reason.trim(), admin.id, idempotencyKey]
    );
    return { id: rows[0].id, replayed: false };
  }).catch((err) => {
    if (err.code === '23505') throw conflict('A refund is already being started for this payment');
    throw err;
  });
  const refund = await resolve(id);
  return { refund: view(await load(refund.id)), replayed };
}

/** Re-reads a pending refund from PayPal (or re-sends it with the same request id if PayPal never confirmed it). */
async function verify(id) {
  if (!config.enabled) throw new AppError('Online payments are not available right now', 503);
  await resolve(id);
  return { refund: view(await load(id)) };
}

const paging = ({ page, limit }) => {
  const pg = Math.max(parseInt(page, 10) || 1, 1);
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  return { pg, lim, offset: (pg - 1) * lim };
};

async function list(o = {}) {
  const { pg, lim, offset } = paging(o);
  const params = [];
  const where = [];
  for (const [column, value] of [['f.status', o.status], ['f.payment_id', o.paymentId], ['f.reservation_id', o.reservationId], ['f.source', o.source]]) {
    if (value === undefined || value === '') continue;
    params.push(value);
    where.push(`${column} = $${params.length}`);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await query(`SELECT COUNT(*) AS total FROM refunds f ${clause}`, params)).rows[0].total;
  const { rows } = await query(`${SELECT} ${clause} ORDER BY f.created_at DESC, f.id DESC LIMIT ${lim} OFFSET ${offset}`, params);
  return { refunds: rows.map(view), meta: { page: pg, limit: lim, total, totalPages: Math.ceil(total / lim) } };
}

const detail = async (id) => ({ refund: view(await load(id)) });

/** Refund history of one payment, oldest first. */
async function forPayment(paymentId) {
  try {
    const { rows } = await query(`${SELECT} WHERE f.payment_id = $1 ORDER BY f.id`, [paymentId]);
    return rows.map(view);
  } catch (err) {
    if (err.code === '42P01') return []; // migration 011 not applied yet: payment screens must keep working
    throw err;
  }
}

module.exports = { initiate, verify, list, detail, forPayment, applyGatewayRefund, reconcileGatewayRefund };
