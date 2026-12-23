-- Rebuild the fact table within the standard migration transaction. Keep all identities unchanged; only generalize the fact-table constraint.
CREATE TABLE p9_event_rebuild_guard (
  unsupported_schema_objects INTEGER NOT NULL CHECK (unsupported_schema_objects = 0)
);
INSERT INTO p9_event_rebuild_guard
SELECT count(*) FROM sqlite_schema
-- DROP TABLE also drops table-owned triggers; never silently discard them.
WHERE tbl_name = 'events' AND sql IS NOT NULL
  AND (type = 'trigger' OR (type = 'index' AND name NOT IN ('idx_events_site_time', 'idx_events_site_name_time', 'idx_events_site_visit_time', 'idx_events_direct_session_time', 'idx_events_direct_visitor_time', 'idx_events_direct_user_time', 'idx_events_purchase_order', 'idx_events_refund_id', 'idx_events_purchase_currency')));
-- Dropping a table can cascade deletes into extension tables. Do not accept
-- any incoming foreign key unless this migration explicitly preserves it.
INSERT INTO p9_event_rebuild_guard
SELECT count(*) FROM sqlite_schema AS t
JOIN pragma_foreign_key_list(t.name) AS fk
-- D1 denies reading its internal _cf_ tables, which would abort the migration.
WHERE t.type = 'table' AND substr(t.name, 1, 4) <> '_cf_'
  AND fk.[table] = 'events' COLLATE NOCASE;
DROP TABLE p9_event_rebuild_guard;

-- Every tracker observation this release registers; ids are permanent.
INSERT INTO event_names (id, site_pk, name, created_at)
VALUES
  (-100, NULL, '#outbound_click', 0),
  (-102, NULL, '#404', 0),
  (-103, NULL, '#file_download', 0),
  (-104, NULL, '#element_click', 0),
  (-105, NULL, '#element_impression', 0),
  (-106, NULL, '#form_start', 0),
  (-107, NULL, '#form_submit', 0),
  (-108, NULL, '#copy', 0),
  (-109, NULL, '#webmcp_call', 0),
  (-110, NULL, '#media_start', 0),
  (-111, NULL, '#media_pause', 0),
  (-112, NULL, '#media_progress', 0),
  (-113, NULL, '#media_end', 0),
  (-114, NULL, '#media_error', 0),
  (-115, NULL, '#site_search', 0),
  (-116, NULL, '#pwa_install_prompt', 0),
  (-117, NULL, '#pwa_install', 0),
  (-118, NULL, '#pwa_launch', 0),
  (-121, NULL, '#internal_click', 0),
  (-122, NULL, '#contact_click', 0),
  (-123, NULL, '#share', 0),
  (-124, NULL, '#form_field', 0),
  (-125, NULL, '#print', 0),
  (-126, NULL, '#network_change', 0),
  (-127, NULL, '#file_select', 0),
  (-128, NULL, '#anchor_navigation', 0),
  (-129, NULL, '#ui_interaction', 0),
  (-130, NULL, '#engagement', 0);
CREATE TABLE events_p9 (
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
INSERT INTO events_p9 (
  event_pk, site_pk, event_id, event_name_id, occurred_at, received_at, sequence,
  source, visit_id, session_id, visitor_id, user_id, properties_json, node_count,
  payload_bytes
)
SELECT event_pk, site_pk, event_id, event_name_id, occurred_at, received_at,
  sequence, source, visit_id, session_id, visitor_id, user_id, properties_json,
  node_count, payload_bytes FROM events;
DROP TABLE events;
ALTER TABLE events_p9 RENAME TO events;
CREATE INDEX idx_events_site_time ON events(site_pk, occurred_at);
CREATE INDEX idx_events_site_name_time ON events(site_pk, event_name_id, occurred_at);
CREATE INDEX idx_events_site_visit_time ON events(site_pk, visit_id, occurred_at) WHERE visit_id IS NOT NULL;
CREATE INDEX idx_events_direct_session_time ON events(site_pk, session_id, occurred_at) WHERE visit_id IS NULL AND session_id IS NOT NULL;
CREATE INDEX idx_events_direct_visitor_time ON events(site_pk, visitor_id, occurred_at) WHERE visit_id IS NULL AND visitor_id IS NOT NULL;
CREATE INDEX idx_events_direct_user_time ON events(site_pk, user_id, occurred_at) WHERE visit_id IS NULL AND user_id IS NOT NULL;
CREATE UNIQUE INDEX idx_events_purchase_order ON events(site_pk, json_extract(properties_json, '$.orderId')) WHERE event_name_id = -1;
CREATE UNIQUE INDEX idx_events_refund_id ON events(site_pk, json_extract(properties_json, '$.refundId')) WHERE event_name_id = -2;
CREATE INDEX idx_events_purchase_currency ON events(site_pk, json_extract(properties_json, '$.currency'), occurred_at, purchase_amount_minor_gen) WHERE event_name_id = -1;
