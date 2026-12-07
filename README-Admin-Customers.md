# Capital Car Sharing: Admin Manage Customers

This release completes the Admin "Manage Customers" module (backend API plus admin console screens).
It does not start any other module and does not remove existing functionality.

## 1. What was implemented

| Area | What the admin can do |
| --- | --- |
| Customer list | View all customers (name, email, phone, registered date, verification status, account status, booking count). |
| Search | By name, email or phone, case-insensitive. `%` and `_` are treated as plain characters. A phone search also matches across formats (`0300 111` finds `+92 300 111 ...`, minimum 3 digits). |
| Filters | Account status (`all`, `active`, `suspended`) and verification status (`all`, `not_submitted`, `pending_review`, `approved`, `rejected`, `resubmission_required`). Filters combine with search. |
| Pagination | `page` and `limit` (1 to 100, default 20). Totals and page count come from the server. |
| Customer details | Profile, verification summary (no document numbers or date of birth), booking counts, current suspension (reason, who, when), full status history. |
| Booking history | The customer's bookings, with a booking-status filter and paging. |
| Suspend | Requires a written reason (3 to 500 characters). Suspended customers cannot sign in and are signed out at their next request. Existing bookings are not cancelled. |
| Activate / Reactivate | Suspended to active, optional reason. Both are the same transition and are recorded under their own name in the history. |
| Safety | Every endpoint is admin-only. A second admin acting on stale data gets a clear 409 message. Only `role = customer` rows can be read or changed (admin or partner ids return 404). Every status change is stored in an append-only history table. |

There is no separate customers table. A customer is a `users` row with `role = 'customer'`; account status is `users.status`,
which login and `authenticate` already enforce.

## 2. Setup

### Backend (`capital-car-sharing-backend`)
1. `npm install`
2. Copy `.env.example` to `.env` and fill it in (`JWT_SECRET` and the database settings are required). The ZIP does **not** contain your `.env`; keep your existing one.
3. Back up the database, then `npm run migrate`. This applies `009_customer_status_history.sql` (the only new migration). For a brand-new database use `npm run db:setup`.
4. `npm run dev` (or `npm start`).

### Frontend (`src`)
The frontend ZIP contains the `src/` folder only (that is what was supplied; there was no `package.json` or Next.js config to package).
1. Replace your project's `src/` with this one (or copy over the 14 files listed below).
2. Make sure `NEXT_PUBLIC_API_URL` points at the backend, for example `http://localhost:5000/api`, and `NEXT_PUBLIC_SITE_URL` is set as before.
3. `npm install` then `npm run build` (or `npm run dev`) in your frontend project.

### Tests
- `npm run test:admin-customers:unit` (10 pure tests, no database)
- `npm run test:admin-customers` (needs the migrated database; creates its own `ac-test-*@example.test` data and removes it; refuses to run with `NODE_ENV=production`)
- Existing suites are unchanged: see `README.md`.

## 3. Test results: what was actually run, and what was not

Environment note: this verification ran in a sandbox with **no network, so `npm install` was not possible**. The packages
`express`, `pg`, `bcryptjs`, `jsonwebtoken`, `dotenv`, `next` and `react` were therefore not installed. That decides what could and could not be run.

### Run here, passed
| Check | Result |
| --- | --- |
| Both patches applied to the supplied ZIPs | Clean (no rejects) |
| Migrations 001 to 009 on an empty PostgreSQL 16 database | All 9 apply without error. Re-running 009 by hand fails with "already exists", which is expected; `migrate.js` skips applied files. |
| `node --check` on all backend `src/` and `scripts/` files | 0 syntax errors |
| Relative `require()` resolution (319 requires) | 0 unresolved |
| `adminCustomers.unit.test.js` | 10 / 10 passed (run with an empty `pg`/`dotenv` stand-in, since these tests are pure) |
| Other existing unit suites that load without packages (verification 17, advance 11, reservation 13, settings 33) | All passed |
| Service-level tests on real PostgreSQL with seeded data (33 customers, 3 bookings, verification rows, one legacy-suspended customer) | **41 / 41 passed** (details below) |
| TypeScript check of the whole frontend `src/`, original versus patched | The patch introduces no new errors in services, types or features, and no unresolved internal imports. The only new messages are caused by the missing `react`/`next` type packages (for example "children missing", implicit `any` on `e`). |

The 41 service checks covered: list and total, newest-first order, admin and partner excluded, search by name, email and
phone (international and local), `%`, `_` and SQL-injection-style input, account-status filter, every verification filter,
combined filters, pagination (4 pages, 10/10/10/3, no overlap, filters kept, limit capped at 100), details (profile,
verification summary, booking counts, legacy suspension without reason, 404 for unknown, admin and partner ids), booking
history (all, filtered, empty, 404), suspend without reason (422), suspend (history, suspension block), suspend again (409),
reactivate, activate, activate when active (409), a full suspend/activate/suspend/reactivate cycle with history order,
counts following changes, no cross-role writes, refusal of non-admin actors (403), and the history table rejecting a
suspension row without a reason.

