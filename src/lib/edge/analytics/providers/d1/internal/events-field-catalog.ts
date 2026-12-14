/**
 * Field discovery served from the P3 hourly rollups / catalog instead of a
 * recursive json_each scan over the whole window.
 *
 * Coverage proof (mirrors events/aggregation/hybrid.ts readEventCounts):
 * - only an unfiltered, unscoped query is eligible: filters cannot be
 *   evaluated against rollups, and filter evaluation never falls back to JS;
 * - whole hours in [ceil(from/H), min(floor(to/H), aggregated_until_hour+1))
 *   are covered; an hour with no rollup row inside that range is proven empty;
 * - a covered hour is served from rollups only when it is not in
 *   event_dirty_hours and its rollup row for the name has
 *   field_stats_complete = 1 and coverage_json.fields = true;
 * - everything else (partial edge hours, the unpublished tail, dirty hours,
 *   incomplete (hour, name) rows) is scanned raw, restricted to exactly those
 *   time ranges (and names), then merged by summing per (path, valueType).
 *   Sums are exact because every event belongs to exactly one hour. All
 *   coverage and fact reads are in one SQL snapshot; catalog examples alone
 *   are best effort and may be read separately.
 *
 * The site-wide catalog tables (definitions / value catalog) are capped and
 * therefore never prove that a path does not exist. They only provide example
 * values for rollup-derived rows. Filters and field-value queries compile from
 * the path, never from catalog membership.
 *
 * Precision: firstSeenAt / lastSeenAt of rollup-derived hours have hour
 * precision (first covered hour start, last covered hour end - 1); raw parts
 * are exact and the min / max is taken across parts.
 */
import { scopedFilterMetadata } from "@/lib/edge/analytics/contract";
import {
  type EventTargetInput,
  eventTargetIsSystem,
  eventTargetName,
} from "@/lib/edge/analytics/contract/event-identity";
import type { Env } from "@/lib/edge/types";

import type { EventFieldRow, FilterDocument, QueryWindow } from "./core";
import { queryD1All } from "./core";

const HOUR_MS = 3_600_000;
/** Beyond this many raw ranges the proof is not worth it: caller scans raw. */
const MAX_RAW_RANGES = 512;

export interface FieldCatalogOptions {
  /** Tests: skip the rollup proof and force the raw scan. */
  readonly forceRaw?: boolean;
}

/** Rollup path format ("~2" array wildcard) to the discovery format ("*"). */
export function discoveryPath(rollupPath: string): string {
  return rollupPath
    .split("/")
    .map((segment) => (segment === "~2" ? "*" : segment))
    .join("/");
}

function scalarRowsCte(): string {
  return `event_json_nodes(event_pk, occurred_at, value, type, path) AS (
  SELECT fe.event_pk, fe.occurred_at, e.properties_json, 'object', ''
  FROM raw_events fe
  INNER JOIN events e ON e.event_pk = fe.event_pk
  UNION ALL
  SELECT n.event_pk, n.occurred_at, child.value, child.type,
    n.path || '/' || CASE WHEN n.type = 'array' THEN '*'
      ELSE replace(replace(child.key, '~', '~0'), '/', '~1') END
  FROM event_json_nodes n
  CROSS JOIN json_each(CASE WHEN n.type IN ('object', 'array') THEN n.value ELSE '[]' END) child
),
field_scalars AS (
  SELECT
    path,
    CASE type WHEN 'null' THEN 0 WHEN 'text' THEN 1 WHEN 'integer' THEN 2
      WHEN 'real' THEN 2 ELSE 3 END AS valueType,
    event_pk,
    occurred_at,
    CASE WHEN type = 'text' THEN value END AS stringValue,
    CASE WHEN type IN ('integer', 'real') THEN value END AS numberValue,
    CASE WHEN type IN ('true', 'false') THEN value END AS booleanValue
  FROM event_json_nodes
  WHERE type NOT IN ('object', 'array')
)`;
}

type FieldSnapshotRow =
  | {
      kind: "rollup";
      hour_bucket: number;
      field_stats_json: string;
      numeric_stats_json: string;
    }
  | ({ kind: "raw" } & EventFieldRow)
  | { kind: "fallback" };

/**
 * Field rows of an unfiltered query, or null when the query is not eligible
 * (the caller then runs its raw scan). Rows are unsorted and unlimited.
 */
