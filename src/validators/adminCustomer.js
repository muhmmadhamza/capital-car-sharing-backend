const v = require('../utils/validators');
const R = require('../utils/bookingRules');
const { USER_STATUS, CUSTOMER_VERIFICATION_FILTER, RESERVATION_STATUS } = require('../models/constants');

// Request rules for /api/admin/customers. Each rule gets `req` and returns a list of problems (422 when not empty),
// like the other validators. `:id` is checked with the shared idParam rule in validators/index.js.

const body = (req) => req.body || {};
const has = (o, k) => o[k] !== undefined && o[k] !== null;

const SEARCH_MAX = 100;
const REASON_MIN = 3;
const REASON_MAX = 500; // same as the CHECK in migration 009

const pagingProblems = (q) => {
  const e = [];
  if (q.page !== undefined && !(typeof q.page === 'string' && /^\d+$/.test(q.page) && v.isIntInRange(q.page, 1, 100000))) e.push('page must be a positive whole number');
  if (q.limit !== undefined && !(typeof q.limit === 'string' && /^\d+$/.test(q.limit) && v.isIntInRange(q.limit, 1, 100))) e.push('limit must be a whole number from 1 to 100');
  return e;
};

// GET /api/admin/customers
const list = (req) => {
  const q = req.query || {};
  const e = pagingProblems(q);
  if (q.status !== undefined && !['all', ...USER_STATUS].includes(q.status)) e.push(`status must be one of: all, ${USER_STATUS.join(', ')}`);
  if (q.verificationStatus !== undefined && !['all', ...CUSTOMER_VERIFICATION_FILTER].includes(q.verificationStatus)) {
    e.push(`verificationStatus must be one of: all, ${CUSTOMER_VERIFICATION_FILTER.join(', ')}`);
  }
  if (q.search !== undefined && (typeof q.search !== 'string' || q.search.length > SEARCH_MAX)) e.push(`search must be text up to ${SEARCH_MAX} characters`);
  return e;
};

// GET /api/admin/customers/:id/reservations. The customer comes from the path and can never be changed by the query.
const bookingHistory = (req) => {
  const q = req.query || {};
  const e = pagingProblems(q);
  if (q.status !== undefined && !RESERVATION_STATUS.includes(q.status)) e.push(`status must be one of: ${RESERVATION_STATUS.join(', ')}`);
  if (q.bookingType !== undefined && !R.BOOKING_TYPES.includes(q.bookingType)) e.push(`bookingType must be one of: ${R.BOOKING_TYPES.join(', ')}`);
  if (q.upcoming !== undefined && !['true', 'false', '1', '0'].includes(q.upcoming)) e.push('upcoming must be true or false');
  return e;
};

const reasonText = (b) => (typeof b.reason === 'string' ? b.reason.trim() : '');

// PATCH /api/admin/customers/:id/suspend: a written reason is required.
const suspend = (req) => {
  const b = body(req);
  const e = [];
  if (!has(b, 'reason') || typeof b.reason !== 'string') e.push('A reason is required to suspend a customer');
  else {
    const reason = reasonText(b);
    if (!reason) e.push('A reason is required to suspend a customer');
    else if (reason.length < REASON_MIN) e.push(`The reason must be at least ${REASON_MIN} characters`);
    else if (reason.length > REASON_MAX) e.push(`The reason must be at most ${REASON_MAX} characters`);
  }
  return e;
};

// PATCH /api/admin/customers/:id/activate and /reactivate: the reason is optional.
const reactivate = (req) => {
  const b = body(req);
  const e = [];
  if (has(b, 'reason')) {
    if (typeof b.reason !== 'string') e.push('reason must be text');
    else if (reasonText(b).length > REASON_MAX) e.push(`The reason must be at most ${REASON_MAX} characters`);
  }
  return e;
};

module.exports = { list, bookingHistory, suspend, reactivate, REASON_MIN, REASON_MAX, SEARCH_MAX };
