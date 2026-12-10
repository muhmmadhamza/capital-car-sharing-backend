// Payment integration test: the REAL app over HTTP and the REAL database. PayPal is SIMULATED at the network layer
// (nock) inside this test only, so it proves how this backend behaves, NOT that PayPal accepts the requests.
// For real PayPal sandbox calls use scripts/paypal-sandbox-check.js.
//   npm run migrate  ->  npm run test:payments      (creates pay-test-*@example.test data and removes it again)
require('dotenv').config();
Object.assign(process.env, {
  PAYPAL_ENVIRONMENT: 'sandbox', PAYPAL_CLIENT_ID: 'test-client', PAYPAL_CLIENT_SECRET: 'test-secret',
  PAYPAL_PARTNER_MERCHANT_ID: 'PARTNERTEST01', PAYPAL_BN_CODE: 'test-bn', PAYPAL_WEBHOOK_ID: 'WH-TEST',
  PAYPAL_CARDS_ENABLED: 'true', PAYMENT_REFUND_COMMISSION: 'true', PAYPAL_APPLE_PAY_ENABLED: 'false', PAYMENT_DEPOSIT_PERCENT: '30',
  PAYMENT_SERVICE_FEE_RECIPIENT: '', PAYMENT_TAX_RECIPIENT: '', PAYMENT_RATE_LIMIT_MAX: '100000', API_RATE_LIMIT_MAX: '100000',
});
const config = require('../src/config/env');
if (config.isProduction) {
  console.error('Refusing to run the payment tests with NODE_ENV=production.');
  process.exit(1);
}
const nock = require('nock');
const app = require('../src/app');
const { query, pool } = require('../src/database/pool');
const { signToken } = require('../src/utils/token');

// ------------------------------------------------------------------------------------- simulated PayPal
const SANDBOX = 'https://api-m.sandbox.paypal.com';
const fake = { refunds: new Map(), refundByRequestId: new Map(), refundCalls: [], refundMode: 'COMPLETED', orders: new Map(), byRequestId: new Map(), creates: [], captures: [], captureMode: 'COMPLETED', createMode: null, signature: 'SUCCESS', verifyBodies: [], seller: null, seq: 0 };
const money = (v) => ({ currency_code: v.currency_code, value: v.value });
const orderJson = (o) => ({
  id: o.id, status: o.status, intent: 'CAPTURE',
  ...(o.paymentSource ? { payment_source: o.paymentSource } : {}),
  purchase_units: [{
    reference_id: o.unit.reference_id, custom_id: o.unit.custom_id, amount: money(o.unit.amount), payee: o.unit.payee,
    ...(o.capture ? { payments: { captures: [o.capture] } } : {}),
  }],
  links: [{ href: `https://www.sandbox.paypal.com/checkoutnow?token=${o.id}`, rel: 'payer-action', method: 'GET' }],
});
const error = (issue) => ({ name: 'UNPROCESSABLE_ENTITY', message: 'simulated', debug_id: 'dbg1', details: [{ issue }] });
const addCapture = (o, status) => {
  o.capture = { id: `CAP${o.id}`, status, amount: money(o.unit.amount), custom_id: o.unit.custom_id, final_capture: true, create_time: new Date().toISOString() };
  o.status = 'COMPLETED';
};
function installPayPal() {
  const api = nock(SANDBOX).persist();
  api.post('/v1/oauth2/token').reply(200, { access_token: 't', token_type: 'Bearer', expires_in: 3600 });
  api.post('/v2/checkout/orders').reply(function reply(_uri, body) {
    fake.creates.push({ body, headers: this.req.headers });
    if (fake.createMode === 'timeout') return [503, { name: 'SERVICE_UNAVAILABLE' }];
    if (fake.createMode === 'reject') return [422, error('PAYEE_ACCOUNT_RESTRICTED')];
    const requestId = String(this.req.headers['paypal-request-id']);
    if (!fake.byRequestId.has(requestId)) {
      const o = { id: `ORDER${(fake.seq += 1)}${Date.now()}`, status: 'CREATED', unit: body.purchase_units[0] };
      fake.orders.set(o.id, o);
      fake.byRequestId.set(requestId, o);
    }
    return [201, orderJson(fake.byRequestId.get(requestId))];
  });
  api.get(/\/v2\/checkout\/orders\/[^/]+$/).reply((uri) => {
    const o = fake.orders.get(uri.split('?')[0].split('/').pop());
    return o ? [200, orderJson(o)] : [404, { name: 'RESOURCE_NOT_FOUND' }];
  });
  api.post(/\/v2\/checkout\/orders\/[^/]+\/capture$/).reply(function reply(uri) {
    const o = fake.orders.get(uri.split('/')[4]);
    fake.captures.push({ headers: this.req.headers });
    if (o.status !== 'APPROVED') return [422, error('ORDER_NOT_APPROVED')];
    if (fake.captureMode === 'INSTRUMENT_DECLINED') return [422, error('INSTRUMENT_DECLINED')];
    if (fake.captureMode === 'lost-response') { addCapture(o, 'COMPLETED'); return [500, { name: 'INTERNAL_SERVER_ERROR' }]; }
    addCapture(o, fake.captureMode);
    return [201, orderJson(o)];
  });
  api.post(/\/v2\/payments\/captures\/[^/]+\/refund$/).reply(function reply(uri, body) {
    fake.refundCalls.push({ body, headers: this.req.headers });
    const order = [...fake.orders.values()].find((o) => o.capture && o.capture.id === uri.split('/')[4]);
    if (!order) return [404, { name: 'RESOURCE_NOT_FOUND' }];
    if (fake.refundMode === 'timeout') return [503, { name: 'SERVICE_UNAVAILABLE' }];
    if (fake.refundMode === 'reject') return [422, error('CAPTURE_FULLY_REFUNDED')];
    const requestId = String(this.req.headers['paypal-request-id']);
    if (!fake.refundByRequestId.has(requestId)) {
      const rf = { id: `RF${(fake.seq += 1)}${Date.now()}`, status: fake.refundMode, amount: body.amount, invoice_id: body.invoice_id, custom_id: body.custom_id, order };
      fake.refunds.set(rf.id, rf);
      fake.refundByRequestId.set(requestId, rf);
      if (rf.status === 'COMPLETED') markRefunded(order, rf);
    }
    return [201, refundJson(fake.refundByRequestId.get(requestId))];
  });
  api.get(/\/v2\/payments\/refunds\/[^/]+$/).reply((uri) => {
    const rf = fake.refunds.get(uri.split('/').pop());
    return rf ? [200, refundJson(rf)] : [404, { name: 'RESOURCE_NOT_FOUND' }];
  });
  api.post('/v1/notifications/verify-webhook-signature').reply((_uri, body) => {
    fake.verifyBodies.push(body);
    return [200, { verification_status: fake.signature }];
  });
  api.get(/\/v1\/customer\/partners\/PARTNERTEST01\/merchant-integrations\/.+/).reply(() => (fake.seller ? [200, fake.seller] : [404, {}]));
  api.post('/v2/customer/partner-referrals').reply(201, { links: [{ rel: 'action_url', href: 'https://www.sandbox.paypal.com/onboard/x' }] });
}
const refundJson = ({ order, ...rf }) => ({ ...rf, create_time: new Date().toISOString(), update_time: new Date().toISOString() });
const markRefunded = (order, rf) => {
  order.refundedCents = (order.refundedCents || 0) + Math.round(Number(rf.amount.value) * 100);
  order.capture.status = order.refundedCents >= Math.round(Number(order.capture.amount.value) * 100) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
};
const approve = (orderId, paymentSource) => Object.assign(fake.orders.get(orderId), { status: 'APPROVED', paymentSource });

