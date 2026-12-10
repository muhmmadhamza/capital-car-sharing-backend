-- Payment Management, core (PayPal multiparty). Additive only: no existing column or row is removed or repriced.

-- ---------------------------------------------------------------- currency of a booking's stored amounts
-- platform_settings.currency can be changed by an admin without converting prices, so a booking must remember the
-- currency it was made in before money can be taken for it. Existing rows get the currency the app shows today.
ALTER TABLE reservations ADD COLUMN currency CHAR(3);
UPDATE reservations SET currency = COALESCE((SELECT currency FROM platform_settings WHERE id = 1), 'USD');

-- Filled by the database, so the existing booking code and every other insert path stay unchanged.
CREATE OR REPLACE FUNCTION set_reservation_currency() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.currency IS NULL THEN
    NEW.currency := COALESCE((SELECT currency FROM platform_settings WHERE id = 1), 'USD');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_reservations_currency BEFORE INSERT ON reservations
  FOR EACH ROW EXECUTE FUNCTION set_reservation_currency();

-- Target of the composite foreign key below: a payment can only name the customer who owns the reservation.
ALTER TABLE reservations ADD CONSTRAINT reservations_id_customer_key UNIQUE (id, customer_id);

-- ---------------------------------------------------------------- each partner's PayPal seller account
CREATE TABLE partner_paypal_accounts (
  partner_id        INTEGER PRIMARY KEY REFERENCES partners (id) ON DELETE CASCADE,
  environment       VARCHAR(10) NOT NULL CHECK (environment IN ('sandbox', 'live')),
  merchant_id       VARCHAR(32),
  ready             BOOLEAN NOT NULL DEFAULT FALSE,   -- confirmed with PayPal: can receive payments through us
  card_enabled      BOOLEAN NOT NULL DEFAULT FALSE,
  apple_pay_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  verified_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (NOT ready OR (merchant_id IS NOT NULL AND verified_at IS NOT NULL))
);
CREATE UNIQUE INDEX idx_partner_paypal_merchant ON partner_paypal_accounts (environment, merchant_id) WHERE merchant_id IS NOT NULL;

-- ---------------------------------------------------------------- payments (one row per attempt)
-- Gateway references only. There is deliberately no column that could hold a card number or security code.
CREATE TABLE payments (
  id                  SERIAL PRIMARY KEY,
  reference           VARCHAR(40) NOT NULL UNIQUE,    -- our transaction reference, also sent to PayPal as custom_id
  reservation_id      INTEGER NOT NULL,
  customer_id         INTEGER NOT NULL REFERENCES users (id)    ON DELETE RESTRICT,
  partner_id          INTEGER NOT NULL REFERENCES partners (id) ON DELETE RESTRICT,
  purpose             VARCHAR(10) NOT NULL CHECK (purpose IN ('deposit', 'full', 'balance')),
  amount              NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  currency            CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  platform_fee_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (platform_fee_amount >= 0),
  method              VARCHAR(10) NOT NULL CHECK (method IN ('paypal', 'card', 'apple_pay')),
  status              VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'successful', 'failed', 'cancelled')),
  gateway             VARCHAR(10) NOT NULL DEFAULT 'paypal' CHECK (gateway = 'paypal'),
  gateway_environment VARCHAR(10) NOT NULL CHECK (gateway_environment IN ('sandbox', 'live')),
  seller_merchant_id  VARCHAR(32) NOT NULL,
  gateway_order_id    VARCHAR(64) UNIQUE,
  gateway_capture_id  VARCHAR(64) UNIQUE,
  gateway_status      VARCHAR(40),
  idempotency_key     VARCHAR(80) NOT NULL,
  failure_code        VARCHAR(80),
  needs_review        BOOLEAN NOT NULL DEFAULT FALSE,
  review_reason       VARCHAR(300),
  capture_started_at  TIMESTAMPTZ,
  paid_at             TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (reservation_id, customer_id) REFERENCES reservations (id, customer_id) ON DELETE RESTRICT,
  UNIQUE (customer_id, idempotency_key),
  CHECK (platform_fee_amount <= amount),
  CHECK (status <> 'successful' OR (gateway_capture_id IS NOT NULL AND paid_at IS NOT NULL))
);
-- At most one open attempt per booking, enforced by PostgreSQL: two tabs cannot both charge it.
CREATE UNIQUE INDEX idx_payments_one_pending ON payments (reservation_id) WHERE status = 'pending';
CREATE INDEX idx_payments_reservation  ON payments (reservation_id, id);
CREATE INDEX idx_payments_customer     ON payments (customer_id, created_at DESC);
CREATE INDEX idx_payments_partner      ON payments (partner_id, created_at DESC);
CREATE INDEX idx_payments_status       ON payments (status, created_at DESC);
CREATE INDEX idx_payments_needs_review ON payments (created_at DESC) WHERE needs_review;

-- ---------------------------------------------------------------- processed webhooks (duplicate protection)
CREATE TABLE payment_webhook_events (
  event_id    VARCHAR(80) PRIMARY KEY,
  event_type  VARCHAR(80) NOT NULL,
  payment_id  INTEGER REFERENCES payments (id) ON DELETE SET NULL,
  outcome     VARCHAR(20) NOT NULL CHECK (outcome IN ('processed', 'ignored')),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_payment_webhook_events_payment ON payment_webhook_events (payment_id);
