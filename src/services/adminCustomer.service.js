const { query, withTransaction } = require('../database/pool');
const { notFound, conflict, forbidden, unprocessable } = require('../utils/errors');
const { RESERVATION_HOLDING_STATUS, RESERVATION_STATUS } = require('../models/constants');

// Admin Manage Customers. There is no separate customers table: a customer is a users row with role = 'customer'.
// Account status lives in users.status (login and `authenticate` already enforce it), verification in
// customer_verifications, bookings in reservations. The only new storage is the append-only
// customer_status_history (migration 009): who changed a customer's status, to what, why and when.
//
// Every function here is reached only through /api/admin (authenticate + authorize('admin')); the status changes
// check the admin role again, and every query is limited to role = 'customer'.

const paging = ({ page, limit }) => {
  const pg = Math.max(parseInt(page, 10) || 1, 1);
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  return { pg, lim, offset: (pg - 1) * lim };
};
const pageMeta = (pg, lim, total) => ({ page: pg, limit: lim, total, totalPages: Math.ceil(total / lim) });

const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
// A search made only of digits and phone punctuation is also compared with phone numbers digit by digit,
// so "0300 123" finds "+92 300 123 4567" whatever spaces or dashes were stored.
const PHONE_SEARCH_RE = /^[0-9+()\-\s]+$/;

// WHERE for the list. Every value is a bound parameter. The query is expected to be validated already
// (validators/adminCustomer.js); an unknown value simply matches nothing.
function listFilters(opts = {}) {
  const params = [];
  const where = [`u.role = 'customer'`];
  if (opts.status && opts.status !== 'all') {
    params.push(opts.status);
    where.push(`u.status = $${params.length}`);
  }
  if (opts.verificationStatus && opts.verificationStatus !== 'all') {
    if (opts.verificationStatus === 'not_submitted') where.push('v.id IS NULL');
    else {
      params.push(opts.verificationStatus);
      where.push(`v.status = $${params.length}`);
    }
  }
  const term = typeof opts.search === 'string' ? opts.search.trim() : '';
  if (term) {
    params.push(`%${escapeLike(term)}%`);
    const p = `$${params.length}`;
    const any = [`u.name ILIKE ${p}`, `u.email ILIKE ${p}`, `COALESCE(u.phone, '') ILIKE ${p}`];
    if (PHONE_SEARCH_RE.test(term)) {
      // "0300 111" (local) also finds "+92 300 111" (international): compare the digits as typed and without leading zeros.
      const digits = term.replace(/\D/g, '');
      const patterns = [...new Set([digits, digits.replace(/^0+/, '')])].filter((d) => d.length >= 3);
      for (const d of patterns) {
        params.push(`%${d}%`);
        any.push(`regexp_replace(COALESCE(u.phone, ''), '\\D', '', 'g') LIKE $${params.length}`);
      }
    }
    where.push(`(${any.join(' OR ')})`);
  }
  return { params, where: where.join(' AND ') };
}

const FROM = 'FROM users u LEFT JOIN customer_verifications v ON v.customer_id = u.id';

/** GET /admin/customers: one page of customers with filters, plus account-status totals for the whole customer base. */
async function list(opts = {}) {
  const { pg, lim, offset } = paging(opts);
  const { params, where } = listFilters(opts);
  const total = (await query(`SELECT COUNT(*) AS total ${FROM} WHERE ${where}`, params)).rows[0].total;
  const { rows } = await query(
    `SELECT u.id, u.name, u.email, u.phone, u.avatar, u.status, u.created_at, u.updated_at,
            v.id AS verification_id, COALESCE(v.status, 'not_submitted') AS verification_status,
            (SELECT COUNT(*) FROM reservations r WHERE r.customer_id = u.id) AS reservations_count
       ${FROM} WHERE ${where}
      ORDER BY u.created_at DESC, u.id DESC LIMIT ${lim} OFFSET ${offset}`,
    params
  );
  const counts = (
    await query(
      `SELECT COUNT(*) FILTER (WHERE status = 'active') AS active, COUNT(*) FILTER (WHERE status = 'suspended') AS suspended
         FROM users WHERE role = 'customer'`
    )
  ).rows[0];
  return { customers: rows, counts, meta: pageMeta(pg, lim, total) };
}

const historyRow = (h) => ({
  id: h.id,
  action: h.action,
  fromStatus: h.fromStatus,
  toStatus: h.toStatus,
  reason: h.reason,
  createdAt: h.createdAt,
  admin: h.adminId ? { id: h.adminId, name: h.adminName } : null,
});

/**
 * GET /admin/customers/:id: the complete profile. Verification is a SUMMARY only (status, dates, reviewer, the
 * message the customer was shown); date of birth and document numbers stay on the verification review page.
 */
