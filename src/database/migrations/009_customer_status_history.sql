-- Admin Manage Customers: account status history.
-- Additive and non-destructive: one new table. No existing table, column or row is touched.
--
-- The CURRENT account status of a customer stays where it already is and is already enforced by login and by
-- `authenticate`: users.status ('active' | 'suspended'). This table is the append-only record of every change an
-- admin makes to it: which admin, which customer, what was done, why, and when. Rows are only ever inserted.
--
--   suspended    active    -> suspended   (a reason is required)
--   activated    suspended -> active      (reason optional)
--   reactivated  suspended -> active      (reason optional)
--
-- 'activated' and 'reactivated' are the same transition; they are two names so the history records which action the
-- admin chose. Today every customer is active from registration, so there is no other starting state.
--
-- The suspension reason, who suspended and when are read from the latest 'suspended' row (see adminCustomer.service.js),
-- the same way reservations read their latest status reason, so nothing is stored twice.
-- Only customers are ever written here; that is enforced by the service (the status change itself is limited to
-- users.role = 'customer'), because a foreign key cannot check the role.

CREATE TABLE customer_status_history (
  id          SERIAL PRIMARY KEY,
  customer_id INTEGER      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  action      VARCHAR(20)  NOT NULL CHECK (action IN ('suspended', 'activated', 'reactivated')),
  from_status VARCHAR(20)  NOT NULL CHECK (from_status IN ('active', 'suspended')),
  to_status   VARCHAR(20)  NOT NULL CHECK (to_status   IN ('active', 'suspended')),
  reason      TEXT,
  -- The admin who did it. NULL only if that admin account was deleted later.
  changed_by  INTEGER      REFERENCES users (id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  -- The action and the two statuses must agree, so a row can never describe an impossible change.
  CONSTRAINT chk_customer_status_transition CHECK (
    (action = 'suspended' AND from_status = 'active'    AND to_status = 'suspended') OR
    (action IN ('activated', 'reactivated') AND from_status = 'suspended' AND to_status = 'active')
  ),
  -- Suspending always needs a written reason.
  CONSTRAINT chk_customer_suspension_reason CHECK (
    action <> 'suspended' OR (reason IS NOT NULL AND LENGTH(BTRIM(reason)) > 0)
  ),
  CONSTRAINT chk_customer_status_reason_length CHECK (reason IS NULL OR CHAR_LENGTH(reason) <= 500)
);

-- "History of this customer, newest first" (profile page) and "what did this admin do" (audit).
CREATE INDEX idx_customer_status_history_customer ON customer_status_history (customer_id, id DESC);
CREATE INDEX idx_customer_status_history_admin    ON customer_status_history (changed_by);
