import { scopedFilterMetadata } from "@/lib/edge/analytics/contract";
import {
  queryOverviewAndTrendForSitesFromHourlyRollupsPartial,
  queryOverviewForSitesFromHourlyRollups,
  queryTrendForSitesFromHourlyRollups,
} from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import { canUseHourlyRollupsForFilter } from "@/lib/edge/analytics/providers/d1/internal/rollup-eligibility";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import type { RealtimeViewsBaseline } from "@/lib/realtime/types";

import type {
  ClientDimensionKey,
  FilterDocument,
  Interval,
  OverviewAggregateRow,
  PreferredSourceResult,
  QueryWindow,
  TrendAggregateRow,
} from "./core";
import {
  buildTimeBuckets,
  buildVisitFilterSql,
  buildVisitSourceCte,
  type D1Read,
  queryD1All,
  readD1,
  readD1Pair,
  timeBucketCase,
  timeBucketTimestamp,
  visitSourceBindings,
} from "./core";
import { EVENT_SESSION_ID_SQL, EVENT_VISITOR_ID_SQL } from "./core-sources";
import {
  type D1ReadDiagnostics,
  recordScopedFilterDiagnostics,
} from "./diagnostics";
import {
  queryOverviewClientDimensionsFromD1,
  queryOverviewGeoDimensionsFromD1,
} from "./dimensions";
import { reportSingleVisitSessionSql } from "./report-bounces";
import {
  scopedDatasetFor,
  scopedDatasetForUnpreparedReader,
} from "./scoped-dataset";
function restrictReportBounces(filters: FilterDocument): boolean {
  const time = scopedFilterMetadata(filters)?.time;
  return Boolean(filters.root || time?.filterRange || time?.filterRangeEmpty);
}

