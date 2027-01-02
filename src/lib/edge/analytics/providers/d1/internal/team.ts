import { observedPageRatePrecision } from "@/lib/analytics/calculation";
import {
  RawObservedHistogramPartitions,
  RawObservedSessionPageMomentPartitions,
} from "@/lib/analytics/dataset";
import {
  type CompiledQuery,
  createD1DatabaseClient,
  createDatabaseRuntime,
  D1_MAX_BOUND_PARAMETERS,
  D1_MAX_SQL_UTF8_BYTES,
  D1StatementBudgetError,
} from "@/lib/db";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  EVENT_EXPLORE_DEADLINE_MS,
  type EventExploreExecution,
  guardEventExploreExecution,
} from "@/lib/edge/analytics/application/event-explore-policy";
import type {
  SiteId,
  TeamDashboardData,
  TimeRange,
} from "@/lib/edge/analytics/contract";
import {
  type FilterDocument,
  scopedFilterMetadata,
} from "@/lib/edge/analytics/contract";
import {
  type EventTargetInput,
  eventTargetIsSystem,
  eventTargetName,
} from "@/lib/edge/analytics/contract/event-identity";
import type { ObservedFactReadScope } from "@/lib/edge/analytics/contract/types";
import type { SemanticSubjectDomain } from "@/lib/edge/analytics/engine/semantic/subject";
import {
  createSemanticTemporalDomains,
  type SemanticTemporalDomains,
} from "@/lib/edge/analytics/engine/semantic/time";
import {
  fullHourlyRollupBounds,
  queryOverviewAndTrendForSitesFromHourlyRollupsPartial,
  queryOverviewForSitesFromHourlyRollupsPartial,
} from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import { canUseHourlyRollupsForFilter } from "@/lib/edge/analytics/providers/d1/internal/rollup-eligibility";
import { sitePksFromSiteIdsSql } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";

import {
  compileObservedPageEntityHistogramShard,
  compileObservedPageEntityShard,
  compileObservedSessionEvidenceShard,
  compileObservedSessionPageMomentShard,
  isObservedPageEntityTime,
  OBSERVED_PAGE_ENTITY_HISTOGRAM_BANDS,
  OBSERVED_PAGE_ENTITY_MAX_CANDIDATES,
  type ObservedPageEntityBuckets,
  type ObservedPageEntityCandidateRow,
  type ObservedPageEntityHistogramShard,
  type ObservedPagePathEquality,
  resolveObservedPagePathEquality,
} from "./analytics-page-session-lowering";
import {
  OBSERVED_PAGE_ENTITY_MAX_WINDOW_MS,
  type ObservedPageEntityGrain,
} from "./analytics-relational-storage";
import type {
  DimensionRow,
  Interval,
  OverviewAggregateRow,
  QueryWindow,
  TeamSiteRow,
} from "./core";
import {
  buildTimeBuckets,
  buildVisitSourceCteForSites,
  mapOverviewAggregate,
  percentChange,
  queryD1All,
  queryPrimaryD1All,
  timeBucketCase,
  timeBucketTimestamp,
  visitSourceBindingsForSites,
} from "./core";
import { EVENT_SESSION_ID_SQL, EVENT_VISITOR_ID_SQL } from "./core-sources";
import {
  type AnalyticsDataSource,
  createD1ReadDiagnostics,
  type D1ReadDiagnostics,
  recordD1RowsRead,
} from "./diagnostics";
import { reportSingleVisitSessionSql } from "./report-bounces";
import { compileScopedDatasetSql } from "./scoped-dataset";
// Visit sources use two bindings for their half-open time window.
const MAX_SITE_IDS_PER_D1_QUERY = D1_MAX_BOUND_PARAMETERS - 2;
const MAX_TEAM_EXPLORE_FACT_STATEMENTS = 24;

function teamExploreFactBudgetExceeded(): never {
  throw new AnalyticsProviderDomainError({
    kind: "query-cost-exceeded",
    cost: 10_000,
  });
}

/** One physical reservation for both periods of a team Explore operation.
 * Scope/authorization metadata is separate. Every fact shard needs at
 * least one bounded candidate scan and one aggregate. */
export function createTeamExploreFactStatementBudget() {
  let remaining = MAX_TEAM_EXPLORE_FACT_STATEMENTS;
  return {
    get maxShards() {
      return Math.floor(remaining / 2);
    },
    reserve(statements: number): void {
      if (statements > remaining) teamExploreFactBudgetExceeded();
      remaining -= statements;
    },
  };
}
export interface TeamExploreFactStatementBudget {
  readonly maxShards: number;
  reserve(statements: number): void;
}

function guardTeamExploreShardCount(
  siteCount: number,
  sitesPerShard: number,
  maxShards: number | undefined,
) {
  if (maxShards === undefined) return;
  // A final one-site remainder is valid. A plan in which no shard can read
  // two sites would instead degrade a multi-site query into per-site fanout.
  if (
    (siteCount > 1 && sitesPerShard === 1) ||
    Math.ceil(siteCount / sitesPerShard) > maxShards
  )
    teamExploreFactBudgetExceeded();
}

