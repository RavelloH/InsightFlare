import type {
  JourneyAnalysisContext,
  RetentionBreakdown,
  RetentionCohortResult,
  RetentionResult,
} from "@/lib/edge/analytics/contract";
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
import { scopedDatasetFor, type ScopedDatasetSql } from "./scoped-dataset";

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

/** Event keys (`custom:<name>` / `system:<name>`) define an event cohort. */
export interface RetentionOptions {
  readonly startEvent?: string;
  readonly returnEvent?: string;
  /** Also counts the visitors of each value they entered with. */
  readonly breakdown?: RetentionBreakdown;
  /** Counts people by their user ID, leaving out anonymous observations. */
  readonly countBy?: "user";
}

/** Values with their own row; the rest count together. */
export const RETENTION_SEGMENT_LIMIT = 8;

const identityColumn = (countBy: "user" | undefined) =>
  countBy === "user" ? "user_id" : "visitor_id";

const BREAKDOWN_COLUMNS: Record<RetentionBreakdown, string> = {
  referrer: "referrer_host",
  country: "country",
  device: "device_type",
};

const TOP_SEGMENTS_SQL = `
top_segments AS MATERIALIZED (
  SELECT segment
  FROM cohort_assign
  GROUP BY segment
  ORDER BY COUNT(*) DESC, segment ASC
  LIMIT ${RETENTION_SEGMENT_LIMIT}
)`;
/** NULL stands for every value outside the top ones. */
const SEGMENT_SQL = `CASE WHEN ca.segment IN (SELECT segment FROM top_segments) THEN ca.segment END`;

interface PeriodCounts {
  readonly visitors: number;
  readonly lastVisitors: number;
}

type Buckets = ReturnType<typeof buildTimeBuckets>;

/**
 * Adds rows up into cohorts. A row of bucket -1 carries the size of its
 * cohort; without such rows the size is everyone seen in period zero.
 */
function assembleCohorts(
  rows: readonly Record<string, unknown>[],
  buckets: Buckets,
  sizeFromEntry: boolean,
): RetentionCohortResult[] {
  const cohorts = new Map<
    number,
    { size: number; periods: Map<number, PeriodCounts> }
  >();
  for (const row of rows) {
    const cohortBucket = Number(row.cohortBucket ?? 0);
    const visitBucket = Number(row.visitBucket ?? 0);
    const visitors = Number(row.visitors ?? 0);
    const cohort = cohorts.get(cohortBucket) ?? {
      size: 0,
      periods: new Map<number, PeriodCounts>(),
    };
    cohorts.set(cohortBucket, cohort);
    if (visitBucket < 0 || (sizeFromEntry && visitBucket === cohortBucket))
      cohort.size += visitors;
    if (visitBucket < 0) continue;
    const counts = cohort.periods.get(visitBucket);
    cohort.periods.set(visitBucket, {
      visitors: (counts?.visitors ?? 0) + visitors,
      lastVisitors: (counts?.lastVisitors ?? 0) + Number(row.lastVisitors ?? 0),
    });
  }
  return Array.from(cohorts.entries())
    .sort(([a], [b]) => a - b)
    .map(([cohortBucket, { size, periods }]) => ({
      bucket: timeBucketTimestamp(buckets, cohortBucket),
      size,
      periods: Array.from(periods.entries())
        .sort(([a], [b]) => a - b)
        .map(([visitBucket, { visitors, lastVisitors }]) => ({
          index: Math.max(0, visitBucket - cohortBucket),
          visitors,
          rate: size > 0 ? visitors / size : 0,
          ...(lastVisitors > 0 ? { lastVisitors } : {}),
        })),
    }));
}

/**
 * Replaces each period by everyone whose last return was there or later. A
 * period without anyone is left out, as the exact counts are.
 */
