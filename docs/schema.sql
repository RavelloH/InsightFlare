-- D1 schema (generated). Do not edit by hand; run `pnpm run generate:schema`

-- Complete initialization for a new empty D1 database, including seed data and migration history.

CREATE TABLE account_action_tokens (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('team_invite', 'password_reset')),
  token_hash TEXT NOT NULL UNIQUE,
  team_id TEXT,
  user_id TEXT,
  email TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_by_user_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by_user_id TEXT,
  revoked_at INTEGER,
  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (used_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX idx_account_action_tokens_email
  ON account_action_tokens(email, type, created_at DESC);
CREATE INDEX idx_account_action_tokens_expires
  ON account_action_tokens(expires_at);
CREATE INDEX idx_account_action_tokens_team
  ON account_action_tokens(team_id, type, created_at DESC);
CREATE INDEX idx_account_action_tokens_user
  ON account_action_tokens(user_id, type, created_at DESC);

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
  next_complete_hour INTEGER,
  CHECK (end_hour IS NULL OR end_hour >= first_hour)
);

CREATE UNIQUE INDEX idx_ai_cf_active_host ON ai_cf_hosts(site_pk, hostname) WHERE active = 1;
CREATE INDEX idx_ai_cf_host_conn ON ai_cf_hosts(connection_id);
CREATE INDEX idx_ai_cf_host_due ON ai_cf_hosts(next_run_at_ms) WHERE active = 1;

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

CREATE TABLE ai_cf_sites (
  site_pk INTEGER PRIMARY KEY REFERENCES site_identities(site_pk),
  site_id TEXT NOT NULL UNIQUE REFERENCES sites(id) ON DELETE CASCADE,
  reset_hour INTEGER NOT NULL DEFAULT 0,
  settings_nonce TEXT NOT NULL DEFAULT ''
);

CREATE TABLE ai_cf_source_changes (
  host_id INTEGER NOT NULL REFERENCES ai_cf_hosts(id) ON DELETE CASCADE,
  from_hour INTEGER NOT NULL,
  is_primary INTEGER NOT NULL CHECK (is_primary IN (0,1)),
  PRIMARY KEY (host_id, from_hour)
);

CREATE TABLE ai_request_buffer_cleanup (
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk),
  generation INTEGER NOT NULL CHECK (generation > 0),
  retry_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_pk, generation)
);

CREATE INDEX idx_ai_request_cleanup_due ON ai_request_buffer_cleanup(retry_at);

CREATE TABLE ai_request_hostnames (
  id INTEGER PRIMARY KEY,
  site_pk INTEGER NOT NULL REFERENCES ai_request_server_sites(site_pk) ON DELETE CASCADE,
  hostname TEXT NOT NULL,
  UNIQUE(site_pk, hostname),
  UNIQUE(site_pk, id)
);

CREATE TABLE ai_request_server_batches (
  site_pk INTEGER NOT NULL REFERENCES ai_request_server_sites(site_pk) ON DELETE CASCADE,
  batch_id INTEGER NOT NULL,
  hour_bucket INTEGER NOT NULL,
  digest TEXT NOT NULL,
  block_count INTEGER NOT NULL CHECK (block_count > 0),
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  published_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_pk, batch_id)
);

CREATE TABLE ai_request_server_hour_issues (
  site_pk INTEGER NOT NULL REFERENCES ai_request_server_sites(site_pk) ON DELETE CASCADE,
  hour_bucket INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  issue TEXT NOT NULL CHECK (issue = 'batch_conflict'),
  recorded_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_pk, hour_bucket)
);

CREATE TABLE ai_request_server_sites (
  site_pk INTEGER PRIMARY KEY REFERENCES site_identities(site_pk),
  site_id TEXT NOT NULL UNIQUE REFERENCES sites(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
  closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
  reset_at_ms INTEGER NOT NULL DEFAULT 0,
  recover_after INTEGER
);

CREATE INDEX idx_ai_request_recovery ON ai_request_server_sites(recover_after)
  WHERE recover_after IS NOT NULL;

CREATE TABLE ai_requests_hourly (
  site_pk INTEGER NOT NULL,
  hour_bucket INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source = 'server'),
  hostname_id INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  block_id INTEGER NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  client_id INTEGER NOT NULL,
  verification INTEGER NOT NULL,
  status INTEGER NOT NULL CHECK (status BETWEEN 100 AND 599),
  method INTEGER NOT NULL,
  content_type INTEGER NOT NULL,
  cache_status INTEGER NOT NULL,
  path_prefix TEXT NOT NULL,
  path_min TEXT,
  path_max TEXT,
  paths_json TEXT,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  response_bytes_sum INTEGER NOT NULL CHECK (response_bytes_sum >= 0),
  response_bytes_count INTEGER NOT NULL CHECK (response_bytes_count BETWEEN 0 AND request_count),
  duration_ms_sum INTEGER NOT NULL CHECK (duration_ms_sum >= 0),
  duration_ms_count INTEGER NOT NULL CHECK (duration_ms_count BETWEEN 0 AND request_count),
  UNIQUE (site_pk, hour_bucket, source, hostname_id, batch_id, block_id),
  FOREIGN KEY (site_pk, hostname_id) REFERENCES ai_request_hostnames(site_pk, id) ON DELETE CASCADE,
  FOREIGN KEY (site_pk, batch_id) REFERENCES ai_request_server_batches(site_pk, batch_id) ON DELETE CASCADE,
  CHECK ((path_min IS NULL) = (path_max IS NULL))
);

CREATE TABLE analysis_definitions (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}',
  config_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  archived_at INTEGER
);

CREATE INDEX idx_analysis_definitions_site_archived
  ON analysis_definitions(site_id, archived_at);
CREATE INDEX idx_analysis_definitions_site_kind
  ON analysis_definitions(site_id, kind);

