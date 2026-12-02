// Admin Settings: field definitions, validation and row <-> API mapping.
// Pure (no database, no config, no clock), so it is unit-testable. This file is the ONE list of settings: the API
// shape, the database column behind each field and the rule for each value all live in FIELDS below. Column names
// used in SQL come only from here, never from the request.
const v = require('../utils/validators');

const SECTIONS = ['general', 'booking', 'pricing', 'notifications'];

// Same bounds as config/booking.js and the CHECK constraints in migration 008.
const LIMITS = {
  minBookingHours: { min: 1, max: 24 },
  maxBookingDays: { min: 1, max: 366 },
  maxAdvanceDays: { min: 1, max: 730 },
  advanceMinHours: { min: 1, max: 720 },
  cancelMinHours: { min: 0, max: 720 },
  percent: { min: 0, max: 100 },
  dailyRate: { min: 0.01, max: 10000000 }, // upper bound equals the car validator's price cap
};

const PHONE_RE = /^[0-9+()\-\s.]{7,30}$/;

// Each rule gets the raw value and returns { value } or { error }. Optional text: '' or null clears it.
const text = ({ label, min = 0, max, nullable = true }) => (raw) => {
  if (raw === null || raw === undefined) return nullable ? { value: null } : { error: `${label} is required` };
  if (typeof raw !== 'string') return { error: `${label} must be text` };
  const s = raw.trim();
  if (!s) return nullable ? { value: null } : { error: `${label} is required` };
  if (s.length < min) return { error: `${label} must be at least ${min} characters` };
  if (s.length > max) return { error: `${label} must be at most ${max} characters` };
  if (/[\u0000-\u001f\u007f]/.test(s.replace(/[\n\r\t]/g, ''))) return { error: `${label} contains invalid characters` };
  return { value: s };
};

const email = (raw) => {
  const t = text({ label: 'Contact email', max: 254 })(raw);
  if (t.error || t.value === null) return t;
  return v.isEmail(t.value) ? { value: t.value.toLowerCase() } : { error: 'Contact email must be a valid email address' };
};

const phone = (raw) => {
  const t = text({ label: 'Contact phone', max: 30 })(raw);
  if (t.error || t.value === null) return t;
  const digits = t.value.replace(/\D/g, '');
  return PHONE_RE.test(t.value) && digits.length >= 7 && digits.length <= 15 ? t : { error: 'Contact phone must be a valid phone number' };
};

const url = (raw) => {
  const t = text({ label: 'Website address', max: 300 })(raw);
  if (t.error || t.value === null) return t;
  let u;
  try {
    u = new URL(t.value);
  } catch {
    return { error: 'Website address must be a full URL such as https://example.com' };
  }
  if (!['http:', 'https:'].includes(u.protocol)) return { error: 'Website address must start with http:// or https://' };
  if (u.username || u.password) return { error: 'Website address must not contain a user name or password' };
  if (u.search || u.hash) return { error: 'Website address must not contain a query string or fragment' };
  return { value: u.toString().replace(/\/+$/, '') };
};

// Whole number in range. Numbers only: "5" is refused so a client cannot rely on silent coercion.
const int = (label, { min, max }) => (raw) =>
  typeof raw === 'number' && Number.isInteger(raw) && raw >= min && raw <= max
    ? { value: raw }
    : { error: `${label} must be a whole number from ${min} to ${max}` };

const hasAtMostTwoDecimals = (n) => Math.abs(Math.round(n * 100) / 100 - n) < 1e-9;

const percent = (label) => (raw) =>
  typeof raw === 'number' && Number.isFinite(raw) && raw >= LIMITS.percent.min && raw <= LIMITS.percent.max && hasAtMostTwoDecimals(raw)
    ? { value: Math.round(raw * 100) / 100 }
    : { error: `${label} must be a number from 0 to 100 with at most 2 decimals` };

const dailyRate = (raw) => {
  if (raw === null) return { value: null }; // "no suggested rate"
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= LIMITS.dailyRate.min && raw <= LIMITS.dailyRate.max && hasAtMostTwoDecimals(raw)
    ? { value: Math.round(raw * 100) / 100 }
    : { error: `Default daily rate must be above 0 and at most ${LIMITS.dailyRate.max}, with at most 2 decimals (or null)` };
};

