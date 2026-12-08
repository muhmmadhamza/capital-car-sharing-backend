// Integration test for the admin bookings API against the REAL database.
//   npm run migrate  ->  npm run test:admin-bookings
//
// Drives the real route table, validators, auth middleware, controllers and services (not an HTTP socket).
// Creates its own data (emails ab-test-*@example.test) and removes everything it created.
// Refuses to run with NODE_ENV=production.
require('dotenv').config();
const config = require('../src/config/env');
if (config.isProduction) {
  console.error('Refusing to run the admin bookings tests with NODE_ENV=production.');
  process.exit(1);
}
const { query, pool } = require('../src/database/pool');
const availability = require('../src/services/availability.service');
const svc = require('../src/services/reservation.service');
const events = require('../src/services/bookingEvents');
const adminCtl = require('../src/controllers/admin.controller');
const adminRouter = require('../src/routes/admin.routes');
const { authenticate, authorize } = require('../src/middleware/auth');
const validate = require('../src/middleware/validate');
const reservationRules = require('../src/validators/adminReservation');
const rules = require('../src/validators');
const R = require('../src/utils/bookingRules');

let passed = 0;
const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  PASS  ${name}`); } else { failures.push(name); console.log(`  FAIL  ${name} ${detail}`); }
};
const section = (t) => console.log(`\n${t}`);
const today = availability.today();
const day = (n) => R.addDays(today, n);
const win = (carId, a, b) => ({ carId, pickupDate: day(a), pickupTime: '10:00', returnDate: day(b), returnTime: '10:00' });

async function attempt(fn) {
  try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, status: e.statusCode, message: e.message, raw: e }; }
}
async function run(handler, req) { // drives one express handler / middleware
  const out = { status: 200, body: undefined, error: undefined };
  const res = { status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; } };
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const r = handler(req, res, (err) => { out.error = err; finish(); });
    Promise.resolve(r).then(finish, finish);
    setTimeout(finish, 100);
  });
  return out;
}
// What the real route does for one request: every validator of the route, then the controller.
const callRoute = async (method, path, req) => {
  const layer = adminRouter.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  if (!layer) return { error: new Error(`no route ${method} ${path}`) };
  const fullReq = { params: {}, query: {}, body: {}, ...req };
  for (const l of layer.route.stack) {
    const out = await run(l.handle, fullReq);
    if (out.error || out.body !== undefined) return out;
  }
  return { error: new Error('route produced no response') };
};

async function cleanup() {
  const { rows } = await query(`SELECT id FROM users WHERE email LIKE 'ab-test-%@example.test'`);
  const ids = rows.map((u) => u.id);
  if (!ids.length) return;
  await query('DELETE FROM reservations WHERE customer_id = ANY($1::int[]) OR partner_id IN (SELECT id FROM partners WHERE user_id = ANY($1::int[]))', [ids]);
  await query('DELETE FROM cars WHERE partner_id IN (SELECT id FROM partners WHERE user_id = ANY($1::int[]))', [ids]);
  await query('DELETE FROM users WHERE id = ANY($1::int[])', [ids]);
}
const makeUser = async (slug, name, role = 'customer') =>
  (await query(`INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, 'x', $3) RETURNING id, name, email, role, status`, [name, `ab-test-${slug}@example.test`, role])).rows[0];
async function makeCustomer(slug, name) {
  const u = await makeUser(slug, name);
  await query(`INSERT INTO customer_verifications (customer_id, status, full_legal_name, date_of_birth, country, phone, document_type, reviewed_at)
               VALUES ($1, 'approved', 'Test Person', '1990-01-01', 'PK', '+920000000', 'passport', NOW())`, [u.id]);
  return u;
}
async function makePartner(slug, company) {
  const user = await makeUser(slug, `AB ${slug} owner`, 'partner');
  const p = (await query(`INSERT INTO partners (user_id, company_name, status) VALUES ($1, $2, 'active') RETURNING id`, [user.id, company])).rows[0];
  return { user, partnerId: p.id, actor: { id: user.id, role: 'partner', partnerId: p.id } };
}
const makeCar = async (partnerId, model, location = 'AB City') =>
  (await query(`INSERT INTO cars (partner_id, make, model, year, type, seats, doors, transmission, fuel_type, daily_price, location, status, approval_status)
                VALUES ($1, 'ABMake', $2, 2022, 'Sedan', 5, 4, 'Automatic', 'Petrol', 100, $3, 'active', 'approved') RETURNING id`, [partnerId, model, location])).rows[0];
async function rawBooking({ customer, partnerId, car, status, pickupDate, returnDate }) { // exact dates the API would refuse (the past)
  const r = await query(
    `INSERT INTO reservations (customer_id, partner_id, car_id, pickup_location, pickup_date, pickup_time, return_date, return_time, status, daily_price, rental_days, subtotal_amount, total_price)
     VALUES ($1, $2, $3, 'AB City', $4, '10:00', $5, '10:00', $6, 100, 1, 100, 100) RETURNING id`,
    [customer.id, partnerId, car.id, pickupDate, returnDate, status]);
  await query(`INSERT INTO reservation_status_history (reservation_id, from_status, to_status, changed_by, changed_by_role) VALUES ($1, NULL, $2, $3, 'customer')`, [r.rows[0].id, status, customer.id]);
  return r.rows[0].id;
}
const statusOf = async (id) => (await query('SELECT status FROM reservations WHERE id = $1', [id])).rows[0].status;
const historyRows = async (id) => (await query('SELECT * FROM reservation_status_history WHERE reservation_id = $1 ORDER BY id', [id])).rows;
const asAdmin = (admin, id, body = {}) => ({ user: admin, params: { id: String(id) }, body });

(async () => {
  await cleanup();
  const alice = await makeCustomer('alice', 'AB Alice Zed');
  const bob = await makeCustomer('bob', 'AB Bob Zed');
  const admin = await makeUser('admin', 'AB Admin', 'admin');
  const admin2 = await makeUser('admin2', 'AB Admin Two', 'admin');
  const P1 = await makePartner('p1', 'AB Alpha Rentals');
  const P2 = await makePartner('p2', 'AB Beta Rentals');
  const carA = await makeCar(P1.partnerId, 'Zephyr', 'AB Lahore');
  const carB = await makeCar(P1.partnerId, 'Quasar', 'AB Lahore');
  const carC = await makeCar(P2.partnerId, 'Nebula', 'AB Karachi');
  const carD = await makeCar(P2.partnerId, 'Comet', 'AB Karachi');

  const b1 = await svc.create(alice, win(carA.id, 20, 22));
  const b2 = await svc.create(alice, win(carB.id, 20, 22));
  const b3 = await svc.create(bob, win(carC.id, 20, 22));
  const b4 = await svc.create(bob, win(carD.id, 20, 22));

  // ------------------------------------------------------------------ 1. routes
  section('1. Routes are registered and sit behind the admin guard');
  const routeOf = (method, path) => adminRouter.stack.findIndex((l) => l.route && l.route.path === path && l.route.methods[method]);
  for (const [m, p] of [['get', '/reservations'], ['get', '/reservations/stats'], ['get', '/reservations/:id'], ['get', '/reservations/:id/history'],
    ['patch', '/reservations/:id/approve'], ['patch', '/reservations/:id/reject'], ['patch', '/reservations/:id/cancel'], ['patch', '/reservations/:id/status']]) {
    check(`${m.toUpperCase()} ${p} exists`, routeOf(m, p) >= 0);
  }
  check('/reservations/stats comes before /reservations/:id', routeOf('get', '/reservations/stats') < routeOf('get', '/reservations/:id'));
  check('the two auth layers (authenticate, authorize) come before every reservation route', adminRouter.stack.slice(0, 2).every((l) => !l.route) && routeOf('get', '/reservations') >= 2);

  // ------------------------------------------------------------------ 2. authorization
  section('2. Only an authenticated admin gets in');
  const noToken = await run(authenticate, { headers: {}, cookies: {} });
  check('no token -> 401', noToken.error?.statusCode === 401);
  const bad = await run(authenticate, { headers: { authorization: 'Bearer not-a-token' }, cookies: {} });
  check('bad token -> 401', bad.error?.statusCode === 401);
  const guard = async (user) => (await run(authorize('admin'), { user })).error?.statusCode ?? 200;
  check('customer -> 403', (await guard(alice)) === 403);
  check('partner -> 403', (await guard(P1.user)) === 403);
  check('anonymous -> 401', (await guard(undefined)) === 401);
  check('admin -> allowed', (await guard(admin)) === 200);

  // ------------------------------------------------------------------ 3. list, search, filter, paging
  section('3. List, search, filters and pagination');
  const ids = (res) => res.reservations.map((r) => r.id);
  const all = await svc.listForAdmin({ customerId: alice.id, limit: 100 });
  check('admin list shows bookings of any customer', ids(all).includes(b1.id) && ids(all).includes(b2.id));
  const row = (await svc.listForAdmin({ search: String(b1.id) })).reservations.find((r) => r.id === b1.id);
  check('list row has reference, customer, car, partner, dates, amount, status', row && row.bookingReference === b1.bookingReference && row.customerName === 'AB Alice Zed' && row.carModel === 'Zephyr'
    && row.partnerCompanyName === 'AB Alpha Rentals' && row.pickupDate === day(20) && row.returnDate === day(22) && row.totalPrice === 200 && row.status === 'pending');
  check('search by numeric booking id', ids(await svc.listForAdmin({ search: String(b1.id) })).includes(b1.id));
  check('search by #id', ids(await svc.listForAdmin({ search: `#${b1.id}` })).includes(b1.id));
  check('search by booking reference', ids(await svc.listForAdmin({ search: b3.bookingReference })).includes(b3.id));
  check('search by customer name', ids(await svc.listForAdmin({ search: 'Alice Zed' })).every((id) => [b1.id, b2.id].includes(id)) && ids(await svc.listForAdmin({ search: 'Alice Zed' })).includes(b1.id));
  check('search by customer email', ids(await svc.listForAdmin({ search: 'ab-test-bob@' })).includes(b3.id));
  check('search by car (make + model)', ids(await svc.listForAdmin({ search: 'ABMake Quasar' })).join() === String(b2.id));
  check('search by partner company', ids(await svc.listForAdmin({ search: 'Beta Rentals' })).sort().join() === [b3.id, b4.id].sort().join());
  check('search by pickup location', ids(await svc.listForAdmin({ search: 'AB Karachi' })).includes(b3.id));
  check('search with no match is an empty list, not an error', (await svc.listForAdmin({ search: 'zzz-no-such-thing' })).reservations.length === 0);
  check('search treats % and _ literally (no wildcard match)', (await svc.listForAdmin({ search: 'AB%Zed' })).reservations.length === 0 && (await svc.listForAdmin({ search: 'AB_Alice' })).reservations.length === 0);
  const pending = await svc.listForAdmin({ status: 'pending', customerId: bob.id, limit: 100 });
  check('status filter: pending', ids(pending).includes(b3.id) && pending.reservations.every((r) => r.status === 'pending'));
  check('status filter: confirmed is empty for a new customer', (await svc.listForAdmin({ status: 'confirmed', customerId: bob.id })).reservations.length === 0);
  const p1 = await svc.listForAdmin({ customerId: alice.id, limit: 1, page: 1 });
  const p2 = await svc.listForAdmin({ customerId: alice.id, limit: 1, page: 2 });
  check('pagination: meta page, limit, total, totalPages', p1.meta.page === 1 && p1.meta.limit === 1 && p1.meta.total === 2 && p1.meta.totalPages === 2);
  check('pagination: page 2 holds a different booking', p1.reservations.length === 1 && p2.reservations.length === 1 && p1.reservations[0].id !== p2.reservations[0].id);
  check('pagination: newest first', p1.reservations[0].id === b2.id);
  for (const q of [{ page: '0' }, { limit: '1000' }, { status: 'upcoming' }, { customerId: 'x' }, { status: ['a', 'b'] }]) {
    const e = await new Promise((resolve) => validate(reservationRules.list)({ query: q }, {}, resolve));
    check(`GET list rejects ${JSON.stringify(q)} with 422`, e?.statusCode === 422);
  }
  const viaRoute = await callRoute('get', '/reservations', { user: admin, query: { search: 'Quasar', limit: '10' } });
  check('route: GET /reservations -> {success, data.reservations, meta}', viaRoute.body?.success === true && Array.isArray(viaRoute.body.data.reservations) && viaRoute.body.meta?.limit === 10);
  const stats = await callRoute('get', '/reservations/stats', { user: admin });
  check('route: GET /reservations/stats -> counts', stats.body?.success === true && typeof stats.body.data.stats === 'object');

  // ------------------------------------------------------------------ 4. detail
  section('4. Booking details');
  const d = (await callRoute('get', '/reservations/:id', { user: admin, params: { id: String(b1.id) } })).body.data.reservation;
  check('detail: booking, dates, amounts', d.id === b1.id && d.pickupDate === day(20) && d.returnDate === day(22) && d.pickupTime === '10:00' && d.rentalDays === 2 && d.totalPrice === 200 && d.dailyPrice === 100);
  check('detail: customer information', d.customerName === 'AB Alice Zed' && d.customerEmail === 'ab-test-alice@example.test' && d.customerPhone !== undefined && d.customerVerificationStatus === 'approved');
  check('detail: partner information', d.partnerCompanyName === 'AB Alpha Rentals' && d.partnerEmail === 'ab-test-p1@example.test' && d.partnerStatus === 'active');
  check('detail: car information', d.carMake === 'ABMake' && d.carModel === 'Zephyr' && d.carLocation === 'AB Lahore' && d.carSeats === 5 && d.carTransmission === 'Automatic' && d.carFuelType === 'Petrol' && d.carApprovalStatus === 'approved');
  check('detail: payment block is display-only (not_connected, no records)', d.payment.status === 'not_connected' && d.payment.records.length === 0 && d.payment.amounts.total === 200 && d.payment.amounts.subtotal === 200 - d.payment.amounts.serviceFee - d.payment.amounts.tax);
  check('detail: commission fields are present for the admin', d.commissionPercent !== undefined && d.commissionAmount !== undefined);
  check('detail: history starts with the creation row', d.history.length === 1 && d.history[0].toStatus === 'pending' && d.history[0].changedByRole === 'customer' && d.history[0].changedBy === alice.id);
  check('detail: unknown booking -> 404', (await attempt(() => svc.getForAdmin(2147483000))).status === 404);
  check('route: a non-numeric id is refused with 422', (await callRoute('get', '/reservations/:id', { user: admin, params: { id: 'abc' } })).error?.statusCode === 422);

  // ------------------------------------------------------------------ 5. approve / reject / cancel
  section('5. Approve, reject and cancel');
  const ap = await callRoute('patch', '/reservations/:id/approve', asAdmin(admin, b1.id));
  check('approve -> confirmed, no reason needed', ap.body?.data.reservation.status === 'confirmed' && (await statusOf(b1.id)) === 'confirmed');
  let h = await historyRows(b1.id);
  check('approve history row: pending -> confirmed by this admin', h.length === 2 && h[1].fromStatus === 'pending' && h[1].toStatus === 'confirmed' && h[1].changedBy === admin.id && h[1].changedByRole === 'admin' && h[1].createdAt);
  check('approved booking still holds the dates', (await attempt(() => svc.create(bob, win(carA.id, 20, 22)))).status === 409);

  const noReason = await callRoute('patch', '/reservations/:id/reject', asAdmin(admin, b2.id, {}));
  check('reject without a reason -> 422 and nothing changes', noReason.error?.statusCode === 422 && (await statusOf(b2.id)) === 'pending' && (await historyRows(b2.id)).length === 1);
  const shortReason = await callRoute('patch', '/reservations/:id/reject', asAdmin(admin, b2.id, { reason: 'no' }));
  check('reject with a 2-character reason -> 422', shortReason.error?.statusCode === 422);
  const rj = await callRoute('patch', '/reservations/:id/reject', asAdmin(admin, b2.id, { reason: 'Car is in the workshop' }));
  check('reject with a reason -> rejected', rj.body?.data.reservation.status === 'rejected' && rj.body.data.reservation.statusReason === 'Car is in the workshop');
  h = await historyRows(b2.id);
  check('reject history row stores the reason and the admin', h.at(-1).toStatus === 'rejected' && h.at(-1).reason === 'Car is in the workshop' && h.at(-1).changedBy === admin.id);
  const rebook = await attempt(() => svc.create(bob, win(carB.id, 20, 22)));
  check('a rejected booking frees its dates immediately', rebook.ok && rebook.value.status === 'pending');

  const cn0 = await callRoute('patch', '/reservations/:id/cancel', asAdmin(admin, b3.id, { reason: '' }));
  check('cancel without a reason -> 422', cn0.error?.statusCode === 422 && (await statusOf(b3.id)) === 'pending');
  const cn = await callRoute('patch', '/reservations/:id/cancel', asAdmin(admin, b3.id, { reason: 'Customer asked by phone' }));
  check('cancel with a reason -> cancelled', cn.body?.data.reservation.status === 'cancelled');
  check('cancelled history row has reason and admin', (await historyRows(b3.id)).at(-1).reason === 'Customer asked by phone' && (await historyRows(b3.id)).at(-1).changedBy === admin.id);
  check('a cancelled booking frees its dates', (await attempt(() => svc.create(alice, win(carC.id, 20, 22)))).ok);
  const cnConfirmed = await callRoute('patch', '/reservations/:id/cancel', asAdmin(admin, b1.id, { reason: 'Double booked by mistake' }));
  check('admin can cancel a confirmed booking', cnConfirmed.body?.data.reservation.status === 'cancelled');

  const viaStatus = await callRoute('patch', '/reservations/:id/status', asAdmin(admin, b4.id, { status: 'confirmed' }));
  check('existing PATCH /status still works', viaStatus.body?.data.reservation.status === 'confirmed');
  const spoof = await callRoute('patch', '/reservations/:id/approve', asAdmin(admin, (await svc.create(alice, win(carD.id, 25, 26))).id, { status: 'completed', changedBy: 999999, adminId: 999999 }));
  check('approve ignores status / admin id sent in the body', spoof.body?.data.reservation.status === 'confirmed' && (await historyRows(spoof.body.data.reservation.id)).at(-1).changedBy === admin.id);

  // ------------------------------------------------------------------ 6. invalid transitions
  section('6. Invalid transitions are refused');
  const refused = async (id, to, reason, code) => { const r = await attempt(() => svc.changeStatus({ id: admin.id, role: 'admin' }, id, to, reason)); return !r.ok && r.status === code; };
  check('cancelled -> confirmed (409)', await refused(b3.id, 'confirmed', undefined, 409));
  check('rejected -> cancelled (409)', await refused(b2.id, 'cancelled', 'again', 409));
  check('cancelled -> cancelled (409)', await refused(b3.id, 'cancelled', 'again', 409));
  check('confirmed -> confirmed (409)', await refused(b4.id, 'confirmed', undefined, 409));
  check('confirmed -> rejected (409)', await refused(b4.id, 'rejected', 'late reason', 409));
  const pendingFuture = (await svc.create(bob, win(carA.id, 30, 31))).id;
  check('pending -> completed (409)', await refused(pendingFuture, 'completed', undefined, 409));
  check('anything -> pending is not accepted by the validator', ((await new Promise((r) => validate(rules.adminStatusChange)({ body: { status: 'pending' }, params: {}, query: {} }, {}, r)))?.statusCode) === 422);
  const past = await rawBooking({ customer: alice, partnerId: P1.partnerId, car: carB, status: 'pending', pickupDate: day(-5), returnDate: day(-4) });
  check('approving after the pickup time has passed (409)', await refused(past, 'confirmed', undefined, 409));
  const done = await rawBooking({ customer: alice, partnerId: P1.partnerId, car: carA, status: 'completed', pickupDate: day(-9), returnDate: day(-8) });
  check('completed bookings are final (409)', await refused(done, 'cancelled', 'late', 409));
  check('refused changes wrote no history and changed no status', (await statusOf(past)) === 'pending' && (await historyRows(past)).length === 1 && (await historyRows(done)).length === 1);
  check('unknown booking -> 404', (await callRoute('patch', '/reservations/:id/approve', asAdmin(admin, 2147483000))).error?.statusCode === 404);

  // ------------------------------------------------------------------ 7. history
  section('7. Status history');
  const hist = (await callRoute('get', '/reservations/:id/history', { user: admin, params: { id: String(b1.id) } })).body.data.history;
  check('history lists every change, oldest first', hist.map((x) => x.toStatus).join() === 'pending,confirmed,cancelled');
  check('history entries carry from, to, who (id, name, role), reason and time',
    hist[1].fromStatus === 'pending' && hist[1].changedBy === admin.id && hist[1].changedByName === 'AB Admin' && hist[1].changedByRole === 'admin' && hist[2].reason === 'Double booked by mistake' && !!hist[2].createdAt);
  check('history: unknown booking -> 404', (await callRoute('get', '/reservations/:id/history', { user: admin, params: { id: '2147483000' } })).error?.statusCode === 404);

  // ------------------------------------------------------------------ 8. concurrency, atomicity, events
  section('8. Concurrent changes, atomicity and events');
  const race = (await svc.create(bob, win(carC.id, 40, 41))).id;
  const results = await Promise.all([admin, admin2, admin].map((a, i) => attempt(() => svc.changeStatus({ id: a.id, role: 'admin' }, race, i === 1 ? 'rejected' : 'confirmed', 'race reason'))));
  check('three admins act at once: exactly one wins, the others get 409', results.filter((r) => r.ok).length === 1 && results.filter((r) => !r.ok && r.status === 409).length === 2);
  check('and the history has exactly one change row', (await historyRows(race)).length === 2);
  const seen = [];
  const listener = (e) => seen.push(e);
  events.on(events.EVENTS.STATUS_CHANGED, listener);
  const ev = (await svc.create(alice, win(carA.id, 50, 51))).id;
  await svc.changeStatus({ id: admin.id, role: 'admin' }, ev, 'rejected', 'Not available');
  await attempt(() => svc.changeStatus({ id: admin.id, role: 'admin' }, ev, 'confirmed'));
  events.off(events.EVENTS.STATUS_CHANGED, listener);
  check('one event after the committed change, none after the refused one', seen.length === 1 && seen[0].reservationId === ev && seen[0].from === 'pending' && seen[0].to === 'rejected' && seen[0].actor.id === admin.id && seen[0].reason === 'Not available');
  const atomic = await attempt(() => require('../src/database/pool').withTransaction(async (q) => {
    await q('UPDATE reservations SET status = $2 WHERE id = $1', [pendingFuture, 'cancelled']);
    await q(`INSERT INTO reservation_status_history (reservation_id, from_status, to_status, changed_by, changed_by_role) VALUES ($1, 'pending', 'not-a-status', $2, 'admin')`, [pendingFuture, admin.id]);
  }));
  check('a failure part-way through a transaction rolls the status back', !atomic.ok && (await statusOf(pendingFuture)) === 'pending' && (await historyRows(pendingFuture)).length === 1);

  // ------------------------------------------------------------------ 9. customers and partners are unaffected
  section('9. Customer and partner booking functionality');
  const mine = await svc.detailForCustomer(alice.id, (await svc.create(alice, win(carB.id, 60, 61))).id);
  check('customer detail has no admin-only fields', mine.payment === undefined && mine.partnerEmail === undefined && mine.commissionPercent === undefined && mine.customerVerificationStatus === undefined);
  const custCancel = await svc.cancelForCustomer(alice, mine.id, 'Plans changed');
  check('customer can still cancel their own booking', custCancel.status === 'cancelled');
  check('customer cannot touch another customer\'s booking (404)', (await attempt(() => svc.cancelForCustomer(bob, mine.id, 'x'))).status === 404);
  const forPartner = (await svc.create(bob, win(carA.id, 70, 71))).id;
  check('partner sees only their own bookings in their list', !(await svc.listForPartner(P2.partnerId, { limit: 100 })).reservations.some((r) => r.id === forPartner));
  check('partner of another company cannot change it (404)', (await attempt(() => svc.changeStatus(P2.actor, forPartner, 'confirmed'))).status === 404);
  check('the owning partner can still approve', (await svc.changeStatus(P1.actor, forPartner, 'confirmed')).status === 'confirmed');
  const pl = (await svc.listForPartner(P1.partnerId, { limit: 100 })).reservations.find((r) => r.id === forPartner);
  check('partner row has no partner-side commission or payment block', pl && pl.payment === undefined && pl.commissionPercent === undefined);
  check('partner list search is still reference / customer / car only', (await svc.listForPartner(P1.partnerId, { search: 'Beta Rentals' })).reservations.length === 0);
  check('every status the admin set is a valid vocabulary value', (await query(`SELECT COUNT(*) AS n FROM reservations WHERE status NOT IN ('pending','confirmed','completed','cancelled','rejected')`)).rows[0].n === 0);
})()
  .catch((err) => { failures.push(`UNEXPECTED ERROR: ${err.stack || err}`); console.error(err); })
  .finally(async () => {
    try { await cleanup(); } catch (e) { console.error('cleanup failed:', e.message); }
    await pool.end();
    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) { console.log('Failed:\n - ' + failures.join('\n - ')); process.exit(1); }
  });