function hasEffectiveFilter(
  filters?: FilterDocument,
): filters is FilterDocument {
  return Boolean(filters) && !canUseHourlyRollupsForFilter(filters);
}
export function scopedDatasetsForSites(
  siteIds: readonly string[],
  window: QueryWindow,
  filters: FilterDocument,
  reservedBindings = 0,
  options?: {
    readonly visitReportOnly?: boolean;
    readonly maxShards?: number;
    readonly eventTargets?: readonly EventTargetInput[];
  },
): Array<{
  readonly siteIds: string[];
  readonly dataset: ReturnType<typeof compileScopedDatasetSql>;
}> {
  const metadata = scopedFilterMetadata(filters);
  if (!metadata) {
    throw new Error("team_dashboard_scoped_dataset_metadata_required");
  }
  if (siteIds.length === 0) return [];

  const planFor = (eventTargets?: readonly EventTargetInput[]) => {
    const compile = (ids: readonly string[]) =>
      compileScopedDatasetSql({
        filters,
        plan: metadata.plan,
        siteIds: ids,
        window,
        visitReportOnly: options?.visitReportOnly,
        eventTargets,
      });
    const oneSite = compile(siteIds.slice(0, 1));
    // Measure how often the CTE bundle binds each site ID. Visit-only plans
    // can omit Event reads, while temporal DSL domains may add bindings.
    const perSite =
      siteIds.length > 1
        ? compile(siteIds.slice(0, 2)).bindings.length - oneSite.bindings.length
        : 1;
    const remaining =
      D1_MAX_BOUND_PARAMETERS - oneSite.bindings.length - reservedBindings;
    const maxSitesPerQuery = Math.min(
      MAX_SITE_IDS_PER_D1_QUERY - reservedBindings,
      1 + Math.floor(remaining / Math.max(1, perSite)),
    );
    return { compile, remaining, maxSitesPerQuery };
  };
  // Reading only some events takes two more bindings. They must not split a
  // query, since not every measure can be merged from its parts.
  const targeted = options?.eventTargets && planFor(options.eventTargets);
  const { compile, remaining, maxSitesPerQuery } =
    targeted && siteIds.length <= targeted.maxSitesPerQuery
      ? targeted
      : planFor();
  if (remaining < 0 || maxSitesPerQuery < 1) {
    throw new Error("team_dashboard_filter_binding_limit");
  }
  guardTeamExploreShardCount(
    siteIds.length,
    maxSitesPerQuery,
    options?.maxShards,
  );

  const datasets: Array<{
    readonly siteIds: string[];
    readonly dataset: ReturnType<typeof compileScopedDatasetSql>;
  }> = [];
  for (let index = 0; index < siteIds.length; index += maxSitesPerQuery) {
    const chunk = siteIds.slice(index, index + maxSitesPerQuery);
    const dataset = compile(chunk);
    if (dataset.bindings.length + reservedBindings > D1_MAX_BOUND_PARAMETERS) {
      throw new Error("team_dashboard_filter_binding_limit");
    }
    datasets.push({ siteIds: chunk, dataset });
  }
  return datasets;
}
export function siteIdChunks(
  siteIds: readonly string[],
  reservedBindings = 0,
  maxShards?: number,
): string[][] {
  const size = MAX_SITE_IDS_PER_D1_QUERY - reservedBindings;
  if (size < 1) throw new Error("team_dashboard_filter_binding_limit");
  guardTeamExploreShardCount(siteIds.length, size, maxShards);
  const chunks: string[][] = [];
  for (let index = 0; index < siteIds.length; index += size) {
    chunks.push(siteIds.slice(index, index + size));
  }
  return chunks;
}
/** Batch the half-open-window latest-activity lookup for authorized sites. */
export async function queryTeamLatestActivityFromD1(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  diagnostics?: D1ReadDiagnostics,
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  for (const chunk of siteIdChunks(siteIds)) {
    const rows = await queryD1All<{
      siteId: string;
      lastActivityAt: number | null;
    }>(
      env,
      `
SELECT site_id AS siteId, MAX(last_activity_at) AS lastActivityAt
FROM visits
WHERE site_pk IN ${sitePksFromSiteIdsSql(chunk.length)}
  AND started_at >= ? AND started_at < ?
GROUP BY site_id
`,
      [...chunk, window.startMs, window.endExclusiveMs],
      diagnostics,
      {
        id: "analytics.team-sites.raw.latest_activity",
        variant: "raw.unfiltered",
      },
    );
    for (const row of rows) {
      const value = Number(row.lastActivityAt);
      result.set(
        row.siteId,
        row.lastActivityAt !== null && Number.isSafeInteger(value)
          ? value
          : null,
      );
    }
  }
  return result;
}
function buildTeamOverviewSourceCte(siteCount: number): string {
  return `
selected_sites AS MATERIALIZED ${sitePksFromSiteIdsSql(siteCount)},
visit_source AS MATERIALIZED (
  SELECT site_id, visitor_id, session_id, duration_ms, 1 AS is_visit
  FROM visits
  WHERE site_pk IN (SELECT site_pk FROM selected_sites)
    AND started_at >= ? AND started_at < ?
  UNION ALL
  SELECT DISTINCT
    ce_site.site_id,
    ${EVENT_VISITOR_ID_SQL} AS visitor_id,
    ${EVENT_SESSION_ID_SQL} AS session_id,
    NULL AS duration_ms,
    0 AS is_visit
  FROM events ce
  INNER JOIN site_identities ce_site
    ON ce_site.site_pk = ce.site_pk
  LEFT JOIN visits v
    ON v.site_pk = ce.site_pk
   AND v.visit_id = ce.visit_id
  WHERE ce.site_pk IN (SELECT site_pk FROM selected_sites)
    AND ce.occurred_at >= ? AND ce.occurred_at < ?
)`;
}
function guardedTeamOverviewRawSourceCte(siteCount: number): string {
  // One authorized set of keys is shared by admission and the indexed fact
  // reads. CROSS JOIN puts the one-row admission check before each fact seek.
  return `
selected_sites AS MATERIALIZED ${sitePksFromSiteIdsSql(siteCount)},
overview_raw_admission AS MATERIALIZED (
  SELECT NOT EXISTS(
    SELECT 1 FROM visit_hourly_aggregation_state h
    WHERE h.site_pk IN (SELECT site_pk FROM selected_sites)
      AND h.aggregated_until_hour + 1 > ?
  ) AS allowed
),
visit_source AS MATERIALIZED (
  SELECT v.site_id, v.visitor_id, v.session_id, v.duration_ms, 1 AS is_visit
  FROM overview_raw_admission admission CROSS JOIN visits v
  WHERE admission.allowed
    AND v.site_pk IN (SELECT site_pk FROM selected_sites)
    AND v.started_at >= ? AND v.started_at < ?
  UNION ALL
  SELECT DISTINCT
    ce_site.site_id,
    ${EVENT_VISITOR_ID_SQL} AS visitor_id,
    ${EVENT_SESSION_ID_SQL} AS session_id,
    NULL AS duration_ms,
    0 AS is_visit
  FROM overview_raw_admission admission
  CROSS JOIN events ce
  INNER JOIN site_identities ce_site
    ON ce_site.site_pk = ce.site_pk
  LEFT JOIN visits v
    ON v.site_pk = ce.site_pk
   AND v.visit_id = ce.visit_id
  WHERE admission.allowed
    AND ce.site_pk IN (SELECT site_pk FROM selected_sites)
    AND ce.occurred_at >= ? AND ce.occurred_at < ?
)`;
}
function teamOverviewCtes(metricSource: string, verifyBounce = false): string {
  const isBounce = verifyBounce
    ? "visit_count = 1 AND " +
      reportSingleVisitSessionSql(
        "sr.session_id",
        "(SELECT site_pk FROM site_identities WHERE site_id = sr.siteId)",
      )
    : "visit_count = 1";
  return `session_rollup AS (
  SELECT
    site_id AS siteId,
    trim(session_id) AS trimmed_session_id,
    min(session_id) AS session_id,
    count(*) AS visit_count
  FROM ${metricSource}
  WHERE is_visit = 1 AND trim(coalesce(session_id, '')) != ''
  GROUP BY siteId, trimmed_session_id
),
combined AS (
  SELECT
    site_id AS siteId,
    count(CASE WHEN is_visit = 1 THEN 1 END) AS views,
    count(DISTINCT CASE WHEN trim(coalesce(session_id, '')) != '' THEN trim(session_id) END) AS sessions,
    count(DISTINCT CASE WHEN trim(coalesce(visitor_id, '')) != '' THEN trim(visitor_id) END) AS visitors,
    0 AS bounces,
    COALESCE(sum(CASE WHEN is_visit = 1 AND duration_ms IS NOT NULL AND duration_ms >= 0 THEN duration_ms ELSE 0 END), 0) AS totalDuration,
    COALESCE(sum(CASE WHEN is_visit = 1 AND duration_ms IS NOT NULL AND duration_ms >= 0 THEN 1 ELSE 0 END), 0) AS durationViews
  FROM ${metricSource}
  GROUP BY siteId
  UNION ALL
  SELECT
    siteId,
    0 AS views,
    0 AS sessions,
    0 AS visitors,
    COALESCE(sum(CASE WHEN ${isBounce} THEN 1 ELSE 0 END), 0) AS bounces,
    0 AS totalDuration,
    0 AS durationViews
  FROM session_rollup sr
  GROUP BY siteId
)`;
}
const TEAM_OVERVIEW_SELECT = `SELECT
  siteId,
  sum(views) AS views,
  sum(sessions) AS sessions,
  sum(visitors) AS visitors,
  sum(bounces) AS bounces,
  sum(totalDuration) AS totalDuration,
  sum(durationViews) AS durationViews
FROM combined
GROUP BY siteId`;
export async function queryTeamOverviewFromD1(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  diagnostics?: D1ReadDiagnostics,
  filters?: FilterDocument,
  options?: { readonly requireUncovered?: boolean },
): Promise<Map<string, OverviewAggregateRow>> {
  if (siteIds.length === 0) return new Map();
  if (
    options?.requireUncovered &&
    (hasEffectiveFilter(filters) ||
      siteIds.length > MAX_SITE_IDS_PER_D1_QUERY - 3)
  )
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: [{ path: "source", code: "fixed_views_raw_shape_not_supported" }],
    });
  const rawAdmission = options?.requireUncovered
    ? fullHourlyRollupBounds(window)
    : null;
  const result = new Map<string, OverviewAggregateRow>();
  const datasets = hasEffectiveFilter(filters)
    ? scopedDatasetsForSites(siteIds, window, filters, 2)
    : siteIdChunks(siteIds, rawAdmission ? 3 : 2).map((chunk) => ({
        siteIds: chunk,
        dataset: null,
      }));
  for (const { siteIds: chunk, dataset } of datasets) {
    const sourceCte = dataset
      ? `${dataset.ctes},
team_overview_observations AS MATERIALIZED (
  SELECT site_id, visitor_id, session_id, duration_ms, 1 AS is_visit
  FROM ${dataset.visitRelation}
  UNION ALL
  SELECT DISTINCT site_id, visitor_id, session_id, NULL AS duration_ms, 0 AS is_visit
  FROM ${dataset.eventRelation}
),`
      : rawAdmission
        ? `${guardedTeamOverviewRawSourceCte(chunk.length)},`
        : `${buildTeamOverviewSourceCte(chunk.length)},`;
    const metricSource = dataset
      ? "team_overview_observations"
      : "visit_source";
    const sql = `
WITH
${sourceCte}
${teamOverviewCtes(metricSource, dataset !== null)}
${TEAM_OVERVIEW_SELECT}
${
  rawAdmission
    ? "UNION ALL SELECT NULL, 0, 0, 0, 0, 0, 0 FROM overview_raw_admission WHERE NOT allowed"
    : ""
}
`;
    const rows = await queryD1All<Record<string, unknown>>(
      env,
      sql,
      dataset
        ? [
            ...dataset.bindings.map((binding) => binding.value),
            window.startMs,
            window.endExclusiveMs,
          ]
        : rawAdmission
          ? [
              ...chunk,
              rawAdmission.firstFullHour,
              window.startMs,
              window.endExclusiveMs,
              window.startMs,
              window.endExclusiveMs,
            ]
          : [
              ...visitSourceBindingsForSites(chunk, window),
              window.startMs,
              window.endExclusiveMs,
            ],
      diagnostics,
    );
    for (const row of rows) {
      if (rawAdmission && row.siteId === null)
        throw new AnalyticsProviderDomainError({
          kind: "invalid-input",
          issues: [
            { path: "timeRange", code: "fixed_views_raw_coverage_changed" },
          ],
        });
      result.set(String(row.siteId ?? ""), {
        views: Number(row.views ?? 0),
        sessions: Number(row.sessions ?? 0),
        visitors: Number(row.visitors ?? 0),
        bounces: Number(row.bounces ?? 0),
        totalDuration: Number(row.totalDuration ?? 0),
        durationViews: Number(row.durationViews ?? 0),
      } satisfies OverviewAggregateRow);
    }
  }
  return result;
}
async function queryTeamOverviewAggregate(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  diagnostics?: D1ReadDiagnostics,
  filters?: FilterDocument,
): Promise<{
  value: Map<string, OverviewAggregateRow>;
  source: AnalyticsDataSource;
}> {
  if (hasEffectiveFilter(filters)) {
    return {
      value: await queryTeamOverviewFromD1(
        env,
        siteIds,
        window,
        diagnostics,
        filters,
      ),
      source: "raw",
    };
  }

  const rollup = await queryOverviewForSitesFromHourlyRollupsPartial(
    env,
    siteIds,
    window,
    diagnostics,
  );
  const rawSiteIds = siteIds.filter((siteId) => !rollup.has(siteId));
  if (rawSiteIds.length === 0) return { value: rollup, source: "rollup" };
  const raw = await queryTeamOverviewFromD1(
    env,
    rawSiteIds,
    window,
    diagnostics,
  );
  for (const [siteId, value] of raw.entries()) rollup.set(siteId, value);
  return {
    value: rollup,
    source: rawSiteIds.length === siteIds.length ? "raw" : "mixed",
  };
}
export interface TeamTrendRow {
  siteId: string;
  bucket: number;
  timestampMs: number;
  views: number;
  visitors: number;
}
function buildTeamTrendSourceCte(siteCount: number): string {
  return `
selected_sites AS MATERIALIZED ${sitePksFromSiteIdsSql(siteCount)},
team_trend_observations AS (
  SELECT site_id, visitor_id, started_at AS observed_at, 1 AS is_visit
  FROM visits
  WHERE site_pk IN (SELECT site_pk FROM selected_sites)
    AND started_at >= ? AND started_at < ?
  UNION ALL
  SELECT
    ce_site.site_id,
    ${EVENT_VISITOR_ID_SQL} AS visitor_id,
    ce.occurred_at AS observed_at,
    0 AS is_visit
  FROM events ce
  INNER JOIN site_identities ce_site
    ON ce_site.site_pk = ce.site_pk
  LEFT JOIN visits v
    ON v.site_pk = ce.site_pk
   AND v.visit_id = ce.visit_id
  WHERE ce.site_pk IN (SELECT site_pk FROM selected_sites)
    AND ce.occurred_at >= ? AND ce.occurred_at < ?
)`;
}
export async function queryTeamTrendFromD1(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  interval: Interval,
  diagnostics?: D1ReadDiagnostics,
  filters?: FilterDocument,
): Promise<TeamTrendRow[]> {
  if (siteIds.length === 0) return [];
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "observed_at", {
    compactUniform: true,
  });
  const result: TeamTrendRow[] = [];
  const datasets = hasEffectiveFilter(filters)
    ? scopedDatasetsForSites(siteIds, window, filters, bucket.bindings.length)
    : siteIdChunks(siteIds, 2 + bucket.bindings.length).map((chunk) => ({
        siteIds: chunk,
        dataset: null,
      }));
  for (const { siteIds: chunk, dataset } of datasets) {
    const sourceCte = dataset
      ? `${dataset.ctes},
team_trend_observations AS (
  SELECT site_id, visitor_id, started_at AS observed_at, 1 AS is_visit
  FROM ${dataset.visitRelation}
  UNION ALL
  SELECT site_id, visitor_id, occurred_at AS observed_at, 0 AS is_visit
  FROM ${dataset.eventRelation}
)`
      : buildTeamTrendSourceCte(chunk.length);
    const sql = `
WITH
${sourceCte}
SELECT
  site_id AS siteId,
  ${bucket.sql} AS bucket,
  count(CASE WHEN is_visit = 1 THEN 1 END) AS views,
  count(DISTINCT CASE WHEN trim(coalesce(visitor_id, '')) != '' THEN trim(visitor_id) END) AS visitors
FROM team_trend_observations
GROUP BY siteId, bucket
ORDER BY bucket ASC, siteId ASC
`;
    const rows = await queryD1All<Record<string, unknown>>(
      env,
      sql,
      [
        ...(dataset
          ? dataset.bindings.map((binding) => binding.value)
          : [
              ...visitSourceBindingsForSites(chunk, window),
              window.startMs,
              window.endExclusiveMs,
            ]),
        ...bucket.bindings,
      ],
      diagnostics,
    );
    result.push(
      ...rows.map((row) => ({
        siteId: String(row.siteId ?? ""),
        bucket: Number(row.bucket ?? 0),
        timestampMs: timeBucketTimestamp(buckets, Number(row.bucket ?? 0)),
        views: Number(row.views ?? 0),
        visitors: Number(row.visitors ?? 0),
      })),
    );
  }
  return result.sort(
    (left, right) =>
      left.bucket - right.bucket || left.siteId.localeCompare(right.siteId),
  );
}
/** Reuse an already-authorized, nonempty entity scope for both current-period
 * readers. Do not combine current/reference periods: their membership differs.
 */