CREATE TABLE annotations (
  id TEXT PRIMARY KEY NOT NULL,
  site_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  source TEXT NOT NULL DEFAULT 'manual',
  external_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_by_user_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX idx_annotations_external
  ON annotations(site_id, source, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX idx_annotations_site_time
  ON annotations(site_id, occurred_at, id);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  site_ids_json TEXT NOT NULL DEFAULT '[]',
  created_by_user_id TEXT,
  expires_at INTEGER,
  revoked_at INTEGER,
  revoked_by_user_id TEXT,
  rotated_from_key_id TEXT,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (revoked_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (rotated_from_key_id) REFERENCES api_keys(id) ON DELETE SET NULL
);

CREATE INDEX idx_api_keys_active
  ON api_keys(team_id, revoked_at, expires_at);

CREATE TABLE archive_objects (
  archive_key TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  start_hour INTEGER NOT NULL,
  end_hour INTEGER NOT NULL,
  granularity TEXT NOT NULL,
  format TEXT NOT NULL,
  row_count INTEGER NOT NULL DEFAULT 0,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk)
);

CREATE INDEX idx_archive_objects_site_pk_hour
  ON archive_objects(site_pk, start_hour, end_hour);

CREATE TABLE configs (
  config_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE "dashboards" (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  team_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'team')),
  name TEXT NOT NULL
    CHECK (length(trim(name)) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT ''
    CHECK (length(description) <= 2000),
  icon TEXT NOT NULL DEFAULT ''
    CHECK (length(icon) <= 64),
  -- Cards with bindings plus defaults and layout. The application contract
  -- for config_version validates it.
  config_json TEXT NOT NULL
    CHECK (length(CAST(config_json AS BLOB)) <= 1048576),
  config_version INTEGER NOT NULL DEFAULT 1
    CHECK (config_version >= 1),
  -- Optimistic concurrency token incremented on every write.
  revision INTEGER NOT NULL DEFAULT 1
    CHECK (revision >= 1),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (team_id IS NOT NULL OR visibility = 'private'),
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
);

CREATE INDEX idx_dashboards_owner_team_updated
  ON dashboards(owner_user_id, team_id, updated_at DESC, id DESC);
CREATE INDEX idx_dashboards_team_visibility_updated
  ON dashboards(team_id, visibility, updated_at DESC, id DESC);

CREATE TABLE event_dirty_hours (
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  hour_bucket INTEGER NOT NULL CHECK (hour_bucket >= 0),
  PRIMARY KEY (site_pk, hour_bucket)
) WITHOUT ROWID;

CREATE TABLE event_hourly_aggregation_state (
  site_pk INTEGER PRIMARY KEY REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  aggregated_until_hour INTEGER,
  lag_hours INTEGER NOT NULL DEFAULT 12 CHECK (lag_hours >= 0),
  schema_version INTEGER NOT NULL DEFAULT 4,
  claim_hour INTEGER,
  claim_mode TEXT CHECK (claim_mode IN ('advance', 'repair')),
  claim_token TEXT,
  lease_expires_at INTEGER,
  fact_revision INTEGER NOT NULL DEFAULT 0 CHECK (fact_revision >= 0),
  step INTEGER NOT NULL DEFAULT 0 CHECK (step >= 0),
  phase TEXT CHECK (phase IN ('compute', 'catalog', 'publish')),
  cursor_occurred_at INTEGER,
  cursor_event_pk INTEGER,
  checkpoint_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(checkpoint_json) AND json_type(checkpoint_json) = 'object'),
  last_served_at INTEGER,
  last_run_at INTEGER,
  last_success_at INTEGER,
  last_error TEXT,
  backoff_until INTEGER,
  CHECK ((claim_token IS NULL AND claim_hour IS NULL AND claim_mode IS NULL AND lease_expires_at IS NULL AND phase IS NULL)
    OR (claim_token IS NOT NULL AND claim_hour IS NOT NULL AND claim_mode IS NOT NULL AND lease_expires_at IS NOT NULL AND phase IS NOT NULL)),
  CHECK ((cursor_occurred_at IS NULL) = (cursor_event_pk IS NULL))
);

CREATE TABLE event_hourly_rollups (
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  event_name_id INTEGER NOT NULL,
  name_owner_scope INTEGER GENERATED ALWAYS AS (CASE WHEN event_name_id < 0 THEN 0 ELSE site_pk END) VIRTUAL,
  hour_bucket INTEGER NOT NULL CHECK (hour_bucket >= 0),
  event_count INTEGER NOT NULL CHECK (event_count >= 0),
  count_complete INTEGER NOT NULL DEFAULT 0 CHECK (count_complete IN (0, 1)),
  field_stats_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(field_stats_json) AND json_type(field_stats_json) = 'object'),
  field_stats_complete INTEGER NOT NULL DEFAULT 0 CHECK (field_stats_complete IN (0, 1)),
  numeric_stats_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(numeric_stats_json) AND json_type(numeric_stats_json) = 'object'),
  coverage_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(coverage_json) AND json_type(coverage_json) = 'object'),
  input_cutoff_ms INTEGER NOT NULL,
  aggregated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  schema_version INTEGER NOT NULL DEFAULT 4,
  PRIMARY KEY (site_pk, event_name_id, hour_bucket),
  FOREIGN KEY (name_owner_scope, event_name_id) REFERENCES event_names(owner_scope, id)
) WITHOUT ROWID;

CREATE INDEX idx_event_hourly_rollups_hour ON event_hourly_rollups(site_pk, hour_bucket, event_name_id);

CREATE TABLE event_names (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_pk INTEGER REFERENCES site_identities(site_pk),
  owner_scope INTEGER GENERATED ALWAYS AS (coalesce(site_pk, 0)) VIRTUAL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK ((id < 0 AND site_pk IS NULL AND substr(name, 1, 1) IN ('@', '#'))
      OR (id > 0 AND site_pk IS NOT NULL AND site_pk > 0)),
  UNIQUE (owner_scope, id),
  UNIQUE (owner_scope, name)
);