export function onOrAfterRetention(result: RetentionResult): RetentionResult {
  return {
    granularity: result.granularity,
    cohorts: result.cohorts.map(({ bucket, size, periods }) => {
      const last = new Map(
        periods.map((period) => [period.index, period.lastVisitors ?? 0]),
      );
      const later: RetentionCohortResult["periods"][number][] = [];
      let visitors = 0;
      for (let index = Math.max(-1, ...last.keys()); index >= 0; index -= 1) {
        visitors += last.get(index) ?? 0;
        if (visitors > 0)
          later.unshift({
            index,
            visitors,
            rate: size > 0 ? visitors / size : 0,
          });
      }
      return { bucket, size, periods: later };
    }),
  };
}

/** The rows of each value, largest first and the remainder last. */
function assembleSegments(
  rows: readonly Record<string, unknown>[],
  buckets: Buckets,
  sizeFromEntry: boolean,
): NonNullable<RetentionResult["segments"]> {
  const groups = new Map<string | null, Record<string, unknown>[]>();
  for (const row of rows) {
    const value = typeof row.segment === "string" ? row.segment : null;
    const group = groups.get(value) ?? [];
    group.push(row);
    groups.set(value, group);
  }
  return Array.from(groups, ([value, group]) => {
    const cohorts = assembleCohorts(group, buckets, sizeFromEntry);
    return {
      value: value ?? "",
      ...(value === null ? { other: true as const } : {}),
      size: cohorts.reduce((sum, cohort) => sum + cohort.size, 0),
      cohorts,
    };
  })
    .sort(
      (a, b) =>
        Number(a.other ?? false) - Number(b.other ?? false) ||
        b.size - a.size ||
        a.value.localeCompare(b.value),
    )
    .map(({ size: _size, ...segment }) => segment);
}

export async function queryRetentionFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  granularity: Interval,
  options: RetentionOptions = {},
): Promise<RetentionResult> {
  if (options.startEvent || options.returnEvent)
    return queryEventRetentionFromD1(
      env,
      siteId,
      window,
      filters,
      granularity,
      options,
    );
  const column = options.breakdown
    ? BREAKDOWN_COLUMNS[options.breakdown]
    : null;
  const identity = identityColumn(options.countBy);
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
  // A breakdown takes each visitor's value from their first visit.
  const breakdownSql = column
    ? `
all_visits AS MATERIALIZED (
  SELECT
    ${filter?.clause ? "*" : `${identity}, started_at, ${column}`},
    ${bucket.sql} AS bucket
  FROM ${visitRelation}
  WHERE ${identity} != ''
),
filtered_visits AS MATERIALIZED (
  SELECT ${identity} AS person_id, bucket, started_at,
    COALESCE(${column}, '') AS segment
  FROM all_visits
  ${filter?.clause ?? ""}
),
cohort_assign AS MATERIALIZED (
  SELECT person_id, bucket AS cohort_bucket, segment,
    MIN(started_at) AS entered_at
  FROM filtered_visits
  WHERE bucket IS NOT NULL
  GROUP BY person_id
),
${TOP_SEGMENTS_SQL},
visitor_buckets AS (
  SELECT ca.person_id, av.bucket,
    MAX(av.bucket) OVER (PARTITION BY ca.person_id) AS last_bucket
  FROM all_visits av
  INNER JOIN cohort_assign ca ON ca.person_id = av.${identity}
  WHERE av.bucket IS NOT NULL AND av.bucket >= ca.cohort_bucket
  GROUP BY ca.person_id, av.bucket
)
SELECT ca.cohort_bucket AS cohortBucket, vb.bucket AS visitBucket,
  ${SEGMENT_SQL} AS segment, COUNT(*) AS visitors,
  SUM(vb.bucket = vb.last_bucket) AS lastVisitors
FROM visitor_buckets vb
JOIN cohort_assign ca ON vb.person_id = ca.person_id
GROUP BY 1, 2, 3
ORDER BY 1, 2
`
    : null;
  const cohortSql =
    !filter?.clause && buckets.length <= 64
      ? `
visit_buckets AS (
  SELECT ${identity} AS visitor_id, ${bucket.sql} AS bucket
  FROM ${visitRelation}
  WHERE ${identity} != ''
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
  SELECT ${identity} AS visitor_id, ${bucket.sql} AS bucket
  FROM ${visitRelation}
  WHERE ${identity} != ''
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
    ${identity} AS person_id,
    ${bucket.sql} AS bucket
  FROM ${visitRelation}
  WHERE ${identity} != ''
),
filtered_visits AS MATERIALIZED (
  SELECT
    person_id AS visitor_id,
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
    ca.visitor_id,
    av.bucket,
    MAX(av.bucket) OVER (PARTITION BY ca.visitor_id) AS last_bucket
  FROM all_visits av
  INNER JOIN cohort_assign ca ON ca.visitor_id = av.person_id
  WHERE av.bucket IS NOT NULL AND av.bucket >= ca.cohort_bucket
  GROUP BY ca.visitor_id, av.bucket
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
${breakdownSql ?? cohortSql}
`;

  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...(scopedDataset
      ? scopedDataset.bindings.map((binding) => binding.value)
      : visitSourceBindings(siteId, window)),
    ...bucket.bindings,
    ...(filter?.bindings ?? []),
  ]);

  return {
    granularity,
    cohorts: assembleCohorts(rows, buckets, true),
    ...(column ? { segments: assembleSegments(rows, buckets, true) } : {}),
  };
}

