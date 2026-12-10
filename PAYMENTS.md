# Payment Management - PayPal (multiparty marketplace)

Gateway: **PayPal** Orders v2 and Payments v2 through the official `@paypal/paypal-server-sdk`; webhook verification and
seller onboarding use PayPal's official REST APIs. Braintree and Stripe are **not** used (Part 1 chose PayPal multiparty).
Nothing in the application simulates a payment: every result comes from PayPal or an error is returned.

Status: **sandbox-ready, not production-ready**. See "Known issues" at the end.

## 1. How money moves
1. An admin connects each partner's PayPal seller account (section 4). Only an account PayPal itself confirms can be paid.
2. Customer: `GET .../payment-options` -> the server returns what can be paid (deposit / full / balance) and the PayPal
   **public** client id for the browser SDK. The secret never leaves the server.
3. Customer: `POST .../payments {purpose, method}` + `Idempotency-Key`. The server calculates the amount and the platform
   commission, stores a `pending` payment and creates a PayPal order whose payee is the partner and whose `platform_fees`
   is our commission.
4. The buyer approves in PayPal's own checkout (button, hosted card fields, Apple Pay). Card numbers/CVV go to PayPal only.
5. Customer: `POST .../capture`. The server re-reads the order from PayPal and captures it. The payment becomes
   `successful` only if PayPal's capture matches our reference, amount, currency and seller.
6. The `PAYMENT.CAPTURE.*` webhook does the same check on its own, so a closed browser tab cannot lose a payment.
7. In the same database transaction that marks a payment successful, one **earnings ledger** entry is written.
8. Admin: `POST /api/admin/payments/:id/refunds` -> validated, sent to PayPal, confirmed by PayPal, then recorded
   (refund row + payment `refunded_amount` + negative ledger entry in one transaction).

## 2. Statuses
| Where | Values |
|---|---|
| Payment `status` | `pending`, `successful`, `failed`, `cancelled` |
| Payment `refundStatus` | `none`, `partially_refunded`, `refunded` (derived from `refundedAmount`) |
| Booking `paymentStatus` | `unpaid`, `partially_paid`, `paid`, `partially_refunded`, `refunded` |
| Refund `status` | `pending`, `successful`, `failed` |
Booking statuses (`pending/confirmed/completed/cancelled/rejected`) are unchanged. Payments are accepted only for
`confirmed` bookings (balance also for `completed`), in USD. The admin payment list accepts `status=refunded` and
`status=partially_refunded` as filters.

## 3. Business rules (what the code does, and what is still your decision)
- **Commission**: the booking's stored `commission_amount` (set from Admin > Settings when the booking was made). It is
  split across deposit and balance cumulatively, so the parts add up to the exact total. It is taken by PayPal as the
  platform fee at payment time.
- **Partner earnings** = amount paid - commission, per payment (ledger table `partner_earnings`). Refunds add negative entries.
- **Refund and commission** (`PAYMENT_REFUND_COMMISSION`, default `true`): commission is returned in proportion to every
  refund (a full refund returns exactly the commission taken). Set `false` if the partner should bear a whole refund.
- **Deposit**: `PAYMENT_DEPOSIT_PERCENT` (empty = deposits are not offered).
- **Service fee / tax**: `PAYMENT_SERVICE_FEE_RECIPIENT`, `PAYMENT_TAX_RECIPIENT` (`platform` or `partner`). A booking that
  carries a fee or tax is **refused** until these are set. Nothing is guessed.
- **Payouts do not exist yet.** Every ledger row stays `payout_status = 'unpaid'`; the database refuses `paid` without a
  payout date, and no code sets it.
- No cancellation-refund policy is automated. Refunds are an admin decision (no fee schedule was provided).

## 4. Gateway setup (sandbox)
1. Apply for / use PayPal's multiparty platform (Part 1). In the PayPal developer dashboard create a **sandbox** REST app.
   Put its client id and secret in `.env` as `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET`. Your platform's merchant id and
   BN code (from PayPal after approval) go in `PAYPAL_PARTNER_MERCHANT_ID` / `PAYPAL_BN_CODE`. Leave `PAYPAL_ENVIRONMENT`
   empty or `sandbox`.
2. `npm run migrate`.
3. Webhooks - see section 5. Put the webhook id in `PAYPAL_WEBHOOK_ID`.
4. Connect a partner: `POST /api/admin/partners/:id/paypal/onboarding-link` -> the partner opens the returned URL and
   completes PayPal onboarding (use a sandbox business account) -> `POST /api/admin/partners/:id/paypal/verify
   {"merchantId":"<seller merchant id>"}`. The server asks PayPal for the seller's status and accepts it only if payments
   are receivable, the email is confirmed, consent was granted and the account came from that partner's own link.
