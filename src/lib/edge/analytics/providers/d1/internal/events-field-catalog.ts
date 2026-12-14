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
 *   Sums are exact because every event belongs to exactly one hour.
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

type Range = readonly [fromMs: number, toMs: number, nameId: number | null];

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

interface RollupRow {
  event_name_id: number;
  hour_bucket: number;
  field_stats_json: string;
  numeric_stats_json: string;
  complete: number;
}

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

  const [state] = await queryD1All<{ until: number | null }>(
    env,
    "SELECT aggregated_until_hour AS until FROM event_hourly_aggregation_state WHERE site_pk = ?",
    [sitePk],
  );
  const firstWhole = Math.ceil(fromMs / HOUR_MS);
  const endWhole = Math.floor(toMs / HOUR_MS);
  const coveredEnd =
    state && state.until !== null && state.until !== undefined
      ? Math.max(firstWhole, Math.min(endWhole, Number(state.until) + 1))
      : firstWhole;
  if (coveredEnd <= firstWhole) return null;

  const dirty = new Set(
    (
      await queryD1All<{ hour: number }>(
        env,
        `SELECT hour_bucket AS hour FROM event_dirty_hours
         WHERE site_pk = ? AND hour_bucket >= ? AND hour_bucket < ?`,
        [sitePk, firstWhole, coveredEnd],
      )
    ).map((row) => Number(row.hour)),
  );
  const rollups = await queryD1All<RollupRow>(
    env,
    `SELECT event_name_id, hour_bucket, field_stats_json, numeric_stats_json,
        (field_stats_complete = 1 AND coalesce(json_extract(coverage_json, '$.fields'), 0) = 1) AS complete
     FROM event_hourly_rollups
     WHERE site_pk = ? AND hour_bucket >= ? AND hour_bucket < ?
       ${nameId === null ? "" : "AND event_name_id = ?"}`,
    nameId === null
      ? [sitePk, firstWhole, coveredEnd]
      : [sitePk, firstWhole, coveredEnd, nameId],
  );

  const ranges: Range[] = [];
  if (fromMs < firstWhole * HOUR_MS)
    ranges.push([fromMs, Math.min(toMs, firstWhole * HOUR_MS), null]);
  if (coveredEnd * HOUR_MS < toMs)
    ranges.push([Math.max(fromMs, coveredEnd * HOUR_MS), toMs, null]);
  for (const hour of [...dirty].sort((a, b) => a - b))
    ranges.push([hour * HOUR_MS, (hour + 1) * HOUR_MS, null]);
  const served: RollupRow[] = [];
  for (const row of rollups) {
    const hour = Number(row.hour_bucket);
    if (dirty.has(hour)) continue;
    if (Number(row.complete) === 1) served.push(row);
    else
      ranges.push([
        hour * HOUR_MS,
        (hour + 1) * HOUR_MS,
        Number(row.event_name_id),
      ]);
  }
  if (ranges.length > MAX_RAW_RANGES) return null;

  const merged = new Map<string, EventFieldRow>();
  const key = (path: string, valueType: number) => `${valueType}\u0000${path}`;

  for (const row of served) {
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

  if (ranges.length > 0) {
    const raw = await queryD1All<EventFieldRow>(
      env,
      `WITH raw_events AS (
  SELECT e.event_pk, e.occurred_at
  FROM json_each(?) rg
  JOIN events e ON e.site_pk = ?
    AND e.occurred_at >= json_extract(rg.value, '$[0]')
    AND e.occurred_at < json_extract(rg.value, '$[1]')
    AND (json_extract(rg.value, '$[2]') IS NULL
      OR e.event_name_id = json_extract(rg.value, '$[2]'))
    ${nameId === null ? "" : "AND e.event_name_id = ?"}
),
${scalarRowsCte()}
SELECT path, valueType,
  count(DISTINCT event_pk) AS events,
  count(*) AS occurrences,
  MIN(occurred_at) AS firstSeenAt,
  MAX(occurred_at) AS lastSeenAt,
  MIN(stringValue) AS stringValue,
  MIN(numberValue) AS numberValue,
  MIN(booleanValue) AS booleanValue
FROM field_scalars
GROUP BY path, valueType`,
      nameId === null
        ? [JSON.stringify(ranges), sitePk]
        : [JSON.stringify(ranges), sitePk, nameId],
    );
    for (const row of raw) {
      const k = key(row.path, Number(row.valueType));
      const entry = merged.get(k);
      if (!entry) {
        merged.set(k, {
          ...row,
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
