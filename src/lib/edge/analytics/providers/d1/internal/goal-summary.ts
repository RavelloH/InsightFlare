import {
  createScopedFilterPlan,
  EMPTY_FILTER_DOCUMENT,
  type FilterDocument,
} from "@/lib/edge/analytics/contract";
import { runWithQueryIdentity } from "@/lib/edge/analytics-engine/query-registry";
import type { Env } from "@/lib/edge/types";

import {
  createConversionBatch,
  fitsConversionBatch,
  queryD1All,
} from "./core-sources";
import type { QueryWindow } from "./core-types";
import {
  compileMarkedObservationSource,
  compileScopedDatasetSql,
  scopedDatasetFor,
  type ScopedDatasetSql,
} from "./scoped-dataset";

// Group by site before adding counts across sites, even for a single bucket.
export const GOAL_ENTITY_COUNTS_SQL = `COUNT(DISTINCT CASE WHEN TRIM(COALESCE(session_id, '')) != '' THEN session_id END) AS totalSessions,
    COUNT(DISTINCT CASE WHEN is_goal = 1 AND site_pk IS NOT NULL AND TRIM(COALESCE(session_id, '')) != '' THEN session_id END) AS convertedSessions,
    COUNT(DISTINCT CASE WHEN TRIM(COALESCE(visitor_id, '')) != '' THEN visitor_id END) AS totalVisitors,
    COUNT(DISTINCT CASE WHEN is_goal = 1 AND site_pk IS NOT NULL AND TRIM(COALESCE(visitor_id, '')) != '' THEN visitor_id END) AS convertedVisitors`;

/** The one-row aggregate returned by the summary statement. */
export interface GoalSummaryAggregateRow {
  readonly totalSessions: number;
  readonly convertedSessions: number;
  readonly totalVisitors: number;
  readonly convertedVisitors: number;
}

/**
 * The base dataset is normally prepared by the typed-query application
 * service and attached to the query's filter metadata.  Keep the empty-filter
 * compatibility path identical to Funnel: only an unprepared empty document
 * may compile a new base dataset here.
 */
function baseGoalDataset(
  siteId: string,
  window: QueryWindow,
  globalFilters: FilterDocument,
  preparedDataset?: ScopedDatasetSql | null,
): ScopedDatasetSql {
  if (preparedDataset) return preparedDataset;

  const dataset = scopedDatasetFor(siteId, window, globalFilters);
  if (dataset) return dataset;
  if (globalFilters.root !== null) {
    throw new Error("scoped_dataset_required");
  }

  const plan = createScopedFilterPlan(
    "goal-summary",
    EMPTY_FILTER_DOCUMENT,
    "event",
  );
  if (!plan) throw new Error("goal_scope_unavailable");
  return compileScopedDatasetSql({
    filters: EMPTY_FILTER_DOCUMENT,
    plan,
    siteIds: [siteId],
    window,
  });
}