export async function queryTeamScopedCurrentFromD1(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  diagnostics?: D1ReadDiagnostics,
): Promise<{
  overview: Map<string, OverviewAggregateRow>;
  trend: TeamTrendRow[];
}> {
  const overview = new Map<string, OverviewAggregateRow>();
  const trend: TeamTrendRow[] = [];
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "observed_at", {
    compactUniform: true,
  });
  for (const { siteIds: chunk, dataset } of scopedDatasetsForSites(
    siteIds,
    window,
    filters,
    2,
  )) {
    const sql = `
WITH
${dataset.ctes},
shared_team_observations AS MATERIALIZED (
  SELECT site_id, visitor_id, session_id, started_at AS observed_at, duration_ms, 1 AS is_visit
  FROM ${dataset.visitRelation}
  UNION ALL
  SELECT site_id, visitor_id, session_id, occurred_at AS observed_at, NULL AS duration_ms, 0 AS is_visit
  FROM ${dataset.eventRelation}
),
${teamOverviewCtes("shared_team_observations", true)},
team_overview AS (${TEAM_OVERVIEW_SELECT}),
team_trend AS (
  SELECT site_id AS siteId,
    ${bucket.sql} AS bucket,
    count(CASE WHEN is_visit = 1 THEN 1 END) AS views,
    count(DISTINCT CASE WHEN trim(coalesce(visitor_id, '')) != '' THEN trim(visitor_id) END) AS visitors
  FROM shared_team_observations
  GROUP BY siteId, bucket
)
SELECT 'overview' AS rowType, siteId, NULL AS bucket,
  views, sessions, visitors, bounces, totalDuration, durationViews
FROM team_overview
UNION ALL
SELECT 'trend', siteId, bucket, views, NULL, visitors, NULL, NULL, NULL
FROM team_trend
ORDER BY rowType, bucket, siteId
`;
    const bindings = [
      ...dataset.bindings.map((binding) => binding.value),
      window.startMs,
      window.endExclusiveMs,
      ...bucket.bindings,
    ];
    // Combining two otherwise valid statements must not introduce a D1
    // statement-size or parameter-limit failure.
    if (
      new TextEncoder().encode(sql).byteLength > D1_MAX_SQL_UTF8_BYTES ||
      bindings.length > D1_MAX_BOUND_PARAMETERS
    ) {
      const [separateOverview, separateTrend] = await Promise.all([
        queryTeamOverviewFromD1(env, chunk, window, diagnostics, filters),
        queryTeamTrendFromD1(
          env,
          chunk,
          window,
          interval,
          diagnostics,
          filters,
        ),
      ]);
      for (const [siteId, value] of separateOverview)
        overview.set(siteId, value);
      for (const row of separateTrend) trend.push(row);
      continue;
    }
    const rows = await queryD1All<Record<string, unknown>>(
      env,
      sql,
      bindings,
      diagnostics,
    );
    for (const row of rows) {
      const siteId = String(row.siteId ?? "");
      if (row.rowType === "overview") {
        overview.set(siteId, {
          views: Number(row.views ?? 0),
          sessions: Number(row.sessions ?? 0),
          visitors: Number(row.visitors ?? 0),
          bounces: Number(row.bounces ?? 0),
          totalDuration: Number(row.totalDuration ?? 0),
          durationViews: Number(row.durationViews ?? 0),
        });
      } else if (row.rowType === "trend") {
        const index = Number(row.bucket ?? 0);
        trend.push({
          siteId,
          bucket: index,
          timestampMs: timeBucketTimestamp(buckets, index),
          views: Number(row.views ?? 0),
          visitors: Number(row.visitors ?? 0),
        });
      }
    }
  }
  trend.sort(
    (left, right) =>
      left.bucket - right.bucket || left.siteId.localeCompare(right.siteId),
  );
  return { overview, trend };
}
async function queryTeamCurrentAggregates(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  interval: Interval,
  diagnostics?: D1ReadDiagnostics,
  filters?: FilterDocument,
): Promise<{
  overview: {
    value: Map<string, OverviewAggregateRow>;
    source: AnalyticsDataSource;
  };
  trend: { value: TeamTrendRow[]; source: AnalyticsDataSource };
}> {
  if (hasEffectiveFilter(filters)) {
    const scope = scopedFilterMetadata(filters)?.plan.scope;
    if (filters.root !== null && (scope === "session" || scope === "visitor")) {
      const { overview, trend } = await queryTeamScopedCurrentFromD1(
        env,
        siteIds,
        window,
        interval,
        filters,
        diagnostics,
      );
      return {
        overview: { value: overview, source: "raw" },
        trend: { value: trend, source: "raw" },
      };
    }
    const [overview, trend] = await Promise.all([
      queryTeamOverviewFromD1(env, siteIds, window, diagnostics, filters),
      queryTeamTrendFromD1(
        env,
        siteIds,
        window,
        interval,
        diagnostics,
        filters,
      ),
    ]);
    return {
      overview: { value: overview, source: "raw" },
      trend: { value: trend, source: "raw" },
    };
  }

  const rollup = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
    env,
    siteIds,
    window,
    interval,
    diagnostics,
  );

  const overviewRawSiteIds = siteIds.filter(
    (siteId) => !rollup.overview.has(siteId),
  );
  if (overviewRawSiteIds.length > 0) {
    const raw = await queryTeamOverviewFromD1(
      env,
      overviewRawSiteIds,
      window,
      diagnostics,
    );
    for (const [siteId, value] of raw.entries())
      rollup.overview.set(siteId, value);
  }

  const trendRawSiteIds = rollup.trend
    ? siteIds.filter((siteId) => !rollup.trend?.has(siteId))
    : siteIds;
  const rawTrend = await queryTeamTrendFromD1(
    env,
    trendRawSiteIds,
    window,
    interval,
    diagnostics,
  );
  const trendValue = [
    ...(rollup.trend ? [...rollup.trend.values()].flat() : []),
    ...rawTrend,
  ];

  const overviewSource: AnalyticsDataSource =
    overviewRawSiteIds.length === 0
      ? "rollup"
      : overviewRawSiteIds.length === siteIds.length
        ? "raw"
        : "mixed";
  const trendSource: AnalyticsDataSource =
    trendRawSiteIds.length === 0
      ? "rollup"
      : trendRawSiteIds.length === siteIds.length
        ? "raw"
        : "mixed";

  return {
    overview: { value: rollup.overview, source: overviewSource },
    trend: { value: trendValue, source: trendSource },
  };
}
export async function listTeamSites(
  env: Env,
  teamId: string,
  diagnostics?: D1ReadDiagnostics,
): Promise<TeamSiteRow[]> {
  const result = await createDatabaseRuntime(env.DB).all<TeamSiteRow>({
    sql: `
      SELECT
        id,
        team_id AS teamId,
        name,
        domain,
        project_slug AS projectSlug,
        project_type AS projectType,
        public_enabled AS publicEnabled,
        public_slug AS publicSlug,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM sites
      WHERE team_id = ?
      ORDER BY created_at DESC
    `,
    bindings: [teamId],
    tag: "analytics.sites.all",
  });
  recordD1RowsRead(diagnostics, result);
  return result.results;
}
/** Internal grouping identity. Never a UI/API/MCP payload. */
type ObservedCompoundKey = readonly [
  canonicalSitePk: number,
  localEntityId: string,
];