The test stand-in for `pg` sends each statement to the real database through `psql`. It proves the SQL and the logic; it does
not prove concurrent behaviour (two admins at once relies on `SELECT ... FOR UPDATE` and was not exercised).

### NOT run here (do not treat as passed)
| Item | Why |
| --- | --- |
| `npm run test:admin-customers` (the 153-check integration test through the real router and auth) | Needs `express`, `bcryptjs`, `jsonwebtoken`, which are not installed here. |
| Real HTTP checks of the 13 scenarios (401/403 on admin customer APIs, login, verification, booking over HTTP) | Same reason, plus no running server. The guard is verified by reading the code: `admin.routes.js` applies `authenticate` and `authorize('admin')` before mounting `/customers`, so no token gives 401 and a customer or partner token gives 403. |
| Existing integration suites (settings, reservations, verification, workflow, advance, upload, availability management) | Need the API packages. The patch changes none of the auth, login, verification or booking files; the only existing backend files touched are `admin.controller.js`, `admin.routes.js`, `admin.service.js`, `models/constants.js`. |
| Frontend `npm run build` (`next build`) and browser/visual checks | Needs `next`, `react` and the project's `package.json`, which was not in the frontend ZIP. |

Run these on your machine before deploying: `npm run test:admin-customers`, the existing suites in `README.md`, and `npm run build` in the frontend.

## 4. Changed files

### Backend
| Status | File |
| --- | --- |
| New | `src/database/migrations/009_customer_status_history.sql` |
| New | `src/services/adminCustomer.service.js` |
| New | `src/controllers/adminCustomer.controller.js` |
| New | `src/routes/adminCustomer.routes.js` |
| New | `src/validators/adminCustomer.js` |
| New | `scripts/adminCustomers.unit.test.js` |
| New | `scripts/test-admin-customers.js` |
| New | `CUSTOMERS.md` |
| Modified | `src/routes/admin.routes.js` (`/customers` now mounts the new router) |
| Modified | `src/controllers/admin.controller.js` (old `customers` handler removed; the new router serves the same path) |
| Modified | `src/services/admin.service.js` (`listCustomers` delegates to the new service, same output) |
| Modified | `src/models/constants.js` (two new lists) |
| Modified | `package.json` (two new test scripts), `README.md` |

### Frontend (`src/`)
| Status | File |
| --- | --- |
| New | `components/admin/customers/CustomerBookingHistory.tsx` |
| Modified | `components/admin/DashboardView.tsx` |
| Modified | `components/admin/customers/CustomersView.tsx`, `CustomerDetailsView.tsx`, `useCustomerActions.tsx` |
| **Removed** | `components/admin/customers/EditCustomerModal.tsx` (the "edit contact details" dialog). In the supplied code its API calls, `updateCustomer` and `updateCustomerStatus`, were placeholders that always answered "unavailable", and the backend has no endpoint for editing a customer's name, email or phone, so it never worked. Nothing references it any more. Editing customer details is not part of this module's scope and is not implemented. |
| Modified | `features/admin/filters.ts`, `features/admin/status.ts` |
| Modified | `services/admin/api-repository.ts`, `contracts.ts`, `customer.service.ts`, `services/api/admin.service.ts` |
| Modified | `types/admin.ts`, `types/api.ts` |

## 5. Database migration
`009_customer_status_history.sql`: one new table, `customer_status_history` (customer, action, from/to status, reason,
admin, time), two indexes and CHECK constraints (valid transition, reason required to suspend, reason at most 500 characters).
It is additive: no existing table, column or row is changed. Rollback is `DROP TABLE customer_status_history;` (the history is lost, customer statuses are not).

## 6. Known issues
1. **Not verified end to end here** (see section 3): the HTTP integration suite, the existing integration suites and the frontend build still need to be run on a machine with `npm install`.
2. **`scripts/test-availability.js` is stale** (schema drift). The previous run reported it fails identically on the original ZIP; it was not rewritten and was not run here.
3. **`scripts/storage.unit.test.js` "no Cloudinary left in code, config or dependencies" fails on the original ZIP too** (this was reproduced here). `cloudinary` is still listed in `package.json`, and `README.md` and `package-lock.json` mention it. Unrelated to customers, left unchanged.
4. **Dashboard key name.** The dashboard card "Suspended customers" reads `attention.inactiveCustomers`. That value is computed in the frontend from the customer list, not returned by `GET /admin/dashboard`, so it is correct; only the key name is older than the label. Not renamed, to avoid touching the shared dashboard contract.
5. **The dashboard and some admin screens load whole lists** page by page (100 per request) to compute counts. The loader (`services/api/paginate.ts`) stops after 20 pages, so with more than 2,000 customers (or partners, cars, reservations) those dashboard counts would be too low. The customer list screen itself is not affected: it uses server-side paging and server-side totals. Move the dashboard counts to the API before the customer base gets that large.
6. **The frontend ZIP has no `package.json` or Next.js config**, so it cannot be built on its own. It is the `src/` folder as supplied, with the patch applied.
7. **ZIP contents:** `.env`, `node_modules`, build output and `.git` are excluded. `uploads/` and `private-uploads/` are included empty (`.gitkeep` only).
