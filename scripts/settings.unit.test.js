// Unit tests for the Admin Settings pure logic (no database, no network, no environment needed).
//   npm run test:settings:unit
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../src/validators/settings');
const R = require('../src/utils/bookingRules');
const { planBookingEmails } = require('../src/utils/notificationPlan');

const ok = (body) => {
  const out = S.validatePatch(body);
  assert.deepEqual(out.errors, [], `expected no errors for ${JSON.stringify(body)}`);
  return out;
};
const bad = (body, pattern) => {
  const out = S.validatePatch(body);
  assert.ok(out.errors.length > 0, `expected an error for ${JSON.stringify(body)}`);
  if (pattern) assert.match(out.errors.join(' | '), pattern);
  return out;
};

// ------------------------------------------------------------------------------------------ shape of a patch
test('a valid partial patch maps API keys to whitelisted columns', () => {
  const { changes, sections } = ok({ general: { platformName: '  Capital Cars ' }, booking: { maxBookingDays: 14 }, pricing: { taxPercent: 12.5 } });
  assert.deepEqual(changes, { platform_name: 'Capital Cars', max_booking_days: 14, tax_percent: 12.5 });
  assert.deepEqual(sections, { general: { platformName: 'Capital Cars' }, booking: { maxBookingDays: 14 }, pricing: { taxPercent: 12.5 } });
});

test('nothing to update, non-objects and arrays are refused', () => {
  bad({}, /Nothing to update/);
  bad({ general: {} }, /Nothing to update/);
  bad(null, /JSON object/);
  bad([], /JSON object/);
  bad('x', /JSON object/);
  bad({ general: [] }, /must be an object/);
});

test('unknown sections and keys are refused, so protected columns cannot be written', () => {
  bad({ admin: { x: 1 } }, /Unknown settings section/);
  bad({ general: { logoUrl: 'https://evil.example/x.png' } }, /Unknown setting: general\.logoUrl/);
  bad({ general: { updatedBy: 1 } }, /Unknown setting/);
  bad({ general: { id: 2 } }, /Unknown setting/);
  bad({ pricing: { 'currency; DROP TABLE users': 'USD' } }, /Unknown setting/);
  bad({ __proto__: { x: 1 }, general: { platformName: 'Ok name' }, constructor: {} }, /Unknown settings section: constructor/);
});

test('a single bad field fails the whole patch (errors are reported)', () => {
  const out = S.validatePatch({ general: { platformName: 'A' }, booking: { minBookingHours: 4 } });
  assert.ok(out.errors.length >= 1);
});

// --------------------------------------------------------------------------------------------------- general
test('platform name: required, trimmed, 2-120 characters', () => {
  ok({ general: { platformName: 'AB' } });
  bad({ general: { platformName: 'A' } }, /at least 2/);
  bad({ general: { platformName: '   ' } }, /required/);
  bad({ general: { platformName: null } }, /required/);
  bad({ general: { platformName: 'x'.repeat(121) } }, /at most 120/);
  bad({ general: { platformName: 5 } }, /must be text/);
  bad({ general: { platformName: 'Bad\u0000name' } }, /invalid characters/);
});

test('contact email: valid, lowercased, or cleared', () => {
  assert.equal(ok({ general: { contactEmail: ' Help@Example.COM ' } }).changes.contact_email, 'help@example.com');
  assert.equal(ok({ general: { contactEmail: '' } }).changes.contact_email, null);
  assert.equal(ok({ general: { contactEmail: null } }).changes.contact_email, null);
  bad({ general: { contactEmail: 'not-an-email' } }, /valid email/);
  bad({ general: { contactEmail: 'a@b' } }, /valid email/);
  bad({ general: { contactEmail: 12 } }, /text/);
});

test('contact phone: 7-15 digits, only phone characters', () => {
  assert.equal(ok({ general: { contactPhone: '+92 300 1234567' } }).changes.contact_phone, '+92 300 1234567');
  bad({ general: { contactPhone: '12345' } }, /valid phone/);
  bad({ general: { contactPhone: 'call me maybe' } }, /valid phone/);
  bad({ general: { contactPhone: '+' + '1'.repeat(16) } }, /valid phone/);
});