function observedPageFactsGuard(execution?: EventExploreExecution) {
  // The report clock is not the execution clock.
  const now = execution?.now ?? Date.now;
  const bounded = {
    ...execution,
    now,
    deadlineMs: Math.min(
      execution?.deadlineMs ?? Infinity,
      now() + EVENT_EXPLORE_DEADLINE_MS,
    ),
  };
  return () => guardEventExploreExecution(bounded);
}

/** Window-observed Page membership. Neither whole Session completeness nor
 * Event-only membership is inferred. No product operation registers this. */
export function readObservedSessionFacts(
  env: Env,
  scope: ObservedFactReadScope<"private-facts">,
  time: SemanticTemporalDomains,
  execution?: EventExploreExecution,
) {
  return readObservedPageEntityFacts(
    "session",
    env,
    scope,
    time,
    execution,
    (identity, row) => ({ identity, viewsInReport: row.candidate_pages }),
  );
}

/** Visitor membership comes only from Pages in the report and is site-local.
 * A Session is counted once for a Visitor if an observed Page has both keys;
 * this is not authoritative session ownership or additive across Visitors. */
export function readObservedVisitorFacts(
  env: Env,
  scope: ObservedFactReadScope<"private-facts">,
  time: SemanticTemporalDomains,
  execution?: EventExploreExecution,
) {
  return readObservedPageEntityFacts(
    "visitor",
    env,
    scope,
    time,
    execution,
    (identity, row) => {
      if (row.distinct_sessions === undefined)
        throw new AnalyticsProviderDomainError({
          kind: "internal",
          operation: "explore",
        });
      return {
        identity,
        viewsInReport: row.candidate_pages,
        distinctSessionsInReport: row.distinct_sessions,
      };
    },
  );
}

/** One materialization, budget and live-authority path for the closed facts. */
async function readObservedPageEntityFacts<
  Grain extends ObservedPageEntityGrain,
  Fact,
>(
  grain: Grain,
  env: Env,
  scope: ObservedFactReadScope<"private-facts">,
  time: SemanticTemporalDomains,
  execution: EventExploreExecution | undefined,
  materialize: (
    identity: ObservedCompoundKey,
    row: ObservedPageEntityCandidateRow,
  ) => Fact,
) {
  const { subject: snapshot, maxRangeMs } = scope;
  const { teamId } = snapshot;
  if (!isObservedPageEntityTime(time))
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: [{ path: "time", code: `${grain}_facts_report_equals_evidence` }],
    });
  if (time.candidate.endExclusiveMs - time.candidate.startMs > maxRangeMs)
    throw new AnalyticsProviderDomainError({
      kind: "range-not-supported",
      reason: "too-wide",
    });

  const guard = observedPageFactsGuard(execution);
  guard();
  const frozenTime = createSemanticTemporalDomains(time);
  // Two half-open bounds, plus tenant, LIMIT and (only for Visitors) the
  // distinct-Session nonblank test. A site is never split across shards.
  const chunks = siteIdChunks(snapshot.siteIds, grain === "session" ? 2 : 3);
  createTeamExploreFactStatementBudget().reserve(chunks.length);
  const allowed = new Set(
    (await listTeamSites(env, teamId)).map((site) => site.id),
  );
  guard();
  if (snapshot.siteIds.some((id) => !allowed.has(id)))
    throw new AnalyticsProviderDomainError({
      kind: "not-found",
      resource: "site",
    });

  let remainingPages = OBSERVED_PAGE_ENTITY_MAX_CANDIDATES;
  const facts: Fact[] = [];
  const db = createD1DatabaseClient(env.DB);
  for (const chunk of chunks) {
    guard();
    const query = compileObservedPageEntityShard(
      grain,
      snapshot,
      frozenTime,
      // These chunks are a partition of the verified branded identities.
      chunk.map((id) => id as SiteId),
      remainingPages,
    );
    const { results } = await db.all(query);
    guard();
    for (const row of results) {
      remainingPages -= row.candidate_pages;
      if (remainingPages < 0) teamExploreFactBudgetExceeded();
      if (row.entity_id !== null && row.entity_id.trim() !== "")
        facts.push(materialize([row.site_pk, row.entity_id], row));
    }
  }
  return {
    grain,
    source: "raw" as const,
    report: frozenTime.candidate,
    evidence: "report-only" as const,
    outsideReport: "unknown" as const,
    facts,
  };
}

const NO_OBSERVED_ENTITIES = {
  session: "no_observed_sessions",
  visitor: "no_observed_visitors",
} as const;

type ObservedPageEntityHistogram<Grain extends ObservedPageEntityGrain> =
  | {
      readonly status: "empty";
      readonly reason: "empty_subject" | (typeof NO_OBSERVED_ENTITIES)[Grain];
      readonly observedCount: 0;
      readonly buckets: null;
    }
  | {
      readonly status: "observed";
      readonly observedCount: number;
      readonly buckets: ObservedPageEntityBuckets<Grain>;
    };

export type ObservedSessionEvidenceWindow =
  | { readonly kind: "report-only" }
  | {
      readonly kind: "invalid";
      readonly code:
        | "bounded_evidence_required"
        | "evidence_must_enclose_report"
        | "evidence_window_too_wide"
        | "report_boundaries_not_canonical";
    }
  | {
      readonly kind: "bounded";
      readonly report: TimeRange;
      readonly evidence: TimeRange;
      readonly beforeReport: TimeRange | null;
      readonly afterReport: TimeRange | null;
      readonly occurrence: "visits.started_at";
      readonly entities: "site-local-sessions-observed-in-report";
      readonly absence: "unknown";
      readonly rawPageBudget: number;
    };