/**
 * The visitors of one cell, over the observations the report itself reads:
 * the cohort of a bucket, split by whether they were back in the period.
 */
export function retentionMembershipSql(
  base: Pick<ScopedDatasetSql, "visitRelation" | "eventRelation">,
  window: QueryWindow,
  cell: Extract<JourneyAnalysisContext, { readonly type: "retention" }>,
) {
  const buckets = buildTimeBuckets(window, cell.granularity);
  const cohort = buckets.findIndex(
    (_, index) => timeBucketTimestamp(buckets, index) === cell.cohort,
  );
  const byEvent = Boolean(cell.startEvent || cell.returnEvent);
  const bucket = timeBucketCase(
    buckets,
    byEvent ? "source.occurred_at" : "source.started_at",
    { compactUniform: true },
  );
  // No such bucket has no visitors.
  const target = cohort < 0 ? -1 : cohort + cell.period;
  const identity = identityColumn(cell.countBy);
  const ctes = byEvent
    ? `
retention_activity AS MATERIALIZED (
  SELECT source.site_pk, source.visitor_id, source.${identity} AS person_id,
    ${bucket.sql} AS bucket, source.occurred_at, ${eventKeySql("source")} AS event_key
  FROM ${base.eventRelation} source
  WHERE source.${identity} != ''
),
retention_cohort AS MATERIALIZED (
  SELECT person_id, MIN(occurred_at) AS entered_at
  FROM retention_activity
  WHERE bucket IS NOT NULL${cell.startEvent ? " AND event_key = ?" : ""}
  GROUP BY person_id
  HAVING MIN(bucket) = ?
),
retention_members AS MATERIALIZED (
  SELECT DISTINCT ra.site_pk, ra.visitor_id
  FROM retention_activity ra
  JOIN retention_cohort rc ON rc.person_id = ra.person_id
  WHERE ra.visitor_id != ''
    AND ${cell.outcome === "returned" ? "EXISTS" : "NOT EXISTS"} (
      SELECT 1 FROM retention_activity ret
      WHERE ret.person_id = rc.person_id
        AND ret.bucket ${cell.onOrAfter ? ">=" : "="} ?
        AND ret.occurred_at >= rc.entered_at${cell.returnEvent ? " AND ret.event_key = ?" : ""}
    )
)`
    : `
retention_activity AS MATERIALIZED (
  SELECT source.site_pk, source.visitor_id, source.${identity} AS person_id,
    ${bucket.sql} AS bucket
  FROM ${base.visitRelation} source
  WHERE source.${identity} != ''
),
retention_people AS MATERIALIZED (
  SELECT person_id
  FROM retention_activity
  WHERE bucket IS NOT NULL
  GROUP BY person_id
  HAVING MIN(bucket) = ?
    AND person_id ${cell.outcome === "returned" ? "IN" : "NOT IN"} (
      SELECT person_id FROM retention_activity
      WHERE bucket ${cell.onOrAfter ? ">=" : "="} ?
    )
),
retention_members AS MATERIALIZED (
  SELECT DISTINCT site_pk, visitor_id
  FROM retention_activity
  WHERE visitor_id != ''
    AND person_id IN (SELECT person_id FROM retention_people)
)`;
  return {
    ctes,
    bindings: [
      ...bucket.bindings,
      ...(cell.startEvent ? [cell.startEvent] : []),
      cohort,
      target,
      ...(cell.returnEvent ? [cell.returnEvent] : []),
    ].map((value) => ({ value })),
    relation: "retention_members",
    column: "visitor_id" as const,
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
  options: RetentionOptions,
): Promise<RetentionResult> {
  const column = options.breakdown
    ? BREAKDOWN_COLUMNS[options.breakdown]
    : null;
  const identity = identityColumn(options.countBy);
  const buckets = buildTimeBuckets(window, granularity);
  const bucket = timeBucketCase(buckets, "e.occurred_at", {
    compactUniform: true,
  });
  const source = buildEventFilteredSourceCte(siteId, window, filters);
  const sql = `${source.cte},
event_buckets AS MATERIALIZED (
  SELECT e.${identity} AS visitor_id, ${bucket.sql} AS bucket, e.occurred_at, ${eventKeySql("e")} AS event_key${
    column ? `, COALESCE(e.${column}, '') AS segment` : ""
  }
  FROM filtered_events e
  WHERE e.${identity} != ''
),
cohort_assign AS MATERIALIZED (
  SELECT visitor_id, ${
    column
      ? "bucket AS cohort_bucket, segment, MIN(occurred_at) AS entered_at"
      : "MIN(bucket) AS cohort_bucket, MIN(occurred_at) AS entered_at"
  }
  FROM event_buckets
  WHERE bucket IS NOT NULL${options.startEvent ? " AND event_key = ?" : ""}
  GROUP BY visitor_id
),${column ? `${TOP_SEGMENTS_SQL},` : ""}
activity AS (
  SELECT eb.visitor_id, eb.bucket,
    MAX(eb.bucket) OVER (PARTITION BY eb.visitor_id) AS last_bucket
  FROM event_buckets eb
  JOIN cohort_assign ca ON ca.visitor_id = eb.visitor_id
  WHERE eb.bucket IS NOT NULL
    AND eb.bucket >= ca.cohort_bucket
    AND eb.occurred_at >= ca.entered_at${options.returnEvent ? " AND eb.event_key = ?" : ""}
  GROUP BY eb.visitor_id, eb.bucket
)
SELECT ca.cohort_bucket AS cohortBucket, a.bucket AS visitBucket, COUNT(*) AS visitors,
  SUM(a.bucket = a.last_bucket) AS lastVisitors${column ? `, ${SEGMENT_SQL} AS segment` : ""}
FROM activity a
JOIN cohort_assign ca ON ca.visitor_id = a.visitor_id
GROUP BY ca.cohort_bucket, a.bucket${column ? `, ${SEGMENT_SQL}` : ""}
UNION ALL
SELECT ca.cohort_bucket AS cohortBucket, -1 AS visitBucket, COUNT(*) AS visitors,
  0 AS lastVisitors${column ? `, ${SEGMENT_SQL} AS segment` : ""}
FROM cohort_assign ca
GROUP BY ca.cohort_bucket${column ? `, ${SEGMENT_SQL}` : ""}
`;
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...source.bindings,
    ...bucket.bindings,
    ...(options.startEvent ? [options.startEvent] : []),
    ...(options.returnEvent ? [options.returnEvent] : []),
  ]);
  return {
    granularity,
    cohorts: assembleCohorts(rows, buckets, false),
    ...(column ? { segments: assembleSegments(rows, buckets, false) } : {}),
  };
}
