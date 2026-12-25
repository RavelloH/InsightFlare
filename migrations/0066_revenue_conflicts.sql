-- Purchases and refunds that were rejected because their event, order or refund
-- ID was already recorded with other content, so that the site can find them.
CREATE TABLE revenue_conflicts (
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  event_id TEXT NOT NULL,
  event_name_id INTEGER NOT NULL CHECK (event_name_id IN (-1, -2)),
  order_id TEXT NOT NULL,
  -- Only refunds have one; it identifies the refund recorded before.
  refund_id TEXT,
  currency TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  -- Set once a manager ignores it; the same content stays ignored.
  dismissed_at INTEGER,
  PRIMARY KEY (site_pk, event_id)
);
CREATE INDEX idx_revenue_conflicts_time ON revenue_conflicts(site_pk, occurred_at);
CREATE INDEX idx_revenue_conflicts_order ON revenue_conflicts(site_pk, order_id);
