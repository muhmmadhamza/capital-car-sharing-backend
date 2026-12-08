// Unit tests for the admin bookings helpers and validators. No database, no network:  npm run test:admin-bookings:unit
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSearch, paymentSummary, MAX_INT } = require('../src/utils/adminBooking');
const vr = require('../src/validators/adminReservation');
const vi = require('../src/validators');
const events = require('../src/services/bookingEvents');

const run = (rule, req) => rule({ query: {}, body: {}, params: {}, ...req });

test('parseSearch: text, #id, plain id, blank, oversize', () => {
  assert.deepEqual(parseSearch('Toyota'), { term: 'Toyota', id: null });
  assert.deepEqual(parseSearch('42'), { term: '42', id: 42 });
  assert.deepEqual(parseSearch(' #42 '), { term: '42', id: 42 });
  assert.deepEqual(parseSearch('   '), { term: '', id: null });
  assert.deepEqual(parseSearch(undefined), { term: '', id: null });
  assert.equal(parseSearch('0').id, null);
  assert.equal(parseSearch(String(MAX_INT)).id, MAX_INT);
  assert.equal(parseSearch(String(MAX_INT + 1)).id, null);
  assert.equal(parseSearch('CCS-261208-00042').id, null);
  assert.equal(parseSearch('x'.repeat(300)).term.length, 100);
});

test('paymentSummary: display only, no payment connected', () => {
  const p = paymentSummary({ dailyPrice: 100, rentalDays: 2, subtotalAmount: 200, serviceFeeAmount: 10, taxAmount: 5, totalPrice: 215, commissionPercent: 10, commissionAmount: 20 }, 'PKR');
  assert.equal(p.status, 'not_connected');
  assert.deepEqual(p.records, []);
  assert.equal(p.currency, 'PKR');
  assert.equal(p.amounts.total, 215);
  assert.equal(p.amounts.commissionAmount, 20);
  assert.equal(paymentSummary({}).amounts.subtotal, null); // bookings from before the amounts columns
});

test('list validator', () => {
  assert.equal(run(vr.list, { query: { page: '1', limit: '100', status: 'pending', search: 'a', bookingType: 'advance', upcoming: 'true', customerId: '3' } }).length, 0);
  assert.equal(run(vr.list, { query: { page: '', status: '', search: '' } }).length, 0);
  for (const bad of [{ page: '0' }, { page: 'x' }, { limit: '101' }, { limit: '0' }, { status: 'upcoming' }, { customerId: '-1' }, { carId: 'a' }, { partnerId: '1.5' }, { bookingType: 'x' }, { upcoming: 'maybe' }, { status: ['pending', 'confirmed'] }, { search: { $ne: 1 } }]) {
    assert.ok(run(vr.list, { query: bad }).length > 0, JSON.stringify(bad));
  }
});

test('reject and cancel need a reason of 3 to 500 characters; approve does not', () => {
  for (const rule of [vr.reject, vr.cancel]) {
    assert.ok(run(rule, { body: {} }).length > 0);
    assert.ok(run(rule, { body: { reason: '  ab ' } }).length > 0);
    assert.ok(run(rule, { body: { reason: 5 } }).length > 0);
    assert.ok(run(rule, { body: { reason: 'x'.repeat(501) } }).length > 0);
    assert.equal(run(rule, { body: { reason: 'abc' } }).length, 0);
  }
  assert.equal(run(vr.approve, { body: {} }).length, 0);
  assert.equal(run(vr.approve, { body: { reason: 'Looks good' } }).length, 0);
  assert.ok(run(vr.approve, { body: { reason: 5 } }).length > 0);
});

test('/status no longer accepts pending as a target', () => {
  assert.ok(run(vi.adminStatusChange, { body: { status: 'pending' } }).length > 0);
  assert.ok(run(vi.adminStatusChange, { body: { status: 'upcoming' } }).length > 0);
  for (const s of ['confirmed', 'completed', 'cancelled', 'rejected']) assert.equal(run(vi.adminStatusChange, { body: { status: s } }).length, 0);
});

test('bookingEvents: payload shape, and a throwing listener never propagates', () => {
  const got = [];
  const keep = (p) => got.push(p);
  const boom = () => { throw new Error('listener failed'); };
  events.on(events.EVENTS.STATUS_CHANGED, boom);
  events.on(events.EVENTS.STATUS_CHANGED, keep);
  const origError = console.error; console.error = () => {};
  try {
    assert.doesNotThrow(() => events.statusChanged({ reservationId: 5, from: 'pending', to: 'rejected', actor: { id: 7, role: 'admin', secret: 'x' }, reason: 'No car' }));
  } finally { console.error = origError; events.off(events.EVENTS.STATUS_CHANGED, boom); events.off(events.EVENTS.STATUS_CHANGED, keep); }
  assert.equal(got.length, 1);
  assert.deepEqual({ ...got[0], at: undefined }, { reservationId: 5, from: 'pending', to: 'rejected', actor: { id: 7, role: 'admin' }, reason: 'No car', at: undefined });
  assert.ok(!Number.isNaN(Date.parse(got[0].at)));
});

test('bookingEvents: a rejected async listener is contained and later listeners still run', async () => {
  const seen = [];
  const bad = async () => { throw new Error('async failure'); };
  const good = (p) => seen.push(p.reservationId);
  events.on(events.EVENTS.CREATED, bad);
  events.on(events.EVENTS.CREATED, good);
  const origError = console.error; console.error = () => {};
  try {
    events.created({ reservationId: 9, customerId: 1 });
    await new Promise((r) => setImmediate(r));
  } finally { console.error = origError; events.off(events.EVENTS.CREATED, bad); events.off(events.EVENTS.CREATED, good); }
  assert.deepEqual(seen, [9]);
});