5. Run the real sandbox check (no money moves): `npm run paypal:sandbox-check -- <SELLER_MERCHANT_ID>`.
6. Live: set `PAYPAL_ENVIRONMENT=live` with live credentials, a live webhook, and re-onboard partners in live. Sandbox and
   live payments are never mixed (each payment records its environment).

### Card payments
Set `PAYPAL_CARDS_ENABLED=true` only after PayPal has enabled advanced card processing for the platform. A card is offered
for a partner only when PayPal reports that seller's `CUSTOM_CARD_PROCESSING` capability as ACTIVE. Card numbers are typed
into PayPal's hosted fields in the browser and never reach this API (requests containing card fields are rejected).
3-D Secure results are checked before capture; a failed authentication is never captured.

### Apple Pay - eligibility and configuration (disabled until all of this is true)
Apple Pay is **not offered** unless `PAYPAL_APPLE_PAY_ENABLED=true` **and** PayPal reports the partner's `APPLE_PAY`
capability as ACTIVE. Per PayPal's multiparty documentation you need:
1. To be an approved PayPal partner with Apple Pay enabled for the platform; sellers onboarded with product
   `PAYMENT_METHODS` and capability `APPLE_PAY` (the onboarding link adds these when the flag is on).
2. A supported seller country (PayPal lists: Australia, Austria, Belgium, Bulgaria, Canada, China, Cyprus, Czech Republic,
   Denmark, Estonia, Finland, France, Germany, Greece, Hong Kong, Hungary, Ireland, Italy, Japan, Latvia, Liechtenstein,
   Lithuania, Luxembourg, Malta, Netherlands, Norway, Poland, Portugal, Romania, Singapore, Slovakia, Slovenia, Spain,
   Sweden, United Kingdom, United States). Check the live list with PayPal before relying on it.
3. The website domain that shows the button: host Apple's domain-association file at
   `https://<domain>/.well-known/apple-developer-merchantid-domain-association` (HTTPS, no redirects, served as
   `application/octet-stream`), then register the domain with PayPal (`POST /v1/customer/wallet-domains`,
   `provider_type: APPLE_PAY`, with a `PayPal-Auth-Assertion` for the seller).
4. In the browser: PayPal JS SDK with `components=applepay`, check `paypal.Applepay().config().isEligible` and
   `ApplePaySession.canMakePayments()` (Safari on iOS 12.1+/macOS 10.14.1+ or the latest Apple Pay SDK elsewhere).
   Apple Pay supports one-time payments with the payer present.
This backend does not register domains or serve the association file; do that on the website host. **Apple Pay has not
been tested here and must not be advertised as working until a sandbox payment succeeds on your domain.**

## 5. Webhook configuration
Endpoint: `POST https://<your-api-domain>/api/webhooks/paypal` (HTTPS, public, no login; authenticity comes from PayPal's
signature). In the PayPal developer dashboard (app > Webhooks > Add webhook) subscribe to:
`CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.PENDING`, `PAYMENT.CAPTURE.DENIED`,
`PAYMENT.CAPTURE.DECLINED`, `PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.CAPTURE.REVERSED`, `PAYMENT.REFUND.COMPLETED`,
`PAYMENT.REFUND.PENDING`, `PAYMENT.REFUND.FAILED`, `MERCHANT.PARTNER-CONSENT.REVOKED`.
Copy the **Webhook ID** into `PAYPAL_WEBHOOK_ID`. The server (1) verifies the signature with PayPal's
`verify-webhook-signature` API using the exact bytes received, (2) ignores event ids it has already processed, (3) re-reads
the order / refund from PayPal and trusts that, not the payload, (4) records the event and its effect in one transaction.
Unverifiable events get 400; PayPal outages get 502 so PayPal retries. Local testing needs a public tunnel
(for example ngrok) because PayPal must reach the URL.
A refund made directly in the PayPal dashboard is recorded here as `source = external`. A reversal (dispute/chargeback)
sets `needs_review` on the payment for a person to decide.

