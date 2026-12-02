# Capital Car Sharing — API

Node.js / Express / PostgreSQL backend for Capital Car Sharing (customers, partners and admins).

## Setup

```bash
npm install
cp .env.example .env        # then fill in the values (never commit .env)
npm run db:create           # first time only: creates the database
npm run migrate             # applies every migration in src/database/migrations (001 … 008)
npm run seed                # optional: demo/admin data
npm run dev                 # or: npm start
```

**Always run `npm run migrate` before starting a new version of the code.** Migration 008 adds `users.password_changed_at`,
which the authentication middleware reads on every request.

## Configuration

All settings are environment variables; `.env.example` lists each one with a comment. The ones the Admin Settings
module cares about:

| Variable | Why |
|---|---|
| `PUBLIC_BASE_URL` | Public address of this API. The uploaded logo's URL is built from it. |
| `UPLOAD_DIR`, `UPLOAD_MAX_FILE_SIZE_MB` | Where logos and car photos are stored and how large they may be. |
| `CORS_ORIGIN` | The web app's address (comma separated for several). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Outgoing email. **Without `SMTP_HOST` no email is sent**, whatever the notification switches say; the admin sees a warning in Settings. |
| `BOOKING_*`, `SERVICE_FEE_PERCENT`, `TAX_PERCENT` | Only used to create the first settings row and as a fallback before migration 008 exists. After an admin saves settings, the database is the source of truth. |

## Admin Settings

See [SETTINGS.md](SETTINGS.md) for the endpoints, fields and rules. In short: one `platform_settings` row, managed through
`/api/admin/settings` (general, booking, pricing, notifications), `/api/admin/settings/logo`,
`/api/admin/settings/profile` and `/api/admin/settings/password`; a safe public subset is at `/api/settings/public`.

## Tests

| Command | Needs |
|---|---|
| `npm run test:settings:unit` | nothing (pure logic) |
| `npm run test:verification:unit`, `test:availability:unit`, `test:availability:service`, `test:reservations:unit`, `test:advance:unit` | nothing (pure logic) |
| `npm run test:settings`, `test:reservations`, `test:workflow`, `test:advance`, `test:availability`, `test:availability:manage`, `test:verification`, `test:upload` | a migrated PostgreSQL database and the API configured in `.env` |

## Other documents

[BOOKING.md](BOOKING.md) · [ADVANCE.md](ADVANCE.md) · [AVAILABILITY.md](AVAILABILITY.md) · [UPLOADS.md](UPLOADS.md) · [VERIFICATION.md](VERIFICATION.md) · [SETTINGS.md](SETTINGS.md)
