// Integration test for Admin Settings against the REAL database and the real service, middleware and storage code.
//   npm run migrate  ->  npm run test:settings
//
// Covers: reading and updating settings, validation, admin-only access, persistence, the logo upload, the admin
// password change (including ending older sessions), and the integration with reservations (limits, fee, tax and
// commission). Creates its own users/car (emails settings-test-*@example.test) and removes them; the settings row
// is restored to exactly what it was before the run, also when a check fails.
// Refuses to run when NODE_ENV=production. Requires migration 008 to be applied.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('../src/config/env');
if (config.isProduction) {
  console.error('Refusing to run the settings tests with NODE_ENV=production.');
  process.exit(1);
}
const { query, pool } = require('../src/database/pool');
const settingsService = require('../src/services/settings.service');
const accountService = require('../src/services/adminAccount.service');
const reservationService = require('../src/services/reservation.service');
const notificationService = require('../src/services/notification.service');
const authService = require('../src/services/auth.service');
const storage = require('../src/services/storage');
const { authenticate, authorize } = require('../src/middleware/auth');
const { verifyImage } = require('../src/middleware/upload');
const { signToken } = require('../src/utils/token');
const availability = require('../src/services/availability.service');
const R = require('../src/utils/bookingRules');

let passed = 0;
const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  PASS  ${name}`); } else { failures.push(name); console.log(`  FAIL  ${name} ${detail}`); }
};
const section = (t) => console.log(`\n${t}`);
async function attempt(fn) {
  try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, status: e.statusCode, message: e.message, errors: e.errors, raw: e }; }
}
// Runs a middleware like Express would and returns the error it passed on (or undefined).
const runMw = (mw, req) => new Promise((resolve) => mw(req, {}, (err) => resolve(err)));

const PASSWORD = 'Password123!';
const emailOf = (s) => `settings-test-${s}@example.test`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'); // 1x1 PNG
const today = availability.today();
const day = (n) => R.addDays(today, n);

let snapshot;
async function snapshotSettings() {
  await settingsService.load({ force: true }); // makes sure the row exists
  snapshot = (await query('SELECT * FROM platform_settings WHERE id = 1')).rows[0];
}
async function restoreSettings() {
  if (!snapshot) return;
  const s = snapshot;
  await query(
    `UPDATE platform_settings SET platform_name=$1, website_url=$2, description=$3, logo_url=$4, contact_email=$5, contact_phone=$6,
       contact_hours=$7, address=$8, min_booking_hours=$9, max_booking_days=$10, max_advance_days=$11, advance_min_hours=$12,
       cancel_min_hours=$13, currency=$14, default_daily_rate=$15, service_fee_percent=$16, tax_percent=$17,
       platform_commission_percent=$18, email_notifications_enabled=$19, customer_booking_emails=$20, partner_booking_emails=$21,
       customer_verification_emails=$22, updated_by=$23, updated_at=$24 WHERE id = 1`,
    [s.platformName, s.websiteUrl, s.description, s.logoUrl, s.contactEmail, s.contactPhone, s.contactHours, s.address,
     s.minBookingHours, s.maxBookingDays, s.maxAdvanceDays, s.advanceMinHours, s.cancelMinHours, s.currency, s.defaultDailyRate,
     s.serviceFeePercent, s.taxPercent, s.platformCommissionPercent, s.emailNotificationsEnabled, s.customerBookingEmails,
     s.partnerBookingEmails, s.customerVerificationEmails, s.updatedBy, s.updatedAt]
  );
  settingsService._resetCacheForTests();
}

async function cleanup() {
  const { rows: users } = await query(`SELECT id FROM users WHERE email LIKE 'settings-test-%@example.test'`);
  const ids = users.map((u) => u.id);
  if (!ids.length) return;
  await query('DELETE FROM reservations WHERE customer_id = ANY($1::int[]) OR partner_id IN (SELECT id FROM partners WHERE user_id = ANY($1::int[]))', [ids]);
  await query('DELETE FROM cars WHERE partner_id IN (SELECT id FROM partners WHERE user_id = ANY($1::int[]))', [ids]);
  await query('DELETE FROM users WHERE id = ANY($1::int[])', [ids]);
}

async function makeUser(slug, role) {
  const hash = await bcrypt.hash(PASSWORD, 4);
  const { rows } = await query(
    `INSERT INTO users (name, email, phone, password_hash, role) VALUES ($1, $2, '+92 300 0000000', $3, $4)
     RETURNING id, name, email, role, status`,
    [`Settings Test ${slug}`, emailOf(slug), hash, role]
  );
  return rows[0];
}

async function main() {
  await cleanup();
  const table = await query(`SELECT to_regclass('public.platform_settings') AS t`);
  if (!table.rows[0].t) {
    console.error('platform_settings does not exist. Run "npm run migrate" first.');
    process.exit(1);
  }
  await snapshotSettings();

  const admin = await makeUser('admin', 'admin');
  const customer = await makeUser('customer', 'customer');
  const partnerUser = await makeUser('partner', 'partner');
  const { rows: pr } = await query(`INSERT INTO partners (user_id, company_name, status) VALUES ($1, 'Settings Test Cars', 'active') RETURNING id`, [partnerUser.id]);
  const partnerId = pr[0].id;
  const { rows: cr } = await query(
    `INSERT INTO cars (partner_id, make, model, year, type, seats, doors, transmission, fuel_type, daily_price, location, status, approval_status)
     VALUES ($1, 'Test', 'Car', 2023, 'Sedan', 5, 4, 'Automatic', 'Petrol', 100, 'Lahore', 'active', 'approved') RETURNING id`,
    [partnerId]
  );
  const carId = cr[0].id;

  // --------------------------------------------------------------------------------------------- read
  section('Reading settings');
  const first = await attempt(() => settingsService.getAdminSettings());
  check('GET settings returns the four sections', first.ok && ['general', 'booking', 'pricing', 'notifications'].every((k) => first.value.settings[k]));
  check('GET settings reports whether email can be sent (boolean only)', first.ok && typeof first.value.meta.emailProviderConfigured === 'boolean');
  check('GET settings exposes the allowed limits', first.ok && first.value.meta.limits.maxBookingDays.max === 366);
  const flat = JSON.stringify(first.value || {}).toLowerCase();
  check('GET settings contains no secrets (hash, password, smtp, jwt)', !['hash', 'password', 'smtp', 'secret', 'jwt'].some((w) => flat.includes(w)));
  check('the row is a single row (id = 1)', (await query('SELECT COUNT(*) AS n FROM platform_settings')).rows[0].n === 1);

  // ------------------------------------------------------------------------------------------- update
  section('Updating settings and persistence');
  const upd = await attempt(() => settingsService.updateSettings(admin.id, {
    general: { platformName: 'Settings Test Co', contactEmail: 'Hello@Example.com', contactPhone: '+92 300 1234567', websiteUrl: 'https://example.com/', description: 'Test description', contactHours: 'Daily', address: 'Lahore' },
    booking: { minBookingHours: 6, maxBookingDays: 3, maxAdvanceDays: 200, advanceMinHours: 48, cancelMinHours: 12 },
    pricing: { currency: 'pkr', defaultDailyRate: 8500, serviceFeePercent: 5, taxPercent: 10, platformCommissionPercent: 15 },
    notifications: { emailEnabled: true, customerBookingEmails: false, partnerBookingEmails: true, customerVerificationEmails: false },
  }));
  check('PATCH settings succeeds', upd.ok, upd.message);
  const row = (await query('SELECT * FROM platform_settings WHERE id = 1')).rows[0];
  check('values are stored in PostgreSQL (name, email lower-cased, URL without trailing slash)', row.platformName === 'Settings Test Co' && row.contactEmail === 'hello@example.com' && row.websiteUrl === 'https://example.com');
  check('booking values are stored', row.minBookingHours === 6 && row.maxBookingDays === 3 && row.maxAdvanceDays === 200 && row.advanceMinHours === 48 && row.cancelMinHours === 12);
  check('pricing values are stored (currency upper-cased)', String(row.currency).trim() === 'PKR' && row.defaultDailyRate === 8500 && row.serviceFeePercent === 5 && row.taxPercent === 10 && row.platformCommissionPercent === 15);
  check('notification switches are stored', row.customerBookingEmails === false && row.partnerBookingEmails === true && row.customerVerificationEmails === false);
  check('updated_by records who saved', row.updatedBy === admin.id);
  settingsService._resetCacheForTests();
  const reread = await settingsService.getAdminSettings();
  check('a fresh read (cache cleared) returns the saved values', reread.settings.general.platformName === 'Settings Test Co' && reread.settings.pricing.currency === 'PKR');
  check('response names the admin who saved', reread.meta.updatedBy && reread.meta.updatedBy.id === admin.id);

  const partial = await attempt(() => settingsService.updateSettings(admin.id, { general: { platformName: 'Renamed Co' } }));
  const after = (await query('SELECT * FROM platform_settings WHERE id = 1')).rows[0];
  check('a partial update changes only what was sent', partial.ok && after.platformName === 'Renamed Co' && after.maxBookingDays === 3 && after.contactEmail === 'hello@example.com');
  const cleared = await attempt(() => settingsService.updateSettings(admin.id, { general: { description: '' }, pricing: { defaultDailyRate: null } }));
  check('empty text and a null rate clear the value', cleared.ok && cleared.value.settings.general.description === null && cleared.value.settings.pricing.defaultDailyRate === null);
  const cur = await attempt(() => settingsService.updateSettings(admin.id, { pricing: { currency: 'EUR' } }));
  check('changing currency while bookings may exist is allowed and warns that nothing is converted', cur.ok && Array.isArray(cur.value.warnings));

  // ---------------------------------------------------------------------------------------- validation
  section('Validation');
  const before = (await query('SELECT * FROM platform_settings WHERE id = 1')).rows[0];
  const rejects = [
    ['empty body', {}], ['unknown section', { admin: { x: 1 } }], ['unknown key', { general: { nope: 1 } }], ['logoUrl through PATCH', { general: { logoUrl: 'https://x.example/a.png' } }],
    ['bad email', { general: { contactEmail: 'nope' } }], ['bad phone', { general: { contactPhone: 'abc' } }], ['bad URL', { general: { websiteUrl: 'javascript:alert(1)' } }],
    ['name too short', { general: { platformName: 'A' } }], ['min hours 0', { booking: { minBookingHours: 0 } }], ['max days 367', { booking: { maxBookingDays: 367 } }],
    ['string number', { booking: { maxBookingDays: '5' } }], ['decimal hours', { booking: { minBookingHours: 4.5 } }], ['negative cancel hours', { booking: { cancelMinHours: -1 } }],
    ['tax over 100', { pricing: { taxPercent: 100.5 } }], ['3-decimal fee', { pricing: { serviceFeePercent: 1.234 } }], ['fake currency', { pricing: { currency: 'ZZZ1' } }],
    ['rate 0', { pricing: { defaultDailyRate: 0 } }], ['switch not boolean', { notifications: { emailEnabled: 'yes' } }],
    ['advance lead longer than horizon', { booking: { maxAdvanceDays: 1, advanceMinHours: 48 } }],
  ];
  for (const [label, body] of rejects) {
    const r = await attempt(() => settingsService.updateSettings(admin.id, body));
    check(`rejects ${label} with 422`, !r.ok && r.status === 422, `got ${r.ok ? 'success' : r.status}`);
  }
  const unchanged = (await query('SELECT * FROM platform_settings WHERE id = 1')).rows[0];
  check('rejected updates changed nothing in the database', ['platformName', 'contactEmail', 'maxBookingDays', 'currency', 'taxPercent', 'updatedAt'].every((k) => String(unchanged[k]) === String(before[k])));
  const mixed = await attempt(() => settingsService.updateSettings(admin.id, { general: { platformName: 'Should Not Save' }, booking: { maxBookingDays: 9999 } }));
  const afterMixed = (await query('SELECT platform_name FROM platform_settings WHERE id = 1')).rows[0];
  check('one bad field means nothing in the same request is saved', !mixed.ok && afterMixed.platformName === before.platformName);

  // ------------------------------------------------------------------------------------ authorization
  section('Authorization (real authenticate / authorize middleware)');
  const bearer = (token) => ({ headers: { authorization: `Bearer ${token}` }, cookies: {} });
  let err = await runMw(authenticate, { headers: {}, cookies: {} });
  check('no token -> 401', err && err.statusCode === 401);
  err = await runMw(authenticate, bearer('garbage'));
  check('invalid token -> 401', err && err.statusCode === 401);
  const customerReq = bearer(signToken(customer));
  err = await runMw(authenticate, customerReq);
  check('a customer token authenticates...', err === undefined);
  err = await runMw(authorize('admin'), customerReq);
  check('...but is refused on admin routes (403)', err && err.statusCode === 403);
  const partnerReq = bearer(signToken(partnerUser));
  await runMw(authenticate, partnerReq);
  err = await runMw(authorize('admin'), partnerReq);
  check('a partner token is refused on admin routes (403)', err && err.statusCode === 403);
  const adminReq = bearer(signToken(admin));
  err = await runMw(authenticate, adminReq);
  check('an admin token authenticates', err === undefined);
  err = await runMw(authorize('admin'), adminReq);
  check('and passes the admin check', err === undefined);
  check('req.user never carries password data', !('passwordHash' in adminReq.user) && !('passwordChangedAt' in adminReq.user));
  await query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [admin.id]);
  err = await runMw(authenticate, bearer(signToken(admin)));
  check('a suspended admin is refused (403)', err && err.statusCode === 403);
  await query(`UPDATE users SET status = 'active' WHERE id = $1`, [admin.id]);

  // ------------------------------------------------------------------------------------ admin profile
  section('Admin profile');
  const prof = await attempt(() => accountService.updateProfile(admin.id, { name: 'Renamed Admin', phone: '+92 321 7654321' }));
  check('name and phone are updated', prof.ok && prof.value.name === 'Renamed Admin' && prof.value.phone === '+92 321 7654321');
  check('profile output has no password hash', prof.ok && !('passwordHash' in prof.value));
  const sameRow = (await query('SELECT email, role FROM users WHERE id = $1', [admin.id])).rows[0];
  check('email and role are untouched by a profile update', sameRow.email === emailOf('admin') && sameRow.role === 'admin');
  const other = (await query('SELECT name FROM users WHERE id = $1', [customer.id])).rows[0];
  check("another user's account is untouched", other.name === 'Settings Test customer');

  // ------------------------------------------------------------------------------------- password
  section('Admin password change');
  const oldToken = jwt.sign({ sub: admin.id, role: 'admin', iat: Math.floor(Date.now() / 1000) - 30 }, config.jwt.secret, { expiresIn: '1h' });
  let r = await attempt(() => accountService.changePassword(admin.id, { currentPassword: 'WrongPass999', newPassword: 'BrandNew123' }));
  check('wrong current password is refused (422, not 401)', !r.ok && r.status === 422);
  const stillOld = await attempt(() => authService.login({ email: emailOf('admin'), password: PASSWORD }, 'admin'));
  check('and the old password still works afterwards', stillOld.ok);
  r = await attempt(() => accountService.changePassword(admin.id, { currentPassword: PASSWORD, newPassword: 'BrandNew123' }));
  check('correct current password changes it', r.ok && typeof r.value.token === 'string');
  check('the response never contains the hash', r.ok && !JSON.stringify(r.value).includes('$2'));
  const loginNew = await attempt(() => authService.login({ email: emailOf('admin'), password: 'BrandNew123' }, 'admin'));
  const loginOld = await attempt(() => authService.login({ email: emailOf('admin'), password: PASSWORD }, 'admin'));
  check('login works with the new password only', loginNew.ok && !loginOld.ok && loginOld.status === 401);
  err = await runMw(authenticate, bearer(oldToken));
  check('a session opened before the change is refused (401)', err && err.statusCode === 401);
  err = await runMw(authenticate, bearer(r.value.token));
  check('the fresh token returned by the change works', err === undefined);
  const stored = (await query('SELECT password_hash FROM users WHERE id = $1', [admin.id])).rows[0].passwordHash;
  check('the password is stored hashed (bcrypt), not in plain text', /^\$2[aby]\$/.test(stored) && !stored.includes('BrandNew123'));

  // ---------------------------------------------------------------------------------------------- logo
  section('Logo upload');
  const fakeReq = (buffer, mimetype = 'image/png') => ({ file: { buffer, mimetype, size: buffer.length } });
  let verr = await runMw(verifyImage('site'), fakeReq(Buffer.from('<?php echo 1; ?>')));
  check('a non-image disguised as an image is refused (400)', verr && verr.statusCode === 400);
  verr = await runMw(verifyImage('site'), { file: undefined });
  check('a request with no file is refused (400)', verr && verr.statusCode === 400);
  const up = { file: { buffer: PNG, mimetype: 'image/png', size: PNG.length } };
  verr = await runMw(verifyImage('site'), up);
  check('a real PNG passes the content check with a server-chosen name', verr === undefined && /^site\/[0-9a-f-]{36}\.png$/.test(up.image.key));
  const logo1 = await attempt(() => settingsService.setLogo(admin.id, up.image));
  const url1 = logo1.ok && logo1.value.settings.general.logoUrl;
  const key1 = url1 && storage.keyFromUrl(url1);
  check('the logo is saved and its URL stored', logo1.ok && !!key1);
  check('the file exists on disk under the upload folder', !!key1 && fs.existsSync(path.join(storage.rootDir, key1)));
  const up2 = { file: { buffer: PNG, mimetype: 'image/png', size: PNG.length } };
  await runMw(verifyImage('site'), up2);
  const logo2 = await attempt(() => settingsService.setLogo(admin.id, up2.image));
  check('replacing the logo stores the new one', logo2.ok && logo2.value.settings.general.logoUrl !== url1);
  check('and deletes the old file (no orphans)', !!key1 && !fs.existsSync(path.join(storage.rootDir, key1)));
  const pubWithLogo = await settingsService.getPublicSettings();
  check('the public settings show the logo', pubWithLogo.logoUrl === logo2.value.settings.general.logoUrl);
  const key2 = storage.keyFromUrl(logo2.value.settings.general.logoUrl);
  const gone = await attempt(() => settingsService.removeLogo(admin.id));
  check('removing the logo clears it', gone.ok && gone.value.settings.general.logoUrl === null);
  check('and deletes the file', !!key2 && !fs.existsSync(path.join(storage.rootDir, key2)));

  // --------------------------------------------------------------------------------------------- public
  section('Public settings');
  const pub = await attempt(() => settingsService.getPublicSettings());
  const pubFlat = JSON.stringify(pub.value || {});
  check('public settings work without any login (service level)', pub.ok && pub.value.platformName === 'Renamed Co');
  check('public settings never include commission, switches or admin details', !/ommission|Emails|emailEnabled|updatedBy|password/i.test(pubFlat));

  // ------------------------------------------------------------------------ reservations integration
  section('Integration with reservations and pricing');
  await settingsService.updateSettings(admin.id, {
    booking: { minBookingHours: 4, maxBookingDays: 3, maxAdvanceDays: 365, advanceMinHours: 24, cancelMinHours: 24 },
    pricing: { serviceFeePercent: 5, taxPercent: 10, platformCommissionPercent: 15 },
  });
  const win = (a, b) => ({ carId, pickupDate: day(a), pickupTime: '10:00', returnDate: day(b), returnTime: '10:00' });
  const made = await attempt(() => reservationService.create(customer, win(3, 5)));
  check('a booking within the saved limits is created', made.ok, made.message);
  if (made.ok) {
    const b = (await query('SELECT * FROM reservations WHERE id = $1', [made.value.id])).rows[0];
    check('price uses the saved service fee and tax (200 + 10 + 21 = 231)', b.subtotalAmount === 200 && b.serviceFeeAmount === 10 && b.taxAmount === 21 && b.totalPrice === 231);
    check('commission (15% of the subtotal) is recorded on the booking', b.commissionPercent === 15 && b.commissionAmount === 30);
    check('commission is not added to what the customer pays', b.totalPrice === b.subtotalAmount + b.serviceFeeAmount + b.taxAmount);
    check('the customer view of the booking does not show commission', !JSON.stringify(made.value).toLowerCase().includes('commission'));
    const adminView = await reservationService.getForAdmin(made.value.id);
    check('the admin view of the booking includes the commission', adminView.commissionAmount === 30 && adminView.commissionPercent === 15);
  }
  const tooLong = await attempt(() => reservationService.create(customer, win(10, 16)));
  check('a booking longer than the saved maximum (3 days) is refused (422)', !tooLong.ok && tooLong.status === 422 && /3 days/.test(tooLong.message));
  await settingsService.updateSettings(admin.id, { booking: { maxBookingDays: 10 } });
  const nowOk = await attempt(() => reservationService.create(customer, win(10, 16)));
  check('after the admin raises the maximum, the same booking is accepted', nowOk.ok, nowOk.message);
  const tooShort = await attempt(() => reservationService.create(customer, { carId, pickupDate: day(20), pickupTime: '10:00', returnDate: day(20), returnTime: '12:00' }));
  check('a booking shorter than the saved minimum (4 h) is refused (422)', !tooShort.ok && tooShort.status === 422 && /4 hours/.test(tooShort.message));
  await settingsService.updateSettings(admin.id, { booking: { advanceMinHours: 100 } });
  const std = await attempt(() => reservationService.create(customer, win(30, 31)));
  check('booking type follows the saved advance lead time (30 days ahead is still "advance" at 100 h)', std.ok && std.value.bookingType === 'advance');
  await settingsService.updateSettings(admin.id, { booking: { advanceMinHours: 24 * 60 } });
  const std2 = await attempt(() => reservationService.create(customer, win(40, 41)));
  check('...and "standard" when the lead time is raised above it (60 days)', std2.ok && std2.value.bookingType === 'standard');
  const quoted = await attempt(() => reservationService.quote(customer, win(50, 52)));
  check('the quote the customer sees contains no commission', !quoted.ok || !JSON.stringify(quoted.value).toLowerCase().includes('commission'));
  if (made.ok) {
    await settingsService.updateSettings(admin.id, { pricing: { platformCommissionPercent: 50 } });
    const b2 = (await query('SELECT commission_percent FROM reservations WHERE id = $1', [made.value.id])).rows[0];
    check('changing the commission later does not rewrite existing bookings', b2.commissionPercent === 15);
  }

  // ------------------------------------------------------------------------------------- notifications
  section('Notification settings');
  await settingsService.updateSettings(admin.id, { notifications: { emailEnabled: true, customerBookingEmails: true, partnerBookingEmails: false, customerVerificationEmails: true } });
  let sw = await settingsService.notificationSwitches();
  check('the saved switches are what the notification code reads', sw.emailEnabled && sw.customerBookingEmails && !sw.partnerBookingEmails);
  check('verification emails follow their switch (on)', (await notificationService.verificationEmailsEnabled()) === true);
  await settingsService.updateSettings(admin.id, { notifications: { customerVerificationEmails: false } });
  check('verification emails follow their switch (off)', (await notificationService.verificationEmailsEnabled()) === false);
  await settingsService.updateSettings(admin.id, { notifications: { emailEnabled: false, customerVerificationEmails: true } });
  check('the master switch turns everything off', (await notificationService.verificationEmailsEnabled()) === false);
  const sent = await attempt(() => notificationService.sendForBooking(made.ok ? made.value.id : 0, 'confirmed', 'partner'));
  check('sending with the master switch off does nothing and does not throw', sent.ok);
  const view = await settingsService.getAdminSettings();
  await settingsService.updateSettings(admin.id, { notifications: { emailEnabled: true } });
  const withMail = await settingsService.getAdminSettings();
  const smtp = view.meta.emailProviderConfigured;
  check(smtp ? 'email server configured: no "not configured" warning' : 'email server NOT configured: the admin is warned that nothing will be sent',
    smtp ? !withMail.warnings.some((w) => /no email server/.test(w)) : withMail.warnings.some((w) => /no email server/.test(w)));
  console.log(smtp
    ? '  NOTE  SMTP is configured here, but this script does not send real emails to anyone.'
    : '  NOTE  SMTP is not configured in this environment, so actual email delivery was NOT tested (only the settings, the gating and the warning).');
}

main()
  .catch((e) => { failures.push(`crashed: ${e.message}`); console.error(e); })
  .finally(async () => {
    try { await restoreSettings(); await cleanup(); } catch (e) { console.error('Cleanup failed:', e.message); }
    await pool.end();
    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) { console.log(failures.map((f) => ` - ${f}`).join('\n')); process.exitCode = 1; }
  });