test('website address: http(s) URL only, no credentials, query or fragment; trailing slash removed', () => {
  assert.equal(ok({ general: { websiteUrl: 'https://capitalcarsharing.com/' } }).changes.website_url, 'https://capitalcarsharing.com');
  assert.equal(ok({ general: { websiteUrl: 'http://localhost:3000' } }).changes.website_url, 'http://localhost:3000');
  assert.equal(ok({ general: { websiteUrl: '' } }).changes.website_url, null);
  for (const u of ['javascript:alert(1)', 'ftp://x.example', 'example.com', 'https://user:pw@example.com', 'https://example.com/?a=1', 'https://example.com/#x', '//example.com']) {
    bad({ general: { websiteUrl: u } });
  }
});

test('description, hours and address: length limits and clearing', () => {
  ok({ general: { description: 'x'.repeat(1000), contactHours: 'Daily, 8am to 10pm', address: '12 Mall Road, Lahore' } });
  bad({ general: { description: 'x'.repeat(1001) } }, /at most 1000/);
  bad({ general: { contactHours: 'x'.repeat(121) } }, /at most 120/);
  bad({ general: { address: 'x'.repeat(301) } }, /at most 300/);
  assert.equal(ok({ general: { description: '   ' } }).changes.description, null);
  assert.equal(ok({ general: { description: 'line one\nline two' } }).changes.description, 'line one\nline two');
});

// ---------------------------------------------------------------------------------------------------- booking
test('booking limits accept their bounds and refuse everything outside', () => {
  ok({ booking: { minBookingHours: 1, maxBookingDays: 366, maxAdvanceDays: 730, advanceMinHours: 720, cancelMinHours: 0 } });
  ok({ booking: { minBookingHours: 24, maxBookingDays: 1, maxAdvanceDays: 30, advanceMinHours: 1, cancelMinHours: 720 } });
  bad({ booking: { minBookingHours: 0 } }, /Minimum booking duration/);
  bad({ booking: { minBookingHours: 25 } });
  bad({ booking: { maxBookingDays: 0 } });
  bad({ booking: { maxBookingDays: 367 } });
  bad({ booking: { maxAdvanceDays: 731 } });
  bad({ booking: { advanceMinHours: 0 } });
  bad({ booking: { advanceMinHours: 721 } });
  bad({ booking: { cancelMinHours: -1 } });
  bad({ booking: { cancelMinHours: 721 } });
});

test('booking limits must be whole numbers, not strings or decimals', () => {
  for (const value of [4.5, '4', null, true, NaN, Infinity, [], {}]) bad({ booking: { minBookingHours: value } });
});

test('cross-field rules: advance lead time must fit inside the booking horizon', () => {
  assert.deepEqual(S.crossCheck({ advanceMinHours: 24, maxAdvanceDays: 1, minBookingHours: 4, maxBookingDays: 1 }), []);
  assert.equal(S.crossCheck({ advanceMinHours: 25, maxAdvanceDays: 1, minBookingHours: 4, maxBookingDays: 30 }).length, 1);
  assert.equal(S.crossCheck({ advanceMinHours: 720, maxAdvanceDays: 29, minBookingHours: 4, maxBookingDays: 30 }).length, 1);
  assert.deepEqual(S.crossCheck({ advanceMinHours: 720, maxAdvanceDays: 30, minBookingHours: 4, maxBookingDays: 30 }), []);
});

// ---------------------------------------------------------------------------------------------------- pricing
test('percentages: 0-100 with at most 2 decimals', () => {
  for (const key of ['serviceFeePercent', 'taxPercent', 'platformCommissionPercent']) {
    ok({ pricing: { [key]: 0 } });
    ok({ pricing: { [key]: 100 } });
    assert.equal(ok({ pricing: { [key]: 7.25 } }).sections.pricing[key], 7.25);
    bad({ pricing: { [key]: -0.01 } });
    bad({ pricing: { [key]: 100.01 } });
    bad({ pricing: { [key]: 1.234 } }, /2 decimals/);
    bad({ pricing: { [key]: '5' } });
    bad({ pricing: { [key]: null } });
    bad({ pricing: { [key]: NaN } });
  }
});

test('currency: a real ISO 4217 code, normalised to upper case', () => {
  assert.equal(ok({ pricing: { currency: 'pkr' } }).changes.currency, 'PKR');
  assert.equal(ok({ pricing: { currency: ' USD ' } }).changes.currency, 'USD');
  for (const c of ['', 'US', 'DOLLAR', 'US$', 'XXQ', 123, null, undefined]) bad({ pricing: { currency: c } }, /ISO 4217/);
});

