import { OUTBOUND_EVENT_ID } from "@insightflare/sdk-core/link-events";

import type { DatabaseRuntime } from "@/lib/db";

/**
 * Moves the old tracker's ordinary "outbound_click" history to the
 * "#outbound_click" observation, one site and a couple of hundred events per tick.
 * Only events that exist at the first run are moved, so a site that later
 * tracks the old name itself keeps it. The old name rows stay.
 */

export const OUTBOUND_RENAME_STATE_KEY = "upgrade.outbound_click_rename";
export const OUTBOUND_RENAME_BATCH_EVENTS = 200;

const HOUR_MS = 3_600_000;

interface RenameState {
  done: boolean;
  maxEventPk: number;
  /** Position: the old name being moved and the first hour not yet visited. */
  nameId: number;
  fromMs: number;
}

/** Null once there is nothing left to do. */
export type OutboundRenameOutcome = { renamed: number; done: boolean } | null;

/** Exactly what the old tracker sent: the link and its host, nothing else. */
const OLD_TRACKER_EVENT = `source IN ('browser', 'unknown')
  AND json_type(properties_json, '$.url') IS 'text'
  AND json_type(properties_json, '$.domain') IS 'text'
  AND (SELECT count(*) FROM json_each(properties_json)) = 2
  AND length(json_extract(properties_json, '$.url')) <= 2048
  AND length(json_extract(properties_json, '$.domain')) BETWEEN 1 AND 253
  AND (instr(json_extract(properties_json, '$.url'), 'https://' || json_extract(properties_json, '$.domain') || '/') = 1
    OR instr(json_extract(properties_json, '$.url'), 'http://' || json_extract(properties_json, '$.domain') || '/') = 1
    OR instr(json_extract(properties_json, '$.url'), 'https://' || json_extract(properties_json, '$.domain') || ':') = 1
    OR instr(json_extract(properties_json, '$.url'), 'http://' || json_extract(properties_json, '$.domain') || ':') = 1)`;

async function loadState(db: DatabaseRuntime): Promise<RenameState> {
  const stored = await db.first<{ value_json: string }>({
    sql: "SELECT value_json FROM configs WHERE config_key = ?",
    bindings: [OUTBOUND_RENAME_STATE_KEY],
    tag: "events.outbound_rename.state",
  });
  if (stored) return JSON.parse(stored.value_json) as RenameState;
  const latest = await db.first<{ pk: number | null }>({
    sql: "SELECT max(event_pk) AS pk FROM events",
    tag: "events.outbound_rename.snapshot",
  });
  return { done: false, maxEventPk: latest?.pk ?? 0, nameId: 0, fromMs: 0 };
}

function saveState(state: RenameState) {
  return {
    sql: `INSERT INTO configs(config_key, value_json) VALUES (?, ?)
      ON CONFLICT(config_key) DO UPDATE SET value_json = excluded.value_json, updated_at = unixepoch()`,
    bindings: [OUTBOUND_RENAME_STATE_KEY, JSON.stringify(state)],
    tag: "events.outbound_rename.save",
  };
}

/** Field discovery for the observation, so its properties stay listed. */
function catalogStatements(sitePk: number, nameId: number) {
  // Only the two fields that moved, and only for a site that had events to move.
  const moved = `path_id IN (SELECT id FROM event_property_paths WHERE site_pk = ? AND path IN ('/url', '/domain'))
    AND EXISTS (SELECT 1 FROM events WHERE site_pk = ? AND event_name_id = ${OUTBOUND_EVENT_ID})`;
  return [
    {
      sql: `INSERT INTO event_property_definitions(site_pk, event_name_id, path_id, value_type,
          discovered_at, enum_state, numeric_rollup_from_hour)
        SELECT site_pk, ${OUTBOUND_EVENT_ID}, path_id, value_type, discovered_at, enum_state, numeric_rollup_from_hour
        FROM event_property_definitions WHERE site_pk = ? AND event_name_id = ? AND ${moved}
        ON CONFLICT(site_pk, event_name_id, path_id, value_type)
          DO UPDATE SET enum_state = max(enum_state, excluded.enum_state)`,
      bindings: [sitePk, nameId, sitePk, sitePk],
      tag: "events.outbound_rename.definitions",
    },
    {
      sql: `INSERT INTO event_property_value_catalog(site_pk, event_name_id, path_id, value_type, value_json, discovered_at)
        SELECT site_pk, ${OUTBOUND_EVENT_ID}, path_id, value_type, value_json, discovered_at
        FROM event_property_value_catalog WHERE site_pk = ? AND event_name_id = ? AND ${moved}
        ON CONFLICT DO NOTHING`,
      bindings: [sitePk, nameId, sitePk, sitePk],
      tag: "events.outbound_rename.values",
    },
  ];
}