export async function queryEventFieldRowsFromCatalog(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName: EventTargetInput | undefined,
  options?: FieldCatalogOptions,
): Promise<EventFieldRow[] | null> {
  if (options?.forceRaw) return null;
  if (filters.root !== null || scopedFilterMetadata(filters)) return null;
  const { startMs: fromMs, endExclusiveMs: toMs } = window;
  if (!(fromMs < toMs)) return null;

  const [site] = await queryD1All<{ sitePk: number }>(
    env,
    "SELECT site_pk AS sitePk FROM site_identities WHERE site_id = ?",
    [siteId],
  );
  if (!site) return null;
  const sitePk = Number(site.sitePk);

  let nameId: number | null = null;
  if (eventName !== undefined) {
    const [row] = await queryD1All<{ id: number }>(
      env,
      eventTargetIsSystem(eventName)
        ? "SELECT id FROM event_names WHERE owner_scope = 0 AND name = ?"
        : "SELECT id FROM event_names WHERE owner_scope = ? AND name = ?",
      eventTargetIsSystem(eventName)
        ? [eventTargetName(eventName)]
        : [sitePk, eventTargetName(eventName)],
    );
    // Unknown name: no events can exist; the raw scan answers that cheaply.
    if (!row) return null;
    nameId = Number(row.id);
  }

  const firstWhole = Math.ceil(fromMs / HOUR_MS);
  const endWhole = Math.floor(toMs / HOUR_MS);
  if (endWhole <= firstWhole) return null;

  const snapshot = await queryD1All<FieldSnapshotRow>(
    env,
    `WITH RECURSIVE bounds AS MATERIALIZED (
  SELECT ?5 AS first_hour, max(?5, min(?6, coalesce((
    SELECT aggregated_until_hour + 1 FROM event_hourly_aggregation_state WHERE site_pk = ?1
  ), ?5))) AS end_hour
),
dirty AS MATERIALIZED (
  SELECT d.hour_bucket FROM event_dirty_hours d, bounds b
  WHERE d.site_pk = ?1 AND d.hour_bucket >= b.first_hour AND d.hour_bucket < b.end_hour
),
rollups AS MATERIALIZED (
  SELECT r.event_name_id, r.hour_bucket, r.field_stats_json, r.numeric_stats_json,
    (r.field_stats_complete = 1 AND coalesce(json_extract(r.coverage_json, '$.fields'), 0) = 1) AS complete
  FROM event_hourly_rollups r, bounds b
  WHERE r.site_pk = ?1 AND r.hour_bucket >= b.first_hour AND r.hour_bucket < b.end_hour
    AND (?2 IS NULL OR r.event_name_id = ?2)
    AND NOT EXISTS (SELECT 1 FROM dirty d WHERE d.hour_bucket = r.hour_bucket)
),
raw_ranges(from_ms, to_ms, name_id) AS MATERIALIZED (
  SELECT ?3, min(?4, first_hour * ${HOUR_MS}), NULL FROM bounds WHERE ?3 < first_hour * ${HOUR_MS}
  UNION ALL
  SELECT max(?3, end_hour * ${HOUR_MS}), ?4, NULL FROM bounds WHERE end_hour * ${HOUR_MS} < ?4
  UNION ALL
  SELECT hour_bucket * ${HOUR_MS}, (hour_bucket + 1) * ${HOUR_MS}, NULL FROM dirty
  UNION ALL
  SELECT hour_bucket * ${HOUR_MS}, (hour_bucket + 1) * ${HOUR_MS}, event_name_id FROM rollups WHERE complete <> 1
),
eligible AS MATERIALIZED (
  SELECT 1 FROM bounds WHERE end_hour > first_hour AND (SELECT count(*) FROM raw_ranges) <= ?7
),
raw_events AS MATERIALIZED (
  SELECT e.event_pk, e.occurred_at FROM eligible
  CROSS JOIN raw_ranges rg
  JOIN events e ON e.site_pk = ?1
    AND e.occurred_at >= rg.from_ms AND e.occurred_at < rg.to_ms
    AND (rg.name_id IS NULL OR e.event_name_id = rg.name_id)
    AND (?2 IS NULL OR e.event_name_id = ?2)
),
${scalarRowsCte()}
SELECT 'rollup' AS kind, hour_bucket, field_stats_json, numeric_stats_json,
  NULL AS path, NULL AS valueType, NULL AS events, NULL AS occurrences,
  NULL AS firstSeenAt, NULL AS lastSeenAt, NULL AS stringValue, NULL AS numberValue, NULL AS booleanValue
FROM eligible CROSS JOIN rollups WHERE complete = 1
UNION ALL
SELECT 'raw', NULL, NULL, NULL, path, valueType,
  count(DISTINCT event_pk), count(*), MIN(occurred_at), MAX(occurred_at),
  MIN(stringValue), MIN(numberValue), MIN(booleanValue)
FROM field_scalars GROUP BY path, valueType
UNION ALL
SELECT 'fallback', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
WHERE NOT EXISTS (SELECT 1 FROM eligible)`,
    [sitePk, nameId, fromMs, toMs, firstWhole, endWhole, MAX_RAW_RANGES],
  );
  if (snapshot.some((row) => row.kind === "fallback")) return null;
  const merged = new Map<string, EventFieldRow>();
  const key = (path: string, valueType: number) => `${valueType}\u0000${path}`;

  for (const row of snapshot) {
    if (row.kind !== "rollup") continue;
    const hourStart = Number(row.hour_bucket) * HOUR_MS;
    const hourLast = hourStart + HOUR_MS - 1;
    const stats = JSON.parse(row.field_stats_json) as Record<
      string,
      [number, number]
    >;
    const numeric = JSON.parse(row.numeric_stats_json) as Record<
      string,
      { min?: number }
    >;
    for (const [fieldKey, counts] of Object.entries(stats)) {
      const split = fieldKey.indexOf(":");
      const valueType = Number(fieldKey.slice(0, split));
      if (valueType > 3) continue; // containers are not values
      const path = discoveryPath(fieldKey.slice(split + 1));
      const entry = merged.get(key(path, valueType));
      const example =
        valueType === 2
          ? (numeric[fieldKey.slice(split + 1)]?.min ?? null)
          : null;
      if (!entry) {
        merged.set(key(path, valueType), {
          path,
          valueType,
          events: Number(counts[0]),
          occurrences: Number(counts[1]),
          firstSeenAt: hourStart,
          lastSeenAt: hourLast,
          stringValue: null,
          numberValue: example,
          booleanValue: null,
        });
      } else {
        entry.events += Number(counts[0]);
        entry.occurrences += Number(counts[1]);
        entry.firstSeenAt = Math.min(entry.firstSeenAt, hourStart);
        entry.lastSeenAt = Math.max(entry.lastSeenAt, hourLast);
        if (example !== null)
          entry.numberValue =
            entry.numberValue === null
              ? example
              : Math.min(entry.numberValue, example);
      }
    }
  }

  {
    for (const row of snapshot) {
      if (row.kind !== "raw") continue;
      const k = key(row.path, Number(row.valueType));
      const entry = merged.get(k);
      if (!entry) {
        merged.set(k, {
          path: row.path,
          firstSeenAt: Number(row.firstSeenAt),
          lastSeenAt: Number(row.lastSeenAt),
          stringValue: row.stringValue,
          numberValue: row.numberValue,
          booleanValue: row.booleanValue,
          valueType: Number(row.valueType),
          events: Number(row.events),
          occurrences: Number(row.occurrences),
        });
        continue;
      }
      entry.events += Number(row.events);
      entry.occurrences += Number(row.occurrences);
      entry.firstSeenAt = Math.min(entry.firstSeenAt, Number(row.firstSeenAt));
      entry.lastSeenAt = Math.max(entry.lastSeenAt, Number(row.lastSeenAt));
      // Raw values are real in-window values: prefer them as the example.
      entry.stringValue = row.stringValue ?? entry.stringValue;
      entry.booleanValue = row.booleanValue ?? entry.booleanValue;
      entry.numberValue =
        row.numberValue === null
          ? entry.numberValue
          : entry.numberValue === null
            ? row.numberValue
            : Math.min(entry.numberValue, row.numberValue);
    }
  }

  await fillCatalogExamples(env, sitePk, nameId, [...merged.values()]);
  return [...merged.values()];
}