// A real ISO 4217 code known to this runtime (falls back to the 3-letter shape on very old runtimes).
const KNOWN_CURRENCIES = (() => {
  try {
    return new Set(Intl.supportedValuesOf('currency'));
  } catch {
    return null;
  }
})();
const currency = (raw) => {
  const code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(code) || (KNOWN_CURRENCIES && !KNOWN_CURRENCIES.has(code))) return { error: 'Currency must be a valid ISO 4217 code such as USD or PKR' };
  return { value: code };
};

const bool = (label) => (raw) => (typeof raw === 'boolean' ? { value: raw } : { error: `${label} must be true or false` });

// section, key (API), column (database), rule
const FIELDS = [
  ['general', 'platformName', 'platform_name', text({ label: 'Website name', min: 2, max: 120, nullable: false })],
  ['general', 'websiteUrl', 'website_url', url],
  ['general', 'description', 'description', text({ label: 'Description', max: 1000 })],
  ['general', 'contactEmail', 'contact_email', email],
  ['general', 'contactPhone', 'contact_phone', phone],
  ['general', 'contactHours', 'contact_hours', text({ label: 'Contact hours', max: 120 })],
  ['general', 'address', 'address', text({ label: 'Address', max: 300 })],

  ['booking', 'minBookingHours', 'min_booking_hours', int('Minimum booking duration (hours)', LIMITS.minBookingHours)],
  ['booking', 'maxBookingDays', 'max_booking_days', int('Maximum booking duration (days)', LIMITS.maxBookingDays)],
  ['booking', 'maxAdvanceDays', 'max_advance_days', int('Furthest pickup (days ahead)', LIMITS.maxAdvanceDays)],
  ['booking', 'advanceMinHours', 'advance_min_hours', int('Advance reservation lead time (hours)', LIMITS.advanceMinHours)],
  ['booking', 'cancelMinHours', 'cancel_min_hours', int('Confirmed-booking cancellation cut-off (hours)', LIMITS.cancelMinHours)],

  ['pricing', 'currency', 'currency', currency],
  ['pricing', 'defaultDailyRate', 'default_daily_rate', dailyRate],
  ['pricing', 'serviceFeePercent', 'service_fee_percent', percent('Service fee')],
  ['pricing', 'taxPercent', 'tax_percent', percent('Tax')],
  ['pricing', 'platformCommissionPercent', 'platform_commission_percent', percent('Platform commission')],

  ['notifications', 'emailEnabled', 'email_notifications_enabled', bool('Email notifications')],
  ['notifications', 'customerBookingEmails', 'customer_booking_emails', bool('Customer booking emails')],
  ['notifications', 'partnerBookingEmails', 'partner_booking_emails', bool('Partner booking emails')],
  ['notifications', 'customerVerificationEmails', 'customer_verification_emails', bool('Customer verification emails')],
].map(([section, key, column, rule]) => ({ section, key, column, rule }));

const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/**
 * Validates a partial update: { general?: {...}, booking?: {...}, pricing?: {...}, notifications?: {...} }.
 * Unknown sections or keys are refused (so `logoUrl`, `updatedBy`, ... can never be written through this call).
 * Returns { errors: string[], changes: { [column]: value }, sections: { [section]: { [key]: value } } }.
 */
function validatePatch(body) {
  const errors = [];
  const changes = {};
  const sections = {};
  if (!isPlainObject(body)) return { errors: ['Send a JSON object with the settings to change'], changes, sections };

  for (const name of Object.keys(body)) {
    if (!SECTIONS.includes(name)) errors.push(`Unknown settings section: ${name}`);
  }
  for (const section of SECTIONS) {
    if (body[section] === undefined) continue;
    if (!isPlainObject(body[section])) {
      errors.push(`${section} must be an object`);
      continue;
    }
    const known = FIELDS.filter((f) => f.section === section);
    for (const key of Object.keys(body[section])) {
      if (!known.some((f) => f.key === key)) errors.push(`Unknown setting: ${section}.${key}`);
    }
    for (const f of known) {
      if (!Object.prototype.hasOwnProperty.call(body[section], f.key)) continue;
      const out = f.rule(body[section][f.key]);
      if (out.error) {
        errors.push(out.error);
      } else {
        changes[f.column] = out.value;
        (sections[section] = sections[section] || {})[f.key] = out.value;
      }
    }
  }
  if (!errors.length && !Object.keys(changes).length) errors.push('Nothing to update: send at least one setting');
  return { errors, changes, sections };
}