## 6. Environment variables (names only; values go in `.env`, never in code or the frontend)
`PAYPAL_ENVIRONMENT`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_PARTNER_MERCHANT_ID`, `PAYPAL_BN_CODE`,
`PAYPAL_WEBHOOK_ID`, `PAYPAL_CARDS_ENABLED`, `PAYPAL_APPLE_PAY_ENABLED`, `PAYMENT_DEPOSIT_PERCENT`,
`PAYMENT_SERVICE_FEE_RECIPIENT`, `PAYMENT_TAX_RECIPIENT`, `PAYMENT_REFUND_COMMISSION`, `PAYMENT_RATE_LIMIT_MAX`.
Without the first four, payments are OFF (logged at startup); the rest of the API is unaffected.

## 7. Database migrations
`010_payments.sql`: `reservations.currency` (+ trigger), `partner_paypal_accounts`, `payments`, `payment_webhook_events`.
`011_refunds_earnings.sql`: `payments.refunded_amount` (CHECK <= amount), `refunds`, `partner_earnings` (+ backfill of
payments already captured). Run `npm run migrate`; each file runs in a transaction. Back up first.
Key guarantees enforced by PostgreSQL itself: one open payment attempt per booking; one open refund per payment;
a payment must belong to the reservation's customer (composite FK); refunds can never exceed the captured amount;
one ledger entry per payment and per refund; no card columns exist.

## 8. API
All responses: `{success, data, meta?}`; errors `{success:false, message, errors?}`. Money fields are numbers in USD.
**Customer** (Bearer token, role customer; someone else's booking/payment is a 404):
| Method & path | Purpose |
|---|---|
| `GET /api/customers/me/reservations/:id/payment-options` | payable amounts, methods, public PayPal ids |
| `POST /api/customers/me/reservations/:id/payments` | start a payment. Body `{purpose: deposit\|full\|balance, method: paypal\|card\|apple_pay}`; header `Idempotency-Key` (16-80 chars). Other fields -> 422 |
| `POST /api/customers/me/payments/:id/capture` | take the money after the buyer approved |
| `POST /api/customers/me/payments/:id/verify` | re-check with PayPal |
| `POST /api/customers/me/payments/:id/cancel` | abandon an open attempt |
| `GET /api/customers/me/payments?reservationId&status&page&limit` | payment history |
| `GET /api/customers/me/payments/:id` | details with booking totals and refunds |
**Admin** (role admin):
| Method & path | Purpose |
|---|---|
| `GET /api/admin/payments?status&method&reservationId&customerId&partnerId&needsReview&reference&page&limit` | transaction list |
| `GET /api/admin/payments/:id` | details: fee, seller, refunds, ledger entries, webhook events |
| `POST /api/admin/payments/:id/refunds` | refund. Body `{amount?, reason}` (amount omitted = everything still refundable); header `Idempotency-Key` |
| `GET /api/admin/refunds?status&paymentId&reservationId&source&page&limit` | refund history |
| `GET /api/admin/refunds/:id` | refund details |
| `POST /api/admin/refunds/:id/verify` | settle a pending refund with PayPal |
| `GET /api/admin/earnings[?partnerId=N]` | commission and earnings totals (one partner's ledger with `partnerId`) |
| `GET /api/admin/partners/:id/paypal`, `POST .../paypal/onboarding-link`, `POST .../paypal/verify` | partner PayPal account |
| `GET /api/admin/reservations/:id` | (existing) now includes `payment.records` and the real payment status |
**Partner** (role partner, own data only):
| Method & path | Purpose |
|---|---|
| `GET /api/partners/me/earnings` | totals per currency: gross, commission, net, unpaid, paid out |
| `GET /api/partners/me/earnings/history` | every ledger entry (payments and refunds) |
| `GET /api/partners/me/earnings/bookings` | earnings per booking |
| `GET /api/partners/me/earnings/bookings/:id` | one booking's entries |
**PayPal -> us:** `POST /api/webhooks/paypal` (signature-verified, no login).

Refund validation: payment must be `successful`; amount > 0, at most 2 decimals, not above the amount still refundable
(422 otherwise); reason 3-500 characters; one refund in flight per payment (409); same Idempotency-Key replays the same
refund (200) and never sends a second request to PayPal; PayPal-Request-Id is stable per refund.

## 9. Tests
- `npm run test:payments:unit`: money rules and configuration (no database).
- `npm run test:payments`: real app over HTTP + real PostgreSQL, **PayPal simulated at the network layer**. It proves this
  backend's behaviour; it does not prove PayPal accepts the requests.
- `npm run paypal:sandbox-check -- <SELLER_MERCHANT_ID>`: **real PayPal sandbox calls** (credentials, seller status, order
  creation and idempotency, capture refused without approval, forged webhook rejected). Moves no money.
A complete real sandbox payment and refund additionally needs a buyer to approve the order in a browser (sandbox personal
account), which requires the frontend or the PayPal sandbox checkout page.

## 10. Known issues
- Not verified against live PayPal: all gateway behaviour was exercised against simulated responses (PayPal's sandbox was not
  reachable from the build environment and no credentials/merchant approval were available). Run the sandbox check and a
  browser sandbox payment + refund before relying on it. Exact PayPal field behaviour for card fields and Apple Pay, and
  for `platform_fees` on refunds, is unverified.
- PayPal approval for multiparty, partners' countries (Part 1: Pakistan is not on PayPal's payout list) and Apple Pay
  eligibility are business/merchant prerequisites outside the code.
- Partner payouts, notifications and the frontend checkout are not part of this backend delivery.
- A refund PayPal reports as PENDING stays pending until a webhook or `POST /admin/refunds/:id/verify`.
- Reversals/disputes are flagged (`needs_review`) rather than automated.
- `npm audit` reports pre-existing advisories in `nodemailer`, `multer`, `body-parser` (not touched here).
