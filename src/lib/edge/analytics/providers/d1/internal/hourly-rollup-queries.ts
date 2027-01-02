import { normalizeTimeZone } from "@/lib/analytics/time-zone";
import { D1_MAX_BOUND_PARAMETERS } from "@/lib/db";
import {
  ROLLUP_MAX_INLINE_IDENTITY_BYTES,
  ROLLUP_OVERFLOW_SCHEMA_VERSION,
  ROLLUP_SCHEMA_VERSION,
  ROLLUP_STALE_EVENT_SCHEMA_VERSION,
  type StoredRollupRow,
} from "@/lib/edge/analytics/contract/hourly-rollup";
import { runWithStaticSqlTemplate } from "@/lib/edge/analytics-engine/query-registry";
import { catchUpReplicaReads } from "@/lib/edge/observability/bindings";
import { sitePksFromSiteIdsSql } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import { ONE_HOUR_MS, resolveSessionWindowMinutes } from "@/lib/edge/utils";
import {
  type DurationSeed,
  MAX_DURATION_BASELINE_BYTES,
  MAX_DURATION_TRACKED_VISITS,
} from "@/lib/realtime/duration-projection";
import {
  createSessionPathSeedCollector,
  SESSION_PATH_SEED_MAX_BYTES,
} from "@/lib/realtime/session-path-projection";
import type {
  RealtimeActiveIdentityTrendBaseline,
  RealtimeBounceTrendBaseline,
  RealtimeLowCardinalityBaseline,
  RealtimeViewsBaseline,
  RealtimeViewsTrendBucket,
} from "@/lib/realtime/types";
import {
  buildRealtimeBloomDistinct,
  buildRealtimeRecentBloomDistinct,
  packRealtimeDistinct,
  REALTIME_ACTIVE_TREND_MAX_BYTES,
  REALTIME_BASELINE_TAIL_MAX_MS,
  REALTIME_BLOOM_BITS_PER_ID,
  REALTIME_BLOOM_MAX_BYTES,
  REALTIME_BOUNCE_TREND_MAX_BYTES,
  REALTIME_DISTINCT_MAX_ID_BYTES,
  REALTIME_DISTINCT_MAX_IDS,
  REALTIME_IDENTITY_TREND_MAX_REFERENCES,
  REALTIME_LOW_CARDINALITY_FIELDS,
  REALTIME_LOW_CARDINALITY_MAX_BYTES,
  REALTIME_LOW_CARDINALITY_MAX_KEYS,
} from "@/lib/realtime/types";

import {
  analyticsReader,
  EVENT_SESSION_ID_SQL,
  EVENT_VISITOR_ID_SQL,
} from "./core-sources";
import {
  buildTimeBuckets,
  type TimeBucket,
  timeBucketTimestamp,
} from "./core-time";
import type {
  FilterDocument,
  Interval,
  OverviewAggregateRow,
  QueryWindow,
  TrendAggregateRow,
} from "./core-types";
import { type D1ReadDiagnostics, recordD1RowsRead } from "./diagnostics";
function siteIdChunks(siteIds: string[], fixedBindingCount = 0): string[][] {
  const maxSiteIds = D1_MAX_BOUND_PARAMETERS - fixedBindingCount;
  if (maxSiteIds < 1 && siteIds.length > 0) {
    throw new Error("hourly_rollup_site_binding_limit");
  }
  const chunks: string[][] = [];
  for (let index = 0; index < siteIds.length; index += maxSiteIds) {
    chunks.push(siteIds.slice(index, index + maxSiteIds));
  }
  return chunks;
}
interface AggregationStateRow {
  siteId: string;
  aggregatedUntilHour: number;
}
interface RollupWindowGroup {
  siteIds: string[];
  split: NonNullable<ReturnType<typeof splitRollupWindow>>;
}
// Read only fields consumed by exact overview and trend aggregation.
type RollupReadRow = Pick<
  StoredRollupRow,
  | "siteId"
  | "hourBucket"
  | "views"
  | "durationMsSum"
  | "durationMsCount"
  | "visitorSetJson"
  | "sessionCountsJson"
> & {
  overflowSessions?: number;
  overflowVisitors?: number;
  overflowBounces?: number;
  sessions?: number;
  visitors?: number;
  bounces?: number;
  schemaVersion?: number;
  rowKind?: "rollup" | "event" | "event_hour" | "event_hour_overflow";
};
interface OverviewDetailVisitRow {
  siteId: string;
  visitorId: string;
  sessionId: string;
  durationMs: number | null;
  isVisit?: number;
}
interface DetailVisitRow extends OverviewDetailVisitRow {
  startedAt: number;
  lastActivityAt?: number | null;
  edgeVisitId?: string | null;
  durationVisitId?: string | null;
  durationStatus?: string | null;
  edgePathname?: string | null;
  visitId?: string | null;
  country?: string;
  deviceType?: string;
}
interface ObservationAccumulator {
  views: number;
  durationMsSum: number;
  durationMsCount: number;
  visitors: Set<string>;
}
interface MetricAccumulator extends ObservationAccumulator {
  sessionCounts: Map<string, number>;
  overflow?: boolean;
}
interface BucketAccumulator extends ObservationAccumulator {
  bucket: number;
  timestampMs: number;
  sessions: number;
  bounces: number;
}
interface SiteTrendAccumulator {
  bucketAccumulators: Map<number, BucketAccumulator>;
  sessionCounts: Map<string, number>;
  sessionFirstAt: Map<string, number>;
}
export function hasFilterDocument(filters: FilterDocument): boolean {
  return filters.root !== null;
}
function createObservationAccumulator(): ObservationAccumulator {
  return {
    views: 0,
    durationMsSum: 0,
    durationMsCount: 0,
    visitors: new Set<string>(),
  };
}
function createMetricAccumulator(): MetricAccumulator {
  return {
    ...createObservationAccumulator(),
    sessionCounts: new Map<string, number>(),
  };
}
function createBucketAccumulator(
  bucket: number,
  timestampMs: number,
): BucketAccumulator {
  return {
    ...createObservationAccumulator(),
    bucket,
    timestampMs,
    sessions: 0,
    bounces: 0,
  };
}
function addOverviewSessionCount(
  counts: Map<string, number>,
  sessionId: string | null | undefined,
  count: number,
): void {
  const normalized = String(sessionId ?? "").trim();
  if (!normalized) return;
  counts.set(normalized, (counts.get(normalized) ?? 0) + count);
}
function addSessionCount(
  counts: Map<string, number>,
  firstAt: Map<string, number>,
  sessionId: string | null | undefined,
  count: number,
  seenAt: number,
): void {
  const normalized = String(sessionId ?? "").trim();
  if (!normalized) return;
  counts.set(normalized, (counts.get(normalized) ?? 0) + count);
  const existing = firstAt.get(normalized);
  if (existing === undefined || seenAt < existing) {
    firstAt.set(normalized, seenAt);
  }
}
function addDetailVisit(
  accumulator: MetricAccumulator,
  row: OverviewDetailVisitRow,
) {
  if (row.isVisit === 3) {
    accumulator.overflow = true;
    return;
  }
  if (row.isVisit === 2) {
    for (const visitorId of parseJsonStringArray(row.visitorId)) {
      accumulator.visitors.add(visitorId);
    }
    for (const sessionId of parseJsonStringArray(row.sessionId)) {
      addOverviewSessionCount(accumulator.sessionCounts, sessionId, 0);
    }
    return;
  }
  const isVisit = row.isVisit !== 0;
  if (isVisit) accumulator.views += 1;
  const visitorId = String(row.visitorId ?? "").trim();
  if (visitorId) accumulator.visitors.add(visitorId);
  addOverviewSessionCount(
    accumulator.sessionCounts,
    row.sessionId,
    isVisit ? 1 : 0,
  );
  if (isVisit && typeof row.durationMs === "number" && row.durationMs >= 0) {
    accumulator.durationMsSum += row.durationMs;
    accumulator.durationMsCount += 1;
  }
}
function parseJsonStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => String(item ?? "").trim())
      .filter((item) => item.length > 0);
  } catch {
    return [];
  }
}
function parseSessionCountsJson(value: string): Array<[string, number]> {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    const rows: Array<[string, number]> = [];
    for (const item of parsed) {
      if (!Array.isArray(item) || item.length < 2) continue;
      const sessionId = String(item[0] ?? "").trim();
      const count = Number(item[1] ?? 0);
      if (!sessionId || !Number.isFinite(count) || count < 0) continue;
      rows.push([sessionId, Math.trunc(count)]);
    }
    return rows;
  } catch {
    return [];
  }
}
function addStoredRollup(
  accumulator: MetricAccumulator,
  row: RollupReadRow,
): void {
  if (row.rowKind === "event_hour_overflow") {
    accumulator.overflow = true;
    return;
  }
  if (row.rowKind === "event_hour") {
    for (const visitorId of parseJsonStringArray(row.visitorSetJson)) {
      accumulator.visitors.add(visitorId);
    }
    for (const sessionId of parseJsonStringArray(row.sessionCountsJson)) {
      addOverviewSessionCount(accumulator.sessionCounts, sessionId, 0);
    }
    return;
  }
  if (row.rowKind === "event") {
    const visitorId = String(row.visitorSetJson ?? "").trim();
    if (visitorId) accumulator.visitors.add(visitorId);
    addOverviewSessionCount(
      accumulator.sessionCounts,
      String(row.sessionCountsJson ?? ""),
      0,
    );
    return;
  }
  accumulator.views += Number(row.views ?? 0);
  accumulator.durationMsSum += Number(row.durationMsSum ?? 0);
  accumulator.durationMsCount += Number(row.durationMsCount ?? 0);
  for (const visitorId of parseJsonStringArray(row.visitorSetJson)) {
    accumulator.visitors.add(visitorId);
  }
  for (const [sessionId, count] of parseSessionCountsJson(
    row.sessionCountsJson,
  )) {
    addOverviewSessionCount(accumulator.sessionCounts, sessionId, count);
  }
}
function overviewFromAccumulator(
  accumulator: MetricAccumulator,
): OverviewAggregateRow {
  let bounces = 0;
  for (const count of accumulator.sessionCounts.values()) {
    if (count === 1) bounces += 1;
  }
  return {
    views: accumulator.views,
    sessions: accumulator.sessionCounts.size,
    visitors: accumulator.visitors.size,
    bounces,
    totalDuration: accumulator.durationMsSum,
    durationViews: accumulator.durationMsCount,
  };
}
function addMetricAccumulator(
  target: MetricAccumulator,
  source: MetricAccumulator,
): void {
  target.views += source.views;
  target.durationMsSum += source.durationMsSum;
  target.durationMsCount += source.durationMsCount;
  for (const visitorId of source.visitors) target.visitors.add(visitorId);
  for (const [sessionId, count] of source.sessionCounts.entries()) {
    addOverviewSessionCount(target.sessionCounts, sessionId, count);
  }
}
/** UTC full-hour candidate bounds; site checkpoints may shorten them. */
export function fullHourlyRollupBounds(window: QueryWindow) {
  const firstFullHour = Math.ceil(window.startMs / ONE_HOUR_MS);
  const endExclusiveHour = Math.floor(window.endExclusiveMs / ONE_HOUR_MS);
  return firstFullHour < endExclusiveHour
    ? { firstFullHour, endExclusiveHour }
    : null;
}
function splitRollupWindow(
  window: QueryWindow,
  aggregatedUntilHour: number,
): {
  rollupStartHour: number;
  rollupEndExclusiveHour: number;
  prefix: QueryWindow | null;
  suffix: QueryWindow | null;
} | null {
  const bounds = fullHourlyRollupBounds(window);
  if (!bounds) return null;
  const { firstFullHour, endExclusiveHour } = bounds;
  const aggregatedEndExclusiveHour = aggregatedUntilHour + 1;
  const rollupEndExclusiveHour = Math.min(
    endExclusiveHour,
    aggregatedEndExclusiveHour,
  );
  if (firstFullHour >= rollupEndExclusiveHour) return null;

  const rollupStartMs = firstFullHour * ONE_HOUR_MS;
  const rollupEndExclusiveMs = rollupEndExclusiveHour * ONE_HOUR_MS;
  const prefix =
    window.startMs < rollupStartMs
      ? { ...window, endExclusiveMs: rollupStartMs }
      : null;
  const suffix =
    rollupEndExclusiveMs < window.endExclusiveMs
      ? { ...window, startMs: rollupEndExclusiveMs }
      : null;
  return {
    rollupStartHour: firstFullHour,
    rollupEndExclusiveHour,
    prefix,
    suffix,
  };
}
async function queryAggregationStates(
  env: Env,
  siteIds: string[],
  diagnostics?: D1ReadDiagnostics,
): Promise<Map<string, number>> {
  if (siteIds.length === 0) return new Map();
  const states = new Map<string, number>();
  const requested = new Set(siteIds);
  for (const chunk of siteIdChunks(siteIds)) {
    const result = await runWithStaticSqlTemplate(
      { id: "analytics.rollup.aggregation_state", variant: "rollup" },
      () =>
        analyticsReader(env).all<AggregationStateRow>({
          sql: `
      SELECT site_id AS siteId, aggregated_until_hour AS aggregatedUntilHour
      FROM visit_hourly_aggregation_state
      WHERE site_pk IN ${sitePksFromSiteIdsSql(chunk.length)}
    `,
          bindings: [...chunk],
          tag: "analytics.visit_hourly_aggregation_state.all",
        }),
    );
    recordD1RowsRead(diagnostics, result);
    for (const row of result.results) {
      const siteId = String(row.siteId ?? "");
      const aggregatedUntilHour = Number(row.aggregatedUntilHour);
      if (!requested.has(siteId) || !Number.isFinite(aggregatedUntilHour)) {
        continue;
      }
      states.set(siteId, aggregatedUntilHour);
    }
  }
  return states;
}
function groupSitesByRollupWindow(
  siteIds: string[],
  states: Map<string, number>,
  window: QueryWindow,
): RollupWindowGroup[] {
  const groups = new Map<string, RollupWindowGroup>();
  for (const siteId of siteIds) {
    const aggregatedUntilHour = states.get(siteId);
    if (aggregatedUntilHour === undefined) continue;
    const split = splitRollupWindow(window, aggregatedUntilHour);
    if (!split) continue;
    const key = [
      split.rollupStartHour,
      split.rollupEndExclusiveHour,
      split.prefix?.startMs ?? "",
      split.prefix?.endExclusiveMs ?? "",
      split.suffix?.startMs ?? "",
      split.suffix?.endExclusiveMs ?? "",
    ].join(":");
    const existing = groups.get(key);
    if (existing) {
      existing.siteIds.push(siteId);
    } else {
      groups.set(key, { siteIds: [siteId], split });
    }
  }
  return [...groups.values()];
}
/** Prove none of the selected sites would use the Overview rollup path.
 * The grouped raw reader rechecks this in its own D1 snapshot. */