CREATE TABLE event_payload_indexes (
  id INTEGER PRIMARY KEY,
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  event_name_id INTEGER NOT NULL,
  name_owner_scope INTEGER GENERATED ALWAYS AS (CASE WHEN event_name_id < 0 THEN 0 ELSE site_pk END) VIRTUAL,
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 1024 AND substr(path, 1, 1) = '/'),
  value_type INTEGER NOT NULL CHECK (value_type IN (1, 2)),
  index_kind TEXT NOT NULL DEFAULT 'scalar_btree' CHECK (index_kind = 'scalar_btree'),
  status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate', 'evaluating', 'effective', 'deprecated')),
  policy TEXT NOT NULL DEFAULT 'auto' CHECK (policy IN ('auto', 'pinned', 'disabled')),
  physical_status TEXT NOT NULL DEFAULT 'absent' CHECK (physical_status IN ('absent', 'creating', 'ready', 'dropping', 'error')),
  physical_index_name TEXT UNIQUE,
  definition_version INTEGER NOT NULL DEFAULT 1 CHECK (definition_version >= 1),
  definition_hash TEXT,
  observed_requests INTEGER NOT NULL DEFAULT 0 CHECK (observed_requests >= 0),
  observed_sql_statements INTEGER NOT NULL DEFAULT 0 CHECK (observed_sql_statements >= 0),
  observed_sql_rows_read INTEGER NOT NULL DEFAULT 0 CHECK (observed_sql_rows_read >= 0),
  observed_index_plan_uses INTEGER NOT NULL DEFAULT 0 CHECK (observed_index_plan_uses >= 0),
  estimated_saved_rows INTEGER NOT NULL DEFAULT 0 CHECK (estimated_saved_rows >= 0),
  observed_build_rows_written INTEGER NOT NULL DEFAULT 0 CHECK (observed_build_rows_written >= 0),
  observation_buckets_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(observation_buckets_json) AND json_type(observation_buckets_json) = 'object'),
  first_observed_at INTEGER,
  last_observed_at INTEGER,
  last_evaluated_at INTEGER,
  next_evaluate_at INTEGER,
  phase_changed_at INTEGER,
  index_created_at INTEGER,
  index_dropped_at INTEGER,
  cooldown_until INTEGER,
  last_error_code TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (site_pk, event_name_id, path, value_type, index_kind),
  FOREIGN KEY (name_owner_scope, event_name_id) REFERENCES event_names(owner_scope, id)
);

CREATE INDEX idx_event_payload_indexes_due ON event_payload_indexes(status, next_evaluate_at, id);
CREATE INDEX idx_event_payload_indexes_site_status ON event_payload_indexes(site_pk, status, last_observed_at DESC);

CREATE TABLE event_property_definitions (
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  event_name_id INTEGER NOT NULL,
  name_owner_scope INTEGER GENERATED ALWAYS AS (CASE WHEN event_name_id < 0 THEN 0 ELSE site_pk END) VIRTUAL,
  path_id INTEGER NOT NULL,
  value_type INTEGER NOT NULL CHECK (value_type BETWEEN 0 AND 5),
  discovered_at INTEGER NOT NULL DEFAULT (unixepoch()),
  enum_state INTEGER NOT NULL DEFAULT 0 CHECK (enum_state BETWEEN 0 AND 2),
  numeric_rollup_from_hour INTEGER,
  PRIMARY KEY (site_pk, event_name_id, path_id, value_type),
  FOREIGN KEY (name_owner_scope, event_name_id) REFERENCES event_names(owner_scope, id),
  FOREIGN KEY (site_pk, path_id) REFERENCES event_property_paths(site_pk, id),
  CHECK (numeric_rollup_from_hour IS NULL OR value_type = 2)
) WITHOUT ROWID;

CREATE INDEX idx_event_property_definitions_path ON event_property_definitions(site_pk, path_id, value_type, event_name_id);

CREATE TABLE event_property_paths (
  id INTEGER PRIMARY KEY,
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  path TEXT NOT NULL,
  UNIQUE (site_pk, path),
  UNIQUE (site_pk, id)
);

CREATE TABLE event_property_value_catalog (
  site_pk INTEGER NOT NULL,
  event_name_id INTEGER NOT NULL,
  path_id INTEGER NOT NULL,
  value_type INTEGER NOT NULL CHECK (value_type BETWEEN 0 AND 3),
  value_json TEXT NOT NULL CHECK (json_valid(value_json) AND (
    (value_type = 0 AND json_type(value_json) = 'null') OR
    (value_type = 1 AND json_type(value_json) = 'text') OR
    (value_type = 2 AND json_type(value_json) IN ('integer', 'real')) OR
    (value_type = 3 AND json_type(value_json) IN ('true', 'false'))
  )),
  discovered_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_pk, event_name_id, path_id, value_type, value_json),
  FOREIGN KEY (site_pk, event_name_id, path_id, value_type)
    REFERENCES event_property_definitions(site_pk, event_name_id, path_id, value_type)
) WITHOUT ROWID;

CREATE TABLE "events" (
  event_pk INTEGER PRIMARY KEY,
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 128),
  event_name_id INTEGER NOT NULL,
  name_owner_scope INTEGER GENERATED ALWAYS AS (CASE WHEN event_name_id < 0 THEN 0 ELSE site_pk END) VIRTUAL,
  occurred_at INTEGER NOT NULL CHECK (typeof(occurred_at) = 'integer' AND occurred_at > 0),
  received_at INTEGER NOT NULL CHECK (typeof(received_at) = 'integer' AND received_at > 0),
  sequence INTEGER CHECK (sequence IS NULL OR typeof(sequence) = 'integer'),
  source TEXT NOT NULL CHECK (source IN ('browser', 'server', 'internal', 'unknown')),
  visit_id TEXT CHECK (visit_id IS NULL OR length(visit_id) BETWEEN 1 AND 128),
  session_id TEXT CHECK (session_id IS NULL OR length(session_id) BETWEEN 1 AND 128),
  visitor_id TEXT CHECK (visitor_id IS NULL OR length(visitor_id) BETWEEN 1 AND 128),
  user_id TEXT CHECK (user_id IS NULL OR length(user_id) BETWEEN 1 AND 255),
  properties_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(properties_json) AND json_type(properties_json) = 'object'),
  node_count INTEGER NOT NULL CHECK (typeof(node_count) = 'integer' AND node_count >= 1),
  payload_bytes INTEGER NOT NULL CHECK (typeof(payload_bytes) = 'integer' AND payload_bytes >= 2),
  purchase_amount_minor_gen INTEGER GENERATED ALWAYS AS
    (CASE WHEN event_name_id = -1 AND json_type(properties_json, '$.amountMinor') = 'integer'
      THEN json_extract(properties_json, '$.amountMinor') END) VIRTUAL,
  UNIQUE (site_pk, event_id),
  FOREIGN KEY (name_owner_scope, event_name_id) REFERENCES event_names(owner_scope, id),
  CHECK (visit_id IS NULL OR (session_id IS NULL AND visitor_id IS NULL AND user_id IS NULL)),
  -- Purchases and refunds keep their typed business keys so the partial UNIQUE
  -- indexes below can never be bypassed by NULL keys.
  CHECK (event_name_id NOT IN (-1, -2)
    OR (event_name_id = -1 AND json_type(properties_json, '$.orderId') IS 'text'
      AND json_type(properties_json, '$.amountMinor') IS 'integer'
      AND json_type(properties_json, '$.currency') IS 'text')
    OR (event_name_id = -2 AND json_type(properties_json, '$.refundId') IS 'text'
      AND json_type(properties_json, '$.orderId') IS 'text'
      AND json_type(properties_json, '$.amountMinor') IS 'integer'
      AND json_type(properties_json, '$.currency') IS 'text'))
);