test('default daily rate: positive, bounded, 2 decimals, or null for "not set"', () => {
  assert.equal(ok({ pricing: { defaultDailyRate: 8500 } }).changes.default_daily_rate, 8500);
  assert.equal(ok({ pricing: { defaultDailyRate: 49.99 } }).changes.default_daily_rate, 49.99);
  assert.equal(ok({ pricing: { defaultDailyRate: null } }).changes.default_daily_rate, null);
  for (const r of [0, -5, 10000001, 1.005, '50', NaN, Infinity]) bad({ pricing: { defaultDailyRate: r } });
});

// ----------------------------------------------------------------------------------------------- notifications
test('notification switches must be real booleans', () => {
  assert.deepEqual(
    ok({ notifications: { emailEnabled: false, customerBookingEmails: true, partnerBookingEmails: false, customerVerificationEmails: true } }).changes,
    { email_notifications_enabled: false, customer_booking_emails: true, partner_booking_emails: false, customer_verification_emails: true }
  );
  for (const x of ['true', 1, 0, null, 'yes']) bad({ notifications: { emailEnabled: x } }, /true or false/);
});

// -------------------------------------------------------------------------------------------------- mapping
const ROW = {
  platformName: 'Capital Car Sharing', websiteUrl: 'https://x.example', description: null, logoUrl: '/uploads/site/a.png',
  contactEmail: 'a@b.co', contactPhone: null, contactHours: null, address: null,
  minBookingHours: 4, maxBookingDays: 30, maxAdvanceDays: 365, advanceMinHours: 24, cancelMinHours: 24,
  currency: 'USD', defaultDailyRate: null, serviceFeePercent: 5, taxPercent: 10, platformCommissionPercent: 15,
  emailNotificationsEnabled: true, customerBookingEmails: true, partnerBookingEmails: false, customerVerificationEmails: true,
  updatedBy: 3, updatedByName: 'Admin', updatedAt: 'x', createdAt: 'y',
};

test('every field in the spec round-trips from a database row; logoUrl is read-only output', () => {
  const s = S.rowToSettings(ROW);
  assert.equal(s.general.platformName, 'Capital Car Sharing');
  assert.equal(s.general.logoUrl, '/uploads/site/a.png');
  assert.equal(s.booking.cancelMinHours, 24);
  assert.equal(s.pricing.platformCommissionPercent, 15);
  assert.equal(s.notifications.partnerBookingEmails, false);
  for (const f of S.FIELDS) assert.ok(f.key in s[f.section], `${f.section}.${f.key} missing from output`);
  assert.equal(new Set(S.FIELDS.map((f) => f.column)).size, S.FIELDS.length, 'column names are unique');
});

test('booking rules for the reservation code use the same keys as the environment config', () => {
  assert.deepEqual(S.rowToBookingRules(ROW), {
    minHours: 4, maxDays: 30, maxAdvanceDays: 365, advanceMinHours: 24, cancelMinHours: 24,
    serviceFeePercent: 5, taxPercent: 10, platformCommissionPercent: 15,
  });
});

test('the public view never contains commission, notification switches or admin details', () => {
  const pub = S.rowToPublicSettings(ROW);
  const flat = JSON.stringify(pub);
  for (const secret of ['ommission', 'mail_', 'otification', 'Emails', 'updatedBy', 'Admin', 'password', 'smtp', 'SMTP', 'secret']) {
    assert.ok(!flat.includes(secret), `public settings must not contain "${secret}"`);
  }
  assert.equal(pub.currency, 'USD');
  assert.equal(pub.booking.maxBookingDays, 30);
});

test('currency stored as CHAR(3) is trimmed in the public view', () => {
  assert.equal(S.rowToPublicSettings({ ...ROW, currency: 'USD ' }).currency, 'USD');
});