export async function allOverviewSitesUseRaw(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
): Promise<boolean> {
  if (!fullHourlyRollupBounds(window)) return true;
  const states = await queryAggregationStates(env, siteIds);
  return groupSitesByRollupWindow(siteIds, states, window).length === 0;
}

async function queryDetailAccumulatorsForSites(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  diagnostics?: D1ReadDiagnostics,
): Promise<Map<string, MetricAccumulator>> {
  if (siteIds.length === 0 || window.endExclusiveMs <= window.startMs) {
    return new Map();
  }
  const accumulators = new Map<string, MetricAccumulator>();
  for (const chunk of siteIdChunks(siteIds, 2)) {
    const result = await runWithStaticSqlTemplate(
      { id: "analytics.rollup.visit_details", variant: "raw.unfiltered" },
      () =>
        analyticsReader(env).all<OverviewDetailVisitRow>({
          sql: `
      WITH
        selected_sites AS MATERIALIZED ${sitePksFromSiteIdsSql(chunk.length)},
        edge_window AS MATERIALIZED (SELECT ? AS start_ms, ? AS end_ms),
        edge_events AS MATERIALIZED (
          SELECT
            ce_site.site_id AS siteId,
            TRIM(COALESCE(${EVENT_VISITOR_ID_SQL}, '')) AS visitorId,
            TRIM(COALESCE(${EVENT_SESSION_ID_SQL}, '')) AS sessionId
          FROM edge_window w
          CROSS JOIN events ce
          INNER JOIN site_identities ce_site
            ON ce_site.site_pk = ce.site_pk
          LEFT JOIN visits v
            ON v.site_pk = ce.site_pk
           AND v.visit_id = ce.visit_id
          WHERE ce.site_pk IN (SELECT site_pk FROM selected_sites)
            AND ce.occurred_at >= w.start_ms AND ce.occurred_at < w.end_ms
        ),
        edge_event_visitors AS MATERIALIZED (
          SELECT DISTINCT siteId, visitorId FROM edge_events WHERE visitorId != ''
        ),
        edge_event_sessions AS MATERIALIZED (
          SELECT DISTINCT siteId, sessionId FROM edge_events WHERE sessionId != ''
        ),
        edge_event_sites AS MATERIALIZED (
          SELECT DISTINCT siteId FROM edge_events
        ),
        edge_event_v_bytes AS (
          SELECT siteId, COALESCE(SUM(LENGTH(CAST(visitorId AS BLOB)) + 3), 0) + 2 AS bytes
          FROM edge_event_visitors
          GROUP BY siteId
        ),
        edge_event_s_bytes AS (
          SELECT siteId, COALESCE(SUM(LENGTH(CAST(sessionId AS BLOB)) + 3), 0) + 2 AS bytes
          FROM edge_event_sessions
          GROUP BY siteId
        ),
        edge_event_inline AS MATERIALIZED (
          SELECT s.siteId
          FROM edge_event_sites s
          LEFT JOIN edge_event_v_bytes vb ON vb.siteId = s.siteId
          LEFT JOIN edge_event_s_bytes sb ON sb.siteId = s.siteId
          WHERE COALESCE(vb.bytes, 2) + COALESCE(sb.bytes, 2) <= ${ROLLUP_MAX_INLINE_IDENTITY_BYTES}
        )
      SELECT
        site_id AS siteId,
        COALESCE(visitor_id, '') AS visitorId,
        COALESCE(session_id, '') AS sessionId,
        duration_ms AS durationMs,
        1 AS isVisit
      FROM visits
      CROSS JOIN edge_window w
      WHERE site_pk IN (SELECT site_pk FROM selected_sites)
        AND started_at >= w.start_ms AND started_at < w.end_ms
      UNION ALL
      SELECT
        s.siteId,
        COALESCE(
          (SELECT json_group_array(v.visitorId) FROM edge_event_visitors v WHERE v.siteId = s.siteId),
          '[]'
        ) AS visitorId,
        COALESCE(
          (SELECT json_group_array(se.sessionId) FROM edge_event_sessions se WHERE se.siteId = s.siteId),
          '[]'
        ) AS sessionId,
        NULL AS durationMs,
        2 AS isVisit
      FROM edge_event_inline s
      UNION ALL
      SELECT
        s.siteId,
        '[]' AS visitorId,
        '[]' AS sessionId,
        NULL AS durationMs,
        3 AS isVisit
      FROM edge_event_sites s
      WHERE s.siteId NOT IN (SELECT siteId FROM edge_event_inline)
    `,
          bindings: [...chunk, window.startMs, window.endExclusiveMs],
          tag: "analytics.visits.all",
        }),
    );
    recordD1RowsRead(diagnostics, result);

    for (const row of result.results) {
      const siteId = row.siteId;
      const accumulator = accumulators.get(siteId) ?? createMetricAccumulator();
      addDetailVisit(accumulator, row);
      accumulators.set(siteId, accumulator);
    }
  }
  return accumulators;
}
async function queryStoredRollupsForSites(
  env: Env,
  siteIds: string[],
  startHour: number,
  endExclusiveHour: number,
  diagnostics?: D1ReadDiagnostics,
): Promise<RollupReadRow[]> {
  if (siteIds.length === 0 || endExclusiveHour <= startHour) return [];
  const rollups: RollupReadRow[] = [];
  for (const chunk of siteIdChunks(siteIds, 2)) {
    const result = await runWithStaticSqlTemplate(
      { id: "analytics.rollup.hourly_rows", variant: "rollup" },
      () =>
        analyticsReader(env).all<RollupReadRow>({
          sql: `
      WITH
        selected_sites AS MATERIALIZED ${sitePksFromSiteIdsSql(chunk.length)},
        rollup_bounds AS MATERIALIZED (SELECT ? AS start_hour, ? AS end_hour),
        stored_rollups AS MATERIALIZED (
          SELECT
            r.site_pk,
            r.site_id AS siteId,
            r.hour_bucket AS hourBucket,
            r.views,
            CASE WHEN ABS(r.schema_version) >= ${ROLLUP_OVERFLOW_SCHEMA_VERSION} THEN r.sessions ELSE 0 END AS overflowSessions,
            CASE WHEN ABS(r.schema_version) >= ${ROLLUP_OVERFLOW_SCHEMA_VERSION} THEN r.visitors ELSE 0 END AS overflowVisitors,
            CASE WHEN ABS(r.schema_version) >= ${ROLLUP_OVERFLOW_SCHEMA_VERSION} THEN r.bounces ELSE 0 END AS overflowBounces,
            r.duration_ms_sum AS durationMsSum,
            r.duration_ms_count AS durationMsCount,
            r.visitor_set_json AS visitorSetJson,
            r.session_counts_json AS sessionCountsJson,
            r.schema_version AS schemaVersion
          FROM rollup_bounds b
          CROSS JOIN visit_hourly_rollups r
          WHERE r.site_pk IN (SELECT site_pk FROM selected_sites)
            AND r.hour_bucket >= b.start_hour AND r.hour_bucket < b.end_hour
        ),
        v2_hours AS MATERIALIZED (
          SELECT
            sr.site_pk,
            sr.hourBucket AS hour_bucket,
            LEAD(sr.hourBucket) OVER (PARTITION BY sr.site_pk ORDER BY sr.hourBucket) AS next_hour,
            ROW_NUMBER() OVER (PARTITION BY sr.site_pk ORDER BY sr.hourBucket) AS rn
          FROM stored_rollups sr
          WHERE sr.schemaVersion >= ${ROLLUP_SCHEMA_VERSION}
            AND EXISTS (
              SELECT 1
              FROM event_hourly_aggregation_state es
              WHERE es.site_pk = sr.site_pk
                AND es.aggregated_until_hour >= sr.hourBucket
            )
            AND NOT EXISTS (
              SELECT 1
              FROM event_dirty_hours d
              WHERE d.site_pk = sr.site_pk
                AND d.hour_bucket = sr.hourBucket
            )
        ),
        event_fallback_ranges AS MATERIALIZED (
          SELECT
            s.site_pk,
            b.start_hour AS gap_start_hour,
            b.end_hour AS gap_end_hour
          FROM selected_sites s
          CROSS JOIN rollup_bounds b
          WHERE NOT EXISTS (
            SELECT 1 FROM v2_hours v2 WHERE v2.site_pk = s.site_pk
          )
          UNION ALL
          SELECT
            v2.site_pk,
            b.start_hour AS gap_start_hour,
            v2.hour_bucket AS gap_end_hour
          FROM v2_hours v2
          CROSS JOIN rollup_bounds b
          WHERE v2.rn = 1 AND v2.hour_bucket > b.start_hour
          UNION ALL
          SELECT
            v2.site_pk,
            v2.hour_bucket + 1 AS gap_start_hour,
            COALESCE(v2.next_hour, b.end_hour) AS gap_end_hour
          FROM v2_hours v2
          CROSS JOIN rollup_bounds b
          WHERE COALESCE(v2.next_hour, b.end_hour) > v2.hour_bucket + 1
        ),
        event_fallback_raw AS MATERIALIZED (
          SELECT
            ce_site.site_id AS siteId,
            CAST(ce.occurred_at / ${ONE_HOUR_MS} AS INTEGER) AS hourBucket,
            TRIM(COALESCE(${EVENT_VISITOR_ID_SQL}, '')) AS visitorId,
            TRIM(COALESCE(${EVENT_SESSION_ID_SQL}, '')) AS sessionId
          FROM event_fallback_ranges efr
          CROSS JOIN site_identities ce_site
          CROSS JOIN events ce
          LEFT JOIN visits v
            ON v.site_pk = ce.site_pk
           AND v.visit_id = ce.visit_id
          WHERE ce_site.site_pk = efr.site_pk
            AND ce.site_pk = efr.site_pk
            AND ce.occurred_at >= efr.gap_start_hour * ${ONE_HOUR_MS}
            AND ce.occurred_at < efr.gap_end_hour * ${ONE_HOUR_MS}
        ),
        event_fallback_hours AS MATERIALIZED (
          SELECT DISTINCT siteId, hourBucket FROM event_fallback_raw
        ),
        event_fallback_visitors AS MATERIALIZED (
          SELECT DISTINCT siteId, hourBucket, visitorId
          FROM event_fallback_raw
          WHERE visitorId != ''
        ),
        event_fallback_sessions AS MATERIALIZED (
          SELECT DISTINCT siteId, hourBucket, sessionId
          FROM event_fallback_raw
          WHERE sessionId != ''
        ),
        event_fallback_v_bytes AS (
          SELECT
            siteId,
            hourBucket,
            COALESCE(SUM(LENGTH(CAST(visitorId AS BLOB)) + 3), 0) + 2 AS bytes
          FROM event_fallback_visitors
          GROUP BY siteId, hourBucket
        ),
        event_fallback_s_bytes AS (
          SELECT
            siteId,
            hourBucket,
            COALESCE(SUM(LENGTH(CAST(sessionId AS BLOB)) + 3), 0) + 2 AS bytes
          FROM event_fallback_sessions
          GROUP BY siteId, hourBucket
        ),
        event_fallback_inline AS MATERIALIZED (
          SELECT h.siteId, h.hourBucket
          FROM event_fallback_hours h
          LEFT JOIN event_fallback_v_bytes vb
            ON vb.siteId = h.siteId AND vb.hourBucket = h.hourBucket
          LEFT JOIN event_fallback_s_bytes sb
            ON sb.siteId = h.siteId AND sb.hourBucket = h.hourBucket
          WHERE COALESCE(vb.bytes, 2) + COALESCE(sb.bytes, 2) <= ${ROLLUP_MAX_INLINE_IDENTITY_BYTES}
        )
      SELECT
        'rollup' AS rowKind,
        siteId,
        hourBucket,
        views,
        overflowSessions,
        overflowVisitors,
        overflowBounces,
        durationMsSum,
        durationMsCount,
        visitorSetJson,
        sessionCountsJson,
        schemaVersion
      FROM stored_rollups
      UNION ALL
      SELECT
        'event_hour' AS rowKind,
        h.siteId,
        h.hourBucket,
        0 AS views,
        0 AS overflowSessions,
        0 AS overflowVisitors,
        0 AS overflowBounces,
        0 AS durationMsSum,
        0 AS durationMsCount,
        COALESCE(
          (SELECT json_group_array(v.visitorId)
           FROM event_fallback_visitors v
           WHERE v.siteId = h.siteId AND v.hourBucket = h.hourBucket),
          '[]'
        ) AS visitorSetJson,
        COALESCE(
          (SELECT json_group_array(s.sessionId)
           FROM event_fallback_sessions s
           WHERE s.siteId = h.siteId AND s.hourBucket = h.hourBucket),
          '[]'
        ) AS sessionCountsJson,
        0 AS schemaVersion
      FROM event_fallback_inline h
      UNION ALL
      SELECT
        'event_hour_overflow' AS rowKind,
        h.siteId,
        h.hourBucket,
        0 AS views,
        0 AS overflowSessions,
        0 AS overflowVisitors,
        0 AS overflowBounces,
        0 AS durationMsSum,
        0 AS durationMsCount,
        '[]' AS visitorSetJson,
        '[]' AS sessionCountsJson,
        0 AS schemaVersion
      FROM event_fallback_hours h
      WHERE NOT EXISTS (
        SELECT 1 FROM event_fallback_inline i
        WHERE i.siteId = h.siteId AND i.hourBucket = h.hourBucket
      )
      ORDER BY hourBucket ASC
    `,
          bindings: [...chunk, startHour, endExclusiveHour],
          tag: "analytics.visit_hourly_rollups.all",
        }),
    );
    recordD1RowsRead(diagnostics, result);
    for (const row of result.results) {
      rollups.push(row);
    }
  }
  return rollups.sort(
    (left, right) =>
      left.hourBucket - right.hourBucket ||
      left.siteId.localeCompare(right.siteId),
  );
}
/** The stored hours and the raw edges around them are independent reads. */
function readRollupGroup<Detail>(
  env: Env,
  { siteIds, split }: RollupWindowGroup,
  diagnostics: D1ReadDiagnostics | undefined,
  readEdge: (edge: QueryWindow) => Promise<Detail>,
): Promise<[RollupReadRow[], Detail[]]> {
  return Promise.all([
    queryStoredRollupsForSites(
      env,
      siteIds,
      split.rollupStartHour,
      split.rollupEndExclusiveHour,
      diagnostics,
    ),
    Promise.all(
      [split.prefix, split.suffix]
        .filter((edge) => edge !== null)
        .map(readEdge),
    ),
  ]);
}
export async function queryOverviewForSitesFromHourlyRollupsPartial(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  diagnostics?: D1ReadDiagnostics,
): Promise<Map<string, OverviewAggregateRow>> {
  if (siteIds.length === 0) return new Map();
  const states = await queryAggregationStates(env, siteIds, diagnostics);
  const result = new Map<string, OverviewAggregateRow>();
  for (const group of groupSitesByRollupWindow(siteIds, states, window)) {
    const bySite = new Map<string, MetricAccumulator>();
    const ensure = (siteId: string) => {
      const existing = bySite.get(siteId);
      if (existing) return existing;
      const next = createMetricAccumulator();
      bySite.set(siteId, next);
      return next;
    };

    const [rollups, details] = await readRollupGroup(
      env,
      group,
      diagnostics,
      (edge) =>
        queryDetailAccumulatorsForSites(env, group.siteIds, edge, diagnostics),
    );
    const singleCleanHour =
      group.split.prefix === null &&
      group.split.suffix === null &&
      group.split.rollupEndExclusiveHour - group.split.rollupStartHour === 1;
    const overflowSites = new Set<string>();
    const sitesWithEventFallback = new Set<string>();
    const storedOverflowBySite = new Map<string, RollupReadRow>();
    for (const rollup of rollups) {
      if (rollup.rowKind === "event_hour_overflow") {
        overflowSites.add(rollup.siteId);
        continue;
      }
      if (rollup.rowKind === "event_hour" || rollup.rowKind === "event") {
        sitesWithEventFallback.add(rollup.siteId);
      } else if (
        Math.abs(Number(rollup.schemaVersion ?? 1)) >=
        ROLLUP_OVERFLOW_SCHEMA_VERSION
      ) {
        if (
          Number(rollup.schemaVersion ?? 1) <=
            ROLLUP_STALE_EVENT_SCHEMA_VERSION ||
          !singleCleanHour ||
          storedOverflowBySite.has(rollup.siteId)
        ) {
          overflowSites.add(rollup.siteId);
        } else {
          storedOverflowBySite.set(rollup.siteId, rollup);
        }
        continue;
      }
      addStoredRollup(ensure(rollup.siteId), rollup);
    }
    for (const [siteId] of storedOverflowBySite) {
      if (sitesWithEventFallback.has(siteId)) overflowSites.add(siteId);
    }
    for (const detail of details) {
      for (const [siteId, accumulator] of detail.entries()) {
        if (accumulator.overflow) {
          overflowSites.add(siteId);
          continue;
        }
        addMetricAccumulator(ensure(siteId), accumulator);
      }
    }
    for (const siteId of group.siteIds) {
      if (overflowSites.has(siteId)) continue;
      const directOverflow = storedOverflowBySite.get(siteId);
      if (directOverflow) {
        result.set(siteId, {
          views: Number(directOverflow.views ?? 0),
          sessions: Number(
            directOverflow.overflowSessions ?? directOverflow.sessions ?? 0,
          ),
          visitors: Number(
            directOverflow.overflowVisitors ?? directOverflow.visitors ?? 0,
          ),
          bounces: Number(
            directOverflow.overflowBounces ?? directOverflow.bounces ?? 0,
          ),
          totalDuration: Number(directOverflow.durationMsSum ?? 0),
          durationViews: Number(directOverflow.durationMsCount ?? 0),
        });
        continue;
      }
      result.set(
        siteId,
        overviewFromAccumulator(
          bySite.get(siteId) ?? createMetricAccumulator(),
        ),
      );
    }
  }
  return result;
}
export async function queryOverviewForSitesFromHourlyRollups(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  diagnostics?: D1ReadDiagnostics,
): Promise<Map<string, OverviewAggregateRow> | null> {
  const rollup = await queryOverviewForSitesFromHourlyRollupsPartial(
    env,
    siteIds,
    window,
    diagnostics,
  );
  return rollup.size === siteIds.length ? rollup : null;
}
function bucketIndexForTimestamp(
  buckets: ReturnType<typeof buildTimeBuckets>,
  timestampMs: number,
): number | null {
  let lower = 0;
  let upper = buckets.length - 1;
  while (lower <= upper) {
    const middle = lower + Math.floor((upper - lower) / 2);
    const bucket = buckets[middle];
    if (timestampMs < bucket.startMs) {
      upper = middle - 1;
    } else if (timestampMs >= bucket.endExclusiveMs) {
      lower = middle + 1;
    } else {
      return bucket.index;
    }
  }
  return null;
}
function canUseHourlyRollupsForTrend(
  buckets: ReturnType<typeof buildTimeBuckets>,
): boolean {
  return buckets.every(
    (bucket) =>
      bucket.startMs % ONE_HOUR_MS === 0 &&
      bucket.endExclusiveMs % ONE_HOUR_MS === 0,
  );
}
function ensureTrendBucket(
  trend: SiteTrendAccumulator,
  bucket: number,
  timestampMs: number,
): BucketAccumulator {
  const existing = trend.bucketAccumulators.get(bucket);
  if (existing) return existing;
  const next = createBucketAccumulator(bucket, timestampMs);
  trend.bucketAccumulators.set(bucket, next);
  return next;
}
function createSiteTrendAccumulator(): SiteTrendAccumulator {
  return {
    bucketAccumulators: new Map(),
    sessionCounts: new Map(),
    sessionFirstAt: new Map(),
  };
}
function addRollupToTrend(
  trend: SiteTrendAccumulator,
  rollup: RollupReadRow,
  buckets: ReturnType<typeof buildTimeBuckets>,
): void {
  const hourStartMs = rollup.hourBucket * ONE_HOUR_MS;
  const bucket = bucketIndexForTimestamp(buckets, hourStartMs);
  if (bucket === null) return;
  const bucketAccumulator = ensureTrendBucket(
    trend,
    bucket,
    timeBucketTimestamp(buckets, bucket),
  );
  if (rollup.rowKind === "event_hour") {
    for (const visitorId of parseJsonStringArray(rollup.visitorSetJson)) {
      bucketAccumulator.visitors.add(visitorId);
    }
    for (const sessionId of parseJsonStringArray(rollup.sessionCountsJson)) {
      addSessionCount(
        trend.sessionCounts,
        trend.sessionFirstAt,
        sessionId,
        0,
        hourStartMs,
      );
    }
    return;
  }
  if (rollup.rowKind === "event") {
    const visitorId = String(rollup.visitorSetJson ?? "").trim();
    if (visitorId) bucketAccumulator.visitors.add(visitorId);
    addSessionCount(
      trend.sessionCounts,
      trend.sessionFirstAt,
      String(rollup.sessionCountsJson ?? ""),
      0,
      hourStartMs,
    );
    return;
  }
  bucketAccumulator.views += Number(rollup.views ?? 0);
  bucketAccumulator.durationMsSum += Number(rollup.durationMsSum ?? 0);
  bucketAccumulator.durationMsCount += Number(rollup.durationMsCount ?? 0);
  for (const visitorId of parseJsonStringArray(rollup.visitorSetJson)) {
    bucketAccumulator.visitors.add(visitorId);
  }
  for (const [sessionId, count] of parseSessionCountsJson(
    rollup.sessionCountsJson,
  )) {
    addSessionCount(
      trend.sessionCounts,
      trend.sessionFirstAt,
      sessionId,
      count,
      hourStartMs,
    );
  }
}
const REALTIME_DAY_MS = 24 * ONE_HOUR_MS;
const MAX_RECENT_MEMBERS = Math.floor(
  (REALTIME_BLOOM_MAX_BYTES * 8) / REALTIME_BLOOM_BITS_PER_ID,
);
/** Reuse parsed strings. Downgrade once at a budget boundary; no sorting,
 * repeated JSON parsing, or D1 reads. */
