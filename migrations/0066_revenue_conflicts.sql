-- Purchases and refunds that were rejected because their event, order or refund
-- ID was already recorded with other content, so that the site can find them.
-- One row per rejected content: retries of it stay one row, ignored or not.
CREATE TABLE revenue_conflicts (
  id INTEGER PRIMARY KEY,
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  event_name_id INTEGER NOT NULL CHECK (event_name_id IN (-1, -2)),
  order_id TEXT NOT NULL,
  -- Empty for purchases.
  refund_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  -- The purchase or refund it was rejected for; NULL if it was another event.
  recorded_event_id TEXT,
  -- Set once a manager ignores it.
  dismissed_at INTEGER,
  UNIQUE (site_pk, order_id, event_name_id, refund_id, currency, amount_minor)
);
CREATE INDEX idx_revenue_conflicts_time ON revenue_conflicts(site_pk, occurred_at);
