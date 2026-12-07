// Integration test for Admin Manage Customers against the REAL database.
//   npm run migrate  ->  npm run test:admin-customers
//
// Sends requests through the real admin router (authenticate -> authorize('admin') -> validators -> controllers ->
// services -> PostgreSQL) without opening a network port: the router's own layer stack is walked, so route order,
// the admin guard and the error handler are the real ones. Rate limiting and body parsing (app.js) are not involved.
// Creates its own data (emails ac-test-*@example.test) and removes everything it created.
// Refuses to run with NODE_ENV=production.
require('dotenv').config();
const config = require('../src/config/env');
if (config.isProduction) {
  console.error('Refusing to run the admin customer tests with NODE_ENV=production.');
  process.exit(1);
}
const bcrypt = require('bcryptjs');
const { query, pool } = require('../src/database/pool');
const adminRouter = require('../src/routes/admin.routes');
const { errorHandler, notFoundHandler } = require('../src/middleware/errorHandler');
const { signToken } = require('../src/utils/token');
const { authenticate } = require('../src/middleware/auth');
const authService = require('../src/services/auth.service');
const adminService = require('../src/services/admin.service');
const customerService = require('../src/services/customer.service');
const verificationService = require('../src/services/verification.service');
const reservationService = require('../src/services/reservation.service');
const { requireVerifiedCustomer } = require('../src/middleware/requireVerifiedCustomer');

