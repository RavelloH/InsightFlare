-- Mail of a rule to the own address of a member, written before it is sent.
CREATE TABLE notification_account_emails (
  -- Also the idempotency key of the request.
  id TEXT PRIMARY KEY,
  -- The inbox message this is the mail of.
  message_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  -- The address at the time; nothing queued for it goes to another one.
  address TEXT NOT NULL,

  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN (
      'pending', 'sending', 'accepted', 'failed', 'unknown', 'canceled'
    )),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_token TEXT,
  lease_until INTEGER,
  result_json TEXT NOT NULL DEFAULT '{}',

  content_json TEXT NOT NULL,
  -- The request as it was first sent; never changed afterwards.
  request_json TEXT,

  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,

  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_notification_account_emails_message
  ON notification_account_emails(message_id);

CREATE INDEX idx_notification_account_emails_due
  ON notification_account_emails(status, next_attempt_at);

CREATE INDEX idx_notification_account_emails_team
  ON notification_account_emails(team_id, created_at);

CREATE INDEX idx_notification_account_emails_user
  ON notification_account_emails(user_id);

CREATE INDEX idx_notification_account_emails_expires
  ON notification_account_emails(expires_at);

-- For channels that are mail: the request as it was first sent.
ALTER TABLE notification_deliveries ADD COLUMN request_json TEXT;
