const R = require('../utils/bookingRules');
const { MAX_INT, SEARCH_MAX } = require('../utils/adminBooking');

// Input rules for the admin bookings API. Each export is a validator for middleware/validate:
// it returns a list of messages, and any message means 422.

const REASON_MAX = Number.isInteger(R.REASON_MAX) ? R.REASON_MAX : 500; // falls back if bookingRules does not export it

const isPositiveInt = (v) => typeof v === 'string' && /^\d{1,10}$/.test(v) && Number(v) >= 1 && Number(v) <= MAX_INT;
const present = (v) => v !== undefined && v !== '';

// GET /admin/reservations?page&limit&status&search&customerId&carId&partnerId&bookingType&upcoming
// A query value must be a single string: ?status=a&status=b arrives as an array and is refused.
const list = (req) => {
  const q = req.query || {};
  const e = [];
  for (const key of ['page', 'limit', 'status', 'search', 'customerId', 'carId', 'partnerId', 'bookingType', 'upcoming']) {
    if (present(q[key]) && typeof q[key] !== 'string') e.push(`${key} must be a single value`);
  }
  if (e.length) return e;
  if (present(q.page) && !isPositiveInt(q.page)) e.push('page must be a positive whole number');
  if (present(q.limit) && (!isPositiveInt(q.limit) || Number(q.limit) > 100)) e.push('limit must be a whole number from 1 to 100');
  if (present(q.status) && !R.STATUSES.includes(q.status)) e.push(`status must be one of: ${R.STATUSES.join(', ')}`);
  if (present(q.bookingType) && !R.BOOKING_TYPES.includes(q.bookingType)) e.push(`bookingType must be one of: ${R.BOOKING_TYPES.join(', ')}`);
  for (const key of ['customerId', 'carId', 'partnerId']) {
    if (present(q[key]) && !isPositiveInt(q[key])) e.push(`${key} must be a positive whole number`);
  }
  if (present(q.upcoming) && !['true', 'false', '1', '0'].includes(q.upcoming)) e.push('upcoming must be true or false');
  if (present(q.search) && q.search.length > SEARCH_MAX * 3) e.push('search is too long');
  return e;
};

const reasonText = (req) => (req.body || {}).reason;

// Approve: the reason is optional.
const approve = (req) => {
  const reason = reasonText(req);
  if (reason === undefined || reason === null) return [];
  if (typeof reason !== 'string') return ['reason must be text'];
  return reason.length > REASON_MAX ? [`reason must be at most ${REASON_MAX} characters`] : [];
};

// Reject and cancel: a reason of 3 to 500 characters is required.
const requiredReason = (what) => (req) => {
  const reason = reasonText(req);
  if (typeof reason !== 'string' || reason.trim().length < 3) return [`Please give a reason for ${what} the booking (at least 3 characters)`];
  return reason.trim().length > REASON_MAX ? [`reason must be at most ${REASON_MAX} characters`] : [];
};
const reject = requiredReason('rejecting');
const cancel = requiredReason('cancelling');

module.exports = { list, approve, reject, cancel };
