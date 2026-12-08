# Reservation / Booking system (Part 1 + Part 2)

## Apply the database changes (non-destructive, in order)

```bash
cp .env.example .env        # then fill in your own values (DATABASE_URL, JWT_SECRET, ...)
npm install
npm run migrate             # runs every migration not yet applied, in filename order
```

Migrations are tracked, so running `npm run migrate` again is safe. **Back up the database first** (`pg_dump`).

| # | File | What it does to existing data |
|---|------|-------------------------------|
| 001-003 | existing | unchanged |
| 004 | `004_reservation_booking.sql` | Adds booking columns (reference, pick-up/return times, price breakdown), the `generate_booking_reference()` function, indexes and a database-level overlap guard. Existing reservations get a reference and `00:00` times. Nothing is deleted. |
| 005 | `005_booking_status_workflow.sql` | Status vocabulary becomes `pending, confirmed, completed, cancelled, rejected`. **Existing `upcoming` and `active` rows become `confirmed`** (they were already accepted bookings). Creates `reservation_status_history` and backfills one `system` row per existing booking. Recreates the overlap guard for `pending`+`confirmed`. If old data already contains overlapping bookings, the guard is skipped with a NOTICE instead of failing; the application still blocks double booking. |

Rollback: restore the backup (005 rewrites status values, so there is no automatic down-migration).

## Configuration (all optional, see `.env.example`)

`BOOKING_MIN_HOURS` (4), `BOOKING_MAX_DAYS` (30), `BOOKING_MAX_ADVANCE_DAYS` (365),
`BOOKING_CANCEL_MIN_HOURS` (24), `BOOKING_SERVICE_FEE_PERCENT` (0), `BOOKING_TAX_PERCENT` (0), `BOOKING_RATE_LIMIT_MAX` (60).

## Cancellation rules (proposed defaults, configurable)

No cancellation rules existed, so these were chosen as a starting point. Change them with the variables above:
a customer can cancel a **pending** booking any time before pick-up, and a **confirmed** booking until
`BOOKING_CANCEL_MIN_HOURS` (24) before pick-up. Started, completed, rejected and cancelled bookings cannot be cancelled by the customer.
No fees or refunds are modelled because payments are not connected yet.

## Status workflow

| From | To | Who |
|------|----|-----|
| pending | confirmed | partner (own cars), admin |
| pending | rejected (reason required) | partner (own cars), admin |
| pending / confirmed | cancelled | customer (own booking, rules above); admin (reason required) |
| confirmed | completed (only after pick-up time) | partner (own cars), admin |

Everything else is refused (409). Each change writes a row to `reservation_status_history` (who, role, when, reason).
Nothing completes a booking automatically; a partner or admin does it.

## API added in Part 2

Customer: `POST /api/customers/me/reservations/:id/cancel` `{reason?}`; `GET /api/customers/me/reservations/:id` now includes `history`, `canCancel`, `statusReason`.
Partner (own cars only): `GET /api/partners/me/reservations?status=&carId=&search=&limit=`, `GET .../stats`, `GET .../:id`,
`PATCH .../:id/approve`, `PATCH .../:id/reject {reason}`, `PATCH .../:id/complete`.
Admin: `GET /api/admin/reservations?status=&customerId=&carId=&partnerId=&search=`, `GET /api/admin/reservations/:id`, `PATCH /api/admin/reservations/:id/status {status, reason?}`.

## Tests (need a PostgreSQL database that has been migrated; they create and delete their own rows)

```bash
npm run test:reservations:unit   # pure rules, no database
npm run test:reservations        # Part 1 integration
npm run test:workflow            # Part 2 integration
```

## Admin bookings API (Admin Manage Bookings)

Every route is under `/api/admin`, needs a signed-in **admin** (the guard is `router.use(authenticate, authorize('admin'))`), and answers in the usual format: `{ success, data, meta? }`, or `{ success: false, message, errors? }`. No database migration is needed: reasons, the admin id, the previous and the new status and the time are already stored in `reservation_status_history`.

| Method and path | Purpose |
|---|---|
| `GET /reservations` | List. Query: `page`, `limit` (1-100), `status`, `search`, `customerId`, `carId`, `partnerId`, `bookingType` (standard / advance), `upcoming` (true / false). Newest first. `meta` = `{ page, limit, total, totalPages }`. |
| `GET /reservations/stats` | Counts per status (and advance counts). |
| `GET /reservations/:id` | Complete booking: dates, amounts, customer (name, email, phone, `customerVerificationStatus`), partner (company, name, email, phone, `partnerStatus`), car (make, model, year, type, seats, transmission, fuel, location, `carStatus`, `carApprovalStatus`), commission, the `payment` block and the full `history`. |
| `GET /reservations/:id/history` | Status history, oldest first. Each entry: `fromStatus`, `toStatus`, `changedBy` (admin id), `changedByName`, `changedByRole`, `reason`, `createdAt`. |
| `PATCH /reservations/:id/approve` | pending -> confirmed. Body `{ reason? }`. |
| `PATCH /reservations/:id/reject` | pending -> rejected. Body `{ reason }` (3-500 characters, required). |
| `PATCH /reservations/:id/cancel` | pending or confirmed -> cancelled. Body `{ reason }` (3-500 characters, required). |
| `PATCH /reservations/:id/status` | Same engine with a free target: `{ status: confirmed / completed / cancelled / rejected, reason? }`. `pending` is not a valid target. |

**Search** (`search=`) matches, case-insensitively: the booking id (`42` or `#42`), the booking reference, customer name and email, car (make + model), partner company and partner name, and the pickup location. `%` and `_` are taken literally.

**Payment block.** There is no payments table yet, so `payment` is display-only: `{ status: "not_connected", method: null, currency, message, amounts: { dailyPrice, rentalDays, subtotal, serviceFee, tax, total, commissionPercent, commissionAmount }, records: [] }`. A future payments module fills `records`. Nothing here charges, refunds or pays out.

**Status changes.** `approve`, `reject`, `cancel` and `status` all end in `reservationService.changeStatus()`: one transaction that locks the booking row, checks the transition and the reason, updates the status, releases the car's availability when the booking is cancelled or rejected, and writes the history row (admin id from the session, never from the body). Invalid steps answer 409 (for example approving a cancelled booking, or approving after the pickup time), a missing reason answers 422, an unknown booking 404, a non-admin 403, no or a bad token 401.

**Hook for a future notification module.** After a change commits, `services/bookingEvents.js` emits `booking.status_changed` (`{ reservationId, from, to, actor: { id, role }, reason, at }`) and, after a booking is made, `booking.created`. Nothing subscribes yet. A listener that fails is logged and can neither fail a booking change nor stop other listeners. The existing email calls in `notification.service.js` are unchanged.

Tests: `npm run test:admin-bookings:unit` (no database) and `npm run test:admin-bookings` (migrated PostgreSQL database; creates and removes its own `ab-test-*` rows).
