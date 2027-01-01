-- Places notifications can be sent to, owned by a team or by one person.
CREATE TABLE notification_channels (
  id TEXT PRIMARY KEY,
  team_id TEXT,
  user_id TEXT,
  created_by_user_id TEXT,

  name TEXT NOT NULL
    CHECK (length(trim(name)) BETWEEN 1 AND 120),
  provider TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1
    CHECK (enabled IN (0, 1)),

  -- Encrypted provider settings; only the hint may be shown.
  config_encrypted TEXT NOT NULL,
  target_hint TEXT NOT NULL DEFAULT '',
  -- Moves on every write.
  config_version INTEGER NOT NULL DEFAULT 1,
  -- Moves when messages start going somewhere else.
  target_version INTEGER NOT NULL DEFAULT 1,

  scope_json TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT '',
  time_zone TEXT NOT NULL DEFAULT '',
  disclosure TEXT NOT NULL DEFAULT 'summary'
    CHECK (disclosure IN ('alert', 'summary', 'full')),

  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),

  CHECK ((team_id IS NULL) <> (user_id IS NULL)),
  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX idx_notification_channels_team
  ON notification_channels(team_id, enabled);

CREATE INDEX idx_notification_channels_user
  ON notification_channels(user_id, enabled);

-- Which channels a rule sends to, written with its recipient_json. The channel
-- key has no ON DELETE action: a referenced channel cannot be deleted, and
-- deleting a team still removes both sides in one statement.
CREATE TABLE notification_rule_channel_refs (
  rule_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  PRIMARY KEY (rule_id, channel_id),
  FOREIGN KEY (rule_id) REFERENCES notification_rules(id) ON DELETE CASCADE,
  FOREIGN KEY (channel_id) REFERENCES notification_channels(id)
);

CREATE INDEX idx_notification_rule_channel_refs_channel
  ON notification_rule_channel_refs(channel_id);

-- A rule refers to channels of its own team only. Checked here because the
-- team of a rule or its channels can change between the read and the write.
CREATE TRIGGER notification_rule_channel_refs_same_team
BEFORE INSERT ON notification_rule_channel_refs
WHEN EXISTS (
  SELECT 1
  FROM notification_channels AS channel
  JOIN notification_rules AS rule ON rule.id = NEW.rule_id
  WHERE channel.id = NEW.channel_id AND channel.team_id IS NOT rule.team_id
)
BEGIN
  SELECT RAISE(ABORT, 'notification channel belongs to another team');
END;

CREATE TRIGGER notification_rules_channel_refs_team_change
BEFORE UPDATE OF team_id ON notification_rules
WHEN NEW.team_id IS NOT OLD.team_id AND EXISTS (
  SELECT 1 FROM notification_rule_channel_refs WHERE rule_id = OLD.id
)
BEGIN
  SELECT RAISE(ABORT, 'notification rule still refers to channels of its team');
END;
