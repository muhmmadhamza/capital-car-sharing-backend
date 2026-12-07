# Admin: Manage Customers

There is no separate customers table. A customer is a `users` row with `role = 'customer'`.
Account status is `users.status` (`active` or `suspended`); login and `authenticate` already enforce it.
Verification is `customer_verifications`; bookings are `reservations`. The only new storage is
`customer_status_history` (migration `009_customer_status_history.sql`), an append-only record of every status change.

All endpoints are under `/api/admin`, so they need a signed-in **admin** (`authenticate` + `authorize('admin')`).
No token gives 401; a customer or partner token gives 403. Responses use the usual `{ success, data, meta }` envelope.

## Endpoints

| Method and path | Purpose |
| --- | --- |
| `GET /customers` | Page of customers. Query: `page`, `limit` (1 to 100, default 20), `search`, `status` (`all`, `active`, `suspended`), `verificationStatus` (`all`, `not_submitted`, `pending_review`, `approved`, `rejected`, `resubmission_required`). Returns `data.customers`, `data.counts` (`active`, `suspended` for all customers) and `meta`. |
| `GET /customers/:id` | Full profile: account, verification summary, booking counts, current suspension, status history. 404 if the id is not a customer. |
| `GET /customers/:id/reservations` | The customer's bookings (the booking module's admin list for that customer). Query: `page`, `limit`, `status`, `bookingType`, `upcoming`. |
| `PATCH /customers/:id/suspend` | Body `{ "reason": "..." }`, required, 3 to 500 characters. 409 if already suspended. |
| `PATCH /customers/:id/activate` | Body `{ "reason"?: "..." }`. Suspended to active. 409 if already active. |
| `PATCH /customers/:id/reactivate` | Same transition as `activate`; recorded as `reactivated`. |

Suspend, activate and reactivate return `data.customer` (the updated profile).

## Search
`search` matches name, email and phone (case-insensitive, `%` and `_` are literal). A search made only of digits and
phone punctuation also compares digits, so `0300 111` finds `+92 300 111 2222`. Needs at least 3 digits.

## What a suspension does
- The customer cannot log in (403) and a token issued earlier stops working on the next request.
- Their bookings are **not** changed: pending and confirmed bookings keep holding their cars until an admin or partner acts on them.
  The profile shows how many are open (`bookings.open`).
- The reason is internal. The customer only sees that the account is suspended.

## History
`customer_status_history`: `customer_id`, `action` (`suspended`, `activated`, `reactivated`), `from_status`, `to_status`,
`reason`, `changed_by` (the admin, taken from the session, never from the request), `created_at`.
The database requires a reason for `suspended` and checks that the action matches the two statuses.
A customer suspended before this migration has no history row; the profile shows the suspension without a reason.

## Not exposed on purpose
The profile shows a verification summary only. Date of birth, legal name and document numbers stay on the
verification review page (`/api/admin/verifications/:id`), which logs document views.

## Tests
`npm run test:admin-customers:unit` (validation and filters, no database) and
`npm run test:admin-customers` (real database; walks the real admin router; creates and removes its own `ac-test-*` data).