let passed = 0;
const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  PASS  ${name}`); } else { failures.push(name); console.log(`  FAIL  ${name} ${detail}`); }
};
const section = (t) => console.log(`\n${t}`);
const PASSWORD = 'Passw0rd!test';

// ------------------------------------------------------------------------------------------ in-process requests
// Walks an Express router's layer stack the way Express does (route layers, mounted sub-routers, middleware, errors).
const compile = (path) => {
  const keys = [];
  const source = path.replace(/\/:([A-Za-z]+)/g, (_m, k) => { keys.push(k); return '/([^/]+)'; }).replace(/\/$/, '');
  return { re: new RegExp(`^${source}/?$`), keys };
};
const callHandler = (fn, req, res, next) => {
  try {
    const r = fn(req, res, next);
    if (r && typeof r.catch === 'function') r.catch(next);
  } catch (err) { next(err); }
};
function walk(router, path, req, res, done) {
  const stack = router.stack;
  let i = 0;
  const next = (err) => {
    if (err) return done(err);
    const layer = stack[i++];
    if (!layer) return done();
    if (layer.route) {
      const { re, keys } = compile(layer.route.path);
      const m = re.exec(path);
      if (!m || !layer.route.methods[req.method.toLowerCase()]) return next();
      keys.forEach((k, n) => { req.params[k] = decodeURIComponent(m[n + 1]); });
      let j = 0;
      const nextHandler = (e) => {
        if (e) return done(e);
        const h = layer.route.stack[j++];
        if (!h) return next();
        return callHandler(h.handle, req, res, nextHandler);
      };
      return nextHandler();
    }
    const m = layer.regexp && layer.regexp.exec(path);
    if (!m) return next();
    if (layer.handle.stack) {
      const rest = path.slice(m[0].length) || '/';
      return walk(layer.handle, rest.startsWith('/') ? rest : `/${rest}`, req, res, (e) => (e ? done(e) : next()));
    }
    return callHandler(layer.handle, req, res, next);
  };
  next();
}
/** api('PATCH', '/customers/5/suspend', { token, body }) -> { status, body } exactly as the client would receive it. */
function api(method, url, { token, body } = {}) {
  const [path, qs] = url.split('?');
  const queryObj = {};
  for (const [k, v] of new URLSearchParams(qs || '')) queryObj[k] = k in queryObj ? [].concat(queryObj[k], v) : v;
  const req = {
    method, url, originalUrl: `/api/admin${url}`, path, params: {}, query: queryObj, body: body || {},
    headers: token ? { authorization: `Bearer ${token}` } : {}, cookies: {},
  };
  return new Promise((resolve) => {
    const out = { status: 200, body: undefined };
    const res = { status(s) { out.status = s; return this; }, json(b) { out.body = b; resolve(out); return this; } };
    walk(adminRouter, path, req, res, (err) => (err ? errorHandler(err, req, res, () => undefined) : notFoundHandler(req, res)));
  });
}
async function attempt(fn) {
  try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, status: e.statusCode, message: e.message, code: e.code }; }
}

// ------------------------------------------------------------------------------------------------------- data
async function cleanup() {
  const { rows } = await query(`SELECT id FROM users WHERE email LIKE 'ac-test-%@example.test'`);
  const ids = rows.map((u) => u.id);
  if (!ids.length) return;
  await query('DELETE FROM reservations WHERE customer_id = ANY($1::int[]) OR partner_id IN (SELECT id FROM partners WHERE user_id = ANY($1::int[]))', [ids]);
  await query('DELETE FROM cars WHERE partner_id IN (SELECT id FROM partners WHERE user_id = ANY($1::int[]))', [ids]);
  await query('DELETE FROM users WHERE id = ANY($1::int[])', [ids]); // history, verifications and partners go with them
}
const hash = bcrypt.hashSync(PASSWORD, 4);
const makeUser = async (slug, { name, role = 'customer', phone = null, status = 'active' } = {}) =>
  (await query(
    `INSERT INTO users (name, email, phone, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, name, email, phone, role, status`,
    [name || `AC ${slug}`, `ac-test-${slug}@example.test`, phone, hash, role, status]
  )).rows[0];
const verify = (customerId, status, reviewerId = null) =>
  query(
    `INSERT INTO customer_verifications (customer_id, status, full_legal_name, date_of_birth, country, phone, document_type, review_reason, reviewed_by, reviewed_at)
     VALUES ($1, $2, 'Secret Legal Name', '1987-06-05', 'PK', '+920000000', 'passport', $3, $4, $5)`,
    [customerId, status, status === 'approved' || status === 'pending_review' ? null : 'Photo is blurry', reviewerId, status === 'pending_review' ? null : new Date().toISOString()]
  );
const tokenOf = (u) => signToken({ id: u.id, role: u.role });
const countHistory = async (customerId) => (await query('SELECT COUNT(*) AS n FROM customer_status_history WHERE customer_id = $1', [customerId])).rows[0].n;
const statusOf = async (id) => (await query('SELECT status FROM users WHERE id = $1', [id])).rows[0].status;
const dayStr = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

async function run() {
  await cleanup();
  const admin1 = await makeUser('admin1', { name: 'AC Admin One', role: 'admin' });
  const admin2 = await makeUser('admin2', { name: 'AC Admin Two', role: 'admin' });
  const partnerUser = await makeUser('partner', { name: 'AC Partner Alice', role: 'partner' });
  const partner = (await query(`INSERT INTO partners (user_id, company_name) VALUES ($1, 'AC Test Co') RETURNING id`, [partnerUser.id])).rows[0];
  const car = (await query(
    `INSERT INTO cars (partner_id, make, model, year, type, seats, doors, transmission, fuel_type, daily_price, location, approval_status)
     VALUES ($1, 'Toyota', 'Corolla', 2022, 'Sedan', 5, 4, 'Automatic', 'Petrol', 100, 'Islamabad', 'approved') RETURNING id`, [partner.id]
  )).rows[0];

  const alice = await makeUser('alice', { name: 'Alice Active', phone: '+92 300 111 2222' });
  const bob = await makeUser('bob', { name: 'Bob Pending', phone: '0301-333-4444' });
  const carol = await makeUser('carol', { name: 'Carol Rejected', phone: '+1 (415) 555-0100' });
  const dan = await makeUser('dan', { name: 'Dan NoVerification', phone: '03005556666' });
  const erin = await makeUser('erin', { name: 'Erin Legacy Suspended', phone: null, status: 'suspended' });
  const pct = await makeUser('pct', { name: 'Pct 100% Done_x' });
  await verify(alice.id, 'approved', admin1.id);
  await verify(bob.id, 'pending_review');
  await verify(carol.id, 'rejected', admin1.id);
  await verify(erin.id, 'resubmission_required', admin1.id);

  const book = (customerId, status, from, to) =>
    query(
      `INSERT INTO reservations (customer_id, partner_id, car_id, pickup_location, pickup_date, return_date, status, daily_price, subtotal_amount, total_price, rental_days)
       VALUES ($1, $2, $3, 'Islamabad', $4, $5, $6, 100, 100, 100, 1)`,
      [customerId, partner.id, car.id, dayStr(from), dayStr(to), status]
    );
  await book(alice.id, 'pending', 10, 11);
  await book(alice.id, 'confirmed', 20, 21);
  await book(alice.id, 'completed', -10, -9);
  await book(alice.id, 'cancelled', 10, 11);
  await book(bob.id, 'completed', -20, -19);
  const aliceTok = tokenOf(alice);
  const adminTok = tokenOf(admin1);
  const admin2Tok = tokenOf(admin2);
  const partnerTok = tokenOf(partnerUser);

  // ------------------------------------------------------------------------------------------------ security
  section('Security: only an authenticated admin can reach any customer-management endpoint');
  const endpoints = [
    ['GET', '/customers'], ['GET', `/customers/${alice.id}`], ['GET', `/customers/${alice.id}/reservations`],
    ['PATCH', `/customers/${alice.id}/suspend`, { reason: 'Because I said so' }],
    ['PATCH', `/customers/${alice.id}/activate`, {}], ['PATCH', `/customers/${alice.id}/reactivate`, {}],
  ];
  for (const [method, url, body] of endpoints) {
    const none = await api(method, url, { body });
    check(`${method} ${url.replace(String(alice.id), ':id')}: no token -> 401`, none.status === 401 && none.body.success === false, JSON.stringify(none));
    const junk = await api(method, url, { token: 'not-a-token', body });
    check(`  invalid token -> 401`, junk.status === 401, `got ${junk.status}`);
    const cust = await api(method, url, { token: aliceTok, body });
    check(`  customer token -> 403`, cust.status === 403, `got ${cust.status}`);
    const part = await api(method, url, { token: partnerTok, body });
    check(`  partner token -> 403`, part.status === 403, `got ${part.status}`);
  }
  check('customer attempts changed nothing (status active, no history)', (await statusOf(alice.id)) === 'active' && (await countHistory(alice.id)) === 0);
  const gone = await api('GET', '/customers', { token: signToken({ id: 99999999, role: 'admin' }) });
  check('a token for a user that no longer exists -> 401', gone.status === 401, `got ${gone.status}`);
  const erinReq = { headers: { authorization: `Bearer ${tokenOf(erin)}` }, cookies: {} };
  const susp = await new Promise((resolve) => authenticate(erinReq, {}, (err) => resolve(err)));
  check('a suspended customer\'s token is refused by authenticate (403)', susp && susp.statusCode === 403 && /suspended/i.test(susp.message));
  const ok = await api('GET', '/customers', { token: adminTok });
  check('admin token -> 200', ok.status === 200 && ok.body.success === true);
  const unknownRoute = await api('GET', '/customers/1/nothing', { token: adminTok });
  check('unknown sub-route -> 404', unknownRoute.status === 404);

  // ------------------------------------------------------------------------------------------------ validation
  section('Validation: bad input is refused with 422 and changes nothing');
  for (const bad of ['abc', '0', '-1', '1.5', '1e3']) {
    const r = await api('GET', `/customers/${bad}`, { token: adminTok });
    check(`GET /customers/${bad} -> 422`, r.status === 422, `got ${r.status}`);
  }
  const badQueries = ['page=0', 'page=abc', 'limit=0', 'limit=101', 'status=inactive', 'verificationStatus=verified', `search=${'x'.repeat(101)}`, 'page=1&page=2', 'status=active&status=suspended'];
  for (const qs of badQueries) {
    const r = await api('GET', `/customers?${qs}`, { token: adminTok });
    check(`GET /customers?${qs.length > 40 ? `${qs.slice(0, 40)}...` : qs} -> 422`, r.status === 422, `got ${r.status}`);
  }
  for (const [name, reason] of [['missing', undefined], ['empty', ''], ['spaces', '   '], ['too short', 'ab'], ['not text', 123], ['array', ['x']], ['too long', 'x'.repeat(501)]]) {
    const before = await countHistory(dan.id);
    const r = await api('PATCH', `/customers/${dan.id}/suspend`, { token: adminTok, body: reason === undefined ? {} : { reason } });
    check(`suspend with ${name} reason -> 422, nothing changed`, r.status === 422 && (await statusOf(dan.id)) === 'active' && (await countHistory(dan.id)) === before, `got ${r.status}`);
  }
  const noBody = await api('PATCH', `/customers/${dan.id}/suspend`, { token: adminTok });
  check('suspend with no body at all -> 422', noBody.status === 422);
  const badRes = await api('GET', `/customers/${alice.id}/reservations?status=upcoming`, { token: adminTok });
  check('booking history with an unknown status -> 422', badRes.status === 422);
  const badAct = await api('PATCH', `/customers/${erin.id}/activate`, { token: adminTok, body: { reason: 42 } });
  check('activate with a non-text reason -> 422', badAct.status === 422 && (await statusOf(erin.id)) === 'suspended');

  // ------------------------------------------------------------------------------------------------ list
  section('List: search, filters, pagination');
  const names = (r) => r.body.data.customers.map((c) => c.name);
  const mine = (r) => r.body.data.customers.filter((c) => c.email.startsWith('ac-test-'));
  let r = await api('GET', '/customers?limit=100&search=ac-test-', { token: adminTok });
  check('lists every customer and never an admin or partner', r.status === 200 && mine(r).length === 6 && r.body.data.customers.every((c) => !/^ac-test-(admin|partner)/.test(c.email)), `got ${mine(r).length}`);
  const row = r.body.data.customers.find((c) => c.email === alice.email);
  check('rows keep the existing fields (id, name, email, phone, avatar, status, createdAt, updatedAt, reservationsCount)',
    ['id', 'name', 'email', 'phone', 'avatar', 'status', 'createdAt', 'updatedAt', 'reservationsCount'].every((k) => k in row) && row.reservationsCount === 4);
  check('rows carry verificationStatus', row.verificationStatus === 'approved' && r.body.data.customers.find((c) => c.email === dan.email).verificationStatus === 'not_submitted');
  check('rows never include the password hash or role', !('passwordHash' in row) && !('role' in row));
  check('newest customer first', r.body.data.customers[0].email === pct.email);
  check('response has meta and account-status counts', r.body.meta && r.body.meta.page === 1 && typeof r.body.meta.total === 'number' && typeof r.body.data.counts.active === 'number' && typeof r.body.data.counts.suspended === 'number');

  r = await api('GET', '/customers?search=ac-test-&limit=2&page=1', { token: adminTok });
  const p1 = names(r);
  check('pagination: page 1 has 2 rows and correct meta', p1.length === 2 && r.body.meta.limit === 2 && r.body.meta.total === 6 && r.body.meta.totalPages === 3, JSON.stringify(r.body.meta));
  r = await api('GET', '/customers?search=ac-test-&limit=2&page=3', { token: adminTok });
  check('pagination: last page has the remaining rows, no overlap with page 1', names(r).length === 2 && names(r).every((n) => !p1.includes(n)));
  r = await api('GET', '/customers?search=ac-test-&limit=2&page=4', { token: adminTok });
  check('pagination: a page past the end is empty', names(r).length === 0 && r.status === 200);

  const found = async (qs) => mine(await api('GET', `/customers?${qs}`, { token: adminTok })).map((c) => c.name);
  check('search by name (case-insensitive)', (await found('search=aLiCe')).join() === 'Alice Active');
  check('search by email', (await found('search=ac-test-bob@')).join() === 'Bob Pending');
  check('search by phone as stored', (await found(`search=${encodeURIComponent('+92 300 111 2222')}`)).join() === 'Alice Active');
  check('search by phone without spaces', (await found('search=923001112222')).join() === 'Alice Active');
  check('search by local-format phone finds the international one (0300 111)', (await found(`search=${encodeURIComponent('0300 111')}`)).join() === 'Alice Active');
  check('search by phone with dashes and brackets', (await found(`search=${encodeURIComponent('(415) 555')}`)).join() === 'Carol Rejected');
  check('search by phone fragment of a local number', (await found('search=0301333')).join() === 'Bob Pending');
  check('search matches several customers', (await found('search=0300')).sort().join() === 'Alice Active,Dan NoVerification');
  check('search with no match is empty, not an error', (await found('search=zzzzzz')).length === 0);
  check('search never returns admins or partners (name "AC Partner Alice" is not listed)', !(await found('search=Partner')).length && !(await found('search=Admin')).length);
  check('a literal % in the search is not a wildcard', (await found('search=%25')).join() === 'Pct 100% Done_x');
  check('a literal _ in the search is not a wildcard', (await found('search=_')).join() === 'Pct 100% Done_x');
  check('search text is bound, not executed (SQL injection attempt matches nothing)', (await found(`search=${encodeURIComponent("'; DROP TABLE users; --")}`)).length === 0 && (await query('SELECT 1 FROM users LIMIT 1')).rowCount === 1);

  check('filter status=suspended', (await found('status=suspended&search=ac-test-')).join() === 'Erin Legacy Suspended');
  check('filter status=active', (await found('status=active&search=ac-test-')).length === 5);
  check('filter status=all', (await found('status=all&search=ac-test-')).length === 6);
  check('filter verificationStatus=approved', (await found('verificationStatus=approved&search=ac-test-')).join() === 'Alice Active');
  check('filter verificationStatus=pending_review', (await found('verificationStatus=pending_review&search=ac-test-')).join() === 'Bob Pending');
  check('filter verificationStatus=rejected', (await found('verificationStatus=rejected&search=ac-test-')).join() === 'Carol Rejected');
  check('filter verificationStatus=resubmission_required', (await found('verificationStatus=resubmission_required&search=ac-test-')).join() === 'Erin Legacy Suspended');
  check('filter verificationStatus=not_submitted (customers without a verification row)', (await found('verificationStatus=not_submitted&search=ac-test-')).sort().join() === 'Dan NoVerification,Pct 100% Done_x');
  check('filters combine (active + not_submitted + search "dan")', (await found('status=active&verificationStatus=not_submitted&search=dan')).join() === 'Dan NoVerification');
  check('filters combine to an empty result', (await found('status=suspended&verificationStatus=approved&search=ac-test-')).length === 0);

  const legacy = await adminService.listCustomers({ search: 'ac-test-', limit: 100 });
  check('adminService.listCustomers (old entry point) still returns { customers, meta }', legacy.customers.length === 6 && legacy.meta.total === 6);

  // ------------------------------------------------------------------------------------------------ detail
  section('Customer details');
  r = await api('GET', `/customers/${alice.id}`, { token: adminTok });
  const d = r.body.data.customer;
  check('profile has account fields', r.status === 200 && d.id === alice.id && d.email === alice.email && d.phone === '+92 300 111 2222' && d.status === 'active' && d.createdAt && d.updatedAt);
  check('profile has a verification summary (status, reviewer, dates)', d.verification.status === 'approved' && d.verification.reviewedBy === 'AC Admin One' && d.verification.verificationId && d.verification.reviewedAt && d.verification.submittedAt);
  check('rejected customer\'s summary carries the message the customer was shown', (await api('GET', `/customers/${carol.id}`, { token: adminTok })).body.data.customer.verification.reason === 'Photo is blurry');
  check('customer without verification shows not_submitted', (await api('GET', `/customers/${dan.id}`, { token: adminTok })).body.data.customer.verification.status === 'not_submitted');
  check('profile has booking counts by status', JSON.stringify(d.bookings) === JSON.stringify({ total: 4, open: 2, pending: 1, confirmed: 1, completed: 1, cancelled: 1, rejected: 0 }), JSON.stringify(d.bookings));
  const text = JSON.stringify(r.body);
  check('profile never exposes date of birth, legal name, document data or the password hash', !/1987|Secret Legal Name|documentNumber|document_number|passwordHash|password_hash|\$2[aby]\$/.test(text));
  check('active customer: no suspension, allowed action is suspend', d.suspension === null && d.allowedActions.join() === 'suspend' && Array.isArray(d.history) && d.history.length === 0);
  const legacyDetail = (await api('GET', `/customers/${erin.id}`, { token: adminTok })).body.data.customer;
  check('customer suspended before this feature: suspension shown with no reason', legacyDetail.status === 'suspended' && legacyDetail.suspension && legacyDetail.suspension.reason === null && legacyDetail.allowedActions.join() === 'activate,reactivate');
  for (const [label, id] of [['a partner', partnerUser.id], ['an admin', admin1.id], ['an unknown id', 99999999]]) {
    const x = await api('GET', `/customers/${id}`, { token: adminTok });
    check(`GET details of ${label} -> 404`, x.status === 404 && x.body.success === false);
  }

  // ------------------------------------------------------------------------------------------------ bookings
  section('Customer booking history (reuses the booking module\'s admin list)');
  r = await api('GET', `/customers/${alice.id}/reservations`, { token: adminTok });
  const rs = r.body.data.reservations;
  check('returns only this customer\'s bookings with the usual booking fields', r.status === 200 && rs.length === 4 && rs.every((x) => x.customerId === alice.id && x.bookingReference && x.carMake === 'Toyota' && x.status && x.totalPrice !== undefined));
  check('newest first', rs.every((x, i) => i === 0 || new Date(rs[i - 1].createdAt) >= new Date(x.createdAt)));
  check('has meta', r.body.meta.total === 4 && r.body.meta.page === 1);
  r = await api('GET', `/customers/${alice.id}/reservations?status=confirmed`, { token: adminTok });
  check('status filter', r.body.data.reservations.length === 1 && r.body.data.reservations[0].status === 'confirmed');
  r = await api('GET', `/customers/${alice.id}/reservations?limit=3&page=2`, { token: adminTok });
  check('paging', r.body.data.reservations.length === 1 && r.body.meta.totalPages === 2);
  r = await api('GET', `/customers/${alice.id}/reservations?customerId=${bob.id}`, { token: adminTok });
  check('?customerId= in the query cannot show another customer\'s bookings', r.body.data.reservations.length === 4 && r.body.data.reservations.every((x) => x.customerId === alice.id));
  check('customer without bookings -> empty list, not an error', (await api('GET', `/customers/${dan.id}/reservations`, { token: adminTok })).body.data.reservations.length === 0);
  check('booking history of a partner id -> 404', (await api('GET', `/customers/${partnerUser.id}/reservations`, { token: adminTok })).status === 404);
  check('booking history of an unknown id -> 404', (await api('GET', '/customers/99999999/reservations', { token: adminTok })).status === 404);

  // ------------------------------------------------------------------------------------------------ actions
  section('Suspend, activate, reactivate');
  const hBefore = await countHistory(dan.id);
  const updatedBefore = (await query('SELECT updated_at FROM users WHERE id = $1', [dan.id])).rows[0].updatedAt;
  r = await api('PATCH', `/customers/${dan.id}/suspend`, { token: adminTok, body: { reason: '  Repeated no-shows  ', changedBy: admin2.id, customerId: alice.id, status: 'active' } });
  let c = r.body.data && r.body.data.customer;
  check('suspend -> 200, status suspended, reason trimmed, acting admin recorded', r.status === 200 && c.status === 'suspended' && c.suspension.reason === 'Repeated no-shows' && c.suspension.suspendedBy.id === admin1.id && c.suspension.suspendedBy.name === 'AC Admin One' && c.suspension.suspendedAt, JSON.stringify(r.body));
  check('users.status is stored as suspended', (await statusOf(dan.id)) === 'suspended');
  const row1 = (await query('SELECT * FROM customer_status_history WHERE customer_id = $1', [dan.id])).rows;
  check('history row has admin id, action, customer id, reason and timestamp', row1.length === hBefore + 1 && row1[0].changedBy === admin1.id && row1[0].action === 'suspended' && row1[0].customerId === dan.id && row1[0].reason === 'Repeated no-shows' && row1[0].fromStatus === 'active' && row1[0].toStatus === 'suspended' && row1[0].createdAt);
  check('the admin id comes from the session, not the body (body asked for admin2 / another customer)', row1[0].changedBy === admin1.id && (await statusOf(alice.id)) === 'active');
  check('updated_at moves forward', c.updatedAt && new Date(c.updatedAt) > new Date(updatedBefore));
  check('detail now offers activate / reactivate', c.allowedActions.join() === 'activate,reactivate');

  r = await api('PATCH', `/customers/${dan.id}/suspend`, { token: adminTok, body: { reason: 'Again' } });
  check('suspending an already suspended customer -> 409, no new history', r.status === 409 && (await countHistory(dan.id)) === hBefore + 1);

  const act = await api('PATCH', `/customers/${dan.id}/activate`, { token: admin2Tok, body: {} });
  c = act.body.data && act.body.data.customer;
  check('activate (no reason needed) -> 200, status active, suspension cleared', act.status === 200 && c.status === 'active' && c.suspension === null && c.lastReactivatedAt);
  check('history lists both changes, newest first, with admin names', c.history.length === 2 && c.history[0].action === 'activated' && c.history[0].admin.id === admin2.id && c.history[0].reason === null && c.history[1].action === 'suspended' && c.history[1].admin.name === 'AC Admin One');
  check('activating an already active customer -> 409', (await api('PATCH', `/customers/${dan.id}/activate`, { token: adminTok, body: {} })).status === 409);
  check('reactivating an active customer -> 409', (await api('PATCH', `/customers/${dan.id}/reactivate`, { token: adminTok, body: {} })).status === 409);

  await api('PATCH', `/customers/${dan.id}/suspend`, { token: admin2Tok, body: { reason: 'Chargeback under review' } });
  r = await api('PATCH', `/customers/${dan.id}/reactivate`, { token: adminTok, body: { reason: 'Issue resolved' } });
  c = r.body.data && r.body.data.customer;
  check('reactivate with a reason -> 200 and recorded as "reactivated"', r.status === 200 && c.status === 'active' && c.history[0].action === 'reactivated' && c.history[0].reason === 'Issue resolved' && c.history[0].admin.id === admin1.id && c.history.length === 4);

  r = await api('PATCH', `/customers/${erin.id}/reactivate`, { token: adminTok, body: {} });
  check('a customer suspended before this feature can be reactivated and gets a history row', r.status === 200 && r.body.data.customer.status === 'active' && (await countHistory(erin.id)) === 1);

  for (const [label, id] of [['a partner', partnerUser.id], ['an admin', admin2.id], ['an unknown id', 99999999]]) {
    for (const [verb, body] of [['suspend', { reason: 'Should not work' }], ['activate', {}], ['reactivate', {}]]) {
      const x = await api('PATCH', `/customers/${id}/${verb}`, { token: adminTok, body });
      check(`${verb} ${label} -> 404`, x.status === 404, `got ${x.status}`);
    }
  }
  check('partner and admin accounts were not changed and have no history', (await statusOf(partnerUser.id)) === 'active' && (await statusOf(admin2.id)) === 'active' && (await countHistory(partnerUser.id)) === 0 && (await countHistory(admin2.id)) === 0);

  // ---------------------------------------------------------------------------------------- effects
  section('Effect of a suspension, and existing functionality is preserved');
  await api('PATCH', `/customers/${alice.id}/suspend`, { token: adminTok, body: { reason: 'Policy violation' } });
  const login = await attempt(() => authService.login({ email: alice.email, password: PASSWORD }, 'customer'));
  check('a suspended customer cannot log in (403)', !login.ok && login.status === 403 && /suspended/i.test(login.message));
  const wrongPw = await attempt(() => authService.login({ email: alice.email, password: 'wrong-password1' }, 'customer'));
  check('login errors are unchanged for a wrong password (401)', !wrongPw.ok && wrongPw.status === 401);
  const aliceReq = { headers: { authorization: `Bearer ${aliceTok}` }, cookies: {} };
  const blocked = await new Promise((resolve) => authenticate(aliceReq, {}, (err) => resolve(err)));
  check('her already-issued token stops working at once (403)', blocked && blocked.statusCode === 403);
  const detail = (await api('GET', `/customers/${alice.id}`, { token: adminTok })).body.data.customer;
  check('her bookings are untouched by the suspension (still 2 open)', detail.bookings.open === 2 && detail.bookings.total === 4);
  const ownList = await reservationService.listForCustomer(alice.id, {});
  check('the booking module still reads her bookings', ownList.length === 4);

  await api('PATCH', `/customers/${alice.id}/reactivate`, { token: adminTok, body: { reason: 'Appeal accepted' } });
  const login2 = await attempt(() => authService.login({ email: alice.email, password: PASSWORD }, 'customer'));
  check('after reactivation she can log in again', login2.ok && login2.value.user.id === alice.id && !!login2.value.token);
  const aliceReq2 = { headers: { authorization: `Bearer ${login2.value.token}` }, cookies: {} };
  const reqUser = await new Promise((resolve) => authenticate(aliceReq2, {}, (err) => resolve(err || aliceReq2.user)));
  check('and her token authenticates', reqUser && reqUser.id === alice.id);
  check('customer profile read still works', (await customerService.getProfile(alice.id)).email === alice.email);
  check('verification status is unchanged by suspension and reactivation', (await verificationService.getStatus(alice.id)) === 'approved');
  const gate = await new Promise((resolve) => requireVerifiedCustomer({ user: { id: alice.id, role: 'customer' } }, {}, (err) => resolve(err || 'passed')));
  check('the "verified customer required" booking gate still passes for an approved customer', gate === 'passed');
  const gate2 = await new Promise((resolve) => requireVerifiedCustomer({ user: { id: bob.id, role: 'customer' } }, {}, (err) => resolve(err || 'passed')));
  check('and still blocks a customer whose verification is pending (403)', gate2 !== 'passed' && gate2.statusCode === 403);
  const adminRes = await reservationService.listForAdmin({ customerId: alice.id });
  check('the admin reservations list still works', adminRes.reservations.length === 4);
  check('admin partner list still works', (await adminService.listPartners({})).partners.some((p) => p.id === partner.id));
  const vlist = await verificationService.listForAdmin({ search: 'AC ' });
  check('admin verification list still works', Array.isArray(vlist.verifications));

  // ---------------------------------------------------------------------------------------- concurrency
  section('Two admins acting at the same moment');
  const e2 = await makeUser('race', { name: 'Race Customer' });
  const results = await Promise.all([
    api('PATCH', `/customers/${e2.id}/suspend`, { token: adminTok, body: { reason: 'First admin' } }),
    api('PATCH', `/customers/${e2.id}/suspend`, { token: admin2Tok, body: { reason: 'Second admin' } }),
  ]);
  const codes = results.map((x) => x.status).sort();
  check('exactly one succeeds (200) and the other gets 409', codes[0] === 200 && codes[1] === 409, codes.join());
  check('exactly one history row was written', (await countHistory(e2.id)) === 1);

  // ---------------------------------------------------------------------------------------- database rules
  section('Database rules on customer_status_history');
  const raw = (action, from, to, reason) =>
    attempt(() => query('INSERT INTO customer_status_history (customer_id, action, from_status, to_status, reason, changed_by) VALUES ($1, $2, $3, $4, $5, $6)', [pct.id, action, from, to, reason, admin1.id]));
  const rejected = (res) => !res.ok && res.code === '23514';
  check('database refuses a suspension without a reason', rejected(await raw('suspended', 'active', 'suspended', null)));
  check('database refuses a suspension with a blank reason', rejected(await raw('suspended', 'active', 'suspended', '   ')));
  check('database refuses an action that disagrees with the statuses', rejected(await raw('suspended', 'suspended', 'active', 'x y z')) && rejected(await raw('activated', 'active', 'suspended', null)));
  check('database refuses an unknown action', rejected(await raw('banned', 'active', 'suspended', 'reason')));
  check('database refuses a reason over 500 characters', rejected(await raw('suspended', 'active', 'suspended', 'x'.repeat(501))));
  check('database accepts a valid row', (await raw('suspended', 'active', 'suspended', 'valid')).ok);
  await query('DELETE FROM customer_status_history WHERE customer_id = $1', [pct.id]);
  const gonePartner = await makeUser('cascade');
  await query(`INSERT INTO customer_status_history (customer_id, action, from_status, to_status, reason, changed_by) VALUES ($1, 'suspended', 'active', 'suspended', 'r1', $2)`, [gonePartner.id, admin1.id]);
  await query('DELETE FROM users WHERE id = $1', [gonePartner.id]);
  check('deleting a customer deletes their history', (await countHistory(gonePartner.id)) === 0);
  const adm3 = await makeUser('admin3', { role: 'admin' });
  const e3 = await makeUser('keep');
  await query(`INSERT INTO customer_status_history (customer_id, action, from_status, to_status, reason, changed_by) VALUES ($1, 'suspended', 'active', 'suspended', 'kept', $2)`, [e3.id, adm3.id]);
  await query('DELETE FROM users WHERE id = $1', [adm3.id]);
  const kept = (await query('SELECT changed_by FROM customer_status_history WHERE customer_id = $1', [e3.id])).rows[0];
  check('deleting an admin keeps the history row (changed_by becomes NULL)', kept && kept.changedBy === null);
}

run()
  .catch((err) => { failures.push(`unexpected error: ${err.stack || err.message}`); })
  .then(async () => { try { await cleanup(); } catch (e) { console.error('Cleanup failed:', e.message); failures.push('cleanup'); } })
  .finally(async () => {
    console.log(`\n${passed} checks passed, ${failures.length} failed.`);
    if (failures.length) { console.log('Failed:\n  - ' + failures.join('\n  - ')); process.exitCode = 1; }
    await pool.end();
  });