/** Validate distinct internal report and raw evidence domains.
 * Eligibility needs a nonblank site-local Session on an actual report Page.
 * Extra Pages may prove positive evidence for that same entity on one side;
 * no observation there is unknown, not a Session boundary or duration. */
export function resolveObservedSessionEvidenceWindow(
  time: SemanticTemporalDomains,
): ObservedSessionEvidenceWindow {
  if (isObservedPageEntityTime(time)) return { kind: "report-only" };
  const safe = (range: TimeRange) =>
    Number.isSafeInteger(range.startMs) &&
    Number.isSafeInteger(range.endExclusiveMs) &&
    range.startMs < range.endExclusiveMs;
  if (
    time.read.kind !== "bounded" ||
    time.filter !== undefined ||
    !Number.isSafeInteger(time.capturedAtMs) ||
    !safe(time.candidate) ||
    !safe(time.read.range)
  )
    return { kind: "invalid", code: "bounded_evidence_required" };
  const report = time.candidate;
  const evidence = time.read.range;
  if (
    evidence.startMs > report.startMs ||
    evidence.endExclusiveMs < report.endExclusiveMs
  )
    return { kind: "invalid", code: "evidence_must_enclose_report" };
  if (
    evidence.endExclusiveMs - evidence.startMs >
    OBSERVED_PAGE_ENTITY_MAX_WINDOW_MS
  )
    return { kind: "invalid", code: "evidence_window_too_wide" };
  if (
    new Date(report.startMs).getTime() !== report.startMs ||
    new Date(report.endExclusiveMs).getTime() !== report.endExclusiveMs
  )
    return { kind: "invalid", code: "report_boundaries_not_canonical" };
  return {
    kind: "bounded",
    report: { ...report },
    evidence: { ...evidence },
    beforeReport:
      evidence.startMs < report.startMs
        ? { startMs: evidence.startMs, endExclusiveMs: report.startMs }
        : null,
    afterReport:
      report.endExclusiveMs < evidence.endExclusiveMs
        ? {
            startMs: report.endExclusiveMs,
            endExclusiveMs: evidence.endExclusiveMs,
          }
        : null,
    occurrence: "visits.started_at",
    entities: "site-local-sessions-observed-in-report",
    absence: "unknown",
    rawPageBudget: OBSERVED_PAGE_ENTITY_MAX_CANDIDATES,
  };
}

/** Internal only: one bounded raw Page statement per shard. Session keys
 * never cross the transport boundary; neither presence nor absence of
 * out-of-report observations implies an entire Session was observed. */
export async function readObservedSessionEvidenceFacts(
  env: Env,
  scope: ObservedFactReadScope<"private-facts">,
  time: SemanticTemporalDomains,
  execution?: EventExploreExecution,
) {
  const { subject: snapshot, maxRangeMs } = scope;
  const { teamId } = snapshot;
  const window = resolveObservedSessionEvidenceWindow(time);
  if (window.kind !== "bounded")
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: [
        {
          path: "time",
          code:
            window.kind === "invalid"
              ? window.code
              : "expanded_evidence_required",
        },
      ],
    });
  if (window.evidence.endExclusiveMs - window.evidence.startMs > maxRangeMs)
    throw new AnalyticsProviderDomainError({
      kind: "range-not-supported",
      reason: "too-wide",
    });
  const guard = observedPageFactsGuard(execution);
  guard();
  const frozenTime = createSemanticTemporalDomains(time);
  const cap = window.rawPageBudget;
  const compile = (ids: readonly SiteId[], remainingPages: number) => {
    try {
      return compileObservedSessionEvidenceShard(
        snapshot,
        frozenTime,
        ids,
        remainingPages,
      );
    } catch (error) {
      if (error instanceof D1StatementBudgetError)
        teamExploreFactBudgetExceeded();
      throw error;
    }
  };
  const sample = snapshot.siteIds.length
    ? compile(snapshot.siteIds.slice(0, 1), cap)
    : null;
  // One bind per site and two evidence bounds. Measure the remaining
  // exact fixed cost, including the phase comparisons.
  const reserved = sample ? Math.max(0, sample.bindings!.length - 3) : 0;
  const chunks = siteIdChunks(snapshot.siteIds, reserved).map((ids) =>
    ids.map((id) => id as SiteId),
  );
  createTeamExploreFactStatementBudget().reserve(chunks.length);
  const plan = chunks.map((ids) => {
    guard();
    return { ids, fullBudgetStatement: compile(ids, cap) };
  });
  if (plan.length > 0) {
    const allowed = new Set(
      (await listTeamSites(env, teamId)).map((site) => site.id),
    );
    guard();
    if (snapshot.siteIds.some((id) => !allowed.has(id)))
      throw new AnalyticsProviderDomainError({
        kind: "not-found",
        resource: "site",
      });
  }

  type EvidenceFact = {
    readonly identity: ObservedCompoundKey;
    readonly viewsInReport: number;
    readonly beforeReport: "observed" | "unknown";
    readonly afterReport: "observed" | "unknown";
  };
  const facts: EvidenceFact[] = [];
  const db = createD1DatabaseClient(env.DB);
  let remaining = cap;
  for (const { ids, fullBudgetStatement } of plan) {
    guard();
    const { results } = await db.all(
      remaining === cap ? fullBudgetStatement : compile(ids, remaining),
    );
    guard();
    const groups = new Map<
      string,
      {
        readonly identity: ObservedCompoundKey;
        viewsInReport: number;
        before: boolean;
        after: boolean;
      }
    >();
    for (const row of results) {
      if (
        !Number.isSafeInteger(row.candidate_pages) ||
        row.candidate_pages < 1 ||
        (row.before_report !== 0 && row.before_report !== 1) ||
        (row.after_report !== 0 && row.after_report !== 1) ||
        (row.before_report && row.after_report)
      )
        throw new AnalyticsProviderDomainError({
          kind: "internal",
          operation: "explore",
        });
      remaining -= row.candidate_pages;
      if (remaining < 0) teamExploreFactBudgetExceeded();
      if (row.entity_id === null || row.entity_id.trim() === "") continue;
      const identity: ObservedCompoundKey = [row.site_pk, row.entity_id];
      const key = JSON.stringify(identity);
      const group = groups.get(key) ?? {
        identity,
        viewsInReport: 0,
        before: false,
        after: false,
      };
      if (row.before_report) group.before = true;
      else if (row.after_report) group.after = true;
      else group.viewsInReport += row.candidate_pages;
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      if (group.viewsInReport === 0) continue;
      facts.push({
        identity: group.identity,
        viewsInReport: group.viewsInReport,
        beforeReport: group.before ? "observed" : "unknown",
        afterReport: group.after ? "observed" : "unknown",
      });
    }
  }
  return {
    grain: "session" as const,
    source: "raw" as const,
    report: window.report,
    evidence: "bounded" as const,
    evidenceWindow: window.evidence,
    outsideEvidence: "unknown" as const,
    facts,
  };
}

/** Only aggregate results may leave D1 for this specific public projection.
 * The separate internal entity relation is never made available to API users. */
export function prepareScopedApiObservedHistogram<
  Grain extends ObservedPageEntityGrain,
>(
  grain: Grain,
  env: Env,
  scope: ObservedFactReadScope<"api-histogram">,
  time: SemanticTemporalDomains,
  execution: EventExploreExecution,
  pageObservations?: ObservedPagePathEquality,
) {
  return prepareObservedHistogram(
    grain,
    env,
    scope,
    time,
    execution,
    pageObservations === undefined ? undefined : { equality: pageObservations },
  );
}

const unknownScopedEventTarget = () =>
  new AnalyticsProviderDomainError({
    kind: "invalid-input",
    issues: [{ path: "query.eventKey", code: "unknown_event_target" }],
  });
// Discovery is restricted to the resolved tenant/site snapshot. A known
// registered name can have no occurrences during this report. No raw facts,
// counts from another tenant, or implicit global custom-name search here.
export async function assertAuthorizedEventTargetKnown(
  env: Env,
  teamId: string | undefined,
  siteIds: readonly string[],
  target: EventTargetInput,
  guard: () => void,
): Promise<void> {
  guard();
  if (!siteIds.length || eventTargetIsSystem(target)) return;
  if (!teamId)
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: "explore",
    });
  const chunks = siteIdChunks(siteIds, 6);
  createTeamExploreFactStatementBudget().reserve(chunks.length);
  let known = false;
  for (const sites of chunks) {
    guard();
    const [row] = await queryPrimaryD1All<{
      sites: number;
      registered: number;
    }>(
      env,
      `SELECT count(*) AS sites, count(n.id) AS registered FROM sites s
         LEFT JOIN site_identities i ON i.site_id=s.id
         LEFT JOIN event_names n ON n.owner_scope=i.site_pk AND n.name=? AND n.id>0
         WHERE s.team_id=? AND s.id IN (${sites.map(() => "?").join(",")})`,
      [eventTargetName(target), teamId, ...sites],
    );
    guard();
    if (
      !row ||
      !Number.isSafeInteger(row.sites) ||
      !Number.isSafeInteger(row.registered) ||
      row.registered < 0 ||
      row.registered > row.sites
    )
      throw new AnalyticsProviderDomainError({
        kind: "data-unavailable",
        retryable: false,
      });
    if (row.sites !== sites.length)
      throw new AnalyticsProviderDomainError({
        kind: "not-found",
        resource: "site",
      });
    known ||= row.registered > 0;
  }
  if (!known) throw unknownScopedEventTarget();
}

