-- Additive M3 foundation; legacy custom_event tables remain authoritative.
SELECT CASE WHEN EXISTS (SELECT 1 FROM site_identities WHERE site_pk <= 0)
  THEN json('invalid_event_site_scope') ELSE 1 END;
CREATE TABLE event_names (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_pk INTEGER REFERENCES site_identities(site_pk),
  owner_scope INTEGER GENERATED ALWAYS AS (coalesce(site_pk, 0)) VIRTUAL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK ((id < 0 AND site_pk IS NULL AND substr(name, 1, 1) = '@')
      OR (id > 0 AND site_pk IS NOT NULL AND site_pk > 0)),
  UNIQUE (owner_scope, id),
  UNIQUE (owner_scope, name)
);
INSERT INTO event_names (id, site_pk, name, created_at) VALUES
  (-1, NULL, '@purchase', 0), (-2, NULL, '@refund', 0);
CREATE TABLE events (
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
  CHECK (visit_id IS NULL OR (session_id IS NULL AND visitor_id IS NULL AND user_id IS NULL))
);
CREATE INDEX idx_events_site_time ON events(site_pk, occurred_at);
CREATE INDEX idx_events_site_name_time ON events(site_pk, event_name_id, occurred_at);
CREATE INDEX idx_events_site_visit_time ON events(site_pk, visit_id, occurred_at) WHERE visit_id IS NOT NULL;
CREATE INDEX idx_events_direct_session_time ON events(site_pk, session_id, occurred_at) WHERE visit_id IS NULL AND session_id IS NOT NULL;
CREATE INDEX idx_events_direct_visitor_time ON events(site_pk, visitor_id, occurred_at) WHERE visit_id IS NULL AND visitor_id IS NOT NULL;
CREATE INDEX idx_events_direct_user_time ON events(site_pk, user_id, occurred_at) WHERE visit_id IS NULL AND user_id IS NOT NULL;
CREATE INDEX idx_events_purchase_order ON events(site_pk, json_extract(properties_json, '$.orderId'), occurred_at) WHERE event_name_id = -1;
CREATE INDEX idx_events_purchase_currency ON events(site_pk, json_extract(properties_json, '$.currency'), occurred_at, purchase_amount_minor_gen) WHERE event_name_id = -1;
CREATE TABLE event_property_paths (
  id INTEGER PRIMARY KEY,
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  path TEXT NOT NULL,
  UNIQUE (site_pk, path), UNIQUE (site_pk, id)
);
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
CREATE TABLE event_property_value_catalog (
  site_pk INTEGER NOT NULL, event_name_id INTEGER NOT NULL, path_id INTEGER NOT NULL,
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
  cursor_occurred_at INTEGER, cursor_event_pk INTEGER,
  checkpoint_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(checkpoint_json) AND json_type(checkpoint_json) = 'object'),
  last_served_at INTEGER, last_run_at INTEGER, last_success_at INTEGER,
  last_error TEXT, backoff_until INTEGER,
  CHECK ((claim_token IS NULL AND claim_hour IS NULL AND claim_mode IS NULL AND lease_expires_at IS NULL AND phase IS NULL)
    OR (claim_token IS NOT NULL AND claim_hour IS NOT NULL AND claim_mode IS NOT NULL AND lease_expires_at IS NOT NULL AND phase IS NOT NULL)),
  CHECK ((cursor_occurred_at IS NULL) = (cursor_event_pk IS NULL))
);
CREATE TABLE event_dirty_hours (
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk) CHECK (site_pk > 0),
  hour_bucket INTEGER NOT NULL CHECK (hour_bucket >= 0),
  PRIMARY KEY (site_pk, hour_bucket)
) WITHOUT ROWID;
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
  first_observed_at INTEGER, last_observed_at INTEGER, last_evaluated_at INTEGER,
  next_evaluate_at INTEGER, phase_changed_at INTEGER,
  index_created_at INTEGER, index_dropped_at INTEGER, cooldown_until INTEGER, last_error_code TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (site_pk, event_name_id, path, value_type, index_kind),
  FOREIGN KEY (name_owner_scope, event_name_id) REFERENCES event_names(owner_scope, id)
);
CREATE INDEX idx_event_payload_indexes_site_status ON event_payload_indexes(site_pk, status, last_observed_at DESC);
CREATE INDEX idx_event_payload_indexes_due ON event_payload_indexes(status, next_evaluate_at, id);