// ------------------------------------------------------------------------------------- the booking rules work
// The rules the admin saves are the ones the existing pure booking code enforces.
test('saved booking limits drive window validation', () => {
  const rules = { ...S.rowToBookingRules(ROW), minHours: 6, maxDays: 7 };
  const now = '2026-11-08T12:00';
  const win = (over) => ({ pickupDate: '2026-11-10', pickupTime: '10:00', returnDate: '2026-11-12', returnTime: '10:00', ...over });
  assert.deepEqual(R.validateWindow(win(), now, rules), []);
  assert.match(R.validateWindow(win({ returnDate: '2026-11-10', returnTime: '14:00' }), now, rules)[0], /6 hours/);
  assert.match(R.validateWindow(win({ returnDate: '2026-11-20' }), now, rules)[0], /7 days/);
  assert.match(R.validateWindow(win({ pickupDate: '2027-12-01', returnDate: '2027-12-02' }), now, { ...rules, maxAdvanceDays: 30 })[0], /30 days/);
});

test('saved advance lead time decides standard vs advance', () => {
  const rules = { ...S.rowToBookingRules(ROW), advanceMinHours: 48 };
  assert.equal(R.bookingTypeFor('2026-11-09T12:00', '2026-11-08T12:00', rules), 'standard'); // 24 h ahead
  assert.equal(R.bookingTypeFor('2026-11-10T12:00', '2026-11-08T12:00', rules), 'advance'); // 48 h ahead
});

test('saved cancellation cut-off decides when a customer can cancel a confirmed booking', () => {
  const rules = { ...S.rowToBookingRules(ROW), cancelMinHours: 72 };
  const check = (pickupAt) => R.checkTransition({ from: 'confirmed', to: 'cancelled', role: 'customer', pickupAt, now: '2026-11-08T12:00' }, rules);
  assert.equal(check('2026-11-10T12:00').ok, false); // 48 h before pickup: too late
  assert.match(check('2026-11-10T12:00').message, /72 hours/);
  assert.equal(check('2026-11-11T12:00').ok, true); // 72 h before pickup
  // pending bookings can always be cancelled before pickup, whatever the cut-off
  assert.equal(R.checkTransition({ from: 'pending', to: 'cancelled', role: 'customer', pickupAt: '2026-11-09T12:00', now: '2026-11-08T12:00' }, rules).ok, true);
});

test('saved service fee and tax drive the price, and the total still equals the sum of its parts', () => {
  const rules = { ...S.rowToBookingRules(ROW), serviceFeePercent: 5, taxPercent: 10 };
  const p = R.computePrice(49.99, '2026-11-10T10:00', '2026-11-13T10:00', rules);
  assert.equal(p.serviceFee, 7.5);
  assert.equal(p.tax, 15.75);
  assert.equal(p.total, Math.round((p.subtotal + p.serviceFee + p.tax) * 100) / 100);
  assert.ok(!('commissionAmount' in p) && !('commissionPercent' in p), 'commission must not appear in the customer-facing price');
});

// -------------------------------------------------------------------------------------------------- commission
test('commission: percent of the rental subtotal in exact cents, never added to the total', () => {
  assert.deepEqual(R.computeCommission(240, 15), { commissionPercent: 15, commissionAmount: 36 });
  assert.deepEqual(R.computeCommission(149.97, 12.5), { commissionPercent: 12.5, commissionAmount: 18.75 }); // 18.74625 -> 18.75
  assert.deepEqual(R.computeCommission(100, 0), { commissionPercent: 0, commissionAmount: 0 });
  assert.deepEqual(R.computeCommission(100, undefined), { commissionPercent: 0, commissionAmount: 0 });
  assert.deepEqual(R.computeCommission(0.1 * 3, 10), { commissionPercent: 10, commissionAmount: 0.03 });
  assert.deepEqual(R.computeCommission(80, 100), { commissionPercent: 100, commissionAmount: 80 });
  // the price with and without a commission setting is identical
  const base = { minHours: 4, maxDays: 30, maxAdvanceDays: 365, serviceFeePercent: 5, taxPercent: 10 };
  assert.deepEqual(R.computePrice(80, '2026-11-10T10:00', '2026-11-13T10:00', base), R.computePrice(80, '2026-11-10T10:00', '2026-11-13T10:00', { ...base, platformCommissionPercent: 20 }));
});

// ---------------------------------------------------------------------------------------------- notifications
const ON = { emailEnabled: true, customerBookingEmails: true, partnerBookingEmails: true };
const kinds = (plan) => plan.send.map((s) => `${s.audience}:${s.kind}`).sort();

test('a new booking notifies the customer and the partner', () => {
  assert.deepEqual(kinds(planBookingEmails({ event: 'created' }, ON, true)), ['customer:received', 'partner:new_request']);
});