CREATE INDEX idx_events_direct_session_time ON events(site_pk, session_id, occurred_at) WHERE visit_id IS NULL AND session_id IS NOT NULL;
CREATE INDEX idx_events_direct_user_time ON events(site_pk, user_id, occurred_at) WHERE visit_id IS NULL AND user_id IS NOT NULL;
CREATE INDEX idx_events_direct_visitor_time ON events(site_pk, visitor_id, occurred_at) WHERE visit_id IS NULL AND visitor_id IS NOT NULL;
CREATE INDEX idx_events_purchase_currency ON events(site_pk, json_extract(properties_json, '$.currency'), occurred_at, purchase_amount_minor_gen) WHERE event_name_id = -1;
CREATE UNIQUE INDEX idx_events_purchase_order ON events(site_pk, json_extract(properties_json, '$.orderId')) WHERE event_name_id = -1;
CREATE UNIQUE INDEX idx_events_refund_id ON events(site_pk, json_extract(properties_json, '$.refundId')) WHERE event_name_id = -2;
CREATE INDEX idx_events_refund_order ON events(site_pk, json_extract(properties_json, '$.orderId')) WHERE event_name_id = -2;
CREATE INDEX idx_events_site_name_time ON events(site_pk, event_name_id, occurred_at);
CREATE INDEX idx_events_site_time ON events(site_pk, occurred_at);
CREATE INDEX idx_events_site_visit_time ON events(site_pk, visit_id, occurred_at) WHERE visit_id IS NOT NULL;

CREATE TABLE ingest_streams (
  site_pk INTEGER PRIMARY KEY REFERENCES site_identities(site_pk) ON DELETE CASCADE,
  epoch INTEGER NOT NULL CHECK (epoch >= 0),
  to_seq INTEGER NOT NULL CHECK (to_seq >= 0)
);

CREATE TABLE "mcp_resource_create_receipts" (
  id TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT REFERENCES oauth_grants(id) ON DELETE CASCADE,
  api_key_id TEXT REFERENCES api_keys(id) ON DELETE CASCADE,
  site_id TEXT REFERENCES sites(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('saved_filter','annotation','dashboard','site','goal','funnel')),
  payload_hash TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('pending','ready')),
  CHECK ((grant_id IS NOT NULL AND api_key_id IS NULL) OR (grant_id IS NULL AND api_key_id IS NOT NULL)),
  CHECK ((kind IN ('dashboard','site') AND site_id IS NULL) OR
         (kind IN ('saved_filter','annotation','goal','funnel') AND site_id IS NOT NULL))
);

CREATE INDEX mcp_resource_receipts_api_key ON mcp_resource_create_receipts(api_key_id);
CREATE INDEX mcp_resource_receipts_grant ON mcp_resource_create_receipts(grant_id);
CREATE INDEX mcp_resource_receipts_site ON mcp_resource_create_receipts(site_id);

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

CREATE INDEX idx_notification_deliveries_due
  ON notification_deliveries(status, next_attempt_at);
CREATE UNIQUE INDEX idx_notification_deliveries_event
  ON notification_deliveries(event_key, channel_id);
CREATE INDEX idx_notification_deliveries_expires
  ON notification_deliveries(expires_at);
CREATE INDEX idx_notification_deliveries_rule
  ON notification_deliveries(rule_id, created_at);
CREATE INDEX idx_notification_deliveries_team
  ON notification_deliveries(team_id, created_at);

CREATE TABLE notification_messages (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  site_id TEXT,
  user_id TEXT NOT NULL,
  rule_id TEXT,
  run_id TEXT,
  batch_id TEXT,
  type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  requires_attention INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  summary TEXT,
  body_text TEXT,
  body_html TEXT,
  data_json TEXT NOT NULL DEFAULT '{}',
  channels_json TEXT NOT NULL DEFAULT '{}',
  delivery_status TEXT NOT NULL DEFAULT 'created',
  delivery_results_json TEXT NOT NULL DEFAULT '{}',
  error_message TEXT,
  read_at INTEGER,
  dismissed_at INTEGER,
  archived_at INTEGER,
  triggered_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  sent_at INTEGER,
  failed_at INTEGER,
  expires_at INTEGER,
  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (rule_id) REFERENCES notification_rules(id) ON DELETE SET NULL
);

CREATE INDEX idx_notification_messages_batch
  ON notification_messages(batch_id);
CREATE INDEX idx_notification_messages_expires_at
  ON notification_messages(expires_at);
CREATE INDEX idx_notification_messages_rule_created
  ON notification_messages(rule_id, created_at DESC);
CREATE INDEX idx_notification_messages_run
  ON notification_messages(run_id);
CREATE INDEX idx_notification_messages_site_created
  ON notification_messages(site_id, created_at DESC);
CREATE INDEX idx_notification_messages_team_created
  ON notification_messages(team_id, created_at DESC);
CREATE INDEX idx_notification_messages_user_attention
  ON notification_messages(user_id, requires_attention, read_at, created_at DESC);
CREATE INDEX idx_notification_messages_user_created
  ON notification_messages(user_id, created_at DESC);