/** Example values of rollup-only rows from the (capped) value catalog. */
async function fillCatalogExamples(
  env: Env,
  sitePk: number,
  nameId: number | null,
  rows: EventFieldRow[],
): Promise<void> {
  const pending = rows.filter(
    (row) =>
      (row.valueType === 1 && row.stringValue === null) ||
      (row.valueType === 3 && row.booleanValue === null),
  );
  if (pending.length === 0) return;
  const catalog = await queryD1All<{
    path: string;
    valueType: number;
    valueJson: string;
  }>(
    env,
    `SELECT p.path AS path, c.value_type AS valueType, min(c.value_json) AS valueJson
     FROM event_property_value_catalog c
     JOIN event_property_paths p ON p.site_pk = c.site_pk AND p.id = c.path_id
     WHERE c.site_pk = ? ${nameId === null ? "" : "AND c.event_name_id = ?"}
       AND c.value_type IN (1, 3)
     GROUP BY p.path, c.value_type`,
    nameId === null ? [sitePk] : [sitePk, nameId],
  );
  const examples = new Map(
    catalog.map((row) => [
      `${row.valueType}\u0000${discoveryPath(row.path)}`,
      row.valueJson,
    ]),
  );
  for (const row of pending) {
    const json = examples.get(`${row.valueType}\u0000${row.path}`);
    if (json === undefined) continue;
    try {
      const value: unknown = JSON.parse(json);
      if (row.valueType === 1 && typeof value === "string")
        row.stringValue = value;
      if (row.valueType === 3 && typeof value === "boolean")
        row.booleanValue = value ? 1 : 0;
    } catch {
      // An unreadable example is just absent.
    }
  }
}