export async function queryOverviewFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  diagnostics?: D1ReadDiagnostics,
): Promise<OverviewAggregateRow> {
  return readD1(
    env,
    overviewRead(siteId, window, filters, diagnostics),
    diagnostics,
  );
}
function overviewRead(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  diagnostics?: D1ReadDiagnostics,
): D1Read<OverviewAggregateRow> {
  const scopedDataset =
    scopedDatasetFor(siteId, window, filters, undefined, {
      inlineVisitEvidence: true,
    }) ??
    scopedDatasetForUnpreparedReader(
      "overview",
      siteId,
      window,
      filters,
      "session",
    );
  recordScopedFilterDiagnostics(diagnostics, scopedFilterMetadata(filters));
  const filter = scopedDataset
    ? { clause: "", bindings: [] as Array<string | number> }
    : buildVisitFilterSql(filters, "visit_source", { window });
  const visitSource = buildVisitSourceCte().replace(
    "visit_source AS (",
    "visit_source AS MATERIALIZED (",
  );
  const metricSource = scopedDataset
    ? scopedDataset.visitRelation
    : "filtered_visits";
  const unfilteredRawObservations =
    scopedDataset === null && filters.root === null;
  const usesObservations = scopedDataset !== null || unfilteredRawObservations;
  // This is a single-site reader. Count nonempty trimmed identities over both
  // observations, while only visits contribute views, duration and bounces.
  // A matching Event may refer to a Visit outside the report window.
  const entityCounts = `
  count(DISTINCT CASE WHEN TRIM(COALESCE(session_id, '')) != '' THEN TRIM(session_id) END) AS sessions,
  count(DISTINCT CASE WHEN TRIM(COALESCE(visitor_id, '')) != '' THEN TRIM(visitor_id) END) AS visitors,`;
  const metadata = scopedFilterMetadata(filters);
  // Empty observation scopes can seek Visits directly for the bounce rollup.
  // Filtered scopes reuse the qualified observation relation to avoid
  // repeating entity qualification. Events contribute only distinct identities.
  const directBounce =
    scopedDataset !== null &&
    filters.root === null &&
    metadata?.plan.scope === "event" &&
    metadata.plan.mode === "observation" &&
    !metadata.time.filterRange &&
    !metadata.time.filterRangeEmpty;
  const sourceSql = scopedDataset
    ? `${scopedDataset.ctes},
report_observations AS ${directBounce ? "" : "MATERIALIZED "}(
  SELECT session_id, visitor_id, duration_ms, 1 AS is_visit
  FROM ${scopedDataset.visitRelation}
  UNION ALL
  SELECT DISTINCT session_id, visitor_id, NULL AS duration_ms, 0 AS is_visit
  FROM ${scopedDataset.eventRelation}
),`
    : unfilteredRawObservations
      ? `selected_site AS MATERIALIZED (SELECT ${SITE_PK_FROM_SITE_ID_SQL} AS site_pk),
report_window AS MATERIALIZED (SELECT ? AS start_ms, ? AS end_ms),
report_observations AS MATERIALIZED (
  SELECT v.session_id, v.visitor_id, v.duration_ms, 1 AS is_visit
  FROM report_window rw
  CROSS JOIN visits v
  WHERE v.site_pk = (SELECT site_pk FROM selected_site)
    AND v.started_at >= rw.start_ms AND v.started_at < rw.end_ms
  UNION ALL
  SELECT DISTINCT
    ${EVENT_SESSION_ID_SQL} AS session_id,
    ${EVENT_VISITOR_ID_SQL} AS visitor_id,
    NULL AS duration_ms,
    0 AS is_visit
  FROM report_window rw
  CROSS JOIN events ce
  LEFT JOIN visits v
    ON v.site_pk = ce.site_pk
   AND v.visit_id = ce.visit_id
  WHERE ce.site_pk = (SELECT site_pk FROM selected_site)
    AND ce.occurred_at >= rw.start_ms AND ce.occurred_at < rw.end_ms
),`
      : `${visitSource},
filtered_visits AS MATERIALIZED (
  SELECT *
  FROM visit_source
  ${filter.clause}
),`;
  const reportSource = usesObservations ? "report_observations" : metricSource;
  const visitOnly = usesObservations ? "is_visit = 1 AND " : "";
  const verifyBounce = restrictReportBounces(filters);
  const sql = `
WITH
${sourceSql}
session_rollup AS (
  SELECT
    TRIM(vs.session_id) AS trimmed_session_id,
    MIN(vs.session_id) AS session_id,
    count(*) AS visit_count
  FROM ${directBounce ? scopedDataset!.visitRelation : reportSource} vs
  WHERE ${directBounce ? "" : visitOnly}trim(coalesce(vs.session_id, '')) != ''
  GROUP BY trimmed_session_id
)
SELECT
  ${usesObservations ? "count(CASE WHEN is_visit = 1 THEN 1 END)" : "count(*)"} AS views,
${entityCounts}
  COALESCE((SELECT count(*) FROM session_rollup sr WHERE visit_count = 1${verifyBounce ? " AND " + reportSingleVisitSessionSql("sr.session_id") : ""}), 0) AS bounces,
  COALESCE(sum(CASE WHEN ${visitOnly}duration_ms IS NOT NULL AND duration_ms >= 0 THEN duration_ms ELSE 0 END), 0) AS totalDuration,
  COALESCE(sum(CASE WHEN ${visitOnly}duration_ms IS NOT NULL AND duration_ms >= 0 THEN 1 ELSE 0 END), 0) AS durationViews
FROM ${reportSource}
`;
  return {
    sql,
    bindings: [
      ...(scopedDataset
        ? scopedDataset.bindings.map((binding) => binding.value)
        : [...visitSourceBindings(siteId, window), ...filter.bindings]),
      ...(verifyBounce ? visitSourceBindings(siteId, window) : []),
    ],
    template: {
      id: "analytics.overview.raw.summary",
      variant: filters.root ? "raw.filtered" : "raw.unfiltered",
    },
    read: ([row = {}]) => ({
      views: Number(row.views ?? 0),
      sessions: Number(row.sessions ?? 0),
      visitors: Number(row.visitors ?? 0),
      bounces: Number(row.bounces ?? 0),
      totalDuration: Number(row.totalDuration ?? 0),
      durationViews: Number(row.durationViews ?? 0),
    }),
  };
}
export async function queryTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  diagnostics?: D1ReadDiagnostics,
): Promise<TrendAggregateRow[]> {
  const read = trendRead(siteId, window, interval, filters, diagnostics, false);
  return (await readD1(env, read, diagnostics)).rows;
}
/**
 * The summary and the trend of one period in one read. Every session belongs
 * to one bucket and every visit to one bucket, so their totals add up. Only
 * a visitor can return in a later bucket and has to be counted separately.
 */