CREATE TABLE notification_rule_channel_refs (
  rule_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  PRIMARY KEY (rule_id, channel_id),
  FOREIGN KEY (rule_id) REFERENCES notification_rules(id) ON DELETE CASCADE,
  FOREIGN KEY (channel_id) REFERENCES notification_channels(id)
);

CREATE INDEX idx_notification_rule_channel_refs_channel
  ON notification_rule_channel_refs(channel_id);

CREATE TABLE notification_rules (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  site_id TEXT,
  name TEXT NOT NULL,
  description TEXT,
  type TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  schedule_json TEXT NOT NULL DEFAULT '{}',
  condition_json TEXT NOT NULL DEFAULT '{}',
  recipient_json TEXT NOT NULL DEFAULT '{}',
  last_checked_at INTEGER,
  last_triggered_at INTEGER,
  next_run_at INTEGER,
  cooldown_until INTEGER,
  created_by_user_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  state_json TEXT NOT NULL DEFAULT '{}',
  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX idx_notification_rules_next_run
  ON notification_rules(enabled, next_run_at);
CREATE INDEX idx_notification_rules_site
  ON notification_rules(site_id, enabled, updated_at DESC);
CREATE INDEX idx_notification_rules_team
  ON notification_rules(team_id, enabled, updated_at DESC);
CREATE INDEX idx_notification_rules_type
  ON notification_rules(type, enabled);

CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  redirects TEXT NOT NULL CHECK(json_valid(redirects)),
  secret_hash TEXT,
  application_type TEXT CHECK(application_type IN ('web','native')),
  allowed_scope TEXT NOT NULL DEFAULT 'analytics:read',
  allow_refresh INTEGER NOT NULL DEFAULT 1 CHECK(allow_refresh IN (0,1)),
  registration TEXT NOT NULL CHECK(registration IN ('manual','dynamic')),
  disabled INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  cimd_revision INTEGER NOT NULL DEFAULT 0,
  cimd_binding TEXT
);

CREATE INDEX oauth_clients_expiry ON oauth_clients(expires_at);

CREATE TABLE oauth_consents (
  hash TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL,
  request_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  decision_id TEXT UNIQUE
);

CREATE INDEX oauth_consents_client ON oauth_consents(client_id);
CREATE INDEX oauth_consents_expiry ON oauth_consents(expires_at);
CREATE INDEX oauth_consents_user ON oauth_consents(user_id);

CREATE TABLE oauth_credentials (
  hash TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('code','refresh','access')),
  challenge TEXT,
  issued_scope TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_by TEXT UNIQUE,
  expires_at INTEGER NOT NULL,
  purge_at INTEGER NOT NULL,
  permission_ceiling TEXT,
  CHECK((kind='code')=(challenge IS NOT NULL))
);

CREATE INDEX oauth_credentials_expiry ON oauth_credentials(purge_at);
CREATE INDEX oauth_credentials_grant ON oauth_credentials(grant_id);

CREATE TABLE oauth_grant_sites (
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  PRIMARY KEY (grant_id,site_id)
);

CREATE INDEX oauth_sites_site ON oauth_grant_sites(site_id);
CREATE INDEX oauth_sites_team ON oauth_grant_sites(team_id);

CREATE TABLE oauth_grant_teams (
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  PRIMARY KEY (grant_id,team_id)
);

CREATE INDEX oauth_grant_teams_team ON oauth_grant_teams(team_id);

CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resource TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  access_mode TEXT NOT NULL CHECK(access_mode IN ('sites','teams','all')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  edit_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_used_at INTEGER,
  revoked_at INTEGER,
  expires_at INTEGER NOT NULL,
  authorization_model TEXT NOT NULL DEFAULT 'legacy' CHECK(authorization_model IN ('legacy','dynamic'))
);

CREATE INDEX oauth_grants_client ON oauth_grants(client_id);
CREATE INDEX oauth_grants_expiry ON oauth_grants(expires_at);
CREATE INDEX oauth_grants_owner ON oauth_grants(user_id,client_id);

CREATE TABLE oauth_limits (
  bucket TEXT PRIMARY KEY NOT NULL,
  hits INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX oauth_limits_expiry ON oauth_limits(expires_at);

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

CREATE TABLE saved_filters (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'team')),
  name TEXT NOT NULL
    CHECK (length(trim(name)) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT ''
    CHECK (length(description) <= 2000),
  -- This is the exact user-authored expression. Never normalize it in storage.
  filter_dsl TEXT NOT NULL
    CHECK (length(filter_dsl) <= 65536),
  filter_dsl_version INTEGER NOT NULL DEFAULT 1
    CHECK (filter_dsl_version >= 1),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  scope_preference TEXT NOT NULL DEFAULT 'auto'
    CHECK (scope_preference IN ('auto', 'event', 'session', 'visitor')),
  FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE INDEX idx_saved_filters_site_owner_updated
  ON saved_filters(site_id, owner_user_id, updated_at DESC, id DESC);
CREATE INDEX idx_saved_filters_site_visibility_updated
  ON saved_filters(site_id, visibility, updated_at DESC, id DESC);

CREATE TABLE scheduled_task_run_logs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  level TEXT NOT NULL,
  event TEXT NOT NULL,
  message TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL
);

CREATE INDEX idx_scheduled_task_run_logs_expires_at
  ON scheduled_task_run_logs(expires_at);
CREATE INDEX idx_scheduled_task_run_logs_run_sequence
  ON scheduled_task_run_logs(run_id, sequence);

CREATE TABLE scheduled_task_runs (
  id TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  task_name TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  status TEXT NOT NULL,
  scheduled_at_ms INTEGER,
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER,
  duration_ms INTEGER,
  scope_type TEXT NOT NULL DEFAULT 'system',
  scope_id TEXT,
  summary_json TEXT NOT NULL DEFAULT '{}',
  error_name TEXT,
  error_message TEXT,
  error_stack TEXT,
  worker_version TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL
);

CREATE INDEX idx_scheduled_task_runs_expires_at
  ON scheduled_task_runs(expires_at);
CREATE INDEX idx_scheduled_task_runs_status_started
  ON scheduled_task_runs(status, started_at_ms);
CREATE INDEX idx_scheduled_task_runs_task_started
  ON scheduled_task_runs(task_key, started_at_ms);