function createRecentIdentityCollector(
  window: QueryWindow,
  sessionWindowMinutes: number,
) {
  const sessionFromMs = Math.max(
    window.startMs,
    window.endExclusiveMs -
      Math.max(2 * ONE_HOUR_MS, sessionWindowMinutes * 2 * 60_000),
  );
  let visitorFromMs = Math.max(
    window.startMs,
    window.endExclusiveMs - 7 * REALTIME_DAY_MS,
  );
  const oneDayFromMs = Math.max(
    window.startMs,
    window.endExclusiveMs - REALTIME_DAY_MS,
  );
  let visitors: Map<string, number> | null = new Map();
  let sessions: Set<string> | null = new Set();
  const narrowVisitors = () => {
    if (!visitors || visitorFromMs >= oneDayFromMs) return;
    visitorFromMs = oneDayFromMs;
    for (const [id, at] of visitors)
      if (at < visitorFromMs) visitors.delete(id);
  };
  const enforceCapacity = () => {
    if (
      !visitors ||
      !sessions ||
      visitors.size + sessions.size <= MAX_RECENT_MEMBERS
    )
      return;
    narrowVisitors();
    if (visitors.size + sessions.size > MAX_RECENT_MEMBERS) {
      visitors = null;
      sessions = null;
    }
  };
  return {
    sessionFromMs,
    recentSessionIds() {
      return sessions;
    },
    wantsVisitors(at: number) {
      return visitors !== null && at >= visitorFromMs;
    },
    wantsSessions(at: number) {
      return sessions !== null && at >= sessionFromMs;
    },
    visitor(id: string, at: number) {
      if (!visitors || !id || at < visitorFromMs) return;
      const previous = visitors.get(id);
      if (previous === undefined || at > previous) visitors.set(id, at);
      enforceCapacity();
    },
    session(id: string, at: number) {
      if (!sessions || !id || at < sessionFromMs) return;
      sessions.add(id);
      enforceCapacity();
    },
    build(
      overview: MetricAccumulator,
      aggregate: OverviewAggregateRow,
      maxBytes: number,
    ) {
      if (!visitors || !sessions) return null;
      const maxMembers = Math.floor(
        (maxBytes * 8) / REALTIME_BLOOM_BITS_PER_ID,
      );
      if (visitors.size + sessions.size > maxMembers) narrowVisitors();
      if (visitors.size + sessions.size > maxMembers) return null;
      const recentSessions = new Map<string, number>();
      for (const id of sessions) {
        const count = overview.sessionCounts.get(id);
        if (!count) return null;
        recentSessions.set(id, count);
      }
      return buildRealtimeRecentBloomDistinct(
        visitors,
        recentSessions,
        aggregate.views,
        {
          visitors: aggregate.visitors,
          sessions: aggregate.sessions,
          bounces: aggregate.bounces,
          visitorFromMs,
          sessionFromMs,
        },
        maxBytes,
      );
    },
  };
}
function addStoredRollupToOverviewAndTrend(
  overview: MetricAccumulator,
  trend: SiteTrendAccumulator | null,
  row: RollupReadRow,
  buckets: ReturnType<typeof buildTimeBuckets>,
  recent?: ReturnType<typeof createRecentIdentityCollector>,
): void {
  const hourStartMs = row.hourBucket * ONE_HOUR_MS;
  if (row.rowKind === "event_hour") {
    let bucketAccumulator: BucketAccumulator | null = null;
    if (trend) {
      const bucket = bucketIndexForTimestamp(buckets, hourStartMs);
      if (bucket !== null) {
        bucketAccumulator = ensureTrendBucket(
          trend,
          bucket,
          timeBucketTimestamp(buckets, bucket),
        );
      }
    }
    const hourEndMs = hourStartMs + ONE_HOUR_MS - 1;
    const captureVisitors = recent?.wantsVisitors(hourEndMs);
    const captureSessions = recent?.wantsSessions(hourEndMs);
    for (const visitorId of parseJsonStringArray(row.visitorSetJson)) {
      overview.visitors.add(visitorId);
      bucketAccumulator?.visitors.add(visitorId);
      if (captureVisitors) recent?.visitor(visitorId, hourEndMs);
    }
    for (const sessionId of parseJsonStringArray(row.sessionCountsJson)) {
      addOverviewSessionCount(overview.sessionCounts, sessionId, 0);
      if (captureSessions) recent?.session(sessionId, hourEndMs);
      if (trend) {
        addSessionCount(
          trend.sessionCounts,
          trend.sessionFirstAt,
          sessionId,
          0,
          hourStartMs,
        );
      }
    }
    return;
  }
  if (row.rowKind === "event") {
    const visitorId = String(row.visitorSetJson ?? "").trim();
    const sessionId = String(row.sessionCountsJson ?? "").trim();
    let bucketAccumulator: BucketAccumulator | null = null;
    if (trend) {
      const bucket = bucketIndexForTimestamp(buckets, hourStartMs);
      if (bucket !== null) {
        bucketAccumulator = ensureTrendBucket(
          trend,
          bucket,
          timeBucketTimestamp(buckets, bucket),
        );
      }
    }
    const hourEndMs = hourStartMs + ONE_HOUR_MS - 1;
    if (visitorId) {
      overview.visitors.add(visitorId);
      bucketAccumulator?.visitors.add(visitorId);
      if (recent?.wantsVisitors(hourEndMs))
        recent.visitor(visitorId, hourEndMs);
    }
    if (sessionId) {
      addOverviewSessionCount(overview.sessionCounts, sessionId, 0);
      if (recent?.wantsSessions(hourEndMs))
        recent.session(sessionId, hourEndMs);
      if (trend) {
        addSessionCount(
          trend.sessionCounts,
          trend.sessionFirstAt,
          sessionId,
          0,
          hourStartMs,
        );
      }
    }
    return;
  }
  const visitors = parseJsonStringArray(row.visitorSetJson);
  const sessions = parseSessionCountsJson(row.sessionCountsJson);

  overview.views += Number(row.views ?? 0);
  overview.durationMsSum += Number(row.durationMsSum ?? 0);
  overview.durationMsCount += Number(row.durationMsCount ?? 0);

  let bucketAccumulator: BucketAccumulator | null = null;
  if (trend) {
    const bucket = bucketIndexForTimestamp(buckets, hourStartMs);
    if (bucket !== null) {
      bucketAccumulator = ensureTrendBucket(
        trend,
        bucket,
        timeBucketTimestamp(buckets, bucket),
      );
      bucketAccumulator.views += Number(row.views ?? 0);
      bucketAccumulator.durationMsSum += Number(row.durationMsSum ?? 0);
      bucketAccumulator.durationMsCount += Number(row.durationMsCount ?? 0);
    }
  }

  // The rollup only knows the start hour; retain the entire boundary hour.
  const hourEndMs = hourStartMs + ONE_HOUR_MS - 1;
  const captureVisitors = recent?.wantsVisitors(hourEndMs);
  const captureSessions = recent?.wantsSessions(hourEndMs);
  for (const visitorId of visitors) {
    overview.visitors.add(visitorId);
    bucketAccumulator?.visitors.add(visitorId);
    if (captureVisitors) recent?.visitor(visitorId, hourEndMs);
  }
  for (const [sessionId, count] of sessions) {
    addOverviewSessionCount(overview.sessionCounts, sessionId, count);
    if (captureSessions) recent?.session(sessionId, hourEndMs);
    if (trend) {
      addSessionCount(
        trend.sessionCounts,
        trend.sessionFirstAt,
        sessionId,
        count,
        hourStartMs,
      );
    }
  }
}
function addDetailToTrend(
  trend: SiteTrendAccumulator,
  row: DetailVisitRow,
  buckets: ReturnType<typeof buildTimeBuckets>,
): void {
  const bucket = bucketIndexForTimestamp(buckets, row.startedAt);
  if (bucket === null) return;
  const bucketAccumulator = ensureTrendBucket(
    trend,
    bucket,
    timeBucketTimestamp(buckets, bucket),
  );
  if (row.isVisit === 2) {
    for (const visitorId of parseJsonStringArray(row.visitorId)) {
      bucketAccumulator.visitors.add(visitorId);
    }
    for (const sessionId of parseJsonStringArray(row.sessionId)) {
      addSessionCount(
        trend.sessionCounts,
        trend.sessionFirstAt,
        sessionId,
        0,
        row.startedAt,
      );
    }
    return;
  }
  const isVisit = row.isVisit !== 0;
  if (isVisit) bucketAccumulator.views += 1;
  const visitorId = String(row.visitorId ?? "").trim();
  if (visitorId) bucketAccumulator.visitors.add(visitorId);
  if (isVisit && typeof row.durationMs === "number" && row.durationMs >= 0) {
    bucketAccumulator.durationMsSum += row.durationMs;
    bucketAccumulator.durationMsCount += 1;
  }
  addSessionCount(
    trend.sessionCounts,
    trend.sessionFirstAt,
    row.sessionId,
    isVisit ? 1 : 0,
    row.startedAt,
  );
}
async function queryDetailVisitBatchesForSites(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  diagnostics?: D1ReadDiagnostics,
  tailFromMs?: number,
  captureDimensions = false,
  captureActivity = false,
  edgeFromMs?: number,
  durationFromMs?: number,
): Promise<DetailVisitRow[][]> {
  const batches: DetailVisitRow[][] = [];
  if (siteIds.length === 0 || window.endExclusiveMs <= window.startMs)
    return batches;
  // All consumers use commutative counters and minimum timestamps. Avoid
  // copying or sorting every raw visit across site chunks.
  for (const chunk of siteIdChunks(
    siteIds,
    (tailFromMs === undefined ? 2 : 3) +
      (edgeFromMs === undefined ? 0 : 2) +
      (durationFromMs === undefined ? 0 : 2),
  )) {
    const result = await runWithStaticSqlTemplate(
      { id: "analytics.rollup.trend_visit_details", variant: "raw.unfiltered" },
      () =>
        analyticsReader(env).all<DetailVisitRow>({
          sql: `
      WITH
        selected_sites AS MATERIALIZED ${sitePksFromSiteIdsSql(chunk.length)},
        edge_window AS MATERIALIZED (SELECT ? AS start_ms, ? AS end_ms),
        edge_events AS MATERIALIZED (
          SELECT
            ce_site.site_id AS siteId,
            CAST(ce.occurred_at / ${ONE_HOUR_MS} AS INTEGER) AS hourBucket,
            ce.occurred_at AS occurredAt,
            TRIM(COALESCE(${EVENT_VISITOR_ID_SQL}, '')) AS visitorId,
            TRIM(COALESCE(${EVENT_SESSION_ID_SQL}, '')) AS sessionId
          FROM edge_window w
          CROSS JOIN events ce
          INNER JOIN site_identities ce_site
            ON ce_site.site_pk = ce.site_pk
          LEFT JOIN visits v
            ON v.site_pk = ce.site_pk
           AND v.visit_id = ce.visit_id
          WHERE ce.site_pk IN (SELECT site_pk FROM selected_sites)
            AND ce.occurred_at >= w.start_ms AND ce.occurred_at < w.end_ms
        ),
        edge_event_hours AS MATERIALIZED (
          SELECT
            siteId,
            hourBucket,
            MIN(occurredAt) AS startedAt,
            MAX(occurredAt) AS lastActivityAt
          FROM edge_events
          GROUP BY siteId, hourBucket
        ),
        edge_event_visitors AS MATERIALIZED (
          SELECT DISTINCT siteId, hourBucket, visitorId
          FROM edge_events
          WHERE visitorId != ''
        ),
        edge_event_sessions AS MATERIALIZED (
          SELECT DISTINCT siteId, hourBucket, sessionId
          FROM edge_events
          WHERE sessionId != ''
        ),
        edge_event_v_bytes AS (
          SELECT
            siteId,
            hourBucket,
            COALESCE(SUM(LENGTH(CAST(visitorId AS BLOB)) + 3), 0) + 2 AS bytes
          FROM edge_event_visitors
          GROUP BY siteId, hourBucket
        ),
        edge_event_s_bytes AS (
          SELECT
            siteId,
            hourBucket,
            COALESCE(SUM(LENGTH(CAST(sessionId AS BLOB)) + 3), 0) + 2 AS bytes
          FROM edge_event_sessions
          GROUP BY siteId, hourBucket
        ),
        edge_event_inline AS MATERIALIZED (
          SELECT h.siteId, h.hourBucket, h.startedAt, h.lastActivityAt
          FROM edge_event_hours h
          LEFT JOIN edge_event_v_bytes vb
            ON vb.siteId = h.siteId AND vb.hourBucket = h.hourBucket
          LEFT JOIN edge_event_s_bytes sb
            ON sb.siteId = h.siteId AND sb.hourBucket = h.hourBucket
          WHERE COALESCE(vb.bytes, 2) + COALESCE(sb.bytes, 2) <= ${ROLLUP_MAX_INLINE_IDENTITY_BYTES}
        )
      SELECT
        site_id AS siteId,
        started_at AS startedAt,
        ${captureActivity ? "last_activity_at AS lastActivityAt," : ""}
        ${durationFromMs === undefined ? "" : "CASE WHEN status IN ('open','hidden_pending') OR started_at >= ? OR finalized_at >= ? THEN visit_id END AS durationVisitId, status AS durationStatus,"}
        ${edgeFromMs === undefined ? "" : "CASE WHEN MAX(started_at, COALESCE(last_activity_at,started_at)) >= ? THEN visit_id END AS edgeVisitId, CASE WHEN MAX(started_at, COALESCE(last_activity_at,started_at)) >= ? THEN COALESCE(pathname,'') END AS edgePathname,"}
        ${tailFromMs === undefined ? "" : "CASE WHEN started_at >= ? THEN visit_id ELSE NULL END AS visitId,"}
        ${captureDimensions ? "COALESCE(country, '') AS country, COALESCE(device_type, '') AS deviceType," : ""}
        COALESCE(visitor_id, '') AS visitorId,
        COALESCE(session_id, '') AS sessionId,
        duration_ms AS durationMs,
        1 AS isVisit
      FROM visits
      CROSS JOIN edge_window w
      WHERE site_pk IN (SELECT site_pk FROM selected_sites)
        AND started_at >= w.start_ms AND started_at < w.end_ms
      UNION ALL
      SELECT
        h.siteId,
        h.startedAt,
        ${captureActivity ? "h.lastActivityAt," : ""}
        ${durationFromMs === undefined ? "" : "NULL AS durationVisitId, NULL AS durationStatus,"}
        ${edgeFromMs === undefined ? "" : "NULL AS edgeVisitId, NULL AS edgePathname,"}
        ${tailFromMs === undefined ? "" : "NULL AS visitId,"}
        ${captureDimensions ? "'' AS country, '' AS deviceType," : ""}
        COALESCE(
          (SELECT json_group_array(v.visitorId)
           FROM edge_event_visitors v
           WHERE v.siteId = h.siteId AND v.hourBucket = h.hourBucket),
          '[]'
        ) AS visitorId,
        COALESCE(
          (SELECT json_group_array(s.sessionId)
           FROM edge_event_sessions s
           WHERE s.siteId = h.siteId AND s.hourBucket = h.hourBucket),
          '[]'
        ) AS sessionId,
        NULL AS durationMs,
        2 AS isVisit
      FROM edge_event_inline h
      UNION ALL
      SELECT
        h.siteId,
        h.startedAt,
        ${captureActivity ? "h.lastActivityAt," : ""}
        ${durationFromMs === undefined ? "" : "NULL AS durationVisitId, NULL AS durationStatus,"}
        ${edgeFromMs === undefined ? "" : "NULL AS edgeVisitId, NULL AS edgePathname,"}
        ${tailFromMs === undefined ? "" : "NULL AS visitId,"}
        ${captureDimensions ? "'' AS country, '' AS deviceType," : ""}
        '[]' AS visitorId,
        '[]' AS sessionId,
        NULL AS durationMs,
        3 AS isVisit
      FROM edge_event_hours h
      WHERE NOT EXISTS (
        SELECT 1 FROM edge_event_inline i
        WHERE i.siteId = h.siteId AND i.hourBucket = h.hourBucket
      )
    `,
          bindings: [
            ...chunk,
            window.startMs,
            window.endExclusiveMs,
            ...(durationFromMs === undefined
              ? []
              : [durationFromMs, Math.max(0, durationFromMs - 30 * 60_000)]),
            ...(edgeFromMs === undefined ? [] : [edgeFromMs, edgeFromMs]),
            ...(tailFromMs === undefined ? [] : [tailFromMs]),
          ],
          tag: "analytics.visits.all",
        }),
    );
    recordD1RowsRead(diagnostics, result);
    batches.push(result.results);
  }
  return batches;
}
export interface SiteTrendRow extends TrendAggregateRow {
  siteId: string;
}
export interface HourlyRollupOverviewAndTrend {
  overview: Map<string, OverviewAggregateRow>;
  trend: Map<string, SiteTrendRow[]> | null;
  /** Only present for explicitly requested, eligible single-site candidates. */
  viewsBaseline?: RealtimeViewsBaseline;
}
function trendRowsFromAccumulator(
  siteId: string,
  trend: SiteTrendAccumulator,
  buckets: ReturnType<typeof buildTimeBuckets>,
): SiteTrendRow[] {
  for (const [sessionId, count] of trend.sessionCounts.entries()) {
    const firstAt = trend.sessionFirstAt.get(sessionId);
    if (firstAt === undefined) continue;
    const bucket = bucketIndexForTimestamp(buckets, firstAt);
    if (bucket === null) continue;
    const bucketAccumulator = ensureTrendBucket(
      trend,
      bucket,
      timeBucketTimestamp(buckets, bucket),
    );
    bucketAccumulator.sessions += 1;
    if (count === 1) bucketAccumulator.bounces += 1;
  }
  const rows: SiteTrendRow[] = [];
  for (const bucketAccumulator of trend.bucketAccumulators.values()) {
    rows.push({
      siteId,
      bucket: bucketAccumulator.bucket,
      timestampMs: bucketAccumulator.timestampMs,
      views: bucketAccumulator.views,
      visitors: bucketAccumulator.visitors.size,
      sessions: bucketAccumulator.sessions,
      bounces: bucketAccumulator.bounces,
      totalDuration: bucketAccumulator.durationMsSum,
      durationViews: bucketAccumulator.durationMsCount,
    });
  }
  return rows.sort((left, right) => left.bucket - right.bucket);
}
/**
 * Reads a site's hourly rollups once when a caller needs both overview and
 * trend data for the same window. The regular overview/trend helpers remain
 * available for callers that only need one representation.
 */