/** One bounded query per disjoint authorized site shard. Distinct visitors never
 * leave D1; sum only whole-window counts of disjoint site-local populations.
 * An event selector is not a filter on the Page visitor denominator. */
export function prepareObservedPageEventConversion(
  env: Env,
  scope: ObservedFactReadScope<"api-page-event-cohort">,
  time: SemanticTemporalDomains,
  execution: EventExploreExecution,
  target: EventTargetInput,
) {
  const guard = () => guardEventExploreExecution(execution);
  guard();
  validateObservedReportWindow("visitor", scope.maxRangeMs, time);
  const { subject } = scope;
  // Sites, tenant, one name, two time bounds and one candidate cap for each source.
  const chunks = siteIdChunks(subject.siteIds, 6);
  createTeamExploreFactStatementBudget().reserve(chunks.length);
  const report = time.candidate;
  const validateTarget = () =>
    assertAuthorizedEventTargetKnown(
      env,
      subject.teamId,
      subject.siteIds,
      target,
      guard,
    );
  return {
    validateTarget,
    plannedFactStatements: chunks.length,
    async execute() {
      guard();
      if (!chunks.length)
        return {
          status: "empty-subject" as const,
          eventCount: 0 as const,
          observedPageVisitors: 0 as const,
          convertedPageVisitors: 0 as const,
          conversionRate: null,
          countsPrecision: "exact" as const,
          ratePrecision: "not-applicable" as const,
        };
      await validateTarget();
      let known = eventTargetIsSystem(target);
      let remaining = OBSERVED_PAGE_ENTITY_MAX_CANDIDATES;
      let eventCount = 0,
        observedPageVisitors = 0,
        convertedPageVisitors = 0;
      for (const sites of chunks) {
        guard();
        const params = sites.map(() => "?").join(",");
        // The left join preserves authorized new sites without any site_identity.
        // Cap both fact streams before cohort membership or identity joins. No
        // unbounded row, raw ID, per-site request, or per-visitor lookup reaches JS.
        const sql = `WITH allowed AS MATERIALIZED (
  SELECT s.id, i.site_pk FROM sites s LEFT JOIN site_identities i ON i.site_id=s.id
  WHERE s.team_id=? AND s.id IN (${params})
), pages AS MATERIALIZED (
  SELECT v.site_pk, v.visitor_id FROM allowed a CROSS JOIN visits v ON v.site_pk=a.site_pk
  WHERE v.started_at>=? AND v.started_at<? LIMIT ?
), event_keys AS MATERIALIZED (
  SELECT a.site_pk, n.id AS event_name_id FROM allowed a CROSS JOIN event_names n
  ON n.owner_scope=${eventTargetIsSystem(target) ? "0" : "a.site_pk"} AND n.name=?
  AND n.id${eventTargetIsSystem(target) ? "<" : ">"}0
), matched AS MATERIALIZED (
  SELECT e.site_pk, e.visit_id, e.visitor_id FROM event_keys k CROSS JOIN events e
  ON e.site_pk=k.site_pk AND e.event_name_id=k.event_name_id
  WHERE e.occurred_at>=? AND e.occurred_at<? LIMIT ?
), cohort AS (
  SELECT DISTINCT site_pk,visitor_id FROM pages WHERE trim(coalesce(visitor_id,''))<>''
), triggered AS (
  SELECT ce.site_pk, ${EVENT_VISITOR_ID_SQL} AS visitor_id
  FROM matched ce LEFT JOIN visits v ON v.site_pk=ce.site_pk AND v.visit_id=ce.visit_id
), converted AS (
  SELECT site_pk,visitor_id FROM cohort INTERSECT SELECT site_pk,visitor_id FROM triggered
)
SELECT (SELECT count(*) FROM allowed) AS sites, (SELECT count(*) FROM event_keys) AS registered,
  (SELECT count(*) FROM pages) AS pages,
  (SELECT count(*) FROM matched) AS events,
  (SELECT count(*) FROM cohort) AS observed,
  (SELECT count(*) FROM converted) AS converted`;
        // It checks who owns the sites, which only the primary knows for sure.
        const [row] = await queryPrimaryD1All<{
          sites: number;
          registered: number;
          pages: number;
          events: number;
          observed: number;
          converted: number;
        }>(env, sql, [
          subject.teamId,
          ...sites,
          report.startMs,
          report.endExclusiveMs,
          remaining + 1,
          eventTargetName(target),
          report.startMs,
          report.endExclusiveMs,
          remaining + 1,
        ]);
        guard();
        if (
          !row ||
          ![
            row.sites,
            row.registered,
            row.pages,
            row.events,
            row.observed,
            row.converted,
          ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
          row.registered > row.sites ||
          row.observed > row.pages ||
          row.converted > row.observed ||
          row.converted > row.events
        )
          throw new AnalyticsProviderDomainError({
            kind: "data-unavailable",
            retryable: false,
          });
        if (row.sites !== sites.length)
          throw new AnalyticsProviderDomainError({
            kind: "not-found",
            resource: "site",
          });
        known ||= row.registered > 0;
        remaining -= row.pages + row.events;
        if (remaining < 0) teamExploreFactBudgetExceeded();
        eventCount += row.events;
        observedPageVisitors += row.observed;
        convertedPageVisitors += row.converted;
      }
      if (!known) throw unknownScopedEventTarget();
      return {
        status: "observed" as const,
        countsPrecision: "exact" as const,
        ratePrecision: observedPageRatePrecision(
          convertedPageVisitors,
          observedPageVisitors,
        ),
        eventCount,
        observedPageVisitors,
        convertedPageVisitors,
        conversionRate: observedPageVisitors
          ? convertedPageVisitors / observedPageVisitors
          : null,
      };
    },
  };
}

/** Staged internal capacity only. The caller must carry the same verified
 * private tenant authority as unfiltered observed activity. No transport
 * passes a dashboard filter, entity predicate, or absent qualification here. */
export function prepareInternalObservedPagePathHistogram<
  Grain extends ObservedPageEntityGrain,
>(
  grain: Grain,
  env: Env,
  scope: ObservedFactReadScope<"private-histogram">,
  time: SemanticTemporalDomains,
  execution: EventExploreExecution,
  equality: ObservedPagePathEquality,
) {
  return prepareObservedHistogram(grain, env, scope, time, execution, {
    equality,
  });
}

/** Internal Query→DAG state from the same fixed-bin compiler. The captured
 * native shard rows are not routed through any product or serialized result. */
export async function readScopedObservedHistogramPartitionsFromD1<
  Grain extends ObservedPageEntityGrain,
>(
  grain: Grain,
  env: Env,
  scope: ObservedFactReadScope<"private-histogram">,
  time: SemanticTemporalDomains,
  datasetId: string,
  execution: EventExploreExecution = {},
): Promise<RawObservedHistogramPartitions> {
  const now = execution.now ?? Date.now;
  const bounded = {
    ...execution,
    now,
    deadlineMs: Math.min(
      execution.deadlineMs ?? Infinity,
      now() + EVENT_EXPLORE_DEADLINE_MS,
    ),
  };
  const expected = scope.subject.siteIds;
  const window = {
    fromMs: time.candidate.startMs,
    toMs: time.candidate.endExclusiveMs,
    timeZone: time.reportingTimeZone,
  };
  const partitions: Array<
    Parameters<
      typeof RawObservedHistogramPartitions.fromSealedReport
    >[4][number]
  > = [];
  const keys = Object.keys(
    OBSERVED_PAGE_ENTITY_HISTOGRAM_BANDS[grain],
  ) as Array<keyof ObservedPageEntityBuckets<Grain>>;
  const plan = prepareObservedHistogram(
    grain,
    env,
    scope,
    time,
    bounded,
    undefined,
    (siteIds, row) => {
      const counts: Record<string, number> = {};
      for (const key of keys) {
        const count = row[key];
        if (typeof count !== "number")
          throw new AnalyticsProviderDomainError({
            kind: "data-unavailable",
            retryable: false,
          });
        counts[String(key)] = count;
      }
      partitions.push({ siteIds, scannedPages: row.candidate_pages, counts });
    },
  );
  await plan.execute();
  const result = RawObservedHistogramPartitions.fromSealedReport(
    grain,
    datasetId,
    window,
    expected,
    partitions,
  );
  if (!result)
    throw new AnalyticsProviderDomainError({
      kind: "data-unavailable",
      retryable: false,
    });
  return result;
}

function prepareObservedHistogram<Grain extends ObservedPageEntityGrain>(
  grain: Grain,
  env: Env,
  scope: ObservedFactReadScope<"api-histogram" | "private-histogram">,
  time: SemanticTemporalDomains,
  execution: EventExploreExecution,
  qualification?: { readonly equality: ObservedPagePathEquality },
  captureSealedPartition?: (
    ids: readonly SiteId[],
    row: ObservedPageEntityHistogramShard<Grain>,
  ) => void,
) {
  const { subject: snapshot, maxRangeMs } = scope;
  const guard = () => guardEventExploreExecution(execution);
  guard();
  const pagePredicate = qualification
    ? resolveObservedPagePathEquality(qualification.equality)
    : null;
  if (qualification && !pagePredicate)
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: [
        {
          path: "pageObservationPredicate",
          code: "unsupported_page_observation_predicate",
        },
      ],
    });
  validateObservedReportWindow(grain, maxRangeMs, time);
  const frozenTime = createSemanticTemporalDomains(time);
  const rows = prepareBoundedObservedReportRows(
    env,
    snapshot,
    guard,
    Boolean(captureSealedPartition),
    (ids, remaining) =>
      compileObservedPageEntityHistogramShard(
        grain,
        snapshot,
        frozenTime,
        ids,
        remaining,
        pagePredicate ?? undefined,
        captureSealedPartition ? true : undefined,
      ),
  );
  return {
    plannedFactStatements: rows.plannedFactStatements,
    async execute(): Promise<ObservedPageEntityHistogram<Grain>> {
      guard();
      if (!rows.plannedFactStatements)
        return {
          status: "empty",
          reason: "empty_subject",
          observedCount: 0,
          buckets: null,
        };
      const keys = Object.keys(
        OBSERVED_PAGE_ENTITY_HISTOGRAM_BANDS[grain],
      ) as Array<keyof ObservedPageEntityBuckets<Grain>>;
      const buckets = Object.fromEntries(
        keys.map((key) => [key, 0]),
      ) as ObservedPageEntityBuckets<Grain>;
      let observedCount = 0;
      await rows.scan((ids, row) => {
        captureSealedPartition?.(ids, row);
        for (const key of keys) {
          const count = row[key];
          buckets[key] += count;
          observedCount += count;
        }
      });
      return observedCount
        ? { status: "observed", observedCount, buckets }
        : {
            status: "empty",
            reason: NO_OBSERVED_ENTITIES[grain],
            observedCount: 0,
            buckets: null,
          };
    },
  };
}

