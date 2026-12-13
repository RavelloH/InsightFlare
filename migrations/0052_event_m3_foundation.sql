-- Event M3 foundation: create the M3 tables, copy legacy custom events into
-- JSON facts, validate, and fence the legacy writer. One atomic migration.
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
  CHECK (visit_id IS NULL OR (session_id IS NULL AND visitor_id IS NULL AND user_id IS NULL)),
  -- System facts always carry typed business keys so the partial UNIQUE
  -- indexes below can never be bypassed by NULL keys.
  CHECK (event_name_id >= 0
    OR (event_name_id = -1 AND json_type(properties_json, '$.orderId') IS 'text'
      AND json_type(properties_json, '$.amountMinor') IS 'integer'
      AND json_type(properties_json, '$.currency') IS 'text')
    OR (event_name_id = -2 AND json_type(properties_json, '$.refundId') IS 'text'
      AND json_type(properties_json, '$.orderId') IS 'text'
      AND json_type(properties_json, '$.amountMinor') IS 'integer'
      AND json_type(properties_json, '$.currency') IS 'text'))
);
CREATE INDEX idx_events_site_time ON events(site_pk, occurred_at);
CREATE INDEX idx_events_site_name_time ON events(site_pk, event_name_id, occurred_at);
CREATE INDEX idx_events_site_visit_time ON events(site_pk, visit_id, occurred_at) WHERE visit_id IS NOT NULL;
CREATE INDEX idx_events_direct_session_time ON events(site_pk, session_id, occurred_at) WHERE visit_id IS NULL AND session_id IS NOT NULL;
CREATE INDEX idx_events_direct_visitor_time ON events(site_pk, visitor_id, occurred_at) WHERE visit_id IS NULL AND visitor_id IS NOT NULL;
CREATE INDEX idx_events_direct_user_time ON events(site_pk, user_id, occurred_at) WHERE visit_id IS NULL AND user_id IS NOT NULL;
CREATE UNIQUE INDEX idx_events_purchase_order ON events(site_pk, json_extract(properties_json, '$.orderId')) WHERE event_name_id = -1;
CREATE UNIQUE INDEX idx_events_refund_id ON events(site_pk, json_extract(properties_json, '$.refundId')) WHERE event_name_id = -2;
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
-- Guards for standard migration: fail before any copy work with a named
-- diagnostic (CHECK constraint name) instead of a generic constraint error.
CREATE TABLE event_m3_migration_diagnostics (
  code TEXT NOT NULL
    CONSTRAINT legacy_event_volume_exceeds_standard_migration CHECK (code <> 'legacy_event_volume_exceeds_standard_migration')
    CONSTRAINT legacy_event_name_invalid CHECK (code <> 'legacy_event_name_invalid')
    CONSTRAINT legacy_event_row_invalid CHECK (code <> 'legacy_event_row_invalid')
    CONSTRAINT legacy_event_copy_incomplete CHECK (code <> 'legacy_event_copy_incomplete')
);
INSERT INTO event_m3_migration_diagnostics (code)
  SELECT 'legacy_event_volume_exceeds_standard_migration'
  WHERE (SELECT count(*) FROM custom_events) > 200000;
INSERT INTO event_m3_migration_diagnostics (code)
  SELECT 'legacy_event_name_invalid' WHERE EXISTS (SELECT 1 FROM custom_event_names
    WHERE site_pk <= 0 OR length(name) NOT BETWEEN 1 AND 120);
INSERT INTO event_m3_migration_diagnostics (code)
  SELECT 'legacy_event_row_invalid' WHERE EXISTS (SELECT 1 FROM custom_events e
    LEFT JOIN custom_event_names n ON n.id = e.event_name_id AND n.site_pk = e.site_pk
    WHERE n.id IS NULL
      OR length(e.event_id) NOT BETWEEN 1 AND 128
      OR length(e.visit_id) NOT BETWEEN 1 AND 128
      OR typeof(e.occurred_at) <> 'integer' OR e.occurred_at <= 0
      OR typeof(e.received_at) <> 'integer' OR e.received_at <= 0
      OR typeof(e.sequence) <> 'integer'
      OR e.node_count NOT BETWEEN 1 AND 200);
