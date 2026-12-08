# Admin Manage Bookings (backend)

Setup: `cp .env.example .env` (fill values), `npm install`, `npm run migrate` (no new migration in this module).
API documentation: see the "Admin bookings API" section of BOOKING.md.

Tests:
- `npm run test:admin-bookings:unit` (no database)
- `npm run test:admin-bookings` (migrated PostgreSQL database; creates and removes `ab-test-*` rows)
- Regression: `test:reservations`, `test:workflow`, `test:advance`, `test:availability`, `test:settings`, `test:admin-customers`

Changed: src/services/reservation.service.js, src/routes/admin.routes.js, src/controllers/admin.controller.js, src/validators/index.js, package.json, BOOKING.md
New: src/validators/adminReservation.js, src/services/bookingEvents.js, src/utils/adminBooking.js, scripts/adminBookings.unit.test.js, scripts/test-admin-bookings.js

Notification hook: services/bookingEvents.js emits booking.created and booking.status_changed after commit. Nothing subscribes yet.
Known: admin approval does not re-check that the car/partner is still active. Payment block is display-only (no payments table).