// ------------------------------------------------------------------------------------- helpers
let passed = 0;
const failures = [];
const check = (name, ok, detail) => {
  if (ok) { passed += 1; console.log(`  PASS  ${name}`); } else { failures.push(name); console.log(`  FAIL  ${name} ${detail ? JSON.stringify(detail) : ''}`); }
};
const section = (t) => console.log(`\n${t}`);
let base;
async function api(method, path, { user, body, headers = {}, raw } = {}) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { ...(user ? { Authorization: `Bearer ${signToken(user)}` } : {}), ...(body || raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: raw !== undefined ? raw : body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json, data: json && json.data };
}
let keys = 0;
const key = () => `test-key-${Date.now()}-${(keys += 1)}`.padEnd(20, '0');
const start = (user, reservationId, purpose, method = 'paypal', idem = key()) =>
  api('POST', `/customers/me/reservations/${reservationId}/payments`, { user, body: { purpose, method }, headers: { 'Idempotency-Key': idem } });
const act = (user, id, what) => api('POST', `/customers/me/payments/${id}/${what}`, { user });
const row = async (id) => (await query('SELECT * FROM payments WHERE id = $1', [id])).rows[0];

const sigHeaders = {
  'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': `${SANDBOX}/cert`, 'paypal-transmission-id': 'tx-1',
  'paypal-transmission-sig': 'sig', 'paypal-transmission-time': new Date().toISOString(),
};
const webhook = (event, headers = sigHeaders) => api('POST', '/webhooks/paypal', { raw: JSON.stringify(event), headers });
const captureEvent = (id, type, orderId) => ({ id, event_type: type, resource: { id: `CAP${orderId}`, supplementary_data: { related_ids: { order_id: orderId } } } });

async function cleanup() {
  await query(`DELETE FROM payment_webhook_events WHERE event_id LIKE 'EVT-TEST-%'`);
  const ids = (await query(`SELECT id FROM users WHERE email LIKE 'pay-test-%@example.test'`)).rows.map((u) => u.id);
  if (!ids.length) return;
  await query('DELETE FROM partner_earnings WHERE reservation_id IN (SELECT id FROM reservations WHERE customer_id = ANY($1::int[]))', [ids]);
  await query('DELETE FROM refunds WHERE customer_id = ANY($1::int[])', [ids]);
  await query('DELETE FROM payments WHERE customer_id = ANY($1::int[])', [ids]);
  await query('DELETE FROM reservations WHERE customer_id = ANY($1::int[])', [ids]);
  await query('DELETE FROM cars WHERE partner_id IN (SELECT id FROM partners WHERE user_id = ANY($1::int[]))', [ids]);
  await query('DELETE FROM users WHERE id = ANY($1::int[])', [ids]);
}
const makeUser = async (slug, role) =>
  (await query(`INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, 'x', $3) RETURNING id, name, email, role`, [`Pay ${slug}`, `pay-test-${slug}@example.test`, role])).rows[0];