function countValue(value: unknown): number {
  const count = Number(value ?? 0);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

interface GoalBatchInput {
  readonly env: Env;
  readonly dataset: ScopedDatasetSql;
  readonly filter: FilterDocument;
}

async function readGoalSummariesTogether(
  inputs: readonly GoalBatchInput[],
): Promise<GoalSummaryAggregateRow[] | "budgetFallback" | "sourceFallback"> {
  const { env, dataset, filter } = inputs[0]!;
  if (
    inputs.some(
      (item) =>
        item.env.DB !== env.DB ||
        item.dataset.ctes !== dataset.ctes ||
        JSON.stringify(item.dataset.bindings) !==
          JSON.stringify(dataset.bindings),
    )
  )
    return "sourceFallback";
  const conversions = inputs.map(
    (_, index) =>
      `COUNT(DISTINCT CASE WHEN match_${index}=1 AND TRIM(COALESCE(session_id, '')) != '' THEN session_id END) AS sessions_${index},
    COUNT(DISTINCT CASE WHEN match_${index}=1 AND TRIM(COALESCE(visitor_id, '')) != '' THEN visitor_id END) AS visitors_${index}`,
  );
  const statement = (inlineTextLists: boolean) => {
    const source = compileMarkedObservationSource(dataset, filter, false, {
      extraFilters: inputs.slice(1).map((item) => item.filter),
      inlineTextLists,
    });
    // Private dashboard scope covers exactly one site. Reduce its rows to one
    // per session first: every count below sorts what it reads again. The base
    // counts are complete even if no conversion predicate matches.
    const sql = `WITH ${dataset.ctes.trim()}, ${source.cte},
goal_identities AS MATERIALIZED (
  SELECT session_id, visitor_id, ${inputs
    .map(
      (_, index) =>
        `MAX(${index === 0 ? "is_goal" : "match_" + index}) AS match_${index}`,
    )
    .join(", ")}
  FROM source_observations WHERE site_pk IS NOT NULL
  GROUP BY session_id, visitor_id
)
SELECT COUNT(DISTINCT CASE WHEN TRIM(COALESCE(session_id, '')) != '' THEN session_id END) AS totalSessions,
COUNT(DISTINCT CASE WHEN TRIM(COALESCE(visitor_id, '')) != '' THEN visitor_id END) AS totalVisitors,
${conversions.join(",\n")}
FROM goal_identities`;
    const bindings = [...dataset.bindings, ...source.bindings].map(
      (b) => b.value,
    );
    return fitsConversionBatch(sql, bindings.length) ? { sql, bindings } : null;
  };
  // The first form reads less, but needs a bound parameter per listed value.
  const shared = statement(true) ?? statement(false);
  if (!shared) return "budgetFallback";
  const [row] = await runWithQueryIdentity(
    { id: "analytics.goal-summary", variant: "batch" },
    () => queryD1All<Record<string, unknown>>(env, shared.sql, shared.bindings),
  );
  return inputs.map((_, index) => ({
    totalSessions: countValue(row?.totalSessions),
    totalVisitors: countValue(row?.totalVisitors),
    convertedSessions: countValue(row?.["sessions_" + index]),
    convertedVisitors: countValue(row?.["visitors_" + index]),
  }));
}
const goalBatch = createConversionBatch<
  GoalBatchInput,
  GoalSummaryAggregateRow
>(readGoalSummariesTogether);
export const runWithGoalBatch = goalBatch.run;

/**
 * Execute Goal summary as one D1 statement.  The goal filter is already
 * parsed by the Goal codec before it reaches this engine.  Both global and
 * goal scopes stay in SQL; only the four scalar counts cross the worker
 * boundary.
 */
export async function queryGoalSummaryFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  globalFilters: FilterDocument,
  goalFilter: FilterDocument,
  preparedDataset?: ScopedDatasetSql | null,
): Promise<GoalSummaryAggregateRow> {
  const dataset = baseGoalDataset(
    siteId,
    window,
    globalFilters,
    preparedDataset,
  );
  return goalBatch.read(
    siteId,
    window,
    globalFilters.root
      ? { skip: "filtered" }
      : preparedDataset
        ? { skip: "unshareable" }
        : { input: { env, dataset, filter: goalFilter } },
    () => readGoalSummary(env, dataset, goalFilter),
  );
}

/**
 * The summaries of several goals of one site, in the order of `goalFilters`.
 * Reads the data once for as many goals as fit into one statement.
 */
export async function queryGoalSummariesFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  globalFilters: FilterDocument,
  goalFilters: readonly FilterDocument[],
): Promise<GoalSummaryAggregateRow[]> {
  const dataset = baseGoalDataset(siteId, window, globalFilters);
  const read = async (
    filters: readonly FilterDocument[],
  ): Promise<GoalSummaryAggregateRow[]> => {
    if (filters.length === 0) return [];
    if (filters.length === 1)
      return [await readGoalSummary(env, dataset, filters[0]!)];
    const rows = await readGoalSummariesTogether(
      filters.map((filter) => ({ env, dataset, filter })),
    );
    if (typeof rows !== "string") return rows;
    const half = Math.ceil(filters.length / 2);
    return [
      ...(await read(filters.slice(0, half))),
      ...(await read(filters.slice(half))),
    ];
  };
  return read(goalFilters);
}

async function readGoalSummary(
  env: Env,
  dataset: ScopedDatasetSql,
  goalFilter: FilterDocument,
): Promise<GoalSummaryAggregateRow> {
  const goal = compileMarkedObservationSource(dataset, goalFilter, false);
  const rows = await queryD1All<Record<string, unknown>>(
    env,
    `WITH
${dataset.ctes.trim()},
${goal.cte},
site_counts AS (
  SELECT site_pk,
    ${GOAL_ENTITY_COUNTS_SQL}
  FROM source_observations
  GROUP BY site_pk
)
SELECT
  COALESCE(SUM(totalSessions), 0) AS totalSessions,
  COALESCE(SUM(convertedSessions), 0) AS convertedSessions,
  COALESCE(SUM(totalVisitors), 0) AS totalVisitors,
  COALESCE(SUM(convertedVisitors), 0) AS convertedVisitors
FROM site_counts
`,
    [
      ...dataset.bindings.map((binding) => binding.value),
      ...goal.bindings.map((binding) => binding.value),
    ],
  );
  const row = rows[0] ?? {};
  return {
    totalSessions: countValue(row.totalSessions),
    convertedSessions: countValue(row.convertedSessions),
    totalVisitors: countValue(row.totalVisitors),
    convertedVisitors: countValue(row.convertedVisitors),
  };
}

/** Short alias for callers that use the operation name without the D1 suffix. */
export const queryGoalSummary = queryGoalSummaryFromD1;