-- Ordinary names keep their site scope and positive identity. Historical
-- '@' names stay ordinary events and never map to system names.
INSERT INTO event_names (site_pk, name, created_at)
  SELECT site_pk, name, created_at FROM custom_event_names ORDER BY id;
-- History copy: rebuild legacy Node/Value trees as JSON objects in bounded
-- keyset statements that preserve event_pk. Each statement is a no-op once all
-- rows are copied; the volume guard above keeps the copy within these statements.
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT 5000
),
rebuilt AS MATERIALIZED (
  SELECT e.*,
  (WITH RECURSIVE
    walk(i, closes, parents, orders, payload, vals, ok) AS (
      SELECT 0, '', '', '', '', 0, 1
      UNION ALL
      SELECT n.node_id,
        CASE n.value_type WHEN 4 THEN '}' WHEN 5 THEN ']' ELSE '' END || substr(w.closes, length(w.closes) - n.depth + 1),
        substr(w.parents, 1, n.depth * 8) || CASE WHEN n.value_type IN (4, 5) THEN printf('%08x', n.node_id) ELSE '' END,
        CASE WHEN n.depth = 0 THEN '' ELSE substr(w.orders, 1, (n.depth - 1) * 3) || printf('%03d', coalesce(n.member_order, n.array_index, 0) + 1) END
          || CASE WHEN n.value_type IN (4, 5) THEN '000' ELSE '' END,
        w.payload || substr(w.closes, 1, max(0, length(w.closes) - n.depth)) ||
          CASE WHEN coalesce(n.member_order, n.array_index, 0) > 0 THEN ',' ELSE '' END ||
          CASE WHEN parent.value_type = 4 THEN json_quote(k.key) || ':' ELSE '' END ||
          CASE n.value_type WHEN 4 THEN '{' WHEN 5 THEN '[' WHEN 0 THEN 'null' WHEN 1 THEN json_quote(v.string_value)
            WHEN 2 THEN CASE WHEN v.number_value = CAST(v.number_value AS INTEGER) THEN CAST(CAST(v.number_value AS INTEGER) AS TEXT) ELSE printf('%!.26g', v.number_value) END
            WHEN 3 THEN CASE v.boolean_value WHEN 0 THEN 'false' WHEN 1 THEN 'true' END END,
        w.vals + (n.value_type NOT IN (4, 5)),
        coalesce(w.ok AND n.depth BETWEEN 0 AND 6 AND
          CASE WHEN n.node_id = 1 THEN n.depth = 0 AND n.parent_node_id IS NULL AND n.key_id IS NULL AND n.member_order IS NULL AND n.array_index IS NULL AND n.value_type = 4
          ELSE n.depth BETWEEN 1 AND length(w.closes) AND printf('%08x', n.parent_node_id) = substr(w.parents, (n.depth - 1) * 8 + 1, 8)
            AND parent.depth = n.depth - 1 AND coalesce(n.member_order, n.array_index, -1) = CAST(substr(w.orders, (n.depth - 1) * 3 + 1, 3) AS INTEGER)
            AND CASE parent.value_type WHEN 4 THEN n.member_order >= 0 AND n.array_index IS NULL AND k.site_pk = e.site_pk
              WHEN 5 THEN n.member_order IS NULL AND n.key_id IS NULL AND n.array_index >= 0 ELSE 0 END END
          AND p.site_pk = e.site_pk
          AND (v.node_id IS NULL OR (v.site_pk = e.site_pk AND v.event_name_id = e.event_name_id AND v.path_id = n.path_id))
          AND CASE n.value_type WHEN 4 THEN v.node_id IS NULL WHEN 5 THEN v.node_id IS NULL WHEN 0 THEN v.node_id IS NOT NULL AND v.value_type = 0
            WHEN 1 THEN v.value_type = 1 AND v.string_value IS NOT NULL WHEN 2 THEN v.value_type = 2 AND v.number_value IS NOT NULL AND abs(v.number_value) <= 9007199254740991
            WHEN 3 THEN v.value_type = 3 AND v.boolean_value IN (0, 1) ELSE 0 END, 0)
      FROM walk w JOIN custom_event_json_nodes n ON n.event_pk = e.event_pk AND n.node_id = w.i + 1
      LEFT JOIN custom_event_json_nodes parent ON parent.event_pk = n.event_pk AND parent.node_id = n.parent_node_id
      LEFT JOIN custom_event_json_keys k ON k.id = n.key_id
      LEFT JOIN custom_event_json_paths p ON p.id = n.path_id
      LEFT JOIN custom_event_json_values v ON v.event_pk = n.event_pk AND v.node_id = n.node_id
      WHERE w.ok = 1 AND w.i < 200
    ),
    last AS MATERIALIZED (SELECT * FROM walk ORDER BY i DESC LIMIT 1)
  SELECT CASE WHEN i = e.node_count AND vals = e.value_count AND ok = 1 AND i > 0
    AND (SELECT count(*) FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk) = e.node_count
    AND (SELECT count(*) FROM custom_event_json_values v WHERE v.event_pk = e.event_pk) = e.value_count
    AND NOT EXISTS (SELECT 1 FROM custom_event_json_nodes n WHERE n.event_pk = e.event_pk AND n.key_id IS NOT NULL GROUP BY n.parent_node_id, n.key_id HAVING count(*) > 1)
    AND CASE WHEN json_valid(payload || closes) THEN json_type(payload || closes) END = 'object'
    THEN payload || closes END FROM last) AS payload
  FROM chosen e
)
INSERT INTO events (event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;
-- Validation: every legacy fact and name was copied exactly once. An invalid
-- legacy tree yields NULL and fails on events.properties_json NOT NULL.
INSERT INTO event_m3_migration_diagnostics (code)
  SELECT 'legacy_event_copy_incomplete' WHERE
    (SELECT count(*) FROM custom_events) <> (SELECT count(*) FROM events)
    OR (SELECT coalesce(sum(node_count), 0) FROM custom_events) <> (SELECT coalesce(sum(node_count), 0) FROM events)
    OR (SELECT count(*) FROM custom_event_names) <> (SELECT count(*) FROM event_names WHERE id > 0)
    OR EXISTS (SELECT 1 FROM custom_events c LEFT JOIN events e ON e.event_pk = c.event_pk
      WHERE e.event_pk IS NULL OR e.site_pk <> c.site_pk OR e.event_id <> c.event_id
        OR e.occurred_at <> c.occurred_at OR e.received_at <> c.received_at);
DROP TABLE event_m3_migration_diagnostics;
-- Legacy writer fence: the M3 tables are authoritative from this migration on.
-- Deletes stay allowed so cascades and site/team deletion keep working; the
-- legacy tables are dropped by the post-deploy cleanup.
CREATE TRIGGER event_m3_fence_custom_event_names_insert BEFORE INSERT ON custom_event_names
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_event_names_update BEFORE UPDATE ON custom_event_names
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_event_json_keys_insert BEFORE INSERT ON custom_event_json_keys
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_event_json_keys_update BEFORE UPDATE ON custom_event_json_keys
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_event_json_paths_insert BEFORE INSERT ON custom_event_json_paths
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_event_json_paths_update BEFORE UPDATE ON custom_event_json_paths
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_events_insert BEFORE INSERT ON custom_events
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_events_update BEFORE UPDATE ON custom_events
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_event_json_nodes_insert BEFORE INSERT ON custom_event_json_nodes
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_event_json_nodes_update BEFORE UPDATE ON custom_event_json_nodes
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_event_json_values_insert BEFORE INSERT ON custom_event_json_values
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
CREATE TRIGGER event_m3_fence_custom_event_json_values_update BEFORE UPDATE ON custom_event_json_values
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
-- Hourly Event aggregation runs through the shared scheduled task lifecycle.
INSERT INTO scheduled_task_schedule_state (task_key, enabled, next_run_at, schedule_anchor_at)
VALUES ('event_hourly_rollup', 1, 0, unixepoch());
