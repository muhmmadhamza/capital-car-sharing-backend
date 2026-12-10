const P = require('../utils/paymentRules');
const { MAX_INT } = require('../utils/adminBooking');

const isId = (v) => typeof v === 'string' && /^\d{1,10}$/.test(v) && Number(v) >= 1 && Number(v) <= MAX_INT;
const present = (v) => v !== undefined && v !== '';

// POST .../payments. Only `purpose` and `method` are accepted: amounts are calculated on the server, and card details
// must never be sent here, so any other field is refused.
const initiate = (req) => {
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const e = [];
  if (Object.keys(b).some((k) => !['purpose', 'method'].includes(k))) e.push('Only purpose and method may be sent');
  if (!P.PURPOSES.includes(b.purpose)) e.push(`purpose must be one of: ${P.PURPOSES.join(', ')}`);
  if (!P.METHODS.includes(b.method)) e.push(`method must be one of: ${P.METHODS.join(', ')}`);
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(req.get('Idempotency-Key') || '')) e.push('An Idempotency-Key header of 16 to 80 letters, digits, - or _ is required');
  return e;
};

const list = (req) => {
  const q = req.query || {};
  const e = [];
  for (const [k, v] of Object.entries(q)) if (typeof v !== 'string') e.push(`${k} must be a single value`);
  if (e.length) return e;
  for (const k of ['page', 'limit', 'reservationId', 'customerId', 'partnerId']) if (present(q[k]) && !isId(q[k])) e.push(`${k} must be a positive whole number`);
  const STATUS_FILTERS = [...P.STATUSES, 'refunded', 'partially_refunded'];
  if (present(q.status) && !STATUS_FILTERS.includes(q.status)) e.push(`status must be one of: ${STATUS_FILTERS.join(', ')}`);
  if (present(q.method) && !P.METHODS.includes(q.method)) e.push(`method must be one of: ${P.METHODS.join(', ')}`);
  if (present(q.needsReview) && !['true', 'false'].includes(q.needsReview)) e.push('needsReview must be true or false');
  if (present(q.reference) && q.reference.length > 40) e.push('reference is too long');
  return e;
};

const merchant = (req) => (/^[A-Z0-9]{8,32}$/.test((req.body || {}).merchantId || '') ? [] : ['merchantId must be a PayPal merchant ID']);

module.exports = { initiate, list, merchant };

// POST /admin/payments/:id/refunds. amount is optional (omitted = everything still refundable); reason is required.
const refund = (req) => {
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const e = [];
  if (Object.keys(b).some((k) => !['amount', 'reason'].includes(k))) e.push('Only amount and reason may be sent');
  if (typeof b.reason !== 'string' || b.reason.trim().length < 3) e.push('Please give a reason for the refund (at least 3 characters)');
  else if (b.reason.trim().length > 500) e.push('reason must be at most 500 characters');
  if (b.amount !== undefined) {
    if (typeof b.amount !== 'number' || !Number.isFinite(b.amount) || b.amount <= 0 || b.amount > 100000000 || Math.abs(b.amount * 100 - Math.round(b.amount * 100)) > 1e-6) {
      e.push('amount must be a positive number with at most 2 decimals');
    }
  }
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(req.get('Idempotency-Key') || '')) e.push('An Idempotency-Key header of 16 to 80 letters, digits, - or _ is required');
  return e;
};

const refundList = (req) => {
  const q = req.query || {};
  const e = [];
  for (const [k, v] of Object.entries(q)) if (typeof v !== 'string') e.push(`${k} must be a single value`);
  if (e.length) return e;
  for (const k of ['page', 'limit', 'paymentId', 'reservationId']) if (present(q[k]) && !isId(q[k])) e.push(`${k} must be a positive whole number`);
  if (present(q.status) && !['pending', 'successful', 'failed'].includes(q.status)) e.push('status must be one of: pending, successful, failed');
  if (present(q.source) && !['admin', 'external'].includes(q.source)) e.push('source must be admin or external');
  return e;
};

const earningsList = (req) => {
  const q = req.query || {};
  const e = [];
  for (const [k, v] of Object.entries(q)) if (typeof v !== 'string') e.push(`${k} must be a single value`);
  if (e.length) return e;
  for (const k of ['page', 'limit', 'partnerId']) if (present(q[k]) && !isId(q[k])) e.push(`${k} must be a positive whole number`);
  return e;
};

module.exports = { ...module.exports, refund, refundList, earningsList };