function overviewAndTrendRead(
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  diagnostics?: D1ReadDiagnostics,
): D1Read<{ value: OverviewAggregateRow; detailRows: TrendAggregateRow[] }> {
  const trend = trendRead(siteId, window, interval, filters, diagnostics, true);
  return {
    ...trend,
    read: (result) => {
      const { rows, visitors } = trend.read(result);
      const value: OverviewAggregateRow = {
        views: 0,
        sessions: 0,
        visitors,
        bounces: 0,
        totalDuration: 0,
        durationViews: 0,
      };
      for (const row of rows) {
        value.views += row.views;
        value.sessions += row.sessions;
        value.bounces += row.bounces;
        value.totalDuration += row.totalDuration;
        value.durationViews += row.durationViews;
      }
      return { value, detailRows: rows };
    },
  };
}
function trendRead(
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  diagnostics: D1ReadDiagnostics | undefined,
  withPeriodVisitors: boolean,
): D1Read<{ rows: TrendAggregateRow[]; visitors: number }> {
  const scopedDataset =
    scopedDatasetFor(siteId, window, filters) ??
    scopedDatasetForUnpreparedReader(
      "trend",
      siteId,
      window,
      filters,
      "session",
    );
  recordScopedFilterDiagnostics(diagnostics, scopedFilterMetadata(filters));
  const filter = scopedDataset
    ? { clause: "", bindings: [] as Array<string | number> }
    : buildVisitFilterSql(filters, "visit_source", { window });
  const visitSource = buildVisitSourceCte().replace(
    "visit_source AS (",
    "visit_source AS MATERIALIZED (",
  );
  const unfilteredRawObservations =
    scopedDataset === null && filters.root === null;
  const usesObservations = scopedDataset !== null || unfilteredRawObservations;
  const buckets = buildTimeBuckets(window, interval);
  const visitBucket = timeBucketCase(
    buckets,
    usesObservations ? "observed_at" : "started_at",
    { compactUniform: true },
  );
  const sessionBucket = usesObservations
    ? { sql: "sr.bucket", bindings: [] }
    : timeBucketCase(buckets, "session_started_at", { compactUniform: true });
  const metricSource = scopedDataset
    ? scopedDataset.visitRelation
    : "filtered_visits";
  // One row for each visitor and session of a bucket, because everything below
  // counts from it again. A session starts in the first of its buckets.
  const scopedEntityObservations = usesObservations
    ? `
scope_entity_observations AS MATERIALIZED (
  SELECT
    ${visitBucket.sql} AS bucket,
    TRIM(COALESCE(visitor_id, '')) AS visitor_id,
    TRIM(COALESCE(session_id, '')) AS session_id,
    MIN(CASE WHEN is_visit_observation = 1 THEN session_id END) AS raw_session_id,
    sum(is_visit_observation) AS views,
    sum(CASE WHEN duration_ms >= 0 THEN duration_ms ELSE 0 END) AS totalDuration,
    count(CASE WHEN duration_ms >= 0 THEN 1 END) AS durationViews
  FROM (
    ${
      scopedDataset
        ? `SELECT visitor_id, session_id, started_at AS observed_at, 1 AS is_visit_observation, duration_ms
    FROM ${scopedDataset.visitRelation}
    UNION ALL
    SELECT visitor_id, session_id, occurred_at AS observed_at, 0 AS is_visit_observation, NULL AS duration_ms
    FROM ${scopedDataset.eventRelation}`
        : `SELECT v.visitor_id, v.session_id, v.started_at AS observed_at, 1 AS is_visit_observation, v.duration_ms
    FROM report_window rw
    CROSS JOIN visits v
    WHERE v.site_pk = (SELECT site_pk FROM selected_site)
      AND v.started_at >= rw.start_ms AND v.started_at < rw.end_ms
    UNION ALL
    SELECT
      ${EVENT_VISITOR_ID_SQL} AS visitor_id,
      ${EVENT_SESSION_ID_SQL} AS session_id,
      ce.occurred_at AS observed_at,
      0 AS is_visit_observation,
      NULL AS duration_ms
    FROM report_window rw
    CROSS JOIN events ce
    LEFT JOIN visits v
      ON v.site_pk = ce.site_pk
     AND v.visit_id = ce.visit_id
    WHERE ce.site_pk = (SELECT site_pk FROM selected_site)
      AND ce.occurred_at >= rw.start_ms AND ce.occurred_at < rw.end_ms`
    }
  )
  GROUP BY bucket, TRIM(COALESCE(visitor_id, '')), TRIM(COALESCE(session_id, ''))
),`
    : "";
  const visitBucketRollup = usesObservations
    ? `
visit_bucket_rollup AS (
  SELECT
    bucket,
    sum(views) AS views,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors,
    sum(totalDuration) AS totalDuration,
    sum(durationViews) AS durationViews
  FROM scope_entity_observations
  GROUP BY bucket
),`
    : `
visit_bucket_rollup AS (
  SELECT
    ${visitBucket.sql} AS bucket,
    count(*) AS views,
    count(DISTINCT CASE WHEN TRIM(COALESCE(visitor_id, '')) != '' THEN TRIM(visitor_id) ELSE NULL END) AS visitors,
    COALESCE(sum(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 0 THEN duration_ms ELSE 0 END), 0) AS totalDuration,
    COALESCE(sum(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 0 THEN 1 ELSE 0 END), 0) AS durationViews
  FROM ${metricSource}
  GROUP BY bucket
),`;
  // Counts identities as the summary does, which trims them.
  const periodVisitors = !withPeriodVisitors
    ? ""
    : usesObservations
      ? `,
  (SELECT count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) FROM scope_entity_observations) AS periodVisitors`
      : `,
  (SELECT count(DISTINCT CASE WHEN TRIM(COALESCE(visitor_id, '')) != '' THEN TRIM(visitor_id) END) FROM ${metricSource}) AS periodVisitors`;
  const verifyBounce = restrictReportBounces(filters);
  const sessionRollup = usesObservations
    ? `
session_rollup AS (
  SELECT
    session_id,
    MIN(raw_session_id) AS raw_session_id,
    MIN(bucket) AS bucket,
    sum(views) AS visit_count
  FROM scope_entity_observations
  WHERE session_id != ''
  GROUP BY session_id
),`
    : `
session_rollup AS (
  SELECT
    TRIM(vs.session_id) AS session_id,
    MIN(vs.session_id) AS raw_session_id,
    MIN(vs.started_at) AS session_started_at,
    count(*) AS visit_count
  FROM ${metricSource} vs
  WHERE trim(coalesce(vs.session_id, '')) != ''
  GROUP BY TRIM(vs.session_id)
),`;
  const combined = `
combined AS (
  SELECT bucket, views, visitors, 0 AS sessions, 0 AS bounces, totalDuration, durationViews FROM visit_bucket_rollup
  UNION ALL
  SELECT bucket, 0 AS views, 0 AS visitors, sessions, bounces, 0 AS totalDuration, 0 AS durationViews FROM session_bucket_rollup
 )`;
  const sourceSql = scopedDataset
    ? `${scopedDataset.ctes},
${scopedEntityObservations}`
    : unfilteredRawObservations
      ? `selected_site AS MATERIALIZED (SELECT ${SITE_PK_FROM_SITE_ID_SQL} AS site_pk),
report_window AS MATERIALIZED (SELECT ? AS start_ms, ? AS end_ms),
${scopedEntityObservations}`
      : `${visitSource},
filtered_visits AS MATERIALIZED (
  SELECT *
  FROM visit_source
  ${filter.clause}
),`;
  const sql = `
WITH
${sourceSql}
${visitBucketRollup}
${sessionRollup}
session_bucket_rollup AS (
  SELECT
    ${sessionBucket.sql} AS bucket,
    count(*) AS sessions,
    COALESCE(sum(CASE WHEN visit_count = 1${verifyBounce ? " AND " + reportSingleVisitSessionSql("sr.raw_session_id") : ""} THEN 1 ELSE 0 END), 0) AS bounces
  FROM session_rollup sr
  GROUP BY bucket
),
${combined}
SELECT
  bucket,
  sum(views) AS views,
  sum(visitors) AS visitors,
  sum(sessions) AS sessions,
  sum(bounces) AS bounces,
  sum(totalDuration) AS totalDuration,
  sum(durationViews) AS durationViews${periodVisitors}
FROM combined
GROUP BY bucket
ORDER BY bucket ASC
`;
  return {
    sql,
    bindings: [
      ...(scopedDataset
        ? scopedDataset.bindings.map((binding) => binding.value)
        : [...visitSourceBindings(siteId, window), ...filter.bindings]),
      ...visitBucket.bindings,
      ...sessionBucket.bindings,
      ...(verifyBounce ? visitSourceBindings(siteId, window) : []),
    ],
    template: {
      id: withPeriodVisitors
        ? "analytics.overview.raw.summary_trend"
        : "analytics.trend.raw.series",
      variant: filters.root ? "raw.filtered" : "raw.unfiltered",
    },
    read: (result) => ({
      rows: result.map((row) => ({
        bucket: Number(row.bucket ?? 0),
        timestampMs: timeBucketTimestamp(buckets, Number(row.bucket ?? 0)),
        views: Number(row.views ?? 0),
        visitors: Number(row.visitors ?? 0),
        sessions: Number(row.sessions ?? 0),
        bounces: Number(row.bounces ?? 0),
        totalDuration: Number(row.totalDuration ?? 0),
        durationViews: Number(row.durationViews ?? 0),
      })),
      visitors: Number(result[0]?.periodVisitors ?? 0),
    }),
  };
}
/**
 * Site-level activity is a composite concern, not a breakdown metric. Keep
 * the filter and half-open window aligned with the overview/trend readers.
 */