async function main() {
  await cleanup();
  installPayPal();
  nock.disableNetConnect();
  nock.enableNetConnect('127.0.0.1');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  const customer = await makeUser('c1', 'customer');
  const other = await makeUser('c2', 'customer');
  const admin = await makeUser('admin', 'admin');
  const partnerUser = await makeUser('p1', 'partner');
  const partner = (await query(`INSERT INTO partners (user_id, company_name, status) VALUES ($1, 'Pay Co', 'active') RETURNING id`, [partnerUser.id])).rows[0];
  const car = (await query(`INSERT INTO cars (partner_id, make, model, year, type, seats, doors, transmission, fuel_type, daily_price, location, status, approval_status)
    VALUES ($1, 'Test', 'Pay', 2022, 'Sedan', 5, 4, 'Automatic', 'Petrol', 100, 'Pay City', 'active', 'approved') RETURNING id`, [partner.id])).rows[0];
  let day = 400;
  const booking = async ({ status = 'confirmed', total = 200, commission = 30, owner = customer, currency = 'USD', fee = 0 } = {}) => {
    day += 3;
    return (await query(
      `INSERT INTO reservations (customer_id, partner_id, car_id, pickup_location, pickup_date, pickup_time, return_date, return_time, status,
         daily_price, rental_days, subtotal_amount, service_fee_amount, total_price, commission_percent, commission_amount, currency)
       VALUES ($1, $2, $3, 'Pay City', CURRENT_DATE + $4::int, '10:00', CURRENT_DATE + $4::int + 1, '10:00', $5, 100, 1, $6::numeric, $7::numeric, $6::numeric + $7::numeric, 15, $8, $9) RETURNING id`,
      [owner.id, partner.id, car.id, day, status, total, fee, commission, currency]
    )).rows[0].id;
  };

  section('Seller account');
  let r1 = await booking();
  let res = await start(customer, r1, 'full');
  check('no payment before the partner is verified with PayPal', res.status === 409, res.body);
  res = await api('POST', `/admin/partners/${partner.id}/paypal/onboarding-link`, { user: admin });
  check('admin gets an onboarding link', res.status === 200 && res.data.url.includes('onboard'), res.body);
  const seller = (over) => ({
    merchant_id: 'SELLERTEST001', tracking_id: `ccs-sandbox-partner-${partner.id}`, payments_receivable: true, primary_email_confirmed: true,
    oauth_integrations: [{ oauth_third_party: [{ partner_client_id: 'test-client', scopes: ['payment'] }] }],
    capabilities: [{ name: 'CUSTOM_CARD_PROCESSING', status: 'ACTIVE' }], ...over,
  });
  const verifySeller = () => api('POST', `/admin/partners/${partner.id}/paypal/verify`, { user: admin, body: { merchantId: 'SELLERTEST001' } });
  fake.seller = seller({ tracking_id: 'ccs-sandbox-partner-999999' });
  check('an account from another onboarding link is refused', (await verifySeller()).status === 422);
  fake.seller = seller({ primary_email_confirmed: false });
  check('unconfirmed email -> not ready', (await verifySeller()).data.account.ready === false);
  fake.seller = seller();
  res = await verifySeller();
  check('verified seller is ready; cards on, Apple Pay off', res.data.account.ready && res.data.account.cardEnabled && !res.data.account.applePayEnabled, res.body);
  check('customers cannot reach seller endpoints', (await api('GET', `/admin/partners/${partner.id}/paypal`, { user: customer })).status === 403);

  section('Authorization and input');
  res = await api('GET', `/customers/me/reservations/${r1}/payment-options`, { user: customer });
  check('options are computed on the server', res.data.outstanding === 200 && res.data.options.map((o) => `${o.purpose}:${o.amount}`).join() === 'deposit:60,full:200', res.data);
  check('Apple Pay is not offered unless enabled and approved', res.data.methods.join() === 'paypal,card', res.data.methods);
  check('the client secret is never returned', !JSON.stringify(res.body).includes('test-secret'));
  check('Apple Pay request is refused', (await start(customer, r1, 'full', 'apple_pay')).status === 422);
  check('no login -> 401', (await start(null, r1, 'full')).status === 401);
  check('partner role -> 403', (await start(partnerUser, r1, 'full')).status === 403);
  check("another customer's booking -> 404", (await start(other, r1, 'full')).status === 404);
  const post = (body, headers) => api('POST', `/customers/me/reservations/${r1}/payments`, { user: customer, body, headers });
  check('a client-supplied amount is refused', (await post({ purpose: 'full', method: 'paypal', amount: 1 }, { 'Idempotency-Key': key() })).status === 422);
  check('card details are refused', (await post({ purpose: 'full', method: 'card', cardNumber: '4111111111111111', cvv: '123' }, { 'Idempotency-Key': key() })).status === 422);
  check('Idempotency-Key is required', (await post({ purpose: 'full', method: 'paypal' }, {})).status === 422);
  check('unconfirmed booking cannot be paid', (await start(customer, await booking({ status: 'pending' }), 'full')).status === 409);
  check('non-USD booking cannot be paid', (await start(customer, await booking({ currency: 'PKR' }), 'full')).status === 422);
  check('service fee with no configured recipient is not charged', (await start(customer, await booking({ fee: 10 }), 'full')).status === 409);

  section('Deposit, then balance (success)');
  const k1 = key();
  const before = fake.creates.length;
  res = await start(customer, r1, 'deposit', 'paypal', k1);
  const dep = res.data.payment;
  check('deposit created as pending', res.status === 201 && dep.status === 'pending' && dep.amount === 60 && !!res.data.orderId && !!res.data.approvalUrl, res.body);
  const sent = fake.creates[before];
  const unit = sent.body.purchase_units[0];
  check('order carries amount, seller and proportional platform fee',
    unit.amount.value === '60.00' && unit.payee.merchant_id === 'SELLERTEST001' && unit.payment_instruction.platform_fees[0].amount.value === '9.00', unit);
  check('PayPal-Request-Id, BN code and auth assertion are sent',
    String(sent.headers['paypal-request-id']) === `ccs-create-${dep.reference}` && String(sent.headers['paypal-partner-attribution-id']) === 'test-bn' && !!sent.headers['paypal-auth-assertion']);
  res = await start(customer, r1, 'deposit', 'paypal', k1);
  check('same Idempotency-Key replays the same payment', res.status === 200 && res.data.replayed && res.data.payment.id === dep.id && fake.creates.length === before + 1, res.body);
  check('same key for something else -> 409', (await start(customer, r1, 'full', 'paypal', k1)).status === 409);
  check('second open attempt -> 409', (await start(customer, r1, 'full')).status === 409);
  check('capture before approval -> 409, still pending', (await act(customer, dep.id, 'capture')).status === 409 && (await row(dep.id)).status === 'pending');
  check("another customer cannot capture it", (await act(other, dep.id, 'capture')).status === 404);
  check("another customer cannot read it", (await api('GET', `/customers/me/payments/${dep.id}`, { user: other })).status === 404);
  res = await act(customer, dep.id, 'verify');
  check('verify does not mark an unpaid order successful', res.data.payment.status === 'pending', res.data);
  approve((await row(dep.id)).gatewayOrderId);
  const capturesBefore = fake.captures.length;
  const both = await Promise.all([act(customer, dep.id, 'capture'), act(customer, dep.id, 'capture')]);
  res = await act(customer, dep.id, 'capture');
  check('capture succeeds; booking is partially paid', res.data.payment.status === 'successful' && !!res.data.payment.paidAt && res.data.booking.paymentStatus === 'partially_paid' && res.data.booking.outstanding === 140, res.data);
  check('concurrent and repeated captures record the money once', res.data.booking.paid === 60 && both.every((b) => b.status < 500), both.map((b) => b.body));
  check('every capture call used the same PayPal-Request-Id',
    fake.captures.slice(capturesBefore).every((c) => String(c.headers['paypal-request-id']) === `ccs-capture-${dep.reference}`));
  check('paid payment cannot be cancelled', (await act(customer, dep.id, 'cancel')).status === 409);
  res = await start(customer, r1, 'balance', 'card');
  const bal = res.data.payment;
  const balUnit = fake.creates[fake.creates.length - 1].body;
  check('balance is the remainder; fees total the commission', bal.amount === 140 && balUnit.purchase_units[0].payment_instruction.platform_fees[0].amount.value === '21.00', balUnit);
  check('card order asks for 3-D Secure when required', balUnit.payment_source.card.attributes.verification.method === 'SCA_WHEN_REQUIRED');
  approve(res.data.orderId);
  res = await act(customer, bal.id, 'capture');
  check('booking is fully paid', res.data.booking.paymentStatus === 'paid' && res.data.booking.outstanding === 0, res.data);
  check('nothing more can be charged', (await start(customer, r1, 'balance')).status === 409 && (await start(customer, r1, 'full')).status === 409);

  section('Failures, cancellation and unknown outcomes');
  const attempt = async (purpose = 'full', method = 'paypal') => {
    const id = await booking();
    const out = await start(customer, id, purpose, method);
    return { reservationId: id, ...out.data };
  };
  let a = await attempt();
  approve(a.orderId);
  fake.captureMode = 'INSTRUMENT_DECLINED';
  res = await act(customer, a.payment.id, 'capture');
  check('declined instrument -> failed, nothing paid', res.data.payment.status === 'failed' && res.data.payment.failureCode === 'INSTRUMENT_DECLINED' && res.data.booking.paid === 0, res.data);
  check('a new attempt is allowed after a failure', (await start(customer, a.reservationId, 'full')).status === 201);
  a = await attempt();
  approve(a.orderId);
  fake.captureMode = 'DECLINED';
  check('DECLINED capture -> failed', (await act(customer, a.payment.id, 'capture')).data.payment.status === 'failed');
  a = await attempt();
  approve(a.orderId);
  fake.captureMode = 'PENDING';
  res = await act(customer, a.payment.id, 'capture');
  check('PENDING capture stays pending and unpaid', res.data.payment.status === 'pending' && res.data.booking.paid === 0, res.data);
  check('a processing payment cannot be cancelled', (await act(customer, a.payment.id, 'cancel')).status === 409);
  fake.captureMode = 'lost-response';
  a = await attempt();
  approve(a.orderId);
  res = await act(customer, a.payment.id, 'capture');
  check('lost capture response is recovered by asking PayPal', res.data.payment.status === 'successful', res.body);
  fake.captureMode = 'COMPLETED';
  a = await attempt('full', 'card');
  approve(a.orderId, { card: { authentication_result: { liability_shift: 'NO', three_d_secure: { enrollment_status: 'Y', authentication_status: 'N' } } } });
  const n = fake.captures.length;
  res = await act(customer, a.payment.id, 'capture');
  check('failed 3-D Secure is never captured', res.data.payment.status === 'failed' && fake.captures.length === n, res.data);
  a = await attempt();
  res = await act(customer, a.payment.id, 'cancel');
  check('customer can cancel an open attempt', res.data.payment.status === 'cancelled', res.body);
  check('a cancelled attempt cannot be captured', (await act(customer, a.payment.id, 'capture')).status === 409);
  a = await attempt();
  approve(a.orderId);
  await query(`UPDATE reservations SET status = 'cancelled' WHERE id = $1`, [a.reservationId]);
  const n2 = fake.captures.length;
  check('a cancelled booking is not charged', (await act(customer, a.payment.id, 'capture')).status === 409 && fake.captures.length === n2);
  a = await attempt();
  approve(a.orderId);
  fake.orders.get(a.orderId).unit.amount.value = '1.00';
  res = await act(customer, a.payment.id, 'capture');
  check('amount mismatch is never marked successful', res.data.payment.status === 'pending' && (await row(a.payment.id)).needsReview === true, res.data);
  let rid = await booking();
  const k2 = key();
  fake.createMode = 'timeout';
  check('PayPal outage on create -> 502, attempt stays open', (await start(customer, rid, 'full', 'paypal', k2)).status === 502);
  fake.createMode = null;
  res = await start(customer, rid, 'full', 'paypal', k2);
  check('retrying with the same key completes it', res.status === 200 && !!res.data.orderId, res.body);
  rid = await booking();
  fake.createMode = 'reject';
  res = await start(customer, rid, 'full');
  fake.createMode = null;
  const rejected = (await query('SELECT * FROM payments WHERE reservation_id = $1', [rid])).rows[0];
  check('PayPal rejection on create -> failed', res.status === 502 && rejected.status === 'failed' && rejected.failureCode === 'PAYEE_ACCOUNT_RESTRICTED', res.body);
  rid = await booking();
  const race = await Promise.all([start(customer, rid, 'full'), start(customer, rid, 'deposit'), start(customer, rid, 'full')]);
  check('concurrent initiations create exactly one payment',
    race.filter((x) => x.status === 201).length === 1 && race.filter((x) => x.status === 409).length === 2, race.map((x) => x.status));

  section('Webhooks');
  a = await attempt();
  approve(a.orderId);
  addCapture(fake.orders.get(a.orderId), 'COMPLETED');
  const evt = captureEvent('EVT-TEST-1', 'PAYMENT.CAPTURE.COMPLETED', a.orderId);
  fake.signature = 'FAILURE';
  check('bad signature -> 400, nothing changes', (await webhook(evt)).status === 400 && (await row(a.payment.id)).status === 'pending');
  fake.signature = 'SUCCESS';
  const calls = fake.verifyBodies.length;
  check('missing signature headers -> 400 without calling PayPal', (await webhook(evt, {})).status === 400 && fake.verifyBodies.length === calls);
  res = await webhook(evt);
  check('verified webhook marks the payment successful', res.status === 200 && (await row(a.payment.id)).status === 'successful', res.body);
  const vb = fake.verifyBodies[fake.verifyBodies.length - 1];
  check('verification sends our webhook id and the event as received', vb.webhook_id === 'WH-TEST' && JSON.stringify(vb.webhook_event) === JSON.stringify(evt));
  res = await webhook(evt);
  const stored = (await query(`SELECT COUNT(*) AS n FROM payment_webhook_events WHERE event_id = 'EVT-TEST-1'`)).rows[0].n;
  check('repeated delivery is ignored', res.data.duplicate === true && stored === 1, res.body);
  a = await attempt();
  const forged = await webhook(captureEvent('EVT-TEST-2', 'PAYMENT.CAPTURE.COMPLETED', a.orderId));
  check('an event PayPal\'s order does not back up marks nothing paid', forged.status === 200 && (await row(a.payment.id)).status === 'pending');
  approve(a.orderId);
  addCapture(fake.orders.get(a.orderId), 'COMPLETED');
  const e3 = captureEvent('EVT-TEST-3', 'PAYMENT.CAPTURE.COMPLETED', a.orderId);
  const par = await Promise.all([webhook(e3), webhook(e3), webhook(e3)]);
  check('simultaneous deliveries are processed once', par.every((x) => x.status === 200) && par.filter((x) => !x.data.duplicate).length === 1, par.map((x) => x.body));
  const ghost = await webhook({ id: 'EVT-TEST-4', event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: 'REF-UNKNOWN-AT-PAYPAL', links: [{ rel: 'up', href: `${SANDBOX}/v2/payments/captures/CAP${a.orderId}` }] } });
  check('a refund event PayPal cannot confirm is answered 502 (PayPal retries) and records nothing', ghost.status === 502 && (await row(a.payment.id)).refundedAmount === 0 && (await query(`SELECT COUNT(*) AS n FROM payment_webhook_events WHERE event_id = 'EVT-TEST-4'`)).rows[0].n === 0, ghost.body);
  a = await attempt();
  await act(customer, a.payment.id, 'cancel');
  addCapture(fake.orders.get(a.orderId), 'COMPLETED');
  await webhook(captureEvent('EVT-TEST-5', 'PAYMENT.CAPTURE.COMPLETED', a.orderId));
  const late = await row(a.payment.id);
  check('money arriving for a cancelled attempt is recorded and flagged', late.status === 'successful' && late.needsReview, late);
  check('unrelated events are accepted and ignored', (await webhook({ id: 'EVT-TEST-6', event_type: 'BILLING.PLAN.CREATED', resource: {} })).status === 200);

  section('History, admin and existing screens');
  res = await api('GET', '/customers/me/payments?limit=100', { user: customer });
  check('customer history lists only their payments', res.data.payments.length > 5 && res.data.payments.every((p) => p.customerId === customer.id) && res.data.payments[0].platformFeeAmount === undefined);
  check('other customer sees an empty history', (await api('GET', '/customers/me/payments', { user: other })).data.payments.length === 0);
  res = await api('GET', `/admin/payments?reservationId=${r1}`, { user: admin });
  check('admin transaction list filters by booking', res.status === 200 && res.data.payments.length === 2 && res.body.meta.total === 2, res.body);
  res = await api('GET', `/admin/payments/${bal.id}`, { user: admin });
  check('admin details include fee, booking totals and events', res.data.payment.platformFeeAmount === 21 && res.data.booking.paymentStatus === 'paid' && Array.isArray(res.data.webhookEvents), res.data);
  check('customer cannot use admin payments', (await api('GET', '/admin/payments', { user: customer })).status === 403);
  check('bad filter -> 422', (await api('GET', '/admin/payments?status=bogus', { user: admin })).status === 422);
  res = await api('GET', `/admin/reservations/${r1}`, { user: admin });
  check('existing admin booking detail shows the payments', res.data.reservation.payment.status === 'paid' && res.data.reservation.payment.records.length === 2, res.data.reservation.payment);
  const columns = (await query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'payments'`)).rows.map((c) => c.columnName);
  check('no card number / CVV columns exist', !columns.some((c) => /card|cvv|cvc|pan|expiry/i.test(c)), columns);
  const dup = await query(`INSERT INTO payments (reference, reservation_id, customer_id, partner_id, purpose, amount, currency, method, gateway_environment, seller_merchant_id, idempotency_key)
    VALUES ('PAY-X', $1, $2, $3, 'full', 1, 'USD', 'paypal', 'sandbox', 'x', 'k-mismatch-000000')`, [r1, other.id, partner.id]).catch((e) => e);
  check('database refuses a payment naming the wrong customer', dup.code === '23503', dup.code);

  section('Refunds');
  const pay = async (reservationId, purpose, method = 'paypal') => {
    const started = await start(customer, reservationId, purpose, method);
    if (!started.data) throw new Error(`setup payment failed: ${JSON.stringify(started.body)} :: ${JSON.stringify((await query('SELECT id, reference, purpose, status, amount, gateway_status FROM payments WHERE reservation_id = $1 ORDER BY id', [reservationId])).rows)}`);
    approve(started.data.orderId);
    return (await act(customer, started.data.payment.id, 'capture')).data.payment;
  };
  const refundTo = (user, paymentId, body, idem = key()) =>
    api('POST', `/admin/payments/${paymentId}/refunds`, { user, body, headers: { 'Idempotency-Key': idem } });
  const r2 = await booking({ total: 200, commission: 30 });
  const dep2 = await pay(r2, 'deposit');
  const bal2 = await pay(r2, 'balance');
  check('setup: booking paid by deposit (60) and balance (140)', dep2.status === 'successful' && bal2.status === 'successful' && bal2.amount === 140, [dep2, bal2]);

  check('no login -> 401', (await refundTo(null, bal2.id, { reason: 'test refund' })).status === 401);
  check('customer cannot refund -> 403', (await refundTo(customer, bal2.id, { reason: 'test refund' })).status === 403);
  check('partner cannot refund -> 403', (await refundTo(partnerUser, bal2.id, { reason: 'test refund' })).status === 403);
  check('customer cannot list admin refunds -> 403', (await api('GET', '/admin/refunds', { user: customer })).status === 403);
  check('reason is required', (await refundTo(admin, bal2.id, { amount: 10 })).status === 422);
  check('Idempotency-Key is required', (await api('POST', `/admin/payments/${bal2.id}/refunds`, { user: admin, body: { reason: 'test refund' } })).status === 422);
  for (const amount of [0, -5, 10.123, '10', 'abc']) {
    check(`amount ${JSON.stringify(amount)} is refused`, (await refundTo(admin, bal2.id, { amount, reason: 'test refund' })).status === 422);
  }
  check('unknown fields are refused', (await refundTo(admin, bal2.id, { reason: 'test refund', status: 'successful' })).status === 422);
  check('refund of an unknown payment -> 404', (await refundTo(admin, 999999, { reason: 'test refund' })).status === 404);
  const calls0 = fake.refundCalls.length;
  res = await refundTo(admin, bal2.id, { amount: 140.01, reason: 'too much' });
  check('refund exceeding the captured amount -> 422, PayPal not called', res.status === 422 && fake.refundCalls.length === calls0, res.body);
  a = await attempt();
  check('an unpaid (pending) payment cannot be refunded', (await refundTo(admin, a.payment.id, { reason: 'test refund' })).status === 409);

  res = await refundTo(admin, bal2.id, { amount: 40, reason: 'Customer returned the car early' });
  const part = res.data.refund;
  check('partial refund completes', res.status === 201 && part.status === 'successful' && part.amount === 40 && part.reason === 'Customer returned the car early' && !!part.gatewayRefundId, res.body);
  const sentRefund = fake.refundCalls[fake.refundCalls.length - 1];
  check('PayPal got the amount, our reference, a stable request id and the proportional commission (6.00)',
    sentRefund.body.amount.value === '40.00' && sentRefund.body.invoice_id === part.reference && String(sentRefund.headers['paypal-request-id']) === `ccs-refund-${part.reference}` &&
    sentRefund.body.payment_instruction.platform_fees[0].amount.value === '6.00' && part.platformFeeRefundAmount === 6, sentRefund.body);
  res = await api('GET', `/customers/me/payments/${bal2.id}`, { user: customer });
  check('payment shows partially_refunded; booking shows partially_refunded', res.data.payment.refundStatus === 'partially_refunded' && res.data.payment.refundedAmount === 40 && res.data.booking.paymentStatus === 'partially_refunded' && res.data.booking.netPaid === 160, res.data);
  check('customer sees the refund on their payment', res.data.refunds.length === 1 && res.data.refunds[0].amount === 40 && res.data.refunds[0].status === 'successful');
  check("another customer cannot see it", (await api('GET', `/customers/me/payments/${bal2.id}`, { user: other })).status === 404);

  const callsAfterPartial = fake.refundCalls.length;
  const replayKey = key();
  const first = await refundTo(admin, bal2.id, { amount: 10, reason: 'goodwill gesture' }, replayKey);
  const second = await refundTo(admin, bal2.id, { amount: 10, reason: 'goodwill gesture' }, replayKey);
  check('same Idempotency-Key replays the same refund, PayPal called once',
    first.status === 201 && second.status === 200 && second.data.replayed && second.data.refund.id === first.data.refund.id && fake.refundCalls.length === callsAfterPartial + 1, [first.body, second.body]);
  check('same key for a different payment -> 409', (await refundTo(admin, dep2.id, { amount: 10, reason: 'goodwill gesture' }, replayKey)).status === 409);
  check('same key with a different amount -> 409', (await refundTo(admin, bal2.id, { amount: 11, reason: 'goodwill gesture' }, replayKey)).status === 409);
  check('refund above what is still refundable (90) -> 422', (await refundTo(admin, bal2.id, { amount: 90.01, reason: 'too much' })).status === 422);

  const callsBeforeRace = fake.refundCalls.length;
  const race2 = await Promise.all([1, 2, 3].map(() => refundTo(admin, bal2.id, { reason: 'refund the rest' })));
  const winners = race2.filter((x) => x.status === 201);
  check('concurrent refunds of the rest: exactly one goes through', winners.length === 1 && race2.filter((x) => x.status === 409).length === 2 && fake.refundCalls.length === callsBeforeRace + 1, race2.map((x) => [x.status, x.body && x.body.message]));
  const balRow = await row(bal2.id);
  check('full refund: payment refunded in full, never above the captured amount', balRow.refundedAmount === 140 && (await refundTo(admin, bal2.id, { reason: 'one more' })).status === 409);
  check('commission returned in full across the three refunds (21.00)', (await query('SELECT SUM(platform_fee_refund_amount) AS f FROM refunds WHERE payment_id = $1', [bal2.id])).rows[0].f === 21);
  res = await api('GET', `/customers/me/payments/${bal2.id}`, { user: customer });
  check('payment shows refunded', res.data.payment.refundStatus === 'refunded', res.data.payment);

  res = await refundTo(admin, dep2.id, { reason: 'Booking cancelled by partner' });
  check('full refund without an amount refunds everything captured (60)', res.status === 201 && res.data.refund.amount === 60 && res.data.refund.platformFeeRefundAmount === 9, res.body);
  res = await api('GET', `/customers/me/payments/${dep2.id}`, { user: customer });
  check('booking is refunded once everything is returned', res.data.booking.paymentStatus === 'refunded' && res.data.booking.paid === 200 && res.data.booking.refunded === 200 && res.data.booking.outstanding === 0, res.data.booking);

  res = await api('GET', `/admin/refunds?paymentId=${bal2.id}`, { user: admin });
  check('refund history lists every refund of the payment, newest first', res.data.refunds.length === 3 && res.body.meta.total === 3 && res.data.refunds[0].requestedBy.id === admin.id, res.body);
  res = await api('GET', `/admin/refunds/${part.id}`, { user: admin });
  check('admin refund details', res.status === 200 && res.data.refund.reference === part.reference);
  check('bad refund filter -> 422', (await api('GET', '/admin/refunds?status=bogus', { user: admin })).status === 422);
  res = await api('GET', '/admin/payments?status=refunded', { user: admin });
  check('payment list filter: refunded', res.data.payments.length >= 2 && res.data.payments.every((p) => p.refundStatus === 'refunded'), res.data.payments.map((p) => p.refundStatus));
  const pp = await pay(await booking(), 'deposit');
  await refundTo(admin, pp.id, { amount: 10, reason: 'partial for filter' });
  res = await api('GET', '/admin/payments?status=partially_refunded', { user: admin });
  check('payment list filter: partially_refunded', res.data.payments.length >= 1 && res.data.payments.every((p) => p.refundStatus === 'partially_refunded'));
  res = await api('GET', `/admin/payments/${bal2.id}`, { user: admin });
  check('admin payment details show refunds and ledger entries', res.data.refunds.length === 3 && res.data.earnings.length === 4, [res.data.refunds.length, res.data.earnings.length]);

  section('Refund failures, pending refunds and outside refunds');
  const fresh = async () => { const id = await booking(); return { id, payment: await pay(id, 'full') }; };
  let f1 = await fresh();
  fake.refundMode = 'reject';
  res = await refundTo(admin, f1.payment.id, { reason: 'PayPal will refuse' });
  const rej = (await query('SELECT * FROM refunds WHERE payment_id = $1', [f1.payment.id])).rows[0];
  check('PayPal refusal -> refund failed, nothing refunded', res.status === 502 && rej.status === 'failed' && rej.failureCode === 'CAPTURE_FULLY_REFUNDED' && (await row(f1.payment.id)).refundedAmount === 0, res.body);
  fake.refundMode = 'COMPLETED';
  check('a failed refund can be retried as a new refund', (await refundTo(admin, f1.payment.id, { amount: 25, reason: 'second try' })).status === 201);
  f1 = await fresh();
  fake.refundMode = 'FAILED';
  res = await refundTo(admin, f1.payment.id, { reason: 'PayPal reports failed' });
  check('PayPal status FAILED -> refund failed, nothing refunded', res.data.refund.status === 'failed' && (await row(f1.payment.id)).refundedAmount === 0, res.body);

  f1 = await fresh();
  const kt = key();
  fake.refundMode = 'timeout';
  check('PayPal outage -> 502, refund stays pending', (await refundTo(admin, f1.payment.id, { reason: 'during an outage' }, kt)).status === 502 && (await query(`SELECT status FROM refunds WHERE payment_id = $1`, [f1.payment.id])).rows[0].status === 'pending');
  check('a second refund is blocked while one is pending', (await refundTo(admin, f1.payment.id, { reason: 'impatient' })).status === 409);
  fake.refundMode = 'COMPLETED';
  res = await refundTo(admin, f1.payment.id, { reason: 'during an outage' }, kt);
  check('retry with the same key completes it once', res.status === 200 && res.data.refund.status === 'successful' && (await row(f1.payment.id)).refundedAmount === f1.payment.amount, res.body);
  check('exactly one ledger entry for that refund', (await query(`SELECT COUNT(*) AS n FROM partner_earnings WHERE payment_id = $1 AND entry_type = 'refund'`, [f1.payment.id])).rows[0].n === 1);

  f1 = await fresh();
  fake.refundMode = 'PENDING';
  res = await refundTo(admin, f1.payment.id, { amount: 30, reason: 'slow refund' });
  const pend = res.data.refund;
  check('PENDING at PayPal -> pending, not counted as refunded', pend.status === 'pending' && (await row(f1.payment.id)).refundedAmount === 0 && (await query(`SELECT COUNT(*) AS n FROM partner_earnings WHERE payment_id = $1 AND entry_type = 'refund'`, [f1.payment.id])).rows[0].n === 0, res.body);
  check('verify while PayPal still says PENDING keeps it pending', (await api('POST', `/admin/refunds/${pend.id}/verify`, { user: admin })).data.refund.status === 'pending');
  fake.refunds.get(pend.gatewayRefundId).status = 'COMPLETED';
  markRefunded(fake.refunds.get(pend.gatewayRefundId).order, fake.refunds.get(pend.gatewayRefundId));
  res = await api('POST', `/admin/refunds/${pend.id}/verify`, { user: admin });
  check('verify completes it after PayPal completes it', res.data.refund.status === 'successful' && (await row(f1.payment.id)).refundedAmount === 30, res.body);
  check('customer cannot verify refunds -> 403', (await api('POST', `/admin/refunds/${pend.id}/verify`, { user: customer })).status === 403);

  f1 = await fresh();
  fake.refundMode = 'PENDING';
  res = await refundTo(admin, f1.payment.id, { amount: 20, reason: 'completes by webhook' });
  const wp = res.data.refund;
  const rfObj = fake.refunds.get(wp.gatewayRefundId);
  rfObj.status = 'COMPLETED';
  markRefunded(rfObj.order, rfObj);
  fake.refundMode = 'COMPLETED';
  const refundEvent = (id, rf, type = 'PAYMENT.CAPTURE.REFUNDED') => ({ id, event_type: type, resource: { id: rf.id, links: [{ rel: 'up', href: `${SANDBOX}/v2/payments/captures/${rf.order.capture.id}` }] } });
  fake.signature = 'FAILURE';
  check('refund webhook with a bad signature changes nothing', (await webhook(refundEvent('EVT-TEST-R1', rfObj))).status === 400 && (await row(f1.payment.id)).refundedAmount === 0);
  fake.signature = 'SUCCESS';
  res = await webhook(refundEvent('EVT-TEST-R1', rfObj));
  check('verified refund webhook completes the pending refund', res.status === 200 && (await row(f1.payment.id)).refundedAmount === 20, res.body);
  res = await webhook(refundEvent('EVT-TEST-R1', rfObj));
  check('duplicate refund webhook is ignored', res.data.duplicate === true && (await row(f1.payment.id)).refundedAmount === 20);
  res = await webhook(refundEvent('EVT-TEST-R2', rfObj));
  check('a different event for the same refund does not count it twice', res.status === 200 && (await row(f1.payment.id)).refundedAmount === 20 && (await query('SELECT COUNT(*) AS n FROM refunds WHERE payment_id = $1', [f1.payment.id])).rows[0].n === 1);

  f1 = await fresh();
  const extOrderId = (await row(f1.payment.id)).gatewayOrderId;
  const ext = { id: `RFX${Date.now()}`, status: 'COMPLETED', amount: { currency_code: 'USD', value: '50.00' }, order: fake.orders.get(extOrderId) };
  fake.refunds.set(ext.id, ext);
  markRefunded(ext.order, ext);
  res = await webhook(refundEvent('EVT-TEST-R3', ext));
  const extRow = (await query(`SELECT * FROM refunds WHERE payment_id = $1`, [f1.payment.id])).rows[0];
  check('a refund made outside this system is recorded as external', res.status === 200 && extRow && extRow.source === 'external' && extRow.status === 'successful' && extRow.amount === 50 && extRow.requestedBy === null, extRow);
  const extPay = await row(f1.payment.id);
  check('...it updates the payment and the partner ledger, and is not left flagged', extPay.refundedAmount === 50 && extPay.needsReview === false && extRow.platformFeeRefundAmount === 7.5 && (await query(`SELECT SUM(partner_amount) AS s FROM partner_earnings WHERE payment_id = $1`, [f1.payment.id])).rows[0].s === 127.5);
  const big = { id: `RFY${Date.now()}`, status: 'COMPLETED', amount: { currency_code: 'USD', value: '500.00' }, order: ext.order };
  fake.refunds.set(big.id, big);
  await webhook(refundEvent('EVT-TEST-R4', big));
  check('an outside refund larger than the payment is flagged, never recorded', (await row(f1.payment.id)).needsReview === true && (await row(f1.payment.id)).refundedAmount === 50);

  section('Partner earnings and commission');
  const ledger = async (where, ...params) => (await query(`SELECT * FROM partner_earnings WHERE ${where} ORDER BY id`, params)).rows;
  const e1 = await ledger('reservation_id = $1', r1);
  check('payment entries: commission follows the booking (30 of 200), partner earns 170',
    e1.length === 2 && e1.every((e) => e.entryType === 'payment' && e.payoutStatus === 'unpaid') && e1.reduce((s, e) => s + e.grossAmount, 0) === 200 && e1.reduce((s, e) => s + e.commissionAmount, 0) === 30 && e1.reduce((s, e) => s + e.partnerAmount, 0) === 170, e1);
  const e2 = await ledger('reservation_id = $1', r2);
  check('refund entries are negative and reverse the commission in proportion',
    e2.length === 6 && e2.filter((e) => e.entryType === 'refund').length === 4 && e2.reduce((s, e) => s + e.grossAmount, 0) === 0 && e2.reduce((s, e) => s + e.commissionAmount, 0) === 0 && e2.reduce((s, e) => s + e.partnerAmount, 0) === 0, e2.map((e) => [e.entryType, e.grossAmount, e.commissionAmount, e.partnerAmount]));
  check('every entry adds up: partner = gross - commission', (await query('SELECT COUNT(*) AS n FROM partner_earnings WHERE partner_amount <> gross_amount - commission_amount')).rows[0].n === 0);
  check('no earnings are marked paid (no payout exists)', (await query(`SELECT COUNT(*) AS n FROM partner_earnings WHERE payout_status <> 'unpaid' OR paid_at IS NOT NULL`)).rows[0].n === 0);
  const earnings = require('../src/services/earnings.service');
  const { withTransaction } = require('../src/database/pool');
  const ledgerBefore = (await ledger('partner_id = $1', partner.id)).length;
  const payRow = (await query('SELECT * FROM payments WHERE id = $1', [bal2.id])).rows[0];
  await withTransaction(async (q) => { await earnings.recordPayment(q, payRow); await earnings.recordPayment(q, payRow); });
  const refRow = (await query('SELECT * FROM refunds WHERE id = $1', [part.id])).rows[0];
  await withTransaction(async (q) => { await earnings.recordRefund(q, refRow); });
  check('commission is never calculated twice for a payment or a refund', (await ledger('partner_id = $1', partner.id)).length === ledgerBefore);
  check('the ledger matches the payments table exactly', (await query(
    `SELECT (SELECT COALESCE(SUM(amount - platform_fee_amount), 0) FROM payments WHERE status = 'successful' AND partner_id = $1)
          - (SELECT COALESCE(SUM(amount - platform_fee_refund_amount), 0) FROM refunds WHERE status = 'successful' AND partner_id = $1)
          - (SELECT COALESCE(SUM(partner_amount), 0) FROM partner_earnings WHERE partner_id = $1) AS diff`, [partner.id])).rows[0].diff === 0);

  const partner2User = await makeUser('p2', 'partner');
  await query(`INSERT INTO partners (user_id, company_name, status) VALUES ($1, 'Pay Co 2', 'active')`, [partner2User.id]);
  res = await api('GET', '/partners/me/earnings', { user: partnerUser });
  const mine = res.data.totals[0];
  const expectNet = (await query('SELECT SUM(partner_amount) AS s, SUM(commission_amount) AS c, SUM(gross_amount) AS g FROM partner_earnings WHERE partner_id = $1', [partner.id])).rows[0];
  check('partner earnings summary matches the ledger', res.status === 200 && mine.currency === 'USD' && mine.net === expectNet.s && mine.commission === expectNet.c && mine.gross === expectNet.g && mine.paidOut === 0 && mine.unpaid === mine.net, [res.body, expectNet]);
  res = await api('GET', '/partners/me/earnings/history?limit=100', { user: partnerUser });
  check('partner earnings history', res.status === 200 && res.data.entries.length === ledgerBefore && res.data.entries.some((e) => e.entryType === 'refund' && e.partnerAmount < 0), res.body);
  res = await api('GET', '/partners/me/earnings/bookings?limit=100', { user: partnerUser });
  const b1 = res.data.bookings.find((b) => b.reservationId === r1);
  const b2 = res.data.bookings.find((b) => b.reservationId === r2);
  check('booking-wise earnings: paid, refunded, commission, partner share', b1 && b1.paid === 200 && b1.refunded === 0 && b1.commission === 30 && b1.partnerEarnings === 170 && b2 && b2.paid === 200 && b2.refunded === 200 && b2.partnerEarnings === 0 && b2.bookingReference, [b1, b2]);
  res = await api('GET', `/partners/me/earnings/bookings/${r1}`, { user: partnerUser });
  check('one booking\'s entries', res.status === 200 && res.data.entries.length === 2);
  check("another partner cannot see this booking's earnings", (await api('GET', `/partners/me/earnings/bookings/${r1}`, { user: partner2User })).status === 404);
  res = await api('GET', '/partners/me/earnings', { user: partner2User });
  check('another partner sees only their own (empty) earnings', res.status === 200 && res.data.totals.length === 0);
  check('customers cannot read partner earnings -> 403', (await api('GET', '/partners/me/earnings', { user: customer })).status === 403);
  check('no login -> 401', (await api('GET', '/partners/me/earnings')).status === 401);
  res = await api('GET', `/admin/earnings?partnerId=${partner.id}`, { user: admin });
  check('admin sees a partner ledger and totals', res.status === 200 && res.data.totals[0].net === expectNet.s && res.data.entries.length > 0, res.body);
  check('admin earnings for all partners', (await api('GET', '/admin/earnings', { user: admin })).data.totals.length >= 1);
  check('customer cannot read admin earnings -> 403', (await api('GET', '/admin/earnings', { user: customer })).status === 403);

  section('Database safety');
  const bad = (sql, params) => query(sql, params).then(() => null, (e) => e.code);
  check('a refund total above the captured amount is refused by the database', (await bad('UPDATE payments SET refunded_amount = amount + 0.01 WHERE id = $1', [bal2.id])) === '23514');
  check('a second ledger entry for the same payment is refused by the database', (await bad(
    `INSERT INTO partner_earnings (partner_id, reservation_id, payment_id, entry_type, currency, gross_amount, commission_amount, partner_amount) VALUES ($1, $2, $3, 'payment', 'USD', 1, 0, 1)`, [partner.id, r1, (await ledger('reservation_id = $1', r1))[0].paymentId])) === '23505');
  check('an earning cannot be marked paid without a payout date', (await bad(`UPDATE partner_earnings SET payout_status = 'paid' WHERE id = $1`, [e1[0].id])) === '23514');
  check('a second refund in flight for one payment is refused by the database', await (async () => {
    const t = await fresh();
    const ins = (ref) => bad(`INSERT INTO refunds (reference, payment_id, reservation_id, customer_id, partner_id, amount, currency, reason) SELECT $1, id, reservation_id, customer_id, partner_id, 1, 'USD', 'dup test' FROM payments WHERE id = $2`, [ref, t.payment.id]);
    return (await ins('REF-DUP-1')) === null && (await ins('REF-DUP-2')) === '23505';
  })());
  // A refund completes the refund row, the payment's refunded total and the ledger together or not at all.
  f1 = await fresh();
  fake.refundMode = 'PENDING';
  const rt = (await refundTo(admin, f1.payment.id, { amount: 10, reason: 'rollback test' })).data.refund;
  fake.refundMode = 'COMPLETED';
  const refundSvc = require('../src/services/refund.service');
  const boom = new Error('simulated failure after the refund was applied');
  const outcome = await withTransaction(async (q) => {
    await refundSvc.applyGatewayRefund(q, rt.id, { id: rt.gatewayRefundId, status: 'COMPLETED', amount: { currencyCode: 'USD', value: '10.00' } });
    throw boom;
  }).catch((e) => e);
  const afterRollback = (await row(f1.payment.id)).refundedAmount;
  const rolledRefund = (await query('SELECT status FROM refunds WHERE id = $1', [rt.id])).rows[0].status;
  const rolledLedger = (await query(`SELECT COUNT(*) AS n FROM partner_earnings WHERE refund_id = $1`, [rt.id])).rows[0].n;
  check('a failure mid-refund rolls back the refund, the payment total and the ledger together', outcome === boom && afterRollback === 0 && rolledRefund === 'pending' && rolledLedger === 0, [afterRollback, rolledRefund, rolledLedger]);
  check('the same refund then applies cleanly once', (await withTransaction((q) => refundSvc.applyGatewayRefund(q, rt.id, { id: rt.gatewayRefundId, status: 'COMPLETED', amount: { currencyCode: 'USD', value: '10.00' } }))).status === 'successful' && (await row(f1.payment.id)).refundedAmount === 10);
  const cols = (await query(`SELECT column_name FROM information_schema.columns WHERE table_name IN ('refunds', 'partner_earnings')`)).rows.map((c) => c.columnName);
  check('no card data columns in refunds / earnings', !cols.some((c) => /card|cvv|cvc|pan|expiry/i.test(c)));

  server.close();
}

main()
  .catch((err) => { failures.push('crashed'); console.error(err); })
  .finally(async () => {
    await cleanup().catch((e) => console.error('cleanup:', e.message));
    await pool.end();
    console.log(`\n${passed} passed, ${failures.length} failed (PayPal SIMULATED)`);
    process.exit(failures.length ? 1 : 0);
  });