function validateObservedReportWindow(
  grain: ObservedPageEntityGrain,
  maxRangeMs: number,
  time: SemanticTemporalDomains,
) {
  if (!isObservedPageEntityTime(time))
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: [
        {
          path: "query.timeRange",
          code: `${grain}_facts_report_equals_evidence`,
        },
      ],
    });
  if (
    time.candidate.endExclusiveMs - time.candidate.startMs >
    Math.min(maxRangeMs, OBSERVED_PAGE_ENTITY_MAX_WINDOW_MS)
  )
    teamExploreFactBudgetExceeded();
}

/** Only this staged internal read produces raw Session moment states. It
 * shares the bounded shard scanner with the closed Session/Visitor bins. */
export async function readScopedObservedSessionPageMomentPartitionsFromD1(
  env: Env,
  scope: ObservedFactReadScope<"private-histogram">,
  time: SemanticTemporalDomains,
  datasetId: string,
  execution?: EventExploreExecution,
): Promise<RawObservedSessionPageMomentPartitions> {
  const { subject: snapshot, maxRangeMs } = scope;
  const guard = observedPageFactsGuard(execution);
  guard();
  validateObservedReportWindow("session", maxRangeMs, time);
  const frozen = createSemanticTemporalDomains(time);
  const rows = prepareBoundedObservedReportRows(
    env,
    snapshot,
    guard,
    true,
    (ids, remaining) =>
      compileObservedSessionPageMomentShard(snapshot, frozen, ids, remaining),
  );
  const partitions: Array<
    Parameters<
      typeof RawObservedSessionPageMomentPartitions.fromSealedReport
    >[3][number]
  > = [];
  await rows.scan((siteIds, row) => {
    partitions.push({
      siteIds,
      scannedPages: row.candidate_pages,
      moments: {
        sessions: row.session_count,
        pages: row.page_sum,
        squaredPages: row.page_square_sum,
      },
    });
  });
  const proof = RawObservedSessionPageMomentPartitions.fromSealedReport(
    datasetId,
    {
      fromMs: frozen.candidate.startMs,
      toMs: frozen.candidate.endExclusiveMs,
      timeZone: frozen.reportingTimeZone,
    },
    snapshot.siteIds,
    partitions,
  );
  if (!proof)
    throw new AnalyticsProviderDomainError({
      kind: "data-unavailable",
      retryable: false,
    });
  return proof;
}

function prepareBoundedObservedReportRows<
  Row extends {
    readonly candidate_pages: number;
    readonly sealed_sites?: number | null;
  },
>(
  env: Env,
  snapshot: SemanticSubjectDomain & { readonly teamId: string },
  guard: () => void,
  sealedScope: boolean,
  compileRow: (ids: readonly SiteId[], remaining: number) => CompiledQuery<Row>,
) {
  const compile = (ids: readonly SiteId[], remaining: number) => {
    try {
      return compileRow(ids, remaining);
    } catch (error) {
      if (error instanceof D1StatementBudgetError)
        teamExploreFactBudgetExceeded();
      throw error;
    }
  };
  const limit = OBSERVED_PAGE_ENTITY_MAX_CANDIDATES;
  const sample = snapshot.siteIds.length
    ? compile(snapshot.siteIds.slice(0, 1), limit)
    : null;
  // Measure the fixed cost from the actual compiled statement before
  // establishing the shard width; subtract the sample site + two bounds.
  // Each site's native binding appears once in the canonical Page carrier.
  let reserved = sample ? Math.max(0, sample.bindings!.length - 3) : 0;
  if (sealedScope && sample && snapshot.siteIds.length > 1) {
    // The seal has its own bounded live ownership projection. Measure the
    // incremental bind cost rather than assuming the old one bind/site.
    const double = compile(snapshot.siteIds.slice(0, 2), limit);
    const perSite = double.bindings!.length - sample.bindings!.length;
    const fixed = sample.bindings!.length - perSite;
    if (perSite < 1 || fixed < 0) teamExploreFactBudgetExceeded();
    const width = Math.floor((D1_MAX_BOUND_PARAMETERS - fixed) / perSite);
    if (width < 2) teamExploreFactBudgetExceeded();
    reserved = Math.max(0, MAX_SITE_IDS_PER_D1_QUERY - width);
  }
  const chunks = siteIdChunks(snapshot.siteIds, reserved).map((ids) =>
    ids.map((id) => id as SiteId),
  );
  createTeamExploreFactStatementBudget().reserve(chunks.length);
  const plan = chunks.map((ids) => {
    guard();
    return { ids, fullBudgetStatement: compile(ids, limit) };
  });

  return {
    plannedFactStatements: plan.length,
    async scan(
      consume: (ids: readonly SiteId[], row: Row) => void,
    ): Promise<void> {
      guard();
      if (!plan.length) return;
      // The credential snapshot was checked by the caller. Recheck actual
      // ownership before opening any facts; sealed state also counts the
      // full owned cohort inside each aggregate statement.
      const active = new Set(
        (await listTeamSites(env, snapshot.teamId)).map((site) => site.id),
      );
      guard();
      if (snapshot.siteIds.some((id) => !active.has(id)))
        throw new AnalyticsProviderDomainError({
          kind: "not-found",
          resource: "site",
        });
      const db = createD1DatabaseClient(env.DB);
      let remaining = limit;
      for (const { ids, fullBudgetStatement } of plan) {
        guard();
        const row = await db.first(
          remaining === limit ? fullBudgetStatement : compile(ids, remaining),
        );
        guard();
        if (!row)
          throw new AnalyticsProviderDomainError({
            kind: "internal",
            operation: "explore",
          });
        if (sealedScope && row.sealed_sites !== ids.length)
          throw new AnalyticsProviderDomainError({
            kind: "not-found",
            resource: "site",
          });
        if (
          sealedScope &&
          (!Number.isSafeInteger(row.candidate_pages) ||
            row.candidate_pages < 0)
        )
          throw new AnalyticsProviderDomainError({
            kind: "data-unavailable",
            retryable: false,
          });
        remaining -= row.candidate_pages;
        if (remaining < 0) teamExploreFactBudgetExceeded();
        consume(ids, row);
      }
    },
  };
}

