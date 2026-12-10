const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../src/utils/paymentRules');
const { load } = require('../src/config/payments');

const booking = { total: 333.33, paid: 0, status: 'confirmed', depositPercent: 30 };

test('deposit, full and balance amounts', () => {
  assert.deepEqual(P.amountFor('deposit', booking), { ok: true, amount: 100 });
  assert.deepEqual(P.amountFor('full', booking), { ok: true, amount: 333.33 });
  assert.deepEqual(P.amountFor('balance', { ...booking, paid: 100 }), { ok: true, amount: 233.33 });
  assert.equal(P.amountFor('balance', booking).ok, false);
  assert.equal(P.amountFor('full', { ...booking, paid: 100 }).ok, false);
  assert.equal(P.amountFor('balance', { ...booking, paid: 333.33 }).ok, false);
  assert.equal(P.amountFor('deposit', { ...booking, depositPercent: null }).ok, false);
});

test('booking status decides what can be paid', () => {
  for (const status of ['pending', 'cancelled', 'rejected']) assert.equal(P.amountFor('full', { ...booking, status }).ok, false, status);
  assert.equal(P.amountFor('balance', { ...booking, paid: 100, status: 'completed' }).ok, true);
});

test('platform fee parts add up exactly', () => {
  for (const [share, total, first] of [[33.33, 333.33, 100], [0.01, 100, 50], [15, 100, 33.33], [100, 100, 10]]) {
    const a = P.platformFeeFor({ share, total, paid: 0, amount: first, feesTaken: 0 });
    const b = P.platformFeeFor({ share, total, paid: first, amount: P.fromCents(P.toCents(total) - P.toCents(first)), feesTaken: a });
    assert.equal(P.toCents(a) + P.toCents(b), P.toCents(share), `${share}/${total}`);
  }
});

test('service fee and tax are never assigned by guesswork', () => {
  const r = { commissionAmount: 10, serviceFeeAmount: 5, taxAmount: 2 };
  assert.equal(P.platformShare(r, {}).ok, false);
  assert.equal(P.platformShare(r, { serviceFeeRecipient: 'platform' }).ok, false);
  assert.equal(P.platformShare(r, { serviceFeeRecipient: 'platform', taxRecipient: 'partner' }).amount, 15);
  assert.equal(P.platformShare({ commissionAmount: 10 }, {}).amount, 10);
});

test('3-D Secure decisions', () => {
  const r = (liabilityShift, enrollmentStatus, authenticationStatus) => ({ liabilityShift, threeDSecure: { enrollmentStatus, authenticationStatus } });
  assert.equal(P.cardAuthenticationAllows(undefined), true);
  assert.equal(P.cardAuthenticationAllows(r('POSSIBLE', 'Y', 'Y')), true);
  assert.equal(P.cardAuthenticationAllows(r('NO', 'N')), true);
  for (const s of ['N', 'R', 'U', 'C']) assert.equal(P.cardAuthenticationAllows(r('NO', 'Y', s)), false, s);
  assert.equal(P.cardAuthenticationAllows(r('UNKNOWN')), false);
});

test('configuration: off without credentials, sandbox by default, bad values refused', () => {
  assert.equal(load({}).enabled, false);
  const ok = { PAYPAL_CLIENT_ID: 'a', PAYPAL_CLIENT_SECRET: 'b', PAYPAL_PARTNER_MERCHANT_ID: 'c', PAYPAL_BN_CODE: 'd' };
  const c = load(ok);
  assert.equal(c.enabled, true);
  assert.equal(c.environment, 'sandbox');
  assert.equal(c.depositPercent, null);
  assert.equal(c.applePayEnabled, false);
  assert.equal(load({ ...ok, PAYPAL_ENVIRONMENT: 'prod' }).enabled, false);
  assert.equal(load({ ...ok, PAYMENT_DEPOSIT_PERCENT: '100' }).enabled, false);
});

test('refund amount: partial, full, never above what was captured', () => {
  assert.deepEqual(P.refundAmount({ paymentAmount: 140, refunded: 0 }), { ok: true, amount: 140 });
  assert.deepEqual(P.refundAmount({ paymentAmount: 140, refunded: 40, requested: 100 }), { ok: true, amount: 100 });
  assert.equal(P.refundAmount({ paymentAmount: 140, refunded: 40, requested: 100.01 }).status, 422);
  assert.equal(P.refundAmount({ paymentAmount: 140, refunded: 140 }).status, 409);
  for (const bad of [0, -1, 1.005, NaN, Infinity, '5', null === 1]) assert.equal(P.refundAmount({ paymentAmount: 140, refunded: 0, requested: bad }).ok, false, String(bad));
});

test('commission returned with refunds adds up exactly to the commission taken', () => {
  for (const [fee, total, parts] of [[21, 140, [40, 10, 90]], [9, 60, [60]], [0.01, 100, [33.33, 33.33, 33.34]], [30, 200, [0.01, 199.99]]]) {
    let refunded = 0; let feeBack = 0;
    for (const amount of parts) {
      feeBack = P.toCents(feeBack) + P.toCents(P.platformFeeRefundFor({ fee, paymentAmount: total, refundedBefore: refunded, feeRefundedBefore: P.fromCents(P.toCents(feeBack)), amount }));
      feeBack = P.fromCents(feeBack);
      refunded = P.fromCents(P.toCents(refunded) + P.toCents(amount));
    }
    assert.equal(P.toCents(feeBack), P.toCents(fee), `${fee}/${total}`);
  }
  assert.equal(P.platformFeeRefundFor({ fee: 21, paymentAmount: 140, refundedBefore: 0, feeRefundedBefore: 0, amount: 40, enabled: false }), 0);
});

test('payment and booking refund states', () => {
  assert.equal(P.paymentRefundState(100, 0), 'none');
  assert.equal(P.paymentRefundState(100, 30), 'partially_refunded');
  assert.equal(P.paymentRefundState(100, 100), 'refunded');
  assert.equal(P.bookingPaymentStatus(200, 0), 'unpaid');
  assert.equal(P.bookingPaymentStatus(200, 60), 'partially_paid');
  assert.equal(P.bookingPaymentStatus(200, 200), 'paid');
  assert.equal(P.bookingPaymentStatus(200, 200, 40), 'partially_refunded');
  assert.equal(P.bookingPaymentStatus(200, 200, 200), 'refunded');
});