/** Rules that involve more than one field. `merged` is the full row (camelCase DB row) after applying the change. */
function crossCheck(merged) {
  const errors = [];
  if (merged.advanceMinHours > merged.maxAdvanceDays * 24) {
    errors.push(`Advance reservation lead time (${merged.advanceMinHours} h) cannot be longer than the furthest pickup allowed (${merged.maxAdvanceDays} days)`);
  }
  if (merged.minBookingHours > merged.maxBookingDays * 24) {
    errors.push('Minimum booking duration cannot be longer than the maximum booking duration');
  }
  return errors;
}

/** The same field set, shaped for the API, from a camelCase database row. */
function rowToSettings(row) {
  const out = {};
  for (const s of SECTIONS) out[s] = {};
  for (const f of FIELDS) {
    const camel = f.column.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    let value = row[camel];
    if (value === undefined) value = null;
    out[f.section][f.key] = value;
  }
  out.general.logoUrl = row.logoUrl ?? null; // read-only here: changed only by the logo upload endpoints
  return out;
}

/** What booking and pricing code consumes: the same keys as config/booking.js, plus commission. */
function rowToBookingRules(row) {
  return {
    minHours: row.minBookingHours,
    maxDays: row.maxBookingDays,
    maxAdvanceDays: row.maxAdvanceDays,
    advanceMinHours: row.advanceMinHours,
    cancelMinHours: row.cancelMinHours,
    serviceFeePercent: row.serviceFeePercent,
    taxPercent: row.taxPercent,
    platformCommissionPercent: row.platformCommissionPercent,
  };
}

/** Only what any visitor may see: no commission, no notification switches, no admin details. */
function rowToPublicSettings(row) {
  return {
    platformName: row.platformName,
    websiteUrl: row.websiteUrl ?? null,
    description: row.description ?? null,
    logoUrl: row.logoUrl ?? null,
    contactEmail: row.contactEmail ?? null,
    contactPhone: row.contactPhone ?? null,
    contactHours: row.contactHours ?? null,
    address: row.address ?? null,
    currency: String(row.currency).trim(),
    defaultDailyRate: row.defaultDailyRate ?? null,
    serviceFeePercent: row.serviceFeePercent,
    taxPercent: row.taxPercent,
    booking: {
      minBookingHours: row.minBookingHours,
      maxBookingDays: row.maxBookingDays,
      maxAdvanceDays: row.maxAdvanceDays,
      advanceMinHours: row.advanceMinHours,
      cancelMinHours: row.cancelMinHours,
    },
  };
}

// Admin account (Security settings).
const profilePatch = (body) => {
  const b = isPlainObject(body) ? body : {};
  const errors = [];
  const changes = {};
  for (const key of Object.keys(b)) if (!['name', 'phone'].includes(key)) errors.push(`Unknown field: ${key}`);
  if (b.name !== undefined) {
    const out = text({ label: 'Name', min: 1, max: 120, nullable: false })(b.name);
    if (out.error) errors.push(out.error);
    else changes.name = out.value;
  }
  if (b.phone !== undefined) {
    const out = phone(b.phone);
    if (out.error) errors.push(out.error.replace('Contact phone', 'Phone'));
    else changes.phone = out.value;
  }
  if (!errors.length && !Object.keys(changes).length) errors.push('Nothing to update: send name and/or phone');
  return { errors, changes };
};

const passwordChange = (body) => {
  const b = isPlainObject(body) ? body : {};
  const errors = [];
  for (const key of Object.keys(b)) if (!['currentPassword', 'newPassword', 'confirmPassword'].includes(key)) errors.push(`Unknown field: ${key}`);
  if (typeof b.currentPassword !== 'string' || !b.currentPassword) errors.push('Current password is required');
  else if (b.currentPassword.length > 200) errors.push('Current password is incorrect');
  if (!v.isStrongPassword(b.newPassword)) errors.push('New password must be 8-72 characters and include a letter and a number');
  else if (b.newPassword === b.currentPassword) errors.push('New password must be different from the current password');
  if (b.confirmPassword !== undefined && b.confirmPassword !== b.newPassword) errors.push('New password and confirmation do not match');
  return errors;
};

module.exports = { SECTIONS, LIMITS, FIELDS, validatePatch, crossCheck, rowToSettings, rowToBookingRules, rowToPublicSettings, profilePatch, passwordChange };
