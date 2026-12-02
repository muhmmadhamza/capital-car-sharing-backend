-- Admin Settings.
-- One new table (`platform_settings`, always exactly one row) plus three additive columns on existing tables.
-- No existing data is changed or dropped.
--
-- The row is NOT inserted here. The API creates it the first time it is needed (settings.service.js), copying the
-- current BOOKING_* environment values, so a deployment that already tuned those variables keeps behaving exactly
-- as before. After that first read the database is the source of truth and the variables are no longer consulted
-- (they remain the fallback only while this table does not exist yet).

CREATE TABLE platform_settings (
  id                          SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1), -- single-row table

  -- general
  platform_name               VARCHAR(120) NOT NULL DEFAULT 'Capital Car Sharing'
                              CHECK (char_length(btrim(platform_name)) >= 2),
  website_url                 VARCHAR(300),
  description                 VARCHAR(1000),
  logo_url                    TEXT,
  contact_email               VARCHAR(254),
  contact_phone               VARCHAR(30),
  contact_hours               VARCHAR(120),
  address                     VARCHAR(300),

  -- booking rules (same meaning and bounds as config/booking.js)
  min_booking_hours           INTEGER NOT NULL DEFAULT 4   CHECK (min_booking_hours   BETWEEN 1 AND 24),
  max_booking_days            INTEGER NOT NULL DEFAULT 30  CHECK (max_booking_days    BETWEEN 1 AND 366),
  max_advance_days            INTEGER NOT NULL DEFAULT 365 CHECK (max_advance_days    BETWEEN 1 AND 730),
  advance_min_hours           INTEGER NOT NULL DEFAULT 24  CHECK (advance_min_hours   BETWEEN 1 AND 720),
  cancel_min_hours            INTEGER NOT NULL DEFAULT 24  CHECK (cancel_min_hours    BETWEEN 0 AND 720),

  -- pricing
  currency                    CHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  default_daily_rate          NUMERIC(12, 2) CHECK (default_daily_rate IS NULL OR default_daily_rate > 0),
  service_fee_percent         NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (service_fee_percent         BETWEEN 0 AND 100),
  tax_percent                 NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (tax_percent                 BETWEEN 0 AND 100),
  platform_commission_percent NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (platform_commission_percent BETWEEN 0 AND 100),

  -- notifications (email is the only channel; sending also needs SMTP_HOST, which is an environment setting)
  email_notifications_enabled  BOOLEAN NOT NULL DEFAULT TRUE,
  customer_booking_emails      BOOLEAN NOT NULL DEFAULT TRUE,
  partner_booking_emails       BOOLEAN NOT NULL DEFAULT TRUE,
  customer_verification_emails BOOLEAN NOT NULL DEFAULT TRUE,

  updated_by                  INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- An advance reservation must be possible at all: its minimum lead time has to fit inside the booking horizon.
  CONSTRAINT chk_platform_settings_advance_fits CHECK (advance_min_hours <= max_advance_days * 24)
);

-- Commission is recorded on each reservation when it is made, so changing the percentage later never rewrites history.
-- It is computed on the rental subtotal and is NOT added to what the customer pays (total_price is unchanged, and
-- chk_reservations_total_matches still holds). Existing reservations get 0.
ALTER TABLE reservations
  ADD COLUMN commission_percent NUMERIC(5, 2)  NOT NULL DEFAULT 0 CHECK (commission_percent BETWEEN 0 AND 100),
  ADD COLUMN commission_amount  NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (commission_amount >= 0);

-- Set when a user changes their password from inside the app. Sessions (tokens) issued before it stop working.
ALTER TABLE users
  ADD COLUMN password_changed_at TIMESTAMPTZ;
