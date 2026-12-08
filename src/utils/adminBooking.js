// Pure helpers for the admin bookings API: no database, no config, no clock. Unit-testable on their own.

const MAX_INT = 2147483647; // the largest value of a PostgreSQL INTEGER column (reservations.id)
const SEARCH_MAX = 100;

/**
 * Reads the admin search box.
 *   "Toyota"      -> { term: 'Toyota', id: null }
 *   "42" / "#42"  -> { term: '42',     id: 42 }     (the booking id, and also any reference or name containing 42)
 *   "   "         -> { term: '',       id: null }   (no search)
 * A number too large to be a booking id is only used as text, so it can never overflow the INTEGER comparison.
 */
function parseSearch(raw) {
  if (raw === undefined || raw === null) return { term: '', id: null };
  const term = String(raw).trim().replace(/^#+/, '').trim().slice(0, SEARCH_MAX);
  const id = /^\d{1,10}$/.test(term) && Number(term) >= 1 && Number(term) <= MAX_INT ? Number(term) : null;
  return { term, id };
}

/**
 * Display-only payment block for one booking. There is no payments table yet (online payments are a separate module),
 * so this only repeats the amounts stored on the reservation and says plainly that no payment is connected.
 * `records` is where a future payments module will put its transactions.
 */
function paymentSummary(r, currency = null) {
  return {
    status: 'not_connected',
    method: null,
    currency: currency || null,
    message: 'Online payments are not connected yet. These are the amounts recorded when the booking was made.',
    amounts: {
      dailyPrice: r.dailyPrice ?? null,
      rentalDays: r.rentalDays ?? null,
      subtotal: r.subtotalAmount ?? null,
      serviceFee: r.serviceFeeAmount ?? null,
      tax: r.taxAmount ?? null,
      total: r.totalPrice ?? null,
      commissionPercent: r.commissionPercent ?? null,
      commissionAmount: r.commissionAmount ?? null,
    },
    records: [],
  };
}

module.exports = { MAX_INT, SEARCH_MAX, parseSearch, paymentSummary };
