import type { RetentionResult } from "@/lib/edge/analytics/contract";
import { eventKeySql } from "@/lib/edge/analytics/contract/event-identity";
import type { Env } from "@/lib/edge/types";

import type { FilterDocument, Interval, QueryWindow } from "./core";
import {
  buildEventFilteredSourceCte,
  buildTimeBuckets,
  buildVisitFilterSql,
  buildVisitSourceCte,
  queryD1All,
  timeBucketCase,
  timeBucketTimestamp,
  visitSourceBindings,
} from "./core";
import { scopedDatasetFor } from "./scoped-dataset";

export function parseRetentionGranularity(value: string | null): Interval {
  return value === "minute" ||
    value === "hour" ||
    value === "day" ||
    value === "week" ||
    value === "month"
    ? value
    : "week";
}

export type { RetentionResult } from "@/lib/edge/analytics/contract";

/** Event keys (`custom:<name>` / `system:<name>`) that define an event cohort. */
export interface RetentionEvents {
  readonly startEvent?: string;
  readonly returnEvent?: string;
}

interface PeriodCounts {
  readonly visitors: number;
  readonly lastVisitors: number;
}

function periodCounts(row: Record<string, unknown>): PeriodCounts {
  return {
    visitors: Number(row.visitors ?? 0),
    lastVisitors: Number(row.lastVisitors ?? 0),
  };
}

export async function queryRetentionFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  granularity: Interval,
  events?: RetentionEvents,
): Promise<RetentionResult> {
  if (events?.startEvent || events?.returnEvent)
    return queryEventRetentionFromD1(
      env,
      siteId,
      window,
      filters,
      granularity,
      events,
    );
  const buckets = buildTimeBuckets(window, granularity);
  const bucket = timeBucketCase(buckets, "started_at", {
    compactUniform: true,
  });

  // A prepared scoped filter already has its final visit relation. Keep the
  // legacy source/filter path intact for direct callers without scope
  // metadata; providers must not resolve or reconstruct scope membership.
  const scopedDataset = scopedDatasetFor(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "all_visits", { window });
  const visitRelation = scopedDataset?.visitRelation ?? "visit_source";
  // Prepared scopes and empty filters have identical cohort and activity
  // observations. Deduplicate narrow visitor/bucket pairs once, then use
  // the earliest bucket per visitor. Legacy filters still select the
  // cohort separately and count all later visits outside the predicate.
  // Bound the per-visitor array independently of the number of visits.
  // Both algorithms count each visitor once per active bucket; the minimum
  // active bucket is the cohort. Legacy predicate-only cohorts are separate.
  const cohortSql =
    !filter?.clause && buckets.length <= 64
      ? `
visit_buckets AS (
  SELECT visitor_id, ${bucket.sql} AS bucket
  FROM ${visitRelation}
  WHERE visitor_id != ''
),
visitor_periods AS (
  SELECT visitor_id, MIN(bucket) AS cohort_bucket, MAX(bucket) AS last_bucket,
    json_group_array(DISTINCT bucket) AS periods
  FROM visit_buckets
  WHERE bucket IS NOT NULL
  GROUP BY visitor_id
)
SELECT cohort_bucket AS cohortBucket, j.value AS visitBucket, COUNT(*) AS visitors,
  SUM(j.value = last_bucket) AS lastVisitors
FROM visitor_periods CROSS JOIN json_each(periods) j
GROUP BY cohort_bucket, j.value
ORDER BY cohort_bucket ASC, j.value ASC
`
      : !filter?.clause
        ? `
visit_buckets AS (
  SELECT visitor_id, ${bucket.sql} AS bucket
  FROM ${visitRelation}
  WHERE visitor_id != ''
),
visitor_buckets AS (
  SELECT visitor_id, bucket
  FROM visit_buckets
  WHERE bucket IS NOT NULL
  GROUP BY visitor_id, bucket
),
cohort_buckets AS (
  SELECT bucket, MIN(bucket) OVER (PARTITION BY visitor_id) AS cohort_bucket,
    MAX(bucket) OVER (PARTITION BY visitor_id) AS last_bucket
  FROM visitor_buckets
)
SELECT cohort_bucket AS cohortBucket, bucket AS visitBucket, COUNT(*) AS visitors,
  SUM(bucket = last_bucket) AS lastVisitors
FROM cohort_buckets
GROUP BY cohort_bucket, bucket
ORDER BY cohort_bucket ASC, bucket ASC
`
        : `
all_visits AS MATERIALIZED (
  SELECT
    *,
    ${bucket.sql} AS bucket
  FROM ${visitRelation}
  WHERE visitor_id != ''
),
filtered_visits AS MATERIALIZED (
  SELECT
    visitor_id,
    bucket
  FROM all_visits
  ${filter?.clause ?? ""}
),
cohort_assign AS (
  SELECT
    visitor_id,
    MIN(bucket) AS cohort_bucket
  FROM filtered_visits
  WHERE bucket IS NOT NULL
  GROUP BY visitor_id
),
visitor_buckets AS MATERIALIZED (
  SELECT
    av.visitor_id,
    av.bucket,
    MAX(av.bucket) OVER (PARTITION BY av.visitor_id) AS last_bucket
  FROM all_visits av
  INNER JOIN cohort_assign ca ON ca.visitor_id = av.visitor_id
  WHERE av.bucket IS NOT NULL AND av.bucket >= ca.cohort_bucket
  GROUP BY av.visitor_id, av.bucket
)
SELECT
  cohort_bucket AS cohortBucket,
  vb.bucket AS visitBucket,
  COUNT(*) AS visitors,
  SUM(vb.bucket = vb.last_bucket) AS lastVisitors
FROM visitor_buckets vb
JOIN cohort_assign ca ON vb.visitor_id = ca.visitor_id
GROUP BY cohort_bucket, vb.bucket
ORDER BY cohort_bucket ASC, vb.bucket ASC
`;
  const sql = `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte()},
${cohortSql}
`;

  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...(scopedDataset
      ? scopedDataset.bindings.map((binding) => binding.value)
      : visitSourceBindings(siteId, window)),
    ...bucket.bindings,
    ...(filter?.bindings ?? []),
  ]);

  const cohortMap = new Map<
    number,
    { size: number; periods: Map<number, PeriodCounts> }
  >();
  for (const row of rows) {
    const cb = Number(row.cohortBucket ?? 0);
    const vb = Number(row.visitBucket ?? 0);
    const visitors = Number(row.visitors ?? 0);

    if (!cohortMap.has(cb)) {
      cohortMap.set(cb, { size: 0, periods: new Map() });
    }
    const cohort = cohortMap.get(cb)!;
    cohort.periods.set(vb, periodCounts(row));
    if (vb === cb) cohort.size = visitors;
  }

  return {
    granularity,
    cohorts: Array.from(cohortMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([bucket, { size, periods }]) => ({
        bucket: timeBucketTimestamp(buckets, bucket),
        size,
        periods: Array.from(periods.entries())
          .sort(([a], [b]) => a - b)
          .map(([vb, { visitors, lastVisitors }]) => ({
            index: Math.max(0, vb - bucket),
            visitors,
            rate: size > 0 ? visitors / size : 0,
            ...(lastVisitors > 0 ? { lastVisitors } : {}),
          })),
      })),
  };
}