CREATE TABLE scheduled_task_schedule_state (
  task_key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER NOT NULL,
  last_run_at INTEGER,
  claim_token TEXT,
  claim_expires_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  schedule_json TEXT NOT NULL DEFAULT '{}',
  schedule_anchor_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_scheduled_task_schedule_due
  ON scheduled_task_schedule_state(enabled, next_run_at);

CREATE TABLE site_identities (
  site_pk INTEGER PRIMARY KEY,
  site_id TEXT NOT NULL UNIQUE
);

CREATE TABLE site_insight_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  insight_id TEXT NOT NULL REFERENCES site_insights(id) ON DELETE CASCADE,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  day INTEGER NOT NULL,
  -- 0 for days that were analyzed afterwards.
  notifiable INTEGER NOT NULL CHECK (notifiable IN (0, 1)),
  data_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data_json)),
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_site_insight_changes_insight
  ON site_insight_changes(insight_id, id);
CREATE INDEX idx_site_insight_changes_site
  ON site_insight_changes(site_id, id);

CREATE TABLE site_insight_days (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  -- Days since 1970-01-01 on the calendar of the time zone.
  day INTEGER NOT NULL CHECK (day >= 0),
  time_zone TEXT NOT NULL,
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  -- By goal ID and with the fingerprint of the condition that was counted.
  goals_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(goals_json)),
  schema_version INTEGER NOT NULL,
  PRIMARY KEY (site_id, day)
);

CREATE TABLE site_insight_settings (
  site_id TEXT PRIMARY KEY NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  time_zone TEXT NOT NULL,
  -- Half hours after midnight in the time zone at which the site is analyzed.
  run_slot INTEGER NOT NULL CHECK (run_slot BETWEEN 0 AND 47),
  -- Work asked for by a person that does not wait for the slot.
  pending TEXT CHECK (pending IN ('history', 'run')),
  -- First day with data. Days are counted like in site_insight_days.
  first_day INTEGER,
  -- Last day that was analyzed. No day is analyzed twice.
  last_day INTEGER,
  last_run_at INTEGER,
  -- Set while the last attempt has failed.
  failed_at INTEGER,
  -- Levels that became normal and scale the days before them.
  levels_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(levels_json)),
  updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at INTEGER NOT NULL,
  decisions INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE site_insights (
  id TEXT PRIMARY KEY NOT NULL,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  family TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('up', 'down')),
  status TEXT NOT NULL CHECK (status IN ('open', 'recovered', 'level', 'trend')),
  important INTEGER NOT NULL DEFAULT 0 CHECK (important IN (0, 1)),
  start_day INTEGER NOT NULL,
  -- Last day on which the change was seen.
  last_day INTEGER NOT NULL,
  time_zone TEXT NOT NULL,
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  handling TEXT
  CHECK (handling IN ('ignored', 'normal')),
  handled_by_user_id TEXT
  REFERENCES users(id) ON DELETE SET NULL,
  handled_at INTEGER,
  handled_peak REAL
);

CREATE INDEX idx_site_insights_site_day
  ON site_insights(site_id, last_day DESC, id DESC);

CREATE TABLE sites (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  name TEXT NOT NULL,
  domain TEXT NOT NULL,
  public_enabled INTEGER NOT NULL DEFAULT 0,
  public_slug TEXT UNIQUE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  site_version INTEGER NOT NULL DEFAULT 1 CHECK(site_version > 0),
  project_type TEXT NOT NULL DEFAULT 'web'
  CHECK (project_type IN ('web', 'app', 'server')),
  project_slug TEXT
  CHECK (project_slug IS NULL OR length(project_slug) BETWEEN 1 AND 255),
  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
);

CREATE INDEX idx_sites_domain ON sites(domain);
CREATE INDEX idx_sites_team ON sites(team_id);
CREATE UNIQUE INDEX idx_sites_team_project_slug
  ON sites(team_id, project_slug)
  WHERE project_slug IS NOT NULL;

CREATE TABLE team_members (
  team_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at INTEGER NOT NULL DEFAULT (unixepoch()),
  site_ids_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (team_id, user_id),
  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX idx_team_members_user ON team_members(user_id);
CREATE UNIQUE INDEX idx_team_single_owner ON team_members(team_id)
WHERE role = 'owner';

CREATE TABLE teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (owner_user_id) REFERENCES users(id)
);

CREATE INDEX idx_teams_owner_user ON teams(owner_user_id);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  password_hash TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  username TEXT,
  system_role TEXT NOT NULL DEFAULT 'user',
  notification_preferences_json TEXT NOT NULL DEFAULT '{}',
  preferences_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_users_system_role ON users(system_role);
CREATE UNIQUE INDEX idx_users_username ON users(username);

CREATE TABLE visit_hourly_aggregation_state (
  site_id TEXT NOT NULL,
  aggregated_until_hour INTEGER NOT NULL DEFAULT 0,
  lag_hours INTEGER NOT NULL DEFAULT 12,
  last_run_at INTEGER,
  last_success_at INTEGER,
  last_error TEXT,
  site_pk INTEGER PRIMARY KEY NOT NULL REFERENCES site_identities(site_pk)
);

CREATE TABLE visit_hourly_rollups (
  site_id TEXT NOT NULL,
  hour_bucket INTEGER NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  sessions INTEGER NOT NULL DEFAULT 0,
  visitors INTEGER NOT NULL DEFAULT 0,
  bounces INTEGER NOT NULL DEFAULT 0,
  duration_ms_sum INTEGER NOT NULL DEFAULT 0,
  duration_ms_count INTEGER NOT NULL DEFAULT 0,
  visitor_set_json TEXT NOT NULL DEFAULT '[]',
  session_counts_json TEXT NOT NULL DEFAULT '[]',
  perf_ttfb_sum REAL NOT NULL DEFAULT 0,
  perf_ttfb_count INTEGER NOT NULL DEFAULT 0,
  perf_fcp_sum REAL NOT NULL DEFAULT 0,
  perf_fcp_count INTEGER NOT NULL DEFAULT 0,
  perf_lcp_sum REAL NOT NULL DEFAULT 0,
  perf_lcp_count INTEGER NOT NULL DEFAULT 0,
  perf_cls_sum REAL NOT NULL DEFAULT 0,
  perf_cls_count INTEGER NOT NULL DEFAULT 0,
  perf_inp_sum REAL NOT NULL DEFAULT 0,
  perf_inp_count INTEGER NOT NULL DEFAULT 0,
  input_cutoff_ms INTEGER NOT NULL,
  aggregated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  schema_version INTEGER NOT NULL DEFAULT 1,
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk),
  PRIMARY KEY (site_pk, hour_bucket)
);