export async function queryLatestSiteActivity(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  diagnostics?: D1ReadDiagnostics,
): Promise<number | null> {
  const scopedDataset =
    scopedDatasetFor(siteId, window, filters) ??
    scopedDatasetForUnpreparedReader(
      "overview",
      siteId,
      window,
      filters,
      "session",
    );
  recordScopedFilterDiagnostics(diagnostics, scopedFilterMetadata(filters));
  const filter = scopedDataset
    ? { clause: "", bindings: [] as Array<string | number> }
    : buildVisitFilterSql(filters, "visit_source", { window });
  const visitSource = buildVisitSourceCte().replace(
    "visit_source AS (",
    "visit_source AS MATERIALIZED (",
  );
  const metricSource = scopedDataset
    ? scopedDataset.visitRelation
    : "filtered_visits";
  const sourceSql = scopedDataset
    ? scopedDataset.ctes
    : `${visitSource},
filtered_visits AS MATERIALIZED (
  SELECT *
  FROM visit_source
  ${filter.clause}
)`;
  const sql = `
WITH
${sourceSql}
SELECT MAX(last_activity_at) AS lastActivityAt
FROM ${metricSource}
`;
  const row = (
    await queryD1All<Record<string, unknown>>(
      env,
      sql,
      scopedDataset
        ? scopedDataset.bindings.map((binding) => binding.value)
        : [...visitSourceBindings(siteId, window), ...filter.bindings],
      diagnostics,
      {
        id: "analytics.overview.raw.latest_activity",
        variant: filters.root ? "raw.filtered" : "raw.unfiltered",
      },
    )
  )[0];
  const raw = row?.lastActivityAt;
  if (raw === null || raw === undefined || raw === "") return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}
