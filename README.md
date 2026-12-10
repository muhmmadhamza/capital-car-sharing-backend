# Capital Car Sharing - Backend

Node.js / Express API with PostgreSQL.

## Setup
1. `npm install`
2. Copy `.env.example` to `.env` and set your own values (database, `JWT_SECRET`, `CORS_ORIGIN`, `VERIFICATION_ENCRYPTION_KEY`).
3. `npm run db:create` then `npm run migrate`
4. `npm run dev` (development) or `npm start`

`npm run seed` / `npm run db:setup` create demo accounts with a known password. Never run them on a production database.
Back up the database and run `npm run migrate` before deploying new code (see SETTINGS.md).

## Migrations (src/database/migrations)
001_init, 002_password_reset_tokens, 003_customer_verification, 004_reservation_booking,
005_booking_status_workflow, 006_advance_reservations, 007_availability_block_reason, 008_platform_settings, 009_customer_status_history,
010_payments, 011_refunds_earnings

## Payments, refunds and partner earnings (PayPal)
Online payments (deposit / full / balance), admin refunds, the platform commission and the partners' earnings ledger are
implemented with PayPal's multiparty platform. Payments stay OFF until the PayPal variables in `.env.example` are set.
Setup, sandbox and webhook configuration, Apple Pay requirements, API list and known issues: see **PAYMENTS.md**.
Quick start: set the `PAYPAL_*` variables, `npm run migrate`, add the webhook (PAYMENTS.md section 5), connect a partner
(section 4), then `npm run paypal:sandbox-check -- <SELLER_MERCHANT_ID>`.

## Admin approval: what exists and what does not
- Cars: new cars are `pending`; admin can approve, reject or suspend. Only approved, active cars of active partners are public or bookable.
- Partners: statuses `pending`, `active`, `suspended`. Admin can activate or suspend.
- Customers: statuses `active`, `suspended`. Admin can suspend (a written reason is required), activate or reactivate. Every change is recorded in `customer_status_history`. See CUSTOMERS.md.
- Not implemented: new partners start as `active`; no partner reject, partner/car documents, car registration number,
  rejection reason or approval history; pending partners are not restricted; car approval transitions are not validated;
  editing an approved car does not return it to review.

## Tests
Unit: `npm run test:availability:unit`, `test:reservations:unit`, `test:advance:unit`, `test:settings:unit`,
`test:verification:unit`, `test:admin-customers:unit`, `test:availability:service`, and `node --test scripts/storage.unit.test.js`.
Payments: `npm run test:payments:unit`, `npm run test:payments` (database; PayPal simulated), `npm run paypal:sandbox-check` (real PayPal sandbox, needs credentials).
Admin customers (needs the database, not the API): `npm run test:admin-customers`.
Integration scripts need a test database; some also need the API running. Never point them at production.

Known out-of-date tests:
- `storage.unit.test.js`: one test fails because `cloudinary` is still listed in package.json.
- `test-reservations.js`: a parameter needs a `::varchar` cast.
- `test-settings.js`: uses a lead time above the 720 hour limit.
- `test-availability.js`: inserts bookings without newer required columns and ignores the `blockedDetails` field.
- `test-verification.js`: expects the wrong last four digits of its test document number.

## Other documents
BOOKING.md, ADVANCE.md, AVAILABILITY.md, SETTINGS.md, UPLOADS.md, VERIFICATION.md, CUSTOMERS.md

## API endpoints
| Method | Path |
|---|---|
| GET | `/api/health` |
| POST | `/api/auth/register` |
| POST | `/api/auth/login` |
| POST | `/api/auth/customer/register` |
| POST | `/api/auth/customer/login` |
| POST | `/api/auth/partner/register` |
| POST | `/api/auth/partner/login` |
| POST | `/api/auth/admin/login` |
| POST | `/api/auth/customer/forgot-password` |
| POST | `/api/auth/customer/reset-password` |
| POST | `/api/auth/partner/forgot-password` |
| POST | `/api/auth/partner/reset-password` |
| POST | `/api/auth/admin/forgot-password` |
| POST | `/api/auth/admin/reset-password` |
| GET | `/api/auth/me` |
| POST | `/api/auth/logout` |
| GET | `/api/customers/me` |
| PUT | `/api/customers/me` |
| GET | `/api/customers/me/reservations` |
| POST | `/api/customers/me/reservations/quote` |
| POST | `/api/customers/me/reservations` |
| GET | `/api/customers/me/reservations/:id` |
| POST | `/api/customers/me/reservations/:id/cancel` |
| GET | `/api/customer/verification` |
| POST | `/api/customer/verification` |
| PATCH | `/api/customer/verification` |
| GET | `/api/customer/verification/documents/:side` |
| GET | `/api/partners/me` |
| PUT | `/api/partners/me` |
| GET | `/api/partners/me/cars` |
| POST | `/api/partners/me/cars` |
| GET | `/api/partners/me/cars/:id` |
| PUT | `/api/partners/me/cars/:id` |
| DELETE | `/api/partners/me/cars/:id` |
| GET | `/api/partners/me/cars/:id/availability` |
| PUT | `/api/partners/me/cars/:id/availability` |
| GET | `/api/partners/me/reservations` |
| GET | `/api/partners/me/reservations/stats` |
| GET | `/api/partners/me/reservations/:id` |
| PATCH | `/api/partners/me/reservations/:id/approve` |
| PATCH | `/api/partners/me/reservations/:id/reject` |
| PATCH | `/api/partners/me/reservations/:id/complete` |
| POST | `/api/partners/me/cars/:id/images` |
| POST | `/api/partners/me/car-images` |
| GET | `/api/cars` |
| GET | `/api/cars/:id` |
| GET | `/api/cars/:id/availability` |
| GET | `/api/settings/public` |
| GET | `/api/admin/dashboard` |
| GET | `/api/admin/customers` |
| GET | `/api/admin/customers/:id` |
| GET | `/api/admin/customers/:id/reservations` |
| PATCH | `/api/admin/customers/:id/suspend` |
| PATCH | `/api/admin/customers/:id/activate` |
| PATCH | `/api/admin/customers/:id/reactivate` |
| GET | `/api/admin/partners` |
| GET | `/api/admin/cars` |
| GET | `/api/admin/reservations` |
| GET | `/api/admin/reservations/stats` |
| GET | `/api/admin/reservations/:id` |
| PATCH | `/api/admin/reservations/:id/status` |
| GET | `/api/admin/verifications` |
| GET | `/api/admin/verifications/:id` |
| GET | `/api/admin/verifications/:id/documents/:side` |
| PATCH | `/api/admin/verifications/:id/status` |
| GET | `/api/admin/settings` |
| PATCH | `/api/admin/settings` |
| PUT | `/api/admin/settings` |
| POST | `/api/admin/settings/logo` |
| DELETE | `/api/admin/settings/logo` |
| GET | `/api/admin/settings/profile` |
| PATCH | `/api/admin/settings/profile` |
| PUT | `/api/admin/settings/password` |
| PATCH | `/api/admin/cars/:id/approve` |
| PATCH | `/api/admin/cars/:id/reject` |
| PATCH | `/api/admin/cars/:id/suspend` |
| PATCH | `/api/admin/partners/:id/suspend` |
| PATCH | `/api/admin/partners/:id/activate` |
