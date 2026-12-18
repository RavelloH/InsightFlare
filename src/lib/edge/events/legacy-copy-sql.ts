/**
 * Pure SQL rebuild of legacy custom events (Node/Value trees) into M3 JSON
 * facts. Migration 0059 defines the migration form once as the view
 * `event_m3_copy_batch` and reads it for 40 pages (a test keeps the view body
 * byte-identical to this module); the controlled recovery catch-up reuses the
 * same rebuild for legacy rows written while the fence was lifted. An invalid legacy tree rebuilds to NULL and fails on
 * events.properties_json NOT NULL, aborting the whole transaction.
 */

import {
  LEGACY_OUTBOUND_EVENT_NAME,
  OUTBOUND_EVENT_ID,
  OUTBOUND_EVENT_NAME,
} from "@/lib/events/registry";

const canonicalLegacyNameId = (old: string) => `COALESCE(
  (SELECT id FROM event_names
    WHERE owner_scope = 0 AND id = ${OUTBOUND_EVENT_ID}
      AND name = '${OUTBOUND_EVENT_NAME}' AND ${old}.name = '${LEGACY_OUTBOUND_EVENT_NAME}'),
  (SELECT id FROM event_names
    WHERE owner_scope = ${old}.site_pk AND id > 0 AND name = ${old}.name)
)`;

export const LEGACY_COPY_CHUNK_ROWS = 5000;
/** Chunks per migration: the 0059 volume guard allows 200,000 events. */
export const LEGACY_MIGRATION_COPY_CHUNKS = 40;

const REBUILD = `rebuilt AS MATERIALIZED (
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
`;

/** Body of the 0059 view `event_m3_copy_batch`: keyset by preserved event_pk. */
export function legacyMigrationCopyView(): string {
  return `WITH chosen AS MATERIALIZED (
  SELECT * FROM custom_events
  WHERE event_pk > (SELECT coalesce(max(event_pk), 0) FROM events)
  ORDER BY event_pk LIMIT ${LEGACY_COPY_CHUNK_ROWS}
),
${REBUILD}SELECT r.event_pk, r.site_pk, r.event_id,
  (SELECT n.id FROM event_names n JOIN custom_event_names old ON old.id = r.event_name_id AND old.site_pk = r.site_pk
    WHERE n.owner_scope = r.site_pk AND n.name = old.name),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk;`;
}

/**
 * Catch-up chunk after a controlled unfence: legacy rows that have no M3 fact
 * yet (by site and event id; legacy keys are not monotonic because deleted
 * rows can be reused). New M3 facts may already own higher event_pk values,
 * so the copy assigns fresh keys; an event replayed by both writers is
 * copied once.
 */
export function legacyCatchUpCopyStatement(
  chosen = legacyMissingSelection(LEGACY_COPY_CHUNK_ROWS),
): string {
  return `WITH chosen AS MATERIALIZED (
  ${chosen}
),
${REBUILD}INSERT INTO events (site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source,
  visit_id, properties_json, node_count, payload_bytes)
SELECT r.site_pk, r.event_id,
  (SELECT ${canonicalLegacyNameId("old")} FROM custom_event_names old
    WHERE old.id = r.event_name_id AND old.site_pk = r.site_pk),
  r.occurred_at, r.received_at, NULLIF(r.sequence, 0), 'unknown', r.visit_id,
  r.payload, r.node_count, length(CAST(r.payload AS BLOB))
FROM rebuilt r ORDER BY r.event_pk`;
}

/** Stable selection of missing legacy facts within a write transaction. */
export function legacyMissingSelection(limit: number): string {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > LEGACY_COPY_CHUNK_ROWS + 1
  )
    throw new Error("Invalid legacy copy limit");
  return `SELECT * FROM custom_events c
    WHERE NOT EXISTS (SELECT 1 FROM events x WHERE x.site_pk = c.site_pk AND x.event_id = c.event_id)
    ORDER BY c.event_pk LIMIT ${limit}`;
}

/** The original atomic migration already proves its own copies. For an
 * exceptional repair/recovery, reconstruct a bounded fenced legacy page
 * and compare the complete immutable fact, not merely its identity.
 * Compare exact JSON first, then compare JSON trees ignoring object order
 * and numeric textual representation. Embedded NUL requires exact bytes:
 * some SQLite JSON accessors cannot faithfully compare decoded NUL strings. */
export function legacyRepairConflictExists(chosen: string): string {
  const tree = (payload: string) => `SELECT fullkey,
    CASE WHEN type IN ('integer','real') THEN 'number' ELSE type END AS kind,
    CASE WHEN type='text' THEN hex(CAST(atom AS BLOB)) ELSE atom END AS value,
    count(*) AS occurrences FROM json_tree(${payload}) GROUP BY 1,2,3`;
  return `WITH chosen AS MATERIALIZED (${chosen}), ${REBUILD}
    SELECT 1 FROM rebuilt r
    LEFT JOIN events e ON e.site_pk=r.site_pk AND e.event_id=r.event_id
    LEFT JOIN custom_event_names o ON o.id=r.event_name_id AND o.site_pk=r.site_pk
    WHERE e.event_pk IS NULL OR o.id IS NULL
      OR e.event_name_id IS NOT ${canonicalLegacyNameId("o")}
      OR e.occurred_at IS NOT r.occurred_at OR e.sequence IS NOT NULLIF(r.sequence,0)
      OR e.visit_id IS NOT r.visit_id OR e.session_id IS NOT NULL
      OR e.visitor_id IS NOT NULL OR e.user_id IS NOT NULL
      OR r.payload IS NULL OR e.node_count IS NOT r.node_count
      OR (CAST(r.payload AS BLOB) IS NOT CAST(e.properties_json AS BLOB)
        AND (instr(lower(r.payload),'\\u0000')>0
          OR instr(lower(e.properties_json),'\\u0000')>0
          OR EXISTS (${tree("r.payload")} EXCEPT ${tree("e.properties_json")})
          OR EXISTS (${tree("e.properties_json")} EXCEPT ${tree("r.payload")})))
    LIMIT 1`;
}
