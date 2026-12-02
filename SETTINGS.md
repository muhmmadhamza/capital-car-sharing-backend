# Admin Settings (backend)

One table, `platform_settings` (migration `008`), always exactly one row. Managed by `services/settings.service.js`.
All `/api/admin/*` routes require an admin token (`authenticate` + `authorize('admin')`).

## Before you deploy
1. Run `npm run migrate` **before** starting the new code. Migration 008 also adds `users.password_changed_at`, which
   `middleware/auth.js` now reads on every request: starting the new code on an un-migrated database makes every
   authenticated request fail.
2. First start creates the settings row from the current `BOOKING_*` variables, so behaviour does not change until an
   admin saves something. After that the variables are ignored (see `.env.example`).
3. Booking emails need an email server (`SMTP_*`). Without one nothing is sent; the admin sees a warning.

## Endpoints
| Method | Path | Purpose |
|---|---|---|
| GET | `/api/admin/settings` | Read all settings + `meta` (updatedAt/updatedBy, `emailProviderConfigured`, `limits`) + `warnings` |
| PATCH (or PUT) | `/api/admin/settings` | Partial update. Body: `{ general?, booking?, pricing?, notifications? }` |
| POST | `/api/admin/settings/logo` | Upload logo, multipart field `image` (JPG/PNG/WebP, content-checked) |
| DELETE | `/api/admin/settings/logo` | Remove logo |
| GET / PATCH | `/api/admin/settings/profile` | Admin's own `name` / `phone` |
| PUT | `/api/admin/settings/password` | `{ currentPassword, newPassword, confirmPassword? }`; returns a fresh `token` |
| GET | `/api/settings/public` | No login. Safe subset: name, contact, logo, currency, rate, fee/tax, booking limits |

## Fields
- **general**: `platformName`, `websiteUrl`, `description`, `contactEmail`, `contactPhone`, `contactHours`, `address` (read-only: `logoUrl`)
- **booking**: `minBookingHours` 1-24, `maxBookingDays` 1-366, `maxAdvanceDays` 1-730, `advanceMinHours` 1-720, `cancelMinHours` 0-720
- **pricing**: `currency` (ISO 4217), `defaultDailyRate` (or null), `serviceFeePercent`, `taxPercent`, `platformCommissionPercent` (0-100, 2 decimals)
- **notifications**: `emailEnabled`, `customerBookingEmails`, `partnerBookingEmails`, `customerVerificationEmails`

Validation errors are `422` with `{ success:false, message, errors:[...] }`. Unknown keys are refused.

## How settings are used
- Booking window, maximum/minimum duration, advance lead time and horizon, cancellation cut-off, service fee and tax are read
  by `reservation.service.js` on every quote/create/status change (cached up to 10 s per process; a save applies at once in
  the process that handled it).
- Commission is a percentage of the rental **subtotal**, stored on each booking (`commission_percent`, `commission_amount`) at
  creation. It does not change what the customer pays and is never shown to customers or partners (admin reservation views only).
- `defaultDailyRate` is stored and published only; nothing in the backend applies it automatically.
- Password reset emails are not affected by notification switches (account recovery must always work).
- Changing the password ends the admin's other sessions (tokens older than `password_changed_at` are refused).

## Tests
- `npm run test:settings:unit` - pure logic, no database.
- `npm run test:settings` - real PostgreSQL (needs migration 008); restores the settings row afterwards.
