import {
  createScopedFilterPlan,
  EMPTY_FILTER_DOCUMENT,
  type FilterDocument,
} from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";

import { datasetKey, queryD1All } from "./core-sources";
import type { QueryWindow } from "./core-types";
import {
  canBatchGoalsTogether,
  goalBatch,
  type GoalBatchResult,
  goalCount,
  type GoalCounts,
  readGoalsTogether,
} from "./goal-batch";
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
export type GoalSummaryAggregateRow = GoalCounts;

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

const summaryOf = (result: GoalBatchResult) => result.get(null)!;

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
  return summaryOf(
    await goalBatch.read(
      siteId,
      window,
      preparedDataset
        ? { skip: "unshareable" }
        : {
            input: { env, dataset, filter: goalFilter },
            group: datasetKey(dataset),
          },
      async () =>
        new Map([[null, await readGoalSummary(env, dataset, goalFilter)]]),
    ),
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
    const results = await readGoalsTogether(
      filters.map((filter) => ({ env, dataset, filter })),
    );
    if (typeof results !== "string") return results.map(summaryOf);
    const half = Math.ceil(filters.length / 2);
    return [
      ...(await read(filters.slice(0, half))),
      ...(await read(filters.slice(half))),
    ];
  };
  return read(goalFilters);
}

/**
 * Pure estimate of how many D1 queries `queryGoalSummariesFromD1` will execute
 * for `goalFilters`, mirroring its recursive batch splitting without hitting D1.
 */
export function estimateGoalSummaryQueries(
  siteId: string,
  window: QueryWindow,
  globalFilters: FilterDocument,
  goalFilters: readonly FilterDocument[],
): number {
  if (goalFilters.length === 0) return 0;
  if (goalFilters.length === 1) return 1;
  const dataset = baseGoalDataset(siteId, window, globalFilters);
  const count = (filters: readonly FilterDocument[]): number => {
    if (filters.length === 0) return 0;
    if (filters.length === 1) return 1;
    if (canBatchGoalsTogether(dataset, filters)) return 1;
    const half = Math.ceil(filters.length / 2);
    return count(filters.slice(0, half)) + count(filters.slice(half));
  };
  return count(goalFilters);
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
    totalSessions: goalCount(row.totalSessions),
    convertedSessions: goalCount(row.convertedSessions),
    totalVisitors: goalCount(row.totalVisitors),
    convertedVisitors: goalCount(row.convertedVisitors),
  };
}

/** Short alias for callers that use the operation name without the D1 suffix. */
export const queryGoalSummary = queryGoalSummaryFromD1;
