// Partner earnings ledger (table partner_earnings, migration 011).
//
//   payment entry : gross = what the customer paid, commission = the platform fee stored on that payment
//                   (the booking's commission, split across deposit and balance), partner = gross - commission
//   refund entry  : the same amounts, negative, written when a refund completes
// An entry is written in the SAME transaction that marks the payment successful / the refund completed, and a unique
// index allows one entry per payment and one per refund, so nothing is ever counted twice.
// Nothing here pays anyone: payout_status stays 'unpaid' until a payout module exists and sets it.
const { query } = require('../database/pool');
const P = require('../utils/paymentRules');
const { notFound } = require('../utils/errors');

/** `q` must be inside the transaction that records the payment. `p` is the payments row. */
async function recordPayment(q, p) {
  await q(
    `INSERT INTO partner_earnings (partner_id, reservation_id, payment_id, entry_type, currency, gross_amount, commission_amount, partner_amount)
     VALUES ($1, $2, $3, 'payment', $4, $5, $6, $5::numeric - $6::numeric)
     ON CONFLICT (payment_id) WHERE entry_type = 'payment' DO NOTHING`,
    [p.partnerId, p.reservationId, p.id, String(p.currency).trim(), p.amount, p.platformFeeAmount]
  );
}

/** `f` is the refunds row, already marked successful. */
async function recordRefund(q, f) {
  await q(
    `INSERT INTO partner_earnings (partner_id, reservation_id, payment_id, refund_id, entry_type, currency, gross_amount, commission_amount, partner_amount)
     VALUES ($1, $2, $3, $4, 'refund', $5, -$6::numeric, -$7::numeric, -($6::numeric - $7::numeric))
     ON CONFLICT (refund_id) WHERE entry_type = 'refund' DO NOTHING`,
    [f.partnerId, f.reservationId, f.paymentId, f.id, String(f.currency).trim(), f.amount, f.platformFeeRefundAmount]
  );
}

const paging = ({ page, limit }) => {
  const pg = Math.max(parseInt(page, 10) || 1, 1);
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  return { pg, lim, offset: (pg - 1) * lim };
};
const meta = (pg, lim, total) => ({ page: pg, limit: lim, total, totalPages: Math.ceil(total / lim) });

/** Totals for one partner (or, with no partnerId, the whole platform) per currency. */
async function summary(partnerId = null) {
  const { rows } = await query(
    `SELECT e.currency,
            SUM(e.gross_amount)      AS gross,
            SUM(e.commission_amount) AS commission,
            SUM(e.partner_amount)    AS net,
            SUM(e.partner_amount) FILTER (WHERE e.payout_status = 'unpaid') AS unpaid,
            COALESCE(SUM(e.partner_amount) FILTER (WHERE e.payout_status = 'paid'), 0) AS paid_out,
            SUM(e.partner_amount) FILTER (WHERE r.status = 'completed') AS net_completed_bookings,
            SUM(e.partner_amount) FILTER (WHERE r.status <> 'completed') AS net_open_bookings
       FROM partner_earnings e JOIN reservations r ON r.id = e.reservation_id
      WHERE ($1::int IS NULL OR e.partner_id = $1)
      GROUP BY e.currency ORDER BY e.currency`,
    [partnerId]
  );
  const cents = (n) => P.fromCents(P.toCents(n || 0));
  return rows.map((r) => ({
    currency: String(r.currency).trim(),
    gross: cents(r.gross), commission: cents(r.commission), net: cents(r.net),
    unpaid: cents(r.unpaid), paidOut: cents(r.paidOut),
    netCompletedBookings: cents(r.netCompletedBookings), netOpenBookings: cents(r.netOpenBookings),
  }));
}

/** Every ledger entry of a partner, newest first. */
async function history(partnerId, opts = {}) {
  const { pg, lim, offset } = paging(opts);
  const total = (await query('SELECT COUNT(*) AS n FROM partner_earnings WHERE partner_id = $1', [partnerId])).rows[0].n;
  const { rows } = await query(
    `SELECT e.id, e.entry_type, e.currency, e.gross_amount, e.commission_amount, e.partner_amount, e.payout_status, e.paid_at, e.created_at,
            e.reservation_id, r.booking_reference, r.status AS booking_status, p.reference AS payment_reference, f.reference AS refund_reference
       FROM partner_earnings e
       JOIN reservations r ON r.id = e.reservation_id
       JOIN payments p ON p.id = e.payment_id
       LEFT JOIN refunds f ON f.id = e.refund_id
      WHERE e.partner_id = $1 ORDER BY e.created_at DESC, e.id DESC LIMIT ${lim} OFFSET ${offset}`,
    [partnerId]
  );
  return { entries: rows.map((e) => ({ ...e, currency: String(e.currency).trim() })), meta: meta(pg, lim, total) };
}

/** Earnings grouped by booking: what was paid, refunded, taken as commission, and what the partner earns. */
async function byBooking(partnerId, opts = {}) {
  const { pg, lim, offset } = paging(opts);
  const total = (await query('SELECT COUNT(DISTINCT reservation_id) AS n FROM partner_earnings WHERE partner_id = $1', [partnerId])).rows[0].n;
  const { rows } = await query(
    `SELECT r.id AS reservation_id, r.booking_reference, r.status AS booking_status, r.pickup_date, r.return_date, r.total_price,
            r.commission_percent, c.make AS car_make, c.model AS car_model, MAX(e.currency) AS currency,
            COALESCE(SUM(e.gross_amount) FILTER (WHERE e.entry_type = 'payment'), 0)  AS paid,
            COALESCE(-SUM(e.gross_amount) FILTER (WHERE e.entry_type = 'refund'), 0)  AS refunded,
            SUM(e.commission_amount) AS commission, SUM(e.partner_amount) AS partner_earnings,
            MIN(e.payout_status) AS payout_status, MAX(e.created_at) AS last_entry_at
       FROM partner_earnings e
       JOIN reservations r ON r.id = e.reservation_id
       JOIN cars c ON c.id = r.car_id
      WHERE e.partner_id = $1
      GROUP BY r.id, c.make, c.model
      ORDER BY MAX(e.created_at) DESC, r.id DESC LIMIT ${lim} OFFSET ${offset}`,
    [partnerId]
  );
  return { bookings: rows.map((b) => ({ ...b, currency: String(b.currency).trim() })), meta: meta(pg, lim, total) };
}

/** Earnings of one booking, for the partner who owns it. */
async function forBooking(partnerId, reservationId) {
  const { rows } = await query('SELECT 1 FROM reservations WHERE id = $1 AND partner_id = $2', [reservationId, partnerId]);
  if (!rows[0]) throw notFound('Reservation not found');
  const entries = (await query(
    `SELECT e.id, e.entry_type, e.gross_amount, e.commission_amount, e.partner_amount, e.payout_status, e.created_at
       FROM partner_earnings e WHERE e.reservation_id = $1 AND e.partner_id = $2 ORDER BY e.id`, [reservationId, partnerId])).rows;
  return { reservationId, entries };
}

module.exports = { recordPayment, recordRefund, summary, history, byBooking, forBooking };