CREATE TABLE visits (
  visit_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  ended_at INTEGER,
  finalized_at INTEGER,
  duration_ms INTEGER,
  duration_source TEXT,
  exit_reason TEXT,
  pathname TEXT NOT NULL,
  query_string TEXT NOT NULL DEFAULT '',
  hash_fragment TEXT NOT NULL DEFAULT '',
  hostname TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  referrer_url TEXT NOT NULL DEFAULT '',
  referrer_host TEXT NOT NULL DEFAULT '',
  utm_source TEXT NOT NULL DEFAULT '',
  utm_medium TEXT NOT NULL DEFAULT '',
  utm_campaign TEXT NOT NULL DEFAULT '',
  utm_term TEXT NOT NULL DEFAULT '',
  utm_content TEXT NOT NULL DEFAULT '',
  is_eu INTEGER NOT NULL DEFAULT 0,
  country TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  region_code TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  continent TEXT NOT NULL DEFAULT '',
  latitude REAL,
  longitude REAL,
  postal_code TEXT NOT NULL DEFAULT '',
  metro_code TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT '',
  as_organization TEXT NOT NULL DEFAULT '',
  ua_raw TEXT NOT NULL DEFAULT '',
  browser TEXT NOT NULL DEFAULT '',
  browser_version TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL DEFAULT '',
  os_version TEXT NOT NULL DEFAULT '',
  device_type TEXT NOT NULL DEFAULT '',
  screen_width INTEGER,
  screen_height INTEGER,
  language TEXT NOT NULL DEFAULT '',
  ae_synced_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  perf_ttfb_ms REAL,
  perf_fcp_ms REAL,
  perf_lcp_ms REAL,
  perf_cls REAL,
  perf_inp_ms REAL,
  user_id TEXT,
  user_name TEXT,
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk)
);

CREATE INDEX idx_visits_active_last_activity
  ON visits(last_activity_at)
  WHERE status IN ('open', 'hidden_pending');
CREATE INDEX idx_visits_active_site_pk_started_at
  ON visits(site_pk, started_at, status)
  WHERE status IN ('open', 'hidden_pending');
CREATE INDEX idx_visits_created_at_site_pk_performance
  ON visits(created_at, site_pk, started_at, visit_id);
CREATE INDEX idx_visits_open_last_activity
  ON visits(last_activity_at)
  WHERE status = 'open';
CREATE INDEX idx_visits_open_site_pk_started_at
  ON visits(site_pk, started_at)
  WHERE status = 'open';
CREATE INDEX idx_visits_site_pk_last_activity
  ON visits(site_pk, last_activity_at);
CREATE INDEX idx_visits_site_pk_session_started_at
  ON visits(site_pk, session_id, started_at);
CREATE INDEX idx_visits_site_pk_started_at
  ON visits(site_pk, started_at);
CREATE INDEX idx_visits_site_pk_visitor_last_activity
  ON visits(site_pk, visitor_id, last_activity_at);
CREATE INDEX idx_visits_site_pk_visitor_started_at
  ON visits(site_pk, visitor_id, started_at);

CREATE TABLE widgets (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX idx_widgets_site_type ON widgets(site_id, type);

INSERT INTO event_names (id, site_pk, name, created_at) VALUES (-130, NULL, '#engagement', 0), (-129, NULL, '#ui_interaction', 0), (-128, NULL, '#anchor_navigation', 0), (-127, NULL, '#file_select', 0), (-126, NULL, '#network_change', 0), (-125, NULL, '#print', 0), (-124, NULL, '#form_field', 0), (-123, NULL, '#share', 0), (-122, NULL, '#contact_click', 0), (-121, NULL, '#internal_click', 0), (-118, NULL, '#pwa_launch', 0), (-117, NULL, '#pwa_install', 0), (-116, NULL, '#pwa_install_prompt', 0), (-115, NULL, '#site_search', 0), (-114, NULL, '#media_error', 0), (-113, NULL, '#media_end', 0), (-112, NULL, '#media_progress', 0), (-111, NULL, '#media_pause', 0), (-110, NULL, '#media_start', 0), (-109, NULL, '#webmcp_call', 0), (-108, NULL, '#copy', 0), (-107, NULL, '#form_submit', 0), (-106, NULL, '#form_start', 0), (-105, NULL, '#element_impression', 0), (-104, NULL, '#element_click', 0), (-103, NULL, '#file_download', 0), (-102, NULL, '#404', 0), (-100, NULL, '#outbound_click', 0), (-2, NULL, '@refund', 0), (-1, NULL, '@purchase', 0);

INSERT INTO "scheduled_task_schedule_state" ("task_key", "enabled", "next_run_at", "last_run_at", "claim_token", "claim_expires_at", "last_error", "schedule_json", "schedule_anchor_at") VALUES ('ai_requests_sync', 1, 0, NULL, NULL, NULL, NULL, '{}', unixepoch());

INSERT INTO "scheduled_task_schedule_state" ("task_key", "enabled", "next_run_at", "last_run_at", "claim_token", "claim_expires_at", "last_error", "schedule_json", "schedule_anchor_at") VALUES ('background_upgrade', 1, 0, NULL, NULL, NULL, NULL, '{}', unixepoch());

INSERT INTO "scheduled_task_schedule_state" ("task_key", "enabled", "next_run_at", "last_run_at", "claim_token", "claim_expires_at", "last_error", "schedule_json", "schedule_anchor_at") VALUES ('database_maintenance', 1, 0, NULL, NULL, NULL, NULL, '{}', unixepoch());

INSERT INTO "scheduled_task_schedule_state" ("task_key", "enabled", "next_run_at", "last_run_at", "claim_token", "claim_expires_at", "last_error", "schedule_json", "schedule_anchor_at") VALUES ('event_hourly_rollup', 1, 0, NULL, NULL, NULL, NULL, '{}', unixepoch());

INSERT INTO "scheduled_task_schedule_state" ("task_key", "enabled", "next_run_at", "last_run_at", "claim_token", "claim_expires_at", "last_error", "schedule_json", "schedule_anchor_at") VALUES ('notification_tick', 1, 0, NULL, NULL, NULL, NULL, '{}', unixepoch());

INSERT INTO "scheduled_task_schedule_state" ("task_key", "enabled", "next_run_at", "last_run_at", "claim_token", "claim_expires_at", "last_error", "schedule_json", "schedule_anchor_at") VALUES ('performance_report', 1, ((unixepoch() / 1800) + 1) * 1800, NULL, NULL, NULL, NULL, '{}', unixepoch());

INSERT INTO "scheduled_task_schedule_state" ("task_key", "enabled", "next_run_at", "last_run_at", "claim_token", "claim_expires_at", "last_error", "schedule_json", "schedule_anchor_at") VALUES ('site_insights', 1, 0, NULL, NULL, NULL, NULL, '{}', unixepoch());

INSERT INTO "scheduled_task_schedule_state" ("task_key", "enabled", "next_run_at", "last_run_at", "claim_token", "claim_expires_at", "last_error", "schedule_json", "schedule_anchor_at") VALUES ('visit_hourly_rollup', 1, 0, NULL, NULL, NULL, NULL, '{}', unixepoch());

CREATE TRIGGER notification_rule_channel_refs_same_team
BEFORE INSERT ON notification_rule_channel_refs
WHEN EXISTS (
  SELECT 1
  FROM notification_channels AS channel
  JOIN notification_rules AS rule ON rule.id = NEW.rule_id
  WHERE channel.id = NEW.channel_id AND channel.team_id IS NOT rule.team_id
)
BEGIN SELECT RAISE(ABORT, 'notification channel belongs to another team'); END;

CREATE TRIGGER notification_rules_channel_refs_team_change
BEFORE UPDATE OF team_id ON notification_rules
WHEN NEW.team_id IS NOT OLD.team_id AND EXISTS (
  SELECT 1 FROM notification_rule_channel_refs WHERE rule_id = OLD.id
)
BEGIN SELECT RAISE(ABORT, 'notification rule still refers to channels of its team'); END;

CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);