test('approve, reject and complete notify the customer only', () => {
  for (const event of ['confirmed', 'rejected', 'completed']) {
    assert.deepEqual(kinds(planBookingEmails({ event, actorRole: 'partner' }, ON, true)), [`customer:${event}`]);
  }
});

test('cancellation notifies the customer and the partner', () => {
  assert.deepEqual(kinds(planBookingEmails({ event: 'cancelled', actorRole: 'customer' }, ON, true)), ['customer:cancelled', 'partner:cancelled']);
  assert.deepEqual(kinds(planBookingEmails({ event: 'cancelled', actorRole: 'admin' }, ON, true)), ['customer:cancelled', 'partner:cancelled']);
});

test('the master switch and each audience switch are honoured', () => {
  assert.deepEqual(planBookingEmails({ event: 'created' }, { ...ON, emailEnabled: false }, true), { send: [], skipped: 'disabled' });
  assert.deepEqual(kinds(planBookingEmails({ event: 'created' }, { ...ON, customerBookingEmails: false }, true)), ['partner:new_request']);
  assert.deepEqual(kinds(planBookingEmails({ event: 'created' }, { ...ON, partnerBookingEmails: false }, true)), ['customer:received']);
  assert.deepEqual(planBookingEmails({ event: 'confirmed' }, { ...ON, customerBookingEmails: false }, true), { send: [], skipped: 'disabled' });
});

test('without an email server nothing is "sent": the plan says so honestly', () => {
  assert.deepEqual(planBookingEmails({ event: 'created' }, ON, false), { send: [], skipped: 'smtp_not_configured' });
  assert.deepEqual(planBookingEmails({ event: 'cancelled', actorRole: 'admin' }, ON, false), { send: [], skipped: 'smtp_not_configured' });
});

test('unknown events send nothing', () => {
  assert.deepEqual(planBookingEmails({ event: 'pending' }, ON, true), { send: [], skipped: 'not_applicable' });
});

// ---------------------------------------------------------------------------------------- security (admin)
test('profile update: only name and phone, validated', () => {
  assert.deepEqual(S.profilePatch({ name: ' Sara Khan ', phone: '+92 300 1234567' }).changes, { name: 'Sara Khan', phone: '+92 300 1234567' });
  assert.equal(S.profilePatch({ phone: '' }).changes.phone, null);
  for (const body of [{}, { name: '' }, { name: 'x'.repeat(121) }, { phone: 'abc' }, { email: 'x@y.co' }, { role: 'admin' }, { status: 'active' }, { passwordHash: 'x' }, null]) {
    assert.ok(S.profilePatch(body).errors.length > 0, `should refuse ${JSON.stringify(body)}`);
  }
});

test('password change: current password required, strong and different new password, matching confirmation', () => {
  assert.deepEqual(S.passwordChange({ currentPassword: 'OldPass123', newPassword: 'NewPass456', confirmPassword: 'NewPass456' }), []);
  assert.deepEqual(S.passwordChange({ currentPassword: 'OldPass123', newPassword: 'NewPass456' }), []);
  assert.match(S.passwordChange({ newPassword: 'NewPass456' }).join(' '), /Current password is required/);
  assert.match(S.passwordChange({ currentPassword: 'OldPass123', newPassword: 'short1' }).join(' '), /8-72/);
  assert.match(S.passwordChange({ currentPassword: 'OldPass123', newPassword: 'onlyletters' }).join(' '), /8-72/);
  assert.match(S.passwordChange({ currentPassword: 'OldPass123', newPassword: '12345678' }).join(' '), /8-72/);
  assert.match(S.passwordChange({ currentPassword: 'OldPass123', newPassword: 'x1'.repeat(37) }).join(' '), /8-72/);
  assert.match(S.passwordChange({ currentPassword: 'SamePass123', newPassword: 'SamePass123' }).join(' '), /different/);
  assert.match(S.passwordChange({ currentPassword: 'OldPass123', newPassword: 'NewPass456', confirmPassword: 'Nope' }).join(' '), /do not match/);
  assert.match(S.passwordChange({ currentPassword: 'OldPass123', newPassword: 'NewPass456', role: 'admin' }).join(' '), /Unknown field/);
  assert.ok(S.passwordChange(undefined).length > 0);
});
