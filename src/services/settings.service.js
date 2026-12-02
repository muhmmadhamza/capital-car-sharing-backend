const { query, withTransaction } = require('../database/pool');
const envRules = require('../config/booking');
const config = require('../config/env');
const storage = require('./storage');
const email = require('./email.service');
const S = require('../validators/settings');
const { unprocessable, AppError } = require('../utils/errors');

// ------------------------------------------------------------------------------------------------------------
// The single `platform_settings` row (migration 008).
//
//  * First use creates it from the BOOKING_* environment values, so an existing deployment keeps behaving the
//    same until an admin changes something. After that the database is the source of truth.
//  * Booking code reads it through bookingRules() (async, cached) or syncBookingRules() (route validators).
//    The cache lives 10 seconds and is replaced immediately on every save in this process; with several API
//    processes another one picks a change up within that window.
//  * If the table does not exist yet (migration not run), booking falls back to the environment values and logs
//    it, instead of failing every booking.
// ------------------------------------------------------------------------------------------------------------

const CACHE_MS = 10_000;
let cache = { row: null, at: 0 };
let warnedMissingTable = false;

const SELECT_ROW = `SELECT s.*, u.name AS updated_by_name FROM platform_settings s LEFT JOIN users u ON u.id = s.updated_by WHERE s.id = 1`;

// The environment's current values, as the first row. The lead time is capped so the row always satisfies the
// table's CHECK (an odd BOOKING_* combination must never make the first read fail).
const seedValues = () => [
  config.frontendUrl,
  envRules.minHours, envRules.maxDays, envRules.maxAdvanceDays,
  Math.min(envRules.advanceMinHours, envRules.maxAdvanceDays * 24), envRules.cancelMinHours,
  envRules.serviceFeePercent, envRules.taxPercent,
];

const notReady = () => new AppError('Settings are not available yet because the database is not up to date. Run "npm run migrate".', 503);