INSERT INTO d1_migrations (name) VALUES
  ('0001_initial.sql'),
  ('0002_archive_objects.sql'),
  ('0003_account_system.sql'),
  ('0004_team_owner_consistency.sql'),
  ('0005_remove_pageviews_ip_extra_json.sql'),
  ('0006_remove_pageviews_bot_columns.sql'),
  ('0007_remove_pageviews_colo.sql'),
  ('0008_rebuild_analytics.sql'),
  ('0009_reduce_write_indexes.sql'),
  ('0010_drop_session_visitor_indexes.sql'),
  ('0011_minimize_custom_event_context.sql'),
  ('0012_create_widgets.sql'),
  ('0013_add_visit_performance_metrics.sql'),
  ('0014_restore_detail_target_indexes.sql'),
  ('0015_user_timezone_preference.sql'),
  ('0016_team_member_roles.sql'),
  ('0017_structured_custom_events.sql'),
  ('0019_add_user_identity.sql'),
  ('0020_create_analysis_definitions.sql'),
  ('0021_visit_hourly_rollups.sql'),
  ('0022_drop_visits_archive.sql'),
  ('0023_visit_rollup_open_index.sql'),
  ('0024_scheduled_task_runs.sql'),
  ('0025_visit_visitor_last_activity_index.sql'),
  ('0026_api_keys.sql'),
  ('0027_notification_rules_messages.sql'),
  ('0028_user_preferred_locale.sql'),
  ('0029_notification_rule_state.sql'),
  ('0030_account_action_tokens.sql'),
  ('0031_team_member_site_access.sql'),
  ('0032_visit_open_last_activity_index.sql'),
  ('0033_performance_foundation_controls.sql'),
  ('0034_retire_performance_foundation.sql'),
  ('0035_system_performance_created_at_indexes.sql'),
  ('0036_create_saved_filters.sql'),
  ('0037_remove_redundant_indexes.sql'),
  ('0038_drop_remaining_redundant_indexes.sql'),
  ('0039_site_identity_keys.sql'),
  ('0040_switch_site_identity_indexes.sql'),
  ('0041_contract_site_identity_keys.sql'),
  ('0042_internal_scheduled_tasks.sql'),
  ('0043_add_saved_filter_scope_preference.sql'),
  ('0044_migrate_legacy_bot_analytics_config.sql'),
  ('0045_team_owner_lookup_index.sql'),
  ('0046_create_dashboards.sql'),
  ('0047_user_account_preferences.sql'),
  ('0048_create_annotations.sql'),
  ('0049_create_ingest_streams.sql'),
  ('0050_scheduled_task_schedule_config.sql'),
  ('0051_performance_reporting_task.sql'),
  ('0053_oauth.sql'),
  ('0054_oauth_login_requests.sql'),
  ('0055_oauth_team_scope.sql'),
  ('0056_oauth_client_bindings.sql'),
  ('0057_oauth_user_grants.sql'),
  ('0058_analysis_resource_authorization.sql'),
  ('0059_event_m3_foundation.sql'),
  ('0060_mcp_site_onboarding.sql'),
  ('0061_oauth_dynamic_authorization.sql'),
  ('0062_project_model.sql'),
  ('0063_tracker_observation_events.sql'),
  ('0064_refund_order_index.sql'),
  ('0065_visit_active_partial_indexes.sql'),
  ('0066_revenue_conflicts.sql'),
  ('0067_site_insight_days.sql'),
  ('0068_site_insights.sql'),
  ('0069_site_insight_handling.sql'),
  ('0070_expand_dashboard_config_limit.sql'),
  ('0071_seed_site_insights_schedule_state.sql'),
  ('0072_notification_channels.sql'),
  ('0073_notification_deliveries.sql'),
  ('0074_ai_request_ingestion.sql'),
  ('0075_ai_cloudflare_snapshots.sql'),
  ('0076_ai_cf_primary_history.sql'),
  ('0077_ai_cf_completion_cursor.sql');