export async function queryOverviewAggregate(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  diagnostics?: D1ReadDiagnostics,
  options?: {
    viewsBaselineTailFromMs?: number;
    detailInterval?: Interval;
    /** Answered only together with a raw read, else by a call of its own. */
    previousWindow?: QueryWindow;
  },
): Promise<
  PreferredSourceResult<OverviewAggregateRow> & {
    previous?: OverviewAggregateRow;
    viewsBaseline?: RealtimeViewsBaseline;
    detailRows?: TrendAggregateRow[];
  }
> {
  if (options && canUseHourlyRollupsForFilter(filters)) {
    const partial = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      env,
      [siteId],
      window,
      options.detailInterval ?? null,
      diagnostics,
      { ...options, includeViewsTrend: options.detailInterval !== undefined },
    );
    const value = partial.overview.get(siteId);
    const detailRows = partial.trend?.get(siteId);
    if (value) {
      return {
        value,
        source: "d1",
        diagnosticSource: "rollup",
        approximateVisitors: false,
        ...(detailRows
          ? { detailRows: detailRows.map(({ siteId: _siteId, ...row }) => row) }
          : {}),
        ...(partial.viewsBaseline
          ? { viewsBaseline: partial.viewsBaseline }
          : {}),
      };
    }
    return {
      value: await queryOverviewFromD1(
        env,
        siteId,
        window,
        filters,
        diagnostics,
      ),
      source: "d1",
      diagnosticSource: "raw",
      approximateVisitors: false,
    };
  }
  if (canUseHourlyRollupsForFilter(filters)) {
    const rollup = await queryOverviewForSitesFromHourlyRollups(
      env,
      [siteId],
      window,
      diagnostics,
    );
    const value = rollup?.get(siteId);
    if (value) {
      return {
        value,
        source: "d1",
        diagnosticSource: "rollup",
        approximateVisitors: false,
      };
    }
  }
  const summaryRead = () => {
    const summary = overviewRead(siteId, window, filters, diagnostics);
    return {
      ...summary,
      read: (rows: Record<string, unknown>[]) => ({
        value: summary.read(rows),
      }),
    };
  };
  const current: D1Read<{
    value: OverviewAggregateRow;
    detailRows?: TrendAggregateRow[];
  }> = options?.detailInterval
    ? overviewAndTrendRead(
        siteId,
        window,
        options.detailInterval,
        filters,
        diagnostics,
      )
    : summaryRead();
  const raw = {
    source: "d1",
    diagnosticSource: "raw",
    approximateVisitors: false,
  } as const;
  if (!options?.previousWindow)
    return { ...(await readD1(env, current, diagnostics)), ...raw };
  const [result, previous] = await readD1Pair(
    env,
    current,
    overviewRead(siteId, options.previousWindow, filters, diagnostics),
    diagnostics,
  );
  return { ...result, previous, ...raw };
}
export async function queryTrendAggregate(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  diagnostics?: D1ReadDiagnostics,
): Promise<PreferredSourceResult<TrendAggregateRow[]>> {
  if (canUseHourlyRollupsForFilter(filters)) {
    const rollup = await queryTrendForSitesFromHourlyRollups(
      env,
      [siteId],
      window,
      interval,
      diagnostics,
    );
    if (rollup) {
      return {
        value: rollup
          .filter((row) => row.siteId === siteId)
          .map(({ siteId: _siteId, ...row }) => row),
        source: "d1",
        diagnosticSource: "rollup",
      };
    }
  }
  return {
    value: await queryTrendFromD1(
      env,
      siteId,
      window,
      interval,
      filters,
      diagnostics,
    ),
    source: "d1",
    diagnosticSource: "raw",
  };
}
export async function buildOverviewClientDimensionTabs(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
) {
  return queryOverviewClientDimensionsFromD1(
    env,
    siteId,
    window,
    filters,
    limit,
  );
}
export async function buildOverviewGeoDimensionTabs(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
) {
  return queryOverviewGeoDimensionsFromD1(env, siteId, window, filters, limit);
}
export type OverviewPageTabKey =
  "path" | "title" | "hostname" | "entry" | "exit";
export type OverviewSourceTabKey = "domain" | "link";
export type OverviewClientTabKey = Exclude<
  ClientDimensionKey,
  "operatingSystem"
>;
export type OverviewGeoTabKey =
  "country" | "region" | "city" | "continent" | "timezone" | "organization";