export interface TeamSiteListPage {
  readonly rows: readonly TeamSiteRow[];
  readonly nextCursor: {
    readonly createdAt: number;
    readonly id: string;
  } | null;
}
export async function queryTeamSitesPageFromD1(
  env: Env,
  teamId: string,
  limit: number,
  cursor?: { readonly createdAt: number; readonly id: string } | null,
  allowedSiteIds?: readonly string[],
  diagnostics?: D1ReadDiagnostics,
): Promise<TeamSiteListPage> {
  if (allowedSiteIds && allowedSiteIds.length === 0) {
    return { rows: [], nextCursor: null };
  }
  // Large server-authorized snapshots still use one global keyset, not one
  // cursor per shard. Keep the small concrete IN path for ordinary subsets.
  const needsCompactIds =
    (allowedSiteIds?.length ?? 0) + (cursor ? 5 : 2) > D1_MAX_BOUND_PARAMETERS;
  const allowedClause = allowedSiteIds?.length
    ? needsCompactIds
      ? "AND id IN (SELECT value FROM json_each(?) WHERE type = 'text')"
      : `AND id IN (${allowedSiteIds.map(() => "?").join(",")})`
    : "";
  const allowedBindings = needsCompactIds
    ? [JSON.stringify(allowedSiteIds)]
    : (allowedSiteIds ?? []);
  const cursorClause = cursor
    ? "AND (created_at < ? OR (created_at = ? AND id > ?))"
    : "";
  const result = await createDatabaseRuntime(env.DB).all<TeamSiteRow>({
    sql: `
      SELECT
        id,
        team_id AS teamId,
        name,
        domain,
        public_enabled AS publicEnabled,
        public_slug AS publicSlug,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM sites
      WHERE team_id = ?
      ${allowedClause}
      ${cursorClause}
      ORDER BY created_at DESC, id ASC
      LIMIT ?
    `,
    bindings: [
      teamId,
      ...allowedBindings,
      ...(cursor ? [cursor.createdAt, cursor.createdAt, cursor.id] : []),
      limit + 1,
    ],
    tag: "analytics.sites.all",
  });
  recordD1RowsRead(diagnostics, result);
  const hasMore = result.results.length > limit;
  const rows = hasMore ? result.results.slice(0, limit) : result.results;
  const last = rows.at(-1);
  return {
    rows,
    nextCursor:
      hasMore && last ? { createdAt: last.createdAt, id: last.id } : null,
  };
}
export interface TeamDashboardQueryResult {
  readonly data: TeamDashboardData;
  readonly source: AnalyticsDataSource;
}
/** Typed team dashboard reader shared by private and API v1 adapters. */
export async function queryTeamDashboardForTeam(
  env: Env,
  teamId: string,
  window: QueryWindow,
  interval: Interval,
  allowedSiteIds?: string[],
  diagnostics = createD1ReadDiagnostics(),
  preloadedSites?: readonly TeamSiteRow[],
  filters?: FilterDocument,
): Promise<TeamDashboardQueryResult> {
  const allSites = preloadedSites
    ? [...preloadedSites]
    : await listTeamSites(env, teamId, diagnostics);
  // Undefined means no explicit site limit; [] means access to no sites.
  const allowed = allowedSiteIds ? new Set(allowedSiteIds) : null;
  const sites = allowed
    ? allSites.filter((site) => allowed.has(site.id))
    : allSites;
  if (sites.length === 0) {
    return { data: { sites: [], trend: [] }, source: "raw" };
  }

  const durationMs = window.endExclusiveMs - window.startMs;
  const previousEndExclusiveMs = window.startMs;
  const previousStartMs = Math.max(previousEndExclusiveMs - durationMs, 0);
  const previousWindow: QueryWindow = {
    startMs: previousStartMs,
    endExclusiveMs: previousEndExclusiveMs,
    nowMs: window.nowMs,
    timeZone: window.timeZone,
  };
  const siteIds = sites.map((site) => site.id);
  const [current, previousOverview] = await Promise.all([
    queryTeamCurrentAggregates(
      env,
      siteIds,
      window,
      interval,
      diagnostics,
      filters,
    ),
    queryTeamOverviewAggregate(
      env,
      siteIds,
      previousWindow,
      diagnostics,
      filters,
    ),
  ]);
  const { overview: currentOverview, trend } = current;
  const source: AnalyticsDataSource = [
    currentOverview.source,
    previousOverview.source,
    trend.source,
  ].includes("raw")
    ? [currentOverview.source, previousOverview.source, trend.source].includes(
        "rollup",
      ) ||
      [currentOverview.source, previousOverview.source, trend.source].includes(
        "mixed",
      )
      ? "mixed"
      : "raw"
    : [currentOverview.source, previousOverview.source, trend.source].includes(
          "mixed",
        )
      ? "mixed"
      : "rollup";

  const sitePayload = sites.map((site, _index) => {
    const overview = mapOverviewAggregate(
      currentOverview.value.get(site.id) ?? {
        views: 0,
        sessions: 0,
        visitors: 0,
        bounces: 0,
        totalDuration: 0,
        durationViews: 0,
      },
    );
    const previous = mapOverviewAggregate(
      previousOverview.value.get(site.id) ?? {
        views: 0,
        sessions: 0,
        visitors: 0,
        bounces: 0,
        totalDuration: 0,
        durationViews: 0,
      },
    );
    const currentPagesPerSession =
      overview.sessions > 0 ? overview.views / overview.sessions : 0;
    const previousPagesPerSession =
      previous.sessions > 0 ? previous.views / previous.sessions : 0;

    return {
      ...site,
      overview,
      previousOverview: previous,
      changeRates: {
        views: percentChange(overview.views, previous.views),
        visitors: percentChange(overview.visitors, previous.visitors),
        sessions: percentChange(overview.sessions, previous.sessions),
        bounceRate: percentChange(overview.bounceRate, previous.bounceRate),
        avgDurationMs: percentChange(
          overview.avgDurationMs,
          previous.avgDurationMs,
        ),
        pagesPerSession: percentChange(
          currentPagesPerSession,
          previousPagesPerSession,
        ),
      },
    };
  });

  const trendByBucket = new Map<
    number,
    {
      bucket: number;
      timestampMs: number;
      sites: Array<{ siteId: string; views: number; visitors: number }>;
    }
  >();

  for (const row of trend.value) {
    const bucket = row.bucket;
    const existing = trendByBucket.get(bucket) ?? {
      bucket,
      timestampMs: row.timestampMs,
      sites: [],
    };
    existing.sites.push({
      siteId: row.siteId,
      views: row.views,
      visitors: row.visitors,
    });
    trendByBucket.set(bucket, existing);
  }

  return {
    data: {
      sites: sitePayload,
      trend: [...trendByBucket.values()].sort(
        (left, right) => left.bucket - right.bucket,
      ),
    },
    source,
  };
}

/**
 * Aggregate a typed scalar dimension across sites in one D1 statement per
 * binding-budget chunk. DISTINCT identity counts stay site-local, matching
 * the historical per-site providers before team-wide sums are applied.
 *
 * The filter plan is compiled by the same scoped-dataset compiler used for
 * individual sites and team overview. This avoids accidentally crossing
 * sites when matching visitor/session/entity membership.
 */
export async function queryTeamDimensionFromD1(
  env: Env,
  siteIds: string[],
  window: QueryWindow,
  filters: FilterDocument,
  selectExpr: string,
  diagnostics?: D1ReadDiagnostics,
): Promise<DimensionRow[]> {
  if (siteIds.length === 0) return [];
  const metadata = scopedFilterMetadata(filters);
  if (!metadata && filters.root !== null) {
    throw new Error("team_dimension_prepared_scope_required");
  }

  const datasets = metadata
    ? scopedDatasetsForSites(siteIds, window, filters)
    : siteIdChunks(siteIds).map((chunk) => ({
        siteIds: chunk,
        dataset: null,
      }));
  const totals = new Map<string, DimensionRow>();
  for (const { siteIds: chunk, dataset } of datasets) {
    const sql = `
WITH
${dataset?.ctes ?? buildVisitSourceCteForSites(chunk.length)},
per_site_rollup AS (
  SELECT
    site_pk,
    COALESCE(${selectExpr}, '') AS value,
    count(*) AS views,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM ${dataset?.visitRelation ?? "visit_source"}
  GROUP BY site_pk, value
)
SELECT
  value,
  sum(views) AS views,
  sum(sessions) AS sessions,
  sum(visitors) AS visitors
FROM per_site_rollup
WHERE TRIM(value) != ''
GROUP BY value
`;
    const bindings = dataset
      ? dataset.bindings.map((binding) => binding.value)
      : visitSourceBindingsForSites(chunk, window);
    const rows = await queryD1All<Record<string, unknown>>(
      env,
      sql,
      bindings,
      diagnostics,
    );
    for (const row of rows) {
      const value = String(row.value ?? "");
      const previous = totals.get(value);
      const views = Number(row.views ?? 0);
      const sessions = Number(row.sessions ?? 0);
      const visitors = Number(row.visitors ?? 0);
      totals.set(value, {
        value,
        views: (previous?.views ?? 0) + views,
        sessions: (previous?.sessions ?? 0) + sessions,
        visitors: (previous?.visitors ?? 0) + visitors,
      });
    }
  }
  return [...totals.values()].sort(
    (left, right) =>
      right.views - left.views || left.value.localeCompare(right.value),
  );
}