async function fetchRow(q = query) {
  let { rows } = await q(SELECT_ROW);
  if (!rows[0]) {
    await q(
      `INSERT INTO platform_settings
         (website_url, min_booking_hours, max_booking_days, max_advance_days, advance_min_hours, cancel_min_hours,
          service_fee_percent, tax_percent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      seedValues()
    );
    ({ rows } = await q(SELECT_ROW));
  }
  return rows[0];
}

/** The settings row, from the cache when it is fresh. Returns null only when the table does not exist yet. */
async function load({ force = false } = {}) {
  if (!force && cache.row && Date.now() - cache.at < CACHE_MS) return cache.row;
  try {
    const row = await fetchRow();
    cache = { row, at: Date.now() };
    return row;
  } catch (err) {
    if (err.code === '42P01') {
      // undefined_table: migration 008 has not been applied.
      if (!warnedMissingTable) {
        console.error('!! platform_settings does not exist. Run "npm run migrate". Using the BOOKING_* environment values for now.');
        warnedMissingTable = true;
      }
      return null;
    }
    if (cache.row) return cache.row; // a short database hiccup must not break bookings: keep using the last known values
    throw err;
  }
}

const rulesFrom = (row) => (row ? S.rowToBookingRules(row) : { ...envRules, platformCommissionPercent: 0 });

/** Booking and pricing rules right now: { minHours, maxDays, maxAdvanceDays, advanceMinHours, cancelMinHours, serviceFeePercent, taxPercent, platformCommissionPercent }. */
async function bookingRules() {
  return rulesFrom(await load());
}

/** Same rules without waiting: the last loaded values (route validators are synchronous). Call load() first to refresh. */
function syncBookingRules() {
  return rulesFrom(cache.row);
}

/** Express middleware: refreshes the cache before a synchronous validator reads it. */
const refresh = (_req, _res, next) => load().then(() => next(), next);

/** The notification switches right now (defaults to "on" before the migration exists, like the previous behaviour). */
async function notificationSwitches() {
  const row = await load();
  if (!row) return { emailEnabled: true, customerBookingEmails: false, partnerBookingEmails: false, customerVerificationEmails: true };
  return {
    emailEnabled: row.emailNotificationsEnabled,
    customerBookingEmails: row.customerBookingEmails,
    partnerBookingEmails: row.partnerBookingEmails,
    customerVerificationEmails: row.customerVerificationEmails,
  };
}

// ------------------------------------------------------------------------------------------------------ admin API

// Things the admin should know about the current configuration. Never contains a secret.
function warningsFor(row, { currencyChangedWithBookings = false } = {}) {
  const warnings = [];
  const anyEmail = row.emailNotificationsEnabled && (row.customerBookingEmails || row.partnerBookingEmails || row.customerVerificationEmails);
  if (anyEmail && !email.isConfigured()) {
    warnings.push('Email notifications are switched on, but no email server is set up for this website yet, so no emails will be sent. Ask whoever manages the hosting to configure outgoing email.');
  }
  if (currencyChangedWithBookings) {
    warnings.push('The currency was changed but existing prices and bookings were not converted. They keep their numbers and are now shown in the new currency.');
  }
  return warnings;
}

function adminView(row, extra) {
  return {
    settings: S.rowToSettings(row),
    meta: {
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy ? { id: row.updatedBy, name: row.updatedByName || null } : null,
      emailProviderConfigured: email.isConfigured(),
      limits: S.LIMITS,
    },
    warnings: warningsFor(row, extra),
  };
}

async function getAdminSettings() {
  const row = await load({ force: true });
  if (!row) throw notReady();
  return adminView(row);
}

/**
 * Applies a partial update. Everything is checked (field rules, then rules that span fields against the values the
 * row would have after the change) before anything is written; the write is one UPDATE inside a transaction.
 */
async function updateSettings(adminId, body) {
  const { errors, changes } = S.validatePatch(body);
  if (errors.length) throw unprocessable(errors[0], errors);

  const result = await withTransaction(async (q) => {
    await fetchRow(q); // makes sure the row exists
    // Lock it, then read it: two admins saving at the same time are applied one after the other, never mixed.
    const current = (await q('SELECT * FROM platform_settings WHERE id = 1 FOR UPDATE')).rows[0];

    const merged = { ...current };
    for (const [column, value] of Object.entries(changes)) merged[column.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = value;
    const crossErrors = S.crossCheck(merged);
    if (crossErrors.length) throw unprocessable(crossErrors[0], crossErrors);

    const columns = Object.keys(changes); // whitelisted: they come from FIELDS, never from the request
    const sets = columns.map((c, i) => `${c} = $${i + 1}`);
    await q(
      `UPDATE platform_settings SET ${sets.join(', ')}, updated_by = $${columns.length + 1}, updated_at = NOW() WHERE id = 1`,
      [...columns.map((c) => changes[c]), adminId]
    );

    let currencyChangedWithBookings = false;
    if (changes.currency && changes.currency !== String(current.currency).trim()) {
      currencyChangedWithBookings = (await q('SELECT EXISTS (SELECT 1 FROM reservations) AS any')).rows[0].any;
    }
    const { rows } = await q(SELECT_ROW);
    return { row: rows[0], currencyChangedWithBookings };
  }).catch((err) => {
    throw err.code === '42P01' ? notReady() : err;
  });

  cache = { row: result.row, at: Date.now() };
  return adminView(result.row, { currencyChangedWithBookings: result.currencyChangedWithBookings });
}

// ------------------------------------------------------------------------------------------------------------ logo

/** Stores an already verified image (req.image from middleware/upload.js) as the site logo and removes the old file. */
async function setLogo(adminId, image) {
  const saved = await storage.save({ key: image.key, buffer: image.buffer });
  let previous;
  try {
    previous = await withTransaction(async (q) => {
      await fetchRow(q);
      const current = (await q('SELECT logo_url FROM platform_settings WHERE id = 1 FOR UPDATE')).rows[0];
      await q('UPDATE platform_settings SET logo_url = $1, updated_by = $2, updated_at = NOW() WHERE id = 1', [saved.url, adminId]);
      return current.logoUrl;
    });
  } catch (err) {
    await storage.removeByUrl(saved.url); // do not leave an orphan file behind
    throw err;
  }
  if (previous) await storage.removeByUrl(previous);
  cache = { row: null, at: 0 };
  return getAdminSettings();
}

async function removeLogo(adminId) {
  const previous = await withTransaction(async (q) => {
    await fetchRow(q);
    const current = (await q('SELECT logo_url FROM platform_settings WHERE id = 1 FOR UPDATE')).rows[0];
    await q('UPDATE platform_settings SET logo_url = NULL, updated_by = $1, updated_at = NOW() WHERE id = 1', [adminId]);
    return current.logoUrl;
  });
  if (previous) await storage.removeByUrl(previous);
  cache = { row: null, at: 0 };
  return getAdminSettings();
}

// -------------------------------------------------------------------------------------------------------- public

/** Non-sensitive settings for the website (name, contact details, logo, currency, limits). Never commission or switches. */
async function getPublicSettings() {
  const row = await load();
  if (!row) throw notReady();
  return S.rowToPublicSettings(row);
}

module.exports = {
  load, bookingRules, syncBookingRules, refresh, notificationSwitches,
  getAdminSettings, updateSettings, setLogo, removeLogo, getPublicSettings,
  _resetCacheForTests: () => { cache = { row: null, at: 0 }; },
};
