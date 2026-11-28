import { normalizeTimeZone } from "@/lib/analytics/time-zone";
import { createDatabaseRuntime, D1_MAX_BOUND_PARAMETERS } from "@/lib/db";
import { type StoredRollupRow } from "@/lib/edge/analytics/contract/hourly-rollup";
import { runWithStaticSqlTemplate } from "@/lib/edge/analytics-engine/query-registry";
import { sitePksFromSiteIdsSql } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import { ONE_HOUR_MS } from "@/lib/edge/utils";
import type {
  RealtimeLowCardinalityBaseline,
  RealtimeViewsBaseline,
  RealtimeViewsTrendBucket,
} from "@/lib/realtime/types";
import {
  REALTIME_BASELINE_TAIL_MAX_MS,
  REALTIME_DISTINCT_MAX_ID_BYTES,
  REALTIME_DISTINCT_MAX_IDS,
  REALTIME_IDENTITY_TREND_MAX_REFERENCES,
  REALTIME_LOW_CARDINALITY_FIELDS,
  REALTIME_LOW_CARDINALITY_MAX_BYTES,
  REALTIME_LOW_CARDINALITY_MAX_KEYS,
} from "@/lib/realtime/types";

import { buildTimeBuckets, timeBucketTimestamp } from "./core-time";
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
>;
interface OverviewDetailVisitRow {
  siteId: string;
  visitorId: string;
  sessionId: string;
  durationMs: number | null;
}
interface DetailVisitRow extends OverviewDetailVisitRow {
  startedAt: number;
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
  sessionId: string,
  count: number,
): void {
  const normalized = sessionId.trim();
  if (!normalized) return;
  counts.set(normalized, (counts.get(normalized) ?? 0) + count);
}
function addSessionCount(
  counts: Map<string, number>,
  firstAt: Map<string, number>,
  sessionId: string,
  count: number,
  seenAt: number,
): void {
  const normalized = sessionId.trim();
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
  accumulator.views += 1;
  const visitorId = row.visitorId.trim();
  if (visitorId) accumulator.visitors.add(visitorId);
  addOverviewSessionCount(accumulator.sessionCounts, row.sessionId, 1);
  if (typeof row.durationMs === "number" && row.durationMs >= 0) {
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
      if (!sessionId || !Number.isFinite(count) || count <= 0) continue;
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
function splitRollupWindow(
  window: QueryWindow,
  aggregatedUntilHour: number,
): {
  rollupStartHour: number;
  rollupEndExclusiveHour: number;
  prefix: QueryWindow | null;
  suffix: QueryWindow | null;
} | null {
  const firstFullHour = Math.ceil(window.startMs / ONE_HOUR_MS);
  const endExclusiveHour = Math.floor(window.endExclusiveMs / ONE_HOUR_MS);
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
        createDatabaseRuntime(env.DB).all<AggregationStateRow>({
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
        createDatabaseRuntime(env.DB).all<OverviewDetailVisitRow>({
          sql: `
      SELECT
        site_id AS siteId,
        COALESCE(visitor_id, '') AS visitorId,
        COALESCE(session_id, '') AS sessionId,
        duration_ms AS durationMs
      FROM visits
      WHERE site_pk IN ${sitePksFromSiteIdsSql(chunk.length)}
        AND started_at >= ? AND started_at < ?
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
        createDatabaseRuntime(env.DB).all<RollupReadRow>({
          sql: `
      SELECT
        site_id AS siteId,
        hour_bucket AS hourBucket,
        views,
        duration_ms_sum AS durationMsSum,
        duration_ms_count AS durationMsCount,
        visitor_set_json AS visitorSetJson,
        session_counts_json AS sessionCountsJson
      FROM visit_hourly_rollups
      WHERE site_pk IN ${sitePksFromSiteIdsSql(chunk.length)}
        AND hour_bucket >= ? AND hour_bucket < ?
      ORDER BY hour_bucket ASC
    `,
          bindings: [...chunk, startHour, endExclusiveHour],
          tag: "analytics.visit_hourly_rollups.all",
        }),
    );
    recordD1RowsRead(diagnostics, result);
    rollups.push(...result.results);
  }
  return rollups.sort(
    (left, right) =>
      left.hourBucket - right.hourBucket ||
      left.siteId.localeCompare(right.siteId),
  );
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

    for (const rollup of await queryStoredRollupsForSites(
      env,
      group.siteIds,
      group.split.rollupStartHour,
      group.split.rollupEndExclusiveHour,
      diagnostics,
    )) {
      addStoredRollup(ensure(rollup.siteId), rollup);
    }

    for (const detailWindow of [group.split.prefix, group.split.suffix]) {
      if (!detailWindow) continue;
      const detail = await queryDetailAccumulatorsForSites(
        env,
        group.siteIds,
        detailWindow,
        diagnostics,
      );
      for (const [siteId, accumulator] of detail.entries()) {
        addMetricAccumulator(ensure(siteId), accumulator);
      }
    }
    for (const siteId of group.siteIds) {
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
function addStoredRollupToOverviewAndTrend(
  overview: MetricAccumulator,
  trend: SiteTrendAccumulator | null,
  row: RollupReadRow,
  buckets: ReturnType<typeof buildTimeBuckets>,
): void {
  const hourStartMs = row.hourBucket * ONE_HOUR_MS;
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

  for (const visitorId of visitors) {
    overview.visitors.add(visitorId);
    bucketAccumulator?.visitors.add(visitorId);
  }
  for (const [sessionId, count] of sessions) {
    addOverviewSessionCount(overview.sessionCounts, sessionId, count);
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
  bucketAccumulator.views += 1;
  const visitorId = row.visitorId.trim();
  if (visitorId) bucketAccumulator.visitors.add(visitorId);
  if (typeof row.durationMs === "number" && row.durationMs >= 0) {
    bucketAccumulator.durationMsSum += row.durationMs;
    bucketAccumulator.durationMsCount += 1;
  }
  addSessionCount(
    trend.sessionCounts,
    trend.sessionFirstAt,
    row.sessionId,
    1,
    row.startedAt,
  );
}
async function queryDetailVisitsForSites(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  diagnostics?: D1ReadDiagnostics,
  tailFromMs?: number,
  ordered = true,
  captureDimensions = false,
): Promise<DetailVisitRow[]> {
  if (siteIds.length === 0 || window.endExclusiveMs <= window.startMs) {
    return [];
  }
  const visits: DetailVisitRow[] = [];
  for (const chunk of siteIdChunks(siteIds, tailFromMs === undefined ? 2 : 3)) {
    const result = await runWithStaticSqlTemplate(
      { id: "analytics.rollup.trend_visit_details", variant: "raw.unfiltered" },
      () =>
        createDatabaseRuntime(env.DB).all<DetailVisitRow>({
          sql: `
      SELECT
        site_id AS siteId,
        started_at AS startedAt,
        ${tailFromMs === undefined ? "" : "CASE WHEN started_at >= ? THEN visit_id ELSE NULL END AS visitId,"}
        ${captureDimensions ? "COALESCE(country, '') AS country, COALESCE(device_type, '') AS deviceType," : ""}
        COALESCE(visitor_id, '') AS visitorId,
        COALESCE(session_id, '') AS sessionId,
        duration_ms AS durationMs
      FROM visits
      WHERE site_pk IN ${sitePksFromSiteIdsSql(chunk.length)}
        AND started_at >= ? AND started_at < ?
      ${ordered ? "ORDER BY started_at ASC" : ""}
    `,
          bindings: [
            ...(tailFromMs === undefined ? [] : [tailFromMs]),
            ...chunk,
            window.startMs,
            window.endExclusiveMs,
          ],
          tag: "analytics.visits.all",
        }),
    );
    recordD1RowsRead(diagnostics, result);
    for (const row of result.results) visits.push(row);
  }
  if (!ordered) return visits;
  return visits.sort(
    (left, right) =>
      left.startedAt - right.startedAt ||
      left.siteId.localeCompare(right.siteId),
  );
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
  options?: { viewsBaselineTailFromMs: number; includeViewsTrend?: boolean },
): Promise<HourlyRollupOverviewAndTrend> {
  const overview = new Map<string, OverviewAggregateRow>();
  if (siteIds.length === 0) return { overview, trend: new Map() };

  const buckets = interval ? buildTimeBuckets(window, interval) : [];
  const trend =
    interval && canUseHourlyRollupsForTrend(buckets)
      ? new Map<string, SiteTrendRow[]>()
      : null;
  const states = await queryAggregationStates(env, siteIds, diagnostics);
  let viewsBaseline: RealtimeViewsBaseline | undefined;
  const requestedTail = options?.viewsBaselineTailFromMs;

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
    const persistedTail: Array<[string, number]> = [];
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

    for (const rollup of await queryStoredRollupsForSites(
      env,
      group.siteIds,
      group.split.rollupStartHour,
      group.split.rollupEndExclusiveHour,
      diagnostics,
    )) {
      // Nonempty aggregated hours do not contain the original dimension distribution.
      if (rollup.views !== 0) dimensionCounts = null;
      const trendAccumulator = ensureTrend(rollup.siteId);
      addStoredRollupToOverviewAndTrend(
        ensureOverview(rollup.siteId),
        trendAccumulator,
        rollup,
        buckets,
      );
    }

    for (const detailWindow of [group.split.prefix, group.split.suffix]) {
      if (!detailWindow) continue;
      const captureTail =
        detailWindow === group.split.suffix ? tailFromMs : undefined;
      for (const row of await queryDetailVisitsForSites(
        env,
        group.siteIds,
        detailWindow,
        diagnostics,
        captureTail,
        interval !== null,
        dimensionCounts !== null,
      )) {
        if (dimensionCounts) {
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
        if (captureTail !== undefined && tailIds && !invalidTail) {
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
        addDetailVisit(ensureOverview(row.siteId), row);
        const trendAccumulator = ensureTrend(row.siteId);
        if (trendAccumulator) addDetailToTrend(trendAccumulator, row, buckets);
      }
    }

    for (const siteId of group.siteIds) {
      const accumulator =
        overviewBySite.get(siteId) ?? createMetricAccumulator();
      const aggregate = overviewFromAccumulator(accumulator);
      overview.set(siteId, aggregate);
      const trendRows = trend
        ? trendRowsFromAccumulator(
            siteId,
            trendBySite?.get(siteId) ?? createSiteTrendAccumulator(),
            buckets,
          )
        : undefined;
      if (trendRows) trend?.set(siteId, trendRows);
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
          persistedTail,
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
                let index = 0,
                  total = 0,
                  valid = true;
                for (const count of accumulator.sessionCounts.values()) {
                  if (!Number.isSafeInteger(count) || count < 1) {
                    valid = false;
                    break;
                  }
                  total += count;
                  if (count === 1) singlePageSessionIndices.push(index);
                  index++;
                }
                if (
                  valid &&
                  Number.isSafeInteger(total) &&
                  total <= aggregate.views &&
                  singlePageSessionIndices.length === aggregate.bounces
                ) {
                  // Append inside the existing nonempty distinct object.
                  if (reserveFragment({ singlePageSessionIndices }))
                    viewsBaseline = {
                      ...viewsBaseline,
                      distinct: {
                        ...distinctFragment.distinct,
                        singlePageSessionIndices,
                      },
                    };
                }
              }
            }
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
export async function queryTrendForSitesFromHourlyRollupsPartial(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  interval: Interval,
  diagnostics?: D1ReadDiagnostics,
): Promise<Map<string, SiteTrendRow[]> | null> {
  if (siteIds.length === 0) return new Map();
  const buckets = buildTimeBuckets(window, interval);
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

    for (const rollup of await queryStoredRollupsForSites(
      env,
      group.siteIds,
      group.split.rollupStartHour,
      group.split.rollupEndExclusiveHour,
      diagnostics,
    )) {
      addRollupToTrend(ensure(rollup.siteId), rollup, buckets);
    }

    for (const detailWindow of [group.split.prefix, group.split.suffix]) {
      if (!detailWindow) continue;
      for (const row of await queryDetailVisitsForSites(
        env,
        group.siteIds,
        detailWindow,
        diagnostics,
      )) {
        addDetailToTrend(ensure(row.siteId), row, buckets);
      }
    }

    for (const siteId of group.siteIds) {
      result.set(
        siteId,
        trendRowsFromAccumulator(
          siteId,
          bySite.get(siteId) ?? createSiteTrendAccumulator(),
          buckets,
        ),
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