/**
 * Event cohorts: a visitor joins in the first bucket with the start event
 * (any event when unset) and counts in each bucket from then on with the
 * return event (any event when unset). Cohort size is everyone who joined,
 * so a period-0 cell below 100% means some never fired the return event in
 * their first bucket.
 */
async function queryEventRetentionFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  granularity: Interval,
  events: RetentionEvents,
): Promise<RetentionResult> {
  const buckets = buildTimeBuckets(window, granularity);
  const bucket = timeBucketCase(buckets, "e.occurred_at", {
    compactUniform: true,
  });
  const source = buildEventFilteredSourceCte(siteId, window, filters);
  const sql = `${source.cte},
event_buckets AS MATERIALIZED (
  SELECT e.visitor_id, ${bucket.sql} AS bucket, ${eventKeySql("e")} AS event_key
  FROM filtered_events e
  WHERE e.visitor_id != ''
),
cohort_assign AS MATERIALIZED (
  SELECT visitor_id, MIN(bucket) AS cohort_bucket
  FROM event_buckets
  WHERE bucket IS NOT NULL${events.startEvent ? " AND event_key = ?" : ""}
  GROUP BY visitor_id
),
activity AS (
  SELECT eb.visitor_id, eb.bucket,
    MAX(eb.bucket) OVER (PARTITION BY eb.visitor_id) AS last_bucket
  FROM event_buckets eb
  JOIN cohort_assign ca ON ca.visitor_id = eb.visitor_id
  WHERE eb.bucket IS NOT NULL AND eb.bucket >= ca.cohort_bucket${events.returnEvent ? " AND eb.event_key = ?" : ""}
  GROUP BY eb.visitor_id, eb.bucket
)
SELECT ca.cohort_bucket AS cohortBucket, a.bucket AS visitBucket, COUNT(*) AS visitors,
  SUM(a.bucket = a.last_bucket) AS lastVisitors
FROM activity a
JOIN cohort_assign ca ON ca.visitor_id = a.visitor_id
GROUP BY ca.cohort_bucket, a.bucket
UNION ALL
SELECT cohort_bucket AS cohortBucket, -1 AS visitBucket, COUNT(*) AS visitors,
  0 AS lastVisitors
FROM cohort_assign
GROUP BY cohort_bucket
`;
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...source.bindings,
    ...bucket.bindings,
    ...(events.startEvent ? [events.startEvent] : []),
    ...(events.returnEvent ? [events.returnEvent] : []),
  ]);
  const cohortMap = new Map<
    number,
    { size: number; periods: Map<number, PeriodCounts> }
  >();
  for (const row of rows) {
    const cb = Number(row.cohortBucket ?? 0);
    const vb = Number(row.visitBucket ?? 0);
    const visitors = Number(row.visitors ?? 0);
    const cohort = cohortMap.get(cb) ?? { size: 0, periods: new Map() };
    cohortMap.set(cb, cohort);
    if (vb < 0) cohort.size = visitors;
    else cohort.periods.set(vb, periodCounts(row));
  }
  return {
    granularity,
    cohorts: Array.from(cohortMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([cohortBucket, { size, periods }]) => ({
        bucket: timeBucketTimestamp(buckets, cohortBucket),
        size,
        periods: Array.from(periods.entries())
          .sort(([a], [b]) => a - b)
          .map(([vb, { visitors, lastVisitors }]) => ({
            index: Math.max(0, vb - cohortBucket),
            visitors,
            rate: size > 0 ? visitors / size : 0,
            ...(lastVisitors > 0 ? { lastVisitors } : {}),
          })),
      })),
  };
}
