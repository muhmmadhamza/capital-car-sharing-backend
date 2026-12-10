-- Payment Management, part 2B: refunds and partner earnings. Additive only.

-- Running total of money returned for a payment, kept in the same transaction as the refund that returned it.
-- The CHECK makes "refund more than was captured" impossible even if application code had a bug.
ALTER TABLE payments
  ADD COLUMN refunded_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  ADD CONSTRAINT chk_payments_refunded_within_amount CHECK (refunded_amount <= amount);

-- ---------------------------------------------------------------- refunds (one row per refund attempt, append-only history)
CREATE TABLE refunds (
  id                         SERIAL PRIMARY KEY,
  reference                  VARCHAR(40) NOT NULL UNIQUE,   -- sent to PayPal as invoice_id / custom_id
  payment_id                 INTEGER NOT NULL REFERENCES payments (id) ON DELETE RESTRICT,
  reservation_id             INTEGER NOT NULL REFERENCES reservations (id) ON DELETE RESTRICT,
  customer_id                INTEGER NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  partner_id                 INTEGER NOT NULL REFERENCES partners (id) ON DELETE RESTRICT,
  amount                     NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  currency                   CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  platform_fee_refund_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (platform_fee_refund_amount >= 0),
  reason                     VARCHAR(500) NOT NULL CHECK (char_length(btrim(reason)) >= 3),
  status                     VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'successful', 'failed')),
  source                     VARCHAR(10) NOT NULL DEFAULT 'admin' CHECK (source IN ('admin', 'external')),
  requested_by               INTEGER REFERENCES users (id) ON DELETE SET NULL,
  idempotency_key            VARCHAR(80),
  gateway_refund_id          VARCHAR(64) UNIQUE,
  gateway_status             VARCHAR(40),
  failure_code               VARCHAR(80),
  completed_at               TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (requested_by, idempotency_key),
  CHECK (platform_fee_refund_amount <= amount),
  CHECK (status <> 'successful' OR (gateway_refund_id IS NOT NULL AND completed_at IS NOT NULL))
);
-- At most one refund in flight per payment, enforced by PostgreSQL.
CREATE UNIQUE INDEX idx_refunds_one_pending ON refunds (payment_id) WHERE status = 'pending';
CREATE INDEX idx_refunds_payment     ON refunds (payment_id, id);
CREATE INDEX idx_refunds_reservation ON refunds (reservation_id);
CREATE INDEX idx_refunds_status      ON refunds (status, created_at DESC);

-- ---------------------------------------------------------------- partner earnings ledger
-- One row per captured payment and one per completed refund (negative). Never updated except payout_status, which
-- only a payout module may set to 'paid'; there is no payout feature yet, so every row stays 'unpaid'.
--   gross_amount       money the customer paid (negative for a refund)
--   commission_amount  the platform's part of it (platform fee taken by PayPal for us)
--   partner_amount     what the partner earns = gross - commission
CREATE TABLE partner_earnings (
  id                SERIAL PRIMARY KEY,
  partner_id        INTEGER NOT NULL REFERENCES partners (id)     ON DELETE RESTRICT,
  reservation_id    INTEGER NOT NULL REFERENCES reservations (id) ON DELETE RESTRICT,
  payment_id        INTEGER NOT NULL REFERENCES payments (id)     ON DELETE RESTRICT,
  refund_id         INTEGER REFERENCES refunds (id)               ON DELETE RESTRICT,
  entry_type        VARCHAR(10) NOT NULL CHECK (entry_type IN ('payment', 'refund')),
  currency          CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  gross_amount      NUMERIC(12, 2) NOT NULL,
  commission_amount NUMERIC(12, 2) NOT NULL,
  partner_amount    NUMERIC(12, 2) NOT NULL,
  payout_status     VARCHAR(10) NOT NULL DEFAULT 'unpaid' CHECK (payout_status IN ('unpaid', 'paid')),
  paid_at           TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (partner_amount = gross_amount - commission_amount),
  CHECK ((entry_type = 'payment' AND refund_id IS NULL AND gross_amount > 0)
      OR (entry_type = 'refund'  AND refund_id IS NOT NULL AND gross_amount < 0)),
  CHECK (payout_status = 'unpaid' OR paid_at IS NOT NULL)
);
-- A payment is counted once and a refund is counted once, whatever runs twice (retries, webhooks, concurrent calls).
CREATE UNIQUE INDEX idx_earnings_one_per_payment ON partner_earnings (payment_id) WHERE entry_type = 'payment';
CREATE UNIQUE INDEX idx_earnings_one_per_refund  ON partner_earnings (refund_id)  WHERE entry_type = 'refund';
CREATE INDEX idx_earnings_partner     ON partner_earnings (partner_id, created_at DESC);
CREATE INDEX idx_earnings_reservation ON partner_earnings (reservation_id);

-- Payments captured before this migration (sandbox only so far) get their ledger entry.
INSERT INTO partner_earnings (partner_id, reservation_id, payment_id, entry_type, currency, gross_amount, commission_amount, partner_amount, created_at)
SELECT partner_id, reservation_id, id, 'payment', currency, amount, platform_fee_amount, amount - platform_fee_amount, COALESCE(paid_at, created_at)
FROM payments WHERE status = 'successful';
