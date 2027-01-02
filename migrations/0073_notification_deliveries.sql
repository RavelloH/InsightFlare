-- What has to leave for a channel, written before the rule moves on.
CREATE TABLE notification_deliveries (
  id TEXT PRIMARY KEY,
  -- One logical triggering of a rule; a run that is done again adds nothing.
  event_key TEXT NOT NULL,
  team_id TEXT NOT NULL,
  -- Neither rule nor channel is a foreign key: the record outlives both.
  rule_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  -- Nothing queued for an old target goes to a new one.
  target_version INTEGER NOT NULL,

  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN (
      'pending', 'sending', 'accepted', 'failed', 'unknown', 'canceled'
    )),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_token TEXT,
  lease_until INTEGER,
  result_json TEXT NOT NULL DEFAULT '{}',

  type TEXT NOT NULL,
  content_json TEXT NOT NULL,
  data_json TEXT NOT NULL,

  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,

  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_notification_deliveries_event
  ON notification_deliveries(event_key, channel_id);

CREATE INDEX idx_notification_deliveries_due
  ON notification_deliveries(status, next_attempt_at);

CREATE INDEX idx_notification_deliveries_rule
  ON notification_deliveries(rule_id, created_at);

CREATE INDEX idx_notification_deliveries_team
  ON notification_deliveries(team_id, created_at);

CREATE INDEX idx_notification_deliveries_expires
  ON notification_deliveries(expires_at);
