CREATE TABLE ai_cf_connections (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  zone_id TEXT NOT NULL,
  token_ciphertext TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  capability_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  retry_at_ms INTEGER NOT NULL DEFAULT 0,
  UNIQUE (team_id, zone_id)
);

CREATE TABLE ai_cf_sites (
  site_pk INTEGER PRIMARY KEY REFERENCES site_identities(site_pk),
  site_id TEXT NOT NULL UNIQUE REFERENCES sites(id) ON DELETE CASCADE,
  reset_hour INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE ai_cf_hosts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_pk INTEGER NOT NULL REFERENCES ai_cf_sites(site_pk) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES ai_cf_connections(id) ON DELETE CASCADE,
  hostname TEXT NOT NULL,
  first_hour INTEGER NOT NULL,
  primary_from_hour INTEGER,
  end_hour INTEGER,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  initial_hour INTEGER NOT NULL,
  recent_backfill_hour INTEGER NOT NULL,
  backfill_hour INTEGER NOT NULL,
  next_run_at_ms INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  lease_until_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  CHECK (end_hour IS NULL OR end_hour >= first_hour)
);

CREATE UNIQUE INDEX idx_ai_cf_active_host ON ai_cf_hosts(site_pk, hostname) WHERE active = 1;
CREATE INDEX idx_ai_cf_host_due ON ai_cf_hosts(next_run_at_ms) WHERE active = 1;
CREATE INDEX idx_ai_cf_host_conn ON ai_cf_hosts(connection_id);

CREATE TABLE ai_cf_hour_state (
  host_id INTEGER NOT NULL REFERENCES ai_cf_hosts(id) ON DELETE CASCADE,
  hour_bucket INTEGER NOT NULL,
  active_revision INTEGER,
  coverage_from_ms INTEGER,
  coverage_until_ms INTEGER,
  observed_at_ms INTEGER,
  sampling TEXT CHECK (sampling IN ('sampled', 'unknown')),
  last_attempt_at_ms INTEGER NOT NULL,
  last_attempt TEXT NOT NULL CHECK (last_attempt IN ('published', 'unobserved', 'truncated', 'failed')),
  PRIMARY KEY (host_id, hour_bucket)
);

CREATE TABLE ai_cf_hour_blocks (
  host_id INTEGER NOT NULL REFERENCES ai_cf_hosts(id) ON DELETE CASCADE,
  hour_bucket INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  block_id INTEGER NOT NULL,
  client_id INTEGER NOT NULL,
  verification INTEGER NOT NULL,
  status INTEGER NOT NULL,
  path_prefix TEXT NOT NULL,
  path_min TEXT,
  path_max TEXT,
  paths_json TEXT,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  response_bytes_sum INTEGER NOT NULL CHECK (response_bytes_sum >= 0),
  response_bytes_count INTEGER NOT NULL CHECK (response_bytes_count BETWEEN 0 AND request_count),
  PRIMARY KEY (host_id, hour_bucket, revision, block_id)
);

INSERT OR IGNORE INTO scheduled_task_schedule_state (task_key, enabled, next_run_at, schedule_anchor_at)
VALUES ('ai_requests_sync', 1, 0, unixepoch());