async function getDetail(id) {
  const { rows } = await query(
    `SELECT id, name, email, phone, avatar, status, created_at, updated_at FROM users WHERE id = $1 AND role = 'customer'`,
    [id]
  );
  const user = rows[0];
  if (!user) throw notFound('Customer not found');

  const verification = (
    await query(
      `SELECT v.id, v.status, v.submitted_at, v.reviewed_at, v.review_reason, v.documents_purged_at, r.name AS reviewer_name
         FROM customer_verifications v LEFT JOIN users r ON r.id = v.reviewed_by WHERE v.customer_id = $1`,
      [id]
    )
  ).rows[0];

  const byStatus = Object.fromEntries((await query('SELECT status, COUNT(*) AS n FROM reservations WHERE customer_id = $1 GROUP BY status', [id])).rows.map((r) => [r.status, r.n]));
  const bookings = { total: 0, open: 0 };
  for (const s of RESERVATION_STATUS) {
    bookings[s] = byStatus[s] || 0;
    bookings.total += bookings[s];
  }
  bookings.open = RESERVATION_HOLDING_STATUS.reduce((sum, s) => sum + bookings[s], 0); // still holding a car

  const history = (
    await query(
      `SELECT h.id, h.action, h.from_status, h.to_status, h.reason, h.created_at, h.changed_by AS admin_id, a.name AS admin_name
         FROM customer_status_history h LEFT JOIN users a ON a.id = h.changed_by
        WHERE h.customer_id = $1 ORDER BY h.id DESC LIMIT 100`,
      [id]
    )
  ).rows.map(historyRow);

  // The current suspension is the newest history row, and only while the account really is suspended.
  // A customer suspended before this feature existed has no row: the suspension is shown without a reason.
  const latest = history[0];
  const suspension =
    user.status === 'suspended'
      ? {
          reason: latest && latest.action === 'suspended' ? latest.reason : null,
          suspendedAt: latest && latest.action === 'suspended' ? latest.createdAt : null,
          suspendedBy: latest && latest.action === 'suspended' ? latest.admin : null,
        }
      : null;
  const lastReactivation = history.find((h) => h.action !== 'suspended');

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    avatar: user.avatar,
    status: user.status,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    suspension,
    lastReactivatedAt: lastReactivation ? lastReactivation.createdAt : null,
    verification: verification
      ? {
          status: verification.status,
          verificationId: verification.id,
          submittedAt: verification.submittedAt,
          reviewedAt: verification.reviewedAt,
          reviewedBy: verification.reviewerName || null,
          reason: verification.reviewReason,
          documentsPurged: Boolean(verification.documentsPurgedAt),
        }
      : { status: 'not_submitted', verificationId: null, submittedAt: null, reviewedAt: null, reviewedBy: null, reason: null, documentsPurged: false },
    bookings,
    allowedActions: user.status === 'suspended' ? ['activate', 'reactivate'] : ['suspend'],
    history,
  };
}

/**
 * GET /admin/customers/:id/reservations: this customer's bookings, newest first. It reuses the booking module's
 * admin list (same rows, same filters, same paging); the customer always comes from the path, never from the query.
 */
async function bookingHistory(id, opts = {}) {
  const { rows } = await query(`SELECT 1 FROM users WHERE id = $1 AND role = 'customer'`, [id]);
  if (!rows[0]) throw notFound('Customer not found');
  const { page, limit, status, bookingType, upcoming } = opts;
  return require('./reservation.service').listForAdmin({ page, limit, status, bookingType, upcoming, customerId: id });
}

/**
 * Suspend / activate / reactivate. One transaction: lock the customer row, check the current status, update
 * users.status, write the history row. Two admins acting at once cannot both succeed: the second one sees the new
 * status and gets 409. Only rows with role = 'customer' can be changed, so an admin or partner id gives 404.
 * `admin` is req.user (from the session); it is never read from the request body.
 */
async function changeStatus(admin, id, action, reason) {
  if (!admin || admin.role !== 'admin') throw forbidden('Only an admin can change a customer account');
  const text = typeof reason === 'string' ? reason.trim() : '';
  const toStatus = action === 'suspended' ? 'suspended' : 'active';
  if (action === 'suspended' && !text) throw unprocessable('A reason is required to suspend a customer');

  await withTransaction(async (q) => {
    const { rows } = await q(`SELECT id, status FROM users WHERE id = $1 AND role = 'customer' FOR UPDATE`, [id]);
    const current = rows[0];
    if (!current) throw notFound('Customer not found');
    if (current.status === toStatus) {
      throw conflict(toStatus === 'suspended' ? 'This customer is already suspended.' : 'This customer is already active.');
    }
    await q(`UPDATE users SET status = $2, updated_at = NOW() WHERE id = $1 AND role = 'customer'`, [id, toStatus]);
    await q(
      `INSERT INTO customer_status_history (customer_id, action, from_status, to_status, reason, changed_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, action, current.status, toStatus, text || null, admin.id]
    );
  });
  return getDetail(id);
}

const suspend = (admin, id, reason) => changeStatus(admin, id, 'suspended', reason);
const activate = (admin, id, reason) => changeStatus(admin, id, 'activated', reason);
const reactivate = (admin, id, reason) => changeStatus(admin, id, 'reactivated', reason);

module.exports = { list, getDetail, bookingHistory, suspend, activate, reactivate, listFilters };