const MAX_VIEWS_BASELINE_TAIL = 5000;
const MAX_VIEWS_BASELINE_BYTES = 512 * 1024;

export async function queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  interval: Interval | null,
  diagnostics?: D1ReadDiagnostics,
  options?: { viewsBaselineTailFromMs?: number; includeViewsTrend?: boolean },
): Promise<HourlyRollupOverviewAndTrend> {
  const overview = new Map<string, OverviewAggregateRow>();
  if (siteIds.length === 0) return { overview, trend: new Map() };

  const buckets = interval ? buildTimeBuckets(window, interval) : [];
  const trend =
    interval && canUseHourlyRollupsForTrend(buckets)
      ? new Map<string, SiteTrendRow[]>()
      : null;
  const requestedTail = options?.viewsBaselineTailFromMs;
  // The browser continues these numbers with the visits that it receives live,
  // and takes for granted that the ones before those are all in here.
  if (requestedTail !== undefined) catchUpReplicaReads(env);
  const states = await queryAggregationStates(env, siteIds, diagnostics);
  let viewsBaseline: RealtimeViewsBaseline | undefined;

  for (const group of groupSitesByRollupWindow(siteIds, states, window)) {
    // The tail must be wholly inside the already-read raw suffix. Never
    // synthesize identity membership from a rollup or trigger another query.
    const tailFromMs =
      siteIds.length === 1 &&
      group.siteIds.length === 1 &&
      requestedTail !== undefined &&
      Number.isSafeInteger(requestedTail) &&
      Number.isSafeInteger(window.startMs) &&
      Number.isSafeInteger(window.endExclusiveMs) &&
      Number.isSafeInteger(window.nowMs) &&
      group.split.suffix &&
      requestedTail >= group.split.suffix.startMs &&
      requestedTail >= window.startMs &&
      requestedTail < window.endExclusiveMs &&
      window.endExclusiveMs - requestedTail <= REALTIME_BASELINE_TAIL_MAX_MS
        ? requestedTail
        : undefined;
    const recent =
      tailFromMs === undefined
        ? undefined
        : createRecentIdentityCollector(
            window,
            resolveSessionWindowMinutes(env),
          );
    const pathSeeds = recent ? createSessionPathSeedCollector() : undefined;
    const persistedTail: Array<[string, number]> = [];
    let durationSeeds: DurationSeed[] | null =
      tailFromMs === undefined ? null : [];
    let durationSeedBytes = 0;
    let durationProjectionPresent = false;
    const tailIds = tailFromMs === undefined ? null : new Set<string>();
    let invalidTail = false;
    let dimensionCounts =
      tailFromMs !== undefined
        ? REALTIME_LOW_CARDINALITY_FIELDS.map(() => new Map<string, number>())
        : null;
    let dimensionKeys = 0,
      dimensionBytes = 0,
      dimensionRows = 0;
    const overviewBySite = new Map<string, MetricAccumulator>();
    const trendBySite = trend ? new Map<string, SiteTrendAccumulator>() : null;
    const ensureOverview = (siteId: string) => {
      const existing = overviewBySite.get(siteId);
      if (existing) return existing;
      const next = createMetricAccumulator();
      overviewBySite.set(siteId, next);
      return next;
    };
    const ensureTrend = (siteId: string) => {
      if (!trendBySite) return null;
      const existing = trendBySite.get(siteId);
      if (existing) return existing;
      const next = createSiteTrendAccumulator();
      trendBySite.set(siteId, next);
      return next;
    };

    const [rollups, details] = await readRollupGroup(
      env,
      group,
      diagnostics,
      async (edge) => {
        const captureTail =
          edge === group.split.suffix ? tailFromMs : undefined;
        const batches = await queryDetailVisitBatchesForSites(
          env,
          group.siteIds,
          edge,
          diagnostics,
          captureTail,
          tailFromMs !== undefined,
          recent !== undefined,
          recent?.sessionFromMs,
          tailFromMs,
        );
        return { edge, captureTail, batches };
      },
    );
    const singleCleanHour =
      group.split.prefix === null &&
      group.split.suffix === null &&
      group.split.rollupEndExclusiveHour - group.split.rollupStartHour === 1;
    const cleanHourlyTrend =
      group.split.prefix === null &&
      group.split.suffix === null &&
      interval === "hour";
    const overflowOverviewSites = new Set<string>();
    const overflowTrendSites = new Set<string>();
    const sitesWithEventFallback = new Set<string>();
    const storedOverflowRollupsBySite = new Map<string, RollupReadRow[]>();
    for (const rollup of rollups) {
      if (rollup.rowKind === "event_hour_overflow") {
        overflowOverviewSites.add(rollup.siteId);
        overflowTrendSites.add(rollup.siteId);
        continue;
      }
      if (rollup.rowKind === "event_hour" || rollup.rowKind === "event") {
        sitesWithEventFallback.add(rollup.siteId);
      } else if (
        Math.abs(Number(rollup.schemaVersion ?? 1)) >=
        ROLLUP_OVERFLOW_SCHEMA_VERSION
      ) {
        if (
          Number(rollup.schemaVersion ?? 1) <= ROLLUP_STALE_EVENT_SCHEMA_VERSION
        ) {
          overflowOverviewSites.add(rollup.siteId);
          overflowTrendSites.add(rollup.siteId);
          if (rollup.views !== 0) dimensionCounts = null;
          continue;
        }
        const list = storedOverflowRollupsBySite.get(rollup.siteId) ?? [];
        list.push(rollup);
        storedOverflowRollupsBySite.set(rollup.siteId, list);
        if (!singleCleanHour || list.length > 1) {
          overflowOverviewSites.add(rollup.siteId);
        }
        if (!cleanHourlyTrend) {
          overflowTrendSites.add(rollup.siteId);
        }
        if (rollup.views !== 0) dimensionCounts = null;
        continue;
      }
      // Nonempty aggregated hours do not contain the original dimension distribution.
      if (rollup.views !== 0) dimensionCounts = null;
      const trendAccumulator = ensureTrend(rollup.siteId);
      addStoredRollupToOverviewAndTrend(
        ensureOverview(rollup.siteId),
        trendAccumulator,
        rollup,
        buckets,
        recent,
      );
    }
    for (const [siteId] of storedOverflowRollupsBySite) {
      if (sitesWithEventFallback.has(siteId)) {
        overflowOverviewSites.add(siteId);
        overflowTrendSites.add(siteId);
      }
    }

    for (const { edge: detailWindow, captureTail, batches } of details) {
      for (const rows of batches)
        for (const row of rows) {
          if (row.isVisit === 3) {
            overflowOverviewSites.add(row.siteId);
            overflowTrendSites.add(row.siteId);
            continue;
          }
          const isVisit = row.isVisit === undefined || row.isVisit === 1;
          if (isVisit && dimensionCounts) {
            dimensionRows++;
            if (dimensionRows > 5000 || row.siteId !== siteIds[0])
              dimensionCounts = null;
            else
              for (let i = 0; i < REALTIME_LOW_CARDINALITY_FIELDS.length; i++) {
                const raw = row[REALTIME_LOW_CARDINALITY_FIELDS[i]];
                if (typeof raw !== "string" || raw.length > 512) {
                  dimensionCounts = null;
                  break;
                }
                const value = raw.trim(),
                  map = dimensionCounts[i],
                  previous = map.get(value);
                if (previous === undefined) {
                  dimensionKeys++;
                  dimensionBytes += value.length * 2;
                  if (
                    dimensionKeys > REALTIME_LOW_CARDINALITY_MAX_KEYS ||
                    dimensionBytes > REALTIME_LOW_CARDINALITY_MAX_BYTES
                  ) {
                    dimensionCounts = null;
                    break;
                  }
                }
                map.set(value, (previous ?? 0) + 1);
              }
          }
          if (isVisit && captureTail !== undefined && tailIds && !invalidTail) {
            if (
              !Number.isSafeInteger(row.startedAt) ||
              row.siteId !== siteIds[0] ||
              row.startedAt < detailWindow.startMs ||
              row.startedAt >= detailWindow.endExclusiveMs
            ) {
              invalidTail = true;
            } else if (row.startedAt >= captureTail) {
              if (
                typeof row.visitId !== "string" ||
                !row.visitId ||
                tailIds.has(row.visitId) ||
                persistedTail.length >= MAX_VIEWS_BASELINE_TAIL
              ) {
                invalidTail = true;
              } else {
                tailIds.add(row.visitId);
                persistedTail.push([row.visitId, row.startedAt]);
              }
            }
          }
          if (isVisit) {
            pathSeeds?.add(
              String(row.sessionId ?? "").trim(),
              row.edgeVisitId,
              row.startedAt,
              row.edgePathname,
            );
            if (typeof row.durationStatus === "string")
              durationProjectionPresent = true;
            if (durationSeeds && row.durationVisitId) {
              const id = row.durationVisitId,
                status = row.durationStatus;
              const terminal = status === "complete" || status === "timeout";
              const open = status === "open" || status === "hidden_pending";
              const value = row.durationMs;
              durationSeedBytes += id.length * 2 + 96;
              if (
                typeof id !== "string" ||
                !id ||
                id.length > 128 ||
                !Number.isSafeInteger(row.startedAt) ||
                !(open || terminal) ||
                (value !== null &&
                  (!Number.isSafeInteger(value) || value < 0)) ||
                (open && value !== null) ||
                durationSeedBytes > MAX_DURATION_BASELINE_BYTES ||
                durationSeeds.length >= MAX_DURATION_TRACKED_VISITS
              )
                durationSeeds = null;
              else
                durationSeeds.push([
                  id,
                  row.startedAt,
                  terminal ? 1 : 0,
                  value,
                ]);
            }
          }
          addDetailVisit(ensureOverview(row.siteId), row);
          if (recent) {
            const activityAt = Math.max(
              row.startedAt,
              typeof row.lastActivityAt === "number" &&
                Number.isFinite(row.lastActivityAt)
                ? row.lastActivityAt
                : row.startedAt,
            );
            if (row.isVisit === 2) {
              for (const visitorId of parseJsonStringArray(row.visitorId)) {
                recent.visitor(visitorId, activityAt);
              }
              for (const sessionId of parseJsonStringArray(row.sessionId)) {
                recent.session(sessionId, activityAt);
              }
            } else {
              recent.visitor(String(row.visitorId ?? "").trim(), row.startedAt);
              recent.session(String(row.sessionId ?? "").trim(), activityAt);
            }
          }
          const trendAccumulator = ensureTrend(row.siteId);
          if (trendAccumulator)
            addDetailToTrend(trendAccumulator, row, buckets);
        }
    }

    for (const siteId of group.siteIds) {
      const overflowRows = storedOverflowRollupsBySite.get(siteId);
      const canServeOverview = !overflowOverviewSites.has(siteId);
      const canServeTrend = !overflowTrendSites.has(siteId);
      if (canServeOverview) {
        if (overflowRows && overflowRows.length === 1) {
          const row = overflowRows[0]!;
          overview.set(siteId, {
            views: Number(row.views ?? 0),
            sessions: Number(row.overflowSessions ?? row.sessions ?? 0),
            visitors: Number(row.overflowVisitors ?? row.visitors ?? 0),
            bounces: Number(row.overflowBounces ?? row.bounces ?? 0),
            totalDuration: Number(row.durationMsSum ?? 0),
            durationViews: Number(row.durationMsCount ?? 0),
          });
        } else {
          const accumulator =
            overviewBySite.get(siteId) ?? createMetricAccumulator();
          overview.set(siteId, overviewFromAccumulator(accumulator));
        }
      }
      let trendRows: SiteTrendRow[] | undefined;
      if (trend && canServeTrend) {
        if (overflowRows && overflowRows.length > 0) {
          const baseTrendRows = trendRowsFromAccumulator(
            siteId,
            trendBySite?.get(siteId) ?? createSiteTrendAccumulator(),
            buckets,
          );
          const byBucket = new Map(
            baseTrendRows.map((row) => [row.bucket, row]),
          );
          for (const row of overflowRows) {
            const bucket = bucketIndexForTimestamp(
              buckets,
              row.hourBucket * ONE_HOUR_MS,
            );
            if (bucket === null) continue;
            byBucket.set(bucket, {
              siteId,
              bucket,
              timestampMs: timeBucketTimestamp(buckets, bucket),
              views: Number(row.views ?? 0),
              visitors: Number(row.overflowVisitors ?? row.visitors ?? 0),
              sessions: Number(row.overflowSessions ?? row.sessions ?? 0),
              bounces: Number(row.overflowBounces ?? row.bounces ?? 0),
              totalDuration: Number(row.durationMsSum ?? 0),
              durationViews: Number(row.durationMsCount ?? 0),
            });
          }
          trendRows = [...byBucket.values()].sort(
            (left, right) => left.bucket - right.bucket,
          );
        } else {
          trendRows = trendRowsFromAccumulator(
            siteId,
            trendBySite?.get(siteId) ?? createSiteTrendAccumulator(),
            buckets,
          );
        }
        trend.set(siteId, trendRows);
      }
      if (!canServeOverview || overflowRows) continue;
      const accumulator =
        overviewBySite.get(siteId) ?? createMetricAccumulator();
      const aggregate = overview.get(siteId)!;
      if (
        tailFromMs !== undefined &&
        !invalidTail &&
        Number.isSafeInteger(aggregate.views) &&
        aggregate.views >= persistedTail.length
      ) {
        const candidate: RealtimeViewsBaseline = {
          version: 1,
          siteId,
          fromMs: window.startMs,
          tailFromMs,
          endExclusiveMs: window.endExclusiveMs,
          capturedAtMs: window.nowMs,
          historicalViews: aggregate.views - persistedTail.length,
          persistedTail: persistedTail.sort((a, b) => a[1] - b[1]),
        };
        const encoder = new TextEncoder();
        let baselineBytes = encoder.encode(
          JSON.stringify(candidate),
        ).byteLength;
        if (baselineBytes <= MAX_VIEWS_BASELINE_BYTES) {
          viewsBaseline = candidate;
          // Every optional fragment adds disjoint, defined JSON properties to
          // a nonempty object. Replacing its outer braces with a comma costs
          // exactly one byte less than its standalone UTF-8 representation.
          // Do not stringify the already accepted historical payload again.
          const reserveFragment = (fragment: object) => {
            const extra =
              encoder.encode(JSON.stringify(fragment)).byteLength - 1;
            if (baselineBytes + extra > MAX_VIEWS_BASELINE_BYTES) return false;
            baselineBytes += extra;
            return true;
          };
          if (
            options?.includeViewsTrend &&
            interval !== null &&
            trendRows &&
            buckets.length > 0 &&
            buckets.length <= 2000 &&
            buckets[0].startMs <= window.startMs &&
            buckets[buckets.length - 1].endExclusiveMs >= window.endExclusiveMs
          ) {
            const byBucket = new Map(
              trendRows.map((row) => [row.bucket, row.views]),
            );
            const captured: RealtimeViewsTrendBucket[] = buckets.map(
              (bucket) => [
                bucket.startMs,
                bucket.endExclusiveMs,
                byBucket.get(bucket.index) ?? 0,
              ],
            );
            if (
              captured.reduce((sum, row) => sum + row[2], 0) === aggregate.views
            ) {
              const trendFragment = {
                trend: captured,
                trendCalendar: {
                  interval,
                  timeZone: normalizeTimeZone(window.timeZone),
                },
              };
              if (reserveFragment(trendFragment))
                viewsBaseline = { ...viewsBaseline, ...trendFragment };
            }
          }
          // Reuse the exact whole-window sets already needed by overview.
          // Limit allocations before materializing membership arrays, and never
          // sacrifice an eligible views/trend candidate to include them.
          if (
            accumulator.visitors.size + accumulator.sessionCounts.size <=
            REALTIME_DISTINCT_MAX_IDS
          ) {
            let idBytes = 0;
            for (const id of accumulator.visitors) idBytes += id.length * 2;
            for (const id of accumulator.sessionCounts.keys())
              idBytes += id.length * 2;
            if (idBytes <= REALTIME_DISTINCT_MAX_ID_BYTES) {
              const distinctFragment = {
                distinct: {
                  visitorIds: [...accumulator.visitors],
                  sessionIds: [...accumulator.sessionCounts.keys()],
                },
              };
              if (reserveFragment(distinctFragment)) {
                viewsBaseline = { ...viewsBaseline, ...distinctFragment };
                const singlePageSessionIndices: number[] = [];
                const zeroVisitSessionIndices: number[] = [];
                let index = 0,
                  total = 0,
                  valid = true;
                for (const count of accumulator.sessionCounts.values()) {
                  if (!Number.isSafeInteger(count) || count < 0) {
                    valid = false;
                    break;
                  }
                  total += count;
                  if (count === 1) singlePageSessionIndices.push(index);
                  else if (count === 0) zeroVisitSessionIndices.push(index);
                  index++;
                }
                if (
                  valid &&
                  Number.isSafeInteger(total) &&
                  total <= aggregate.views &&
                  singlePageSessionIndices.length === aggregate.bounces
                ) {
                  const sessionCountFragment =
                    zeroVisitSessionIndices.length > 0
                      ? { singlePageSessionIndices, zeroVisitSessionIndices }
                      : { singlePageSessionIndices };
                  // Append inside the existing nonempty distinct object.
                  if (reserveFragment(sessionCountFragment))
                    viewsBaseline = {
                      ...viewsBaseline,
                      distinct: {
                        ...distinctFragment.distinct,
                        ...sessionCountFragment,
                      },
                    };
                }
              }
            }
          }
          // Only use the packed cold dictionary when the compatible legacy
          // membership does not fit. It shares the same response byte cap.
          if (!viewsBaseline.distinct) {
            const packedDistinct = packRealtimeDistinct(
              accumulator.visitors,
              accumulator.sessionCounts,
              aggregate.views,
              aggregate.bounces,
            );
            if (packedDistinct && reserveFragment({ packedDistinct }))
              viewsBaseline = { ...viewsBaseline, packedDistinct };
          }
          // Bounded fallback: exact SQL cardinalities with probabilistic
          // historical membership. Never enlarge the response envelope.
          if (!viewsBaseline.distinct && !viewsBaseline.packedDistinct) {
            const remaining = Math.max(
              0,
              MAX_VIEWS_BASELINE_BYTES - baselineBytes - 512,
            );
            const bloomDistinct = recent?.build(
              accumulator,
              aggregate,
              Math.floor((remaining * 3) / 4),
            );
            if (bloomDistinct && reserveFragment({ bloomDistinct }))
              viewsBaseline = { ...viewsBaseline, bloomDistinct };
          }
          // Reuse existing per-bucket sets and earliest session positions.
          // Only the private candidate serializes dictionary indices, never another SQL read.
          const membership = viewsBaseline.distinct;
          const trendAccumulator = trendBySite?.get(siteId);
          if (
            viewsBaseline.trend &&
            membership &&
            trendAccumulator &&
            trendRows
          ) {
            const visitorIndex = new Map(
              membership.visitorIds.map((id, i) => [id, i]),
            );
            const visitorIndicesByBucket: number[][] = [];
            const firstBucketBySession: number[] = [];
            const rowByBucket = new Map(
              trendRows.map((row) => [row.bucket, row]),
            );
            const positions = new Map(
              buckets.map((bucket, i) => [bucket.index, i]),
            );
            let references = membership.sessionIds.length,
              valid = true;
            const seenVisitors = new Set<number>();
            const sessionCounts = new Array(buckets.length).fill(0);
            for (const bucket of buckets) {
              const visitors = trendAccumulator.bucketAccumulators.get(
                bucket.index,
              )?.visitors;
              const indices: number[] = [];
              if (visitors)
                for (const id of visitors) {
                  const i = visitorIndex.get(id);
                  if (
                    i === undefined ||
                    ++references > REALTIME_IDENTITY_TREND_MAX_REFERENCES
                  ) {
                    valid = false;
                    break;
                  }
                  indices.push(i);
                  seenVisitors.add(i);
                }
              if (
                !valid ||
                indices.length !==
                  (rowByBucket.get(bucket.index)?.visitors ?? 0)
              ) {
                valid = false;
                break;
              }
              visitorIndicesByBucket.push(indices);
            }
            if (valid && seenVisitors.size === membership.visitorIds.length) {
              for (const id of membership.sessionIds) {
                const at = trendAccumulator.sessionFirstAt.get(id);
                const bucket =
                  at === undefined
                    ? null
                    : bucketIndexForTimestamp(buckets, at);
                const position =
                  bucket === null ? undefined : positions.get(bucket);
                if (position === undefined) {
                  valid = false;
                  break;
                }
                firstBucketBySession.push(position);
                sessionCounts[position]++;
              }
              if (
                valid &&
                buckets.every(
                  (bucket, i) =>
                    sessionCounts[i] ===
                    (rowByBucket.get(bucket.index)?.sessions ?? 0),
                )
              ) {
                const identityTrendFragment = {
                  identityTrend: {
                    visitorIndicesByBucket,
                    firstBucketBySession,
                  },
                };
                if (reserveFragment(identityTrendFragment))
                  viewsBaseline = {
                    ...viewsBaseline,
                    ...identityTrendFragment,
                  };
              }
            }
          }
          // Large reports need not serialize every historical bucket's members.
          // Keep the old exact path for small reports; the bounded fallback
          // shares the report's session classification and only hashes active
          // visitor buckets. No extra database reads.
          if (
            viewsBaseline.trend &&
            !viewsBaseline.identityTrend &&
            (viewsBaseline.distinct ||
              viewsBaseline.packedDistinct ||
              viewsBaseline.bloomDistinct) &&
            trendAccumulator &&
            trendRows
          ) {
            const rowByBucket = new Map(
              trendRows.map((row) => [row.bucket, row]),
            );
            const counts: RealtimeActiveIdentityTrendBaseline["counts"] =
              buckets.map((bucket) => {
                const row = rowByBucket.get(bucket.index);
                return [row?.visitors ?? 0, row?.sessions ?? 0] as const;
              });
            const active: Array<
              RealtimeActiveIdentityTrendBaseline["active"][number]
            > = [];
            let remaining = Math.min(
              REALTIME_ACTIVE_TREND_MAX_BYTES,
              REALTIME_BOUNCE_TREND_MAX_BYTES,
              Math.max(0, MAX_VIEWS_BASELINE_BYTES - baselineBytes),
            );
            remaining -=
              encoder.encode(JSON.stringify({ counts })).byteLength + 64;
            let valid = remaining >= 0;
            const empty = new Map<string, number>();
            for (let i = 0; valid && i < buckets.length; i++) {
              const bucket = buckets[i];
              if (bucket.endExclusiveMs <= tailFromMs) continue;
              const members =
                trendAccumulator.bucketAccumulators.get(bucket.index)
                  ?.visitors ?? new Set<string>();
              const packed = buildRealtimeBloomDistinct(
                members,
                empty,
                viewsBaseline.trend[i][2],
                0,
                Math.max(0, Math.floor(((remaining - 256) * 3) / 4)),
              );
              if (!packed || members.size !== counts[i][0]) {
                valid = false;
                break;
              }
              const entry = [i, packed] as const;
              remaining -= encoder.encode(JSON.stringify(entry)).byteLength + 1;
              if (remaining < 0) {
                valid = false;
                break;
              }
              active.push(entry);
            }
            if (valid && active.length) {
              const fragment = { activeIdentityTrend: { counts, active } };
              if (reserveFragment(fragment))
                viewsBaseline = { ...viewsBaseline, ...fragment };
            }
          }
          // Session bounces belong to the first visit's bucket. The exact
          // path reuses the existing dictionary. The approximate path
          // transmits only recent singleton attribution, never all sessions.
          if (
            trendRows &&
            trendAccumulator &&
            (viewsBaseline.identityTrend || viewsBaseline.activeIdentityTrend)
          ) {
            const rowByBucket = new Map(
              trendRows.map((row) => [row.bucket, row]),
            );
            const counts = buckets.map(
              (bucket) => rowByBucket.get(bucket.index)?.bounces ?? 0,
            );
            if (
              viewsBaseline.identityTrend &&
              viewsBaseline.distinct?.singlePageSessionIndices
            ) {
              const bounceTrend = { counts };
              if (reserveFragment({ bounceTrend }))
                viewsBaseline = { ...viewsBaseline, bounceTrend };
            } else if (viewsBaseline.activeIdentityTrend) {
              const recentSessions = recent?.recentSessionIds();
              let remaining = Math.min(
                REALTIME_BOUNCE_TREND_MAX_BYTES,
                MAX_VIEWS_BASELINE_BYTES - baselineBytes,
              );
              remaining -=
                encoder.encode(JSON.stringify({ counts })).byteLength + 64;
              const byBucket = new Map<number, Set<string>>();
              const positions = new Map(
                buckets.map((bucket, i) => [bucket.index, i]),
              );
              let valid = Boolean(recentSessions) && remaining >= 0,
                members = 0;
              // Bound CPU and allocations before hashing or encoding.
              const maxMembers = Math.max(0, Math.floor((remaining * 3) / 8));
              if (recentSessions)
                for (const id of recentSessions) {
                  if (!valid) break;
                  if (accumulator.sessionCounts.get(id) !== 1) continue;
                  const at = trendAccumulator.sessionFirstAt.get(id);
                  const bucket =
                    at === undefined
                      ? null
                      : bucketIndexForTimestamp(buckets, at);
                  const position =
                    bucket === null ? undefined : positions.get(bucket);
                  if (position === undefined || ++members > maxMembers) {
                    valid = false;
                    break;
                  }
                  let set = byBucket.get(position);
                  if (!set) {
                    set = new Set();
                    byBucket.set(position, set);
                  }
                  set.add(id);
                }
              const recentSingletons: Array<
                NonNullable<
                  RealtimeBounceTrendBaseline["recentSingletons"]
                >[number]
              > = [];
              const empty = new Map<string, number>();
              for (const [position, set] of byBucket) {
                if (!valid || set.size > counts[position]) {
                  valid = false;
                  break;
                }
                const membership = buildRealtimeBloomDistinct(
                  set,
                  empty,
                  viewsBaseline.trend![position][2],
                  0,
                  Math.max(0, Math.floor(((remaining - 256) * 3) / 4)),
                );
                if (!membership) {
                  valid = false;
                  break;
                }
                const entry = [position, membership] as const;
                remaining -=
                  encoder.encode(JSON.stringify(entry)).byteLength + 1;
                if (remaining < 0) {
                  valid = false;
                  break;
                }
                recentSingletons.push(entry);
              }
              if (valid) {
                const bounceTrend = { counts, recentSingletons };
                if (reserveFragment({ bounceTrend }))
                  viewsBaseline = { ...viewsBaseline, bounceTrend };
              }
            }
          }
          // The original SQL aggregate remains exact. The optional seed
          // carries only bounded rows whose duration could race the capture.
          // Old mocks / legacy rows without status must not enable this path.
          const durationIds = new Set(durationSeeds?.map((seed) => seed[0]));
          if (
            durationProjectionPresent &&
            durationSeeds &&
            durationSeeds.length >= persistedTail.length &&
            persistedTail.every(([id]) => durationIds.has(id))
          ) {
            const totalDurationMs = aggregate.totalDuration;
            const rowByBucket = trendRows
              ? new Map(trendRows.map((row) => [row.bucket, row]))
              : null;
            const bucketDurations =
              viewsBaseline.trend && rowByBucket
                ? buckets.map(
                    (bucket) =>
                      rowByBucket.get(bucket.index)?.totalDuration ?? 0,
                  )
                : undefined;
            const durationBaseline = {
              totalDurationMs,
              mutable: durationSeeds,
              ...(bucketDurations ? { bucketDurations } : {}),
            };
            const fragment = { durationBaseline };
            const bytes =
              encoder.encode(JSON.stringify(fragment)).byteLength - 1;
            if (
              Number.isSafeInteger(totalDurationMs) &&
              totalDurationMs >= 0 &&
              bytes <= MAX_DURATION_BASELINE_BYTES &&
              baselineBytes + bytes <= MAX_VIEWS_BASELINE_BYTES
            ) {
              baselineBytes += bytes;
              viewsBaseline = { ...viewsBaseline, ...fragment };
            }
          }
          const sessionPathSeed = pathSeeds?.read(accumulator.sessionCounts);
          if (sessionPathSeed) {
            const fragment = { sessionPathSeed };
            const bytes =
              encoder.encode(JSON.stringify(fragment)).byteLength - 1;
            if (
              bytes <= SESSION_PATH_SEED_MAX_BYTES &&
              baselineBytes + bytes <= MAX_VIEWS_BASELINE_BYTES
            ) {
              baselineBytes += bytes;
              viewsBaseline = { ...viewsBaseline, ...fragment };
            }
          }
          if (dimensionCounts && dimensionRows === aggregate.views) {
            const dimensions: RealtimeLowCardinalityBaseline = {
              country: [...dimensionCounts[0]],
              deviceType: [...dimensionCounts[1]],
            };
            if (reserveFragment({ dimensions }))
              viewsBaseline = { ...viewsBaseline, dimensions };
          }
        }
      }
    }
  }

  return { overview, trend, ...(viewsBaseline ? { viewsBaseline } : {}) };
}
/** What had been counted at the end of each bucket, people only once. */
function runningTotals(
  rows: readonly SiteTrendRow[],
  trend: SiteTrendAccumulator,
  buckets: readonly TimeBucket[],
): SiteTrendRow[] {
  const visitors = new Set<string>();
  const totals = {
    views: 0,
    sessions: 0,
    bounces: 0,
    totalDuration: 0,
    durationViews: 0,
  };
  const sums = Object.keys(totals) as (keyof typeof totals)[];
  const byBucket = new Map(rows.map((row) => [row.bucket, row]));
  return buckets.map(({ index, timestampMs }) => {
    const row = byBucket.get(index);
    if (row) for (const key of sums) totals[key] += row[key];
    for (const id of trend.bucketAccumulators.get(index)?.visitors ?? [])
      visitors.add(id);
    return {
      siteId: rows[0]?.siteId ?? "",
      bucket: index,
      timestampMs,
      visitors: visitors.size,
      ...totals,
    };
  });
}
export async function queryTrendForSitesFromHourlyRollupsPartial(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  /** Periods of the calendar, or any that follow each other. */
  interval: Interval | TimeBucket[],
  diagnostics?: D1ReadDiagnostics,
  /** Every row counts all of the window up to its end. */
  isCumulative = false,
): Promise<Map<string, SiteTrendRow[]> | null> {
  if (siteIds.length === 0) return new Map();
  const buckets = Array.isArray(interval)
    ? interval
    : buildTimeBuckets(window, interval);
  if (!canUseHourlyRollupsForTrend(buckets)) return null;
  const states = await queryAggregationStates(env, siteIds, diagnostics);
  const result = new Map<string, SiteTrendRow[]>();
  for (const group of groupSitesByRollupWindow(siteIds, states, window)) {
    const bySite = new Map<string, SiteTrendAccumulator>();
    const ensure = (siteId: string) => {
      const existing = bySite.get(siteId);
      if (existing) return existing;
      const next = createSiteTrendAccumulator();
      bySite.set(siteId, next);
      return next;
    };

    const [rollups, details] = await readRollupGroup(
      env,
      group,
      diagnostics,
      (edge) =>
        queryDetailVisitBatchesForSites(env, group.siteIds, edge, diagnostics),
    );
    const cleanHourlyTrend =
      !isCumulative &&
      group.split.prefix === null &&
      group.split.suffix === null &&
      interval === "hour";
    const overflowSites = new Set<string>();
    const sitesWithEventFallback = new Set<string>();
    const storedOverflowBySite = new Map<string, RollupReadRow[]>();
    for (const rollup of rollups) {
      if (rollup.rowKind === "event_hour_overflow") {
        overflowSites.add(rollup.siteId);
        continue;
      }
      if (rollup.rowKind === "event_hour" || rollup.rowKind === "event") {
        sitesWithEventFallback.add(rollup.siteId);
      } else if (
        Math.abs(Number(rollup.schemaVersion ?? 1)) >=
        ROLLUP_OVERFLOW_SCHEMA_VERSION
      ) {
        if (
          Number(rollup.schemaVersion ?? 1) <=
            ROLLUP_STALE_EVENT_SCHEMA_VERSION ||
          !cleanHourlyTrend
        ) {
          overflowSites.add(rollup.siteId);
        } else {
          const list = storedOverflowBySite.get(rollup.siteId) ?? [];
          list.push(rollup);
          storedOverflowBySite.set(rollup.siteId, list);
        }
        continue;
      }
      addRollupToTrend(ensure(rollup.siteId), rollup, buckets);
    }
    for (const [siteId] of storedOverflowBySite) {
      if (sitesWithEventFallback.has(siteId)) overflowSites.add(siteId);
    }
    for (const row of details.flat(2)) {
      if (row.isVisit === 3) {
        overflowSites.add(row.siteId);
        continue;
      }
      addDetailToTrend(ensure(row.siteId), row, buckets);
    }

    for (const siteId of group.siteIds) {
      if (overflowSites.has(siteId)) continue;
      const trend = bySite.get(siteId) ?? createSiteTrendAccumulator();
      const overflowRows = storedOverflowBySite.get(siteId);
      if (overflowRows && overflowRows.length > 0) {
        const baseRows = trendRowsFromAccumulator(siteId, trend, buckets);
        const byBucket = new Map(baseRows.map((row) => [row.bucket, row]));
        for (const row of overflowRows) {
          const bucket = bucketIndexForTimestamp(
            buckets,
            row.hourBucket * ONE_HOUR_MS,
          );
          if (bucket === null) continue;
          byBucket.set(bucket, {
            siteId,
            bucket,
            timestampMs: timeBucketTimestamp(buckets, bucket),
            views: Number(row.views ?? 0),
            visitors: Number(row.overflowVisitors ?? row.visitors ?? 0),
            sessions: Number(row.overflowSessions ?? row.sessions ?? 0),
            bounces: Number(row.overflowBounces ?? row.bounces ?? 0),
            totalDuration: Number(row.durationMsSum ?? 0),
            durationViews: Number(row.durationMsCount ?? 0),
          });
        }
        result.set(
          siteId,
          [...byBucket.values()].sort(
            (left, right) => left.bucket - right.bucket,
          ),
        );
        continue;
      }
      const rows = trendRowsFromAccumulator(siteId, trend, buckets);
      result.set(
        siteId,
        isCumulative ? runningTotals(rows, trend, buckets) : rows,
      );
    }
  }
  return result;
}
export async function queryTrendForSitesFromHourlyRollups(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  interval: Interval,
  diagnostics?: D1ReadDiagnostics,
): Promise<SiteTrendRow[] | null> {
  const rollup = await queryTrendForSitesFromHourlyRollupsPartial(
    env,
    siteIds,
    window,
    interval,
    diagnostics,
  );
  if (!rollup || rollup.size !== siteIds.length) return null;
  return [...rollup.values()]
    .flat()
    .sort(
      (left, right) =>
        left.bucket - right.bucket || left.siteId.localeCompare(right.siteId),
    );
}