export async function runOutboundRename(
  db: DatabaseRuntime,
  batchEvents = OUTBOUND_RENAME_BATCH_EVENTS,
): Promise<OutboundRenameOutcome> {
  const state = await loadState(db);
  if (state.done) return null;

  const name = await db.first<{ id: number; site_pk: number }>({
    sql: `SELECT id, site_pk FROM event_names
      WHERE name = 'outbound_click' AND id > 0 AND id >= ? ORDER BY id LIMIT 1`,
    bindings: [state.nameId],
    tag: "events.outbound_rename.name",
  });
  if (!name) {
    await db.batch([saveState({ ...state, done: true })]);
    return { renamed: 0, done: true };
  }
  const fromMs = name.id === state.nameId ? state.fromMs : 0;

  const last = await db.first<{ t: number | null }>({
    sql: `SELECT max(occurred_at) AS t FROM (
        SELECT occurred_at FROM events
        WHERE site_pk = ? AND event_name_id = ? AND occurred_at >= ?
          AND event_pk <= ? AND ${OLD_TRACKER_EVENT}
        ORDER BY occurred_at LIMIT ?)`,
    bindings: [name.site_pk, name.id, fromMs, state.maxEventPk, batchEvents],
    tag: "events.outbound_rename.batch",
  });
  if (last?.t === null || last?.t === undefined) {
    await db.batch([
      ...catalogStatements(name.site_pk, name.id),
      saveState({ ...state, nameId: name.id + 1, fromMs: 0 }),
    ]);
    return { renamed: 0, done: false };
  }

  // Whole hours, so that an hourly aggregate can be renamed as it is.
  const endHour = Math.floor(last.t / HOUR_MS) + 1;
  const endMs = endHour * HOUR_MS;
  const fromHour = Math.floor(fromMs / HOUR_MS);
  const scope = [name.site_pk, name.id, fromHour, endHour];
  const results = await db.batch([
    {
      sql: `UPDATE events SET event_name_id = ${OUTBOUND_EVENT_ID}
        WHERE site_pk = ? AND event_name_id = ? AND occurred_at >= ? AND occurred_at < ?
          AND event_pk <= ? AND ${OLD_TRACKER_EVENT}`,
      bindings: [name.site_pk, name.id, fromMs, endMs, state.maxEventPk],
      tag: "events.outbound_rename.events",
    },
    {
      sql: `UPDATE event_hourly_rollups AS r SET event_name_id = ${OUTBOUND_EVENT_ID}
        WHERE r.site_pk = ? AND r.event_name_id = ? AND r.hour_bucket >= ? AND r.hour_bucket < ?
          AND NOT EXISTS (SELECT 1 FROM event_hourly_rollups o WHERE o.site_pk = r.site_pk
            AND o.event_name_id = ${OUTBOUND_EVENT_ID} AND o.hour_bucket = r.hour_bucket)
          AND NOT EXISTS (SELECT 1 FROM events e WHERE e.site_pk = r.site_pk
            AND e.event_name_id = r.event_name_id
            AND e.occurred_at >= r.hour_bucket * ${HOUR_MS}
            AND e.occurred_at < (r.hour_bucket + 1) * ${HOUR_MS})`,
      bindings: scope,
      tag: "events.outbound_rename.rollups",
    },
    {
      // An hour that holds both names is recomputed from its events.
      sql: `INSERT INTO event_dirty_hours(site_pk, hour_bucket)
        SELECT r.site_pk, r.hour_bucket FROM event_hourly_rollups r
        WHERE r.site_pk = ? AND r.event_name_id = ? AND r.hour_bucket >= ? AND r.hour_bucket < ?
          AND EXISTS (SELECT 1 FROM events e WHERE e.site_pk = r.site_pk
            AND e.event_name_id = ${OUTBOUND_EVENT_ID}
            AND e.occurred_at >= r.hour_bucket * ${HOUR_MS}
            AND e.occurred_at < (r.hour_bucket + 1) * ${HOUR_MS})
        ON CONFLICT(site_pk, hour_bucket) DO NOTHING`,
      bindings: scope,
      tag: "events.outbound_rename.dirty",
    },
    {
      sql: `UPDATE event_hourly_aggregation_state SET fact_revision = fact_revision + 1, step = 0,
          cursor_occurred_at = NULL, cursor_event_pk = NULL, checkpoint_json = '{}', phase = 'compute'
        WHERE site_pk = ? AND claim_token IS NOT NULL AND claim_hour >= ? AND claim_hour < ?`,
      bindings: [name.site_pk, fromHour, endHour],
      tag: "events.outbound_rename.invalidate_claim",
    },
    saveState({ ...state, nameId: name.id, fromMs: endMs }),
  ]);
  return { renamed: Number(results[0]?.meta?.changes ?? 0), done: false };
}
