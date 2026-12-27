import {
  createScopedFilterPlan,
  EMPTY_FILTER_DOCUMENT,
  type FilterDocument,
} from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";

import { datasetKey, queryD1All } from "./core-sources";
import {
  buildTimeBuckets,
  type TimeBucket,
  timeBucketCase,
  timeBucketTimestamp,
} from "./core-time";
import type { Interval, QueryWindow } from "./core-types";
import { goalBatch, goalCount, type GoalCounts } from "./goal-batch";
import { GOAL_ENTITY_COUNTS_SQL } from "./goal-summary";
import {
  compileMarkedObservationSource,
  compileScopedDatasetSql,
  scopedDatasetFor,
  type ScopedDatasetSql,
} from "./scoped-dataset";

export interface GoalTimeseriesAggregateRow extends GoalCounts {
  readonly bucket: number;
}

export function baseGoalDataset(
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
    "goal-timeseries",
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

const NO_COUNTS: GoalCounts = {
  totalSessions: 0,
  convertedSessions: 0,
  totalVisitors: 0,
  convertedVisitors: 0,
};

/**
 * Build the single-statement Goal timeseries plan.  Visit and event rows are
 * first reduced to one observation stream for the base and matched datasets.
 * Collapse repeated observations before materializing the buckets. Compute
 * all four distinct counts in one pass per site, then sum across sites.
 */
export async function queryGoalTimeseriesFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  globalFilters: FilterDocument,
  goalFilter: FilterDocument,
  preparedDataset?: ScopedDatasetSql | null,
): Promise<GoalTimeseriesAggregateRow[]> {
  const dataset = baseGoalDataset(
    siteId,
    window,
    globalFilters,
    preparedDataset,
  );
  const buckets = buildTimeBuckets(window, interval);
  const counts = await goalBatch.read(
    siteId,
    window,
    preparedDataset
      ? { skip: "unshareable" }
      : {
          input: { env, dataset, filter: goalFilter, buckets },
          group: datasetKey(dataset),
        },
    () => readGoalTrend(env, dataset, goalFilter, buckets),
  );
  return buckets.map(({ index }) => ({
    bucket: index,
    ...(counts.get(index) ?? NO_COUNTS),
  }));
}

/** The counts of each bucket that has any. */
async function readGoalTrend(
  env: Env,
  dataset: ScopedDatasetSql,
  goalFilter: FilterDocument,
  buckets: TimeBucket[],
): Promise<Map<number, GoalCounts>> {
  const goal = compileMarkedObservationSource(dataset, goalFilter, true);
  const observationBucket = timeBucketCase(
    buckets,
    "observations.observed_at",
    { compactUniform: true },
  );

  const rows = await queryD1All<Record<string, unknown>>(
    env,
    `WITH
${dataset.ctes.trim()},
${goal.cte},
bucketed_observations AS MATERIALIZED (
  SELECT DISTINCT ${observationBucket.sql} AS bucket, is_goal, site_pk, session_id, visitor_id
  FROM source_observations AS observations
  WHERE site_pk IS NOT NULL
),
entity_counts AS (
  SELECT bucket, site_pk,
    ${GOAL_ENTITY_COUNTS_SQL}
  FROM bucketed_observations
  WHERE bucket IS NOT NULL
  GROUP BY bucket, site_pk
)
SELECT bucket, SUM(totalSessions) AS totalSessions,
  SUM(convertedSessions) AS convertedSessions,
  SUM(totalVisitors) AS totalVisitors,
  SUM(convertedVisitors) AS convertedVisitors
FROM entity_counts
GROUP BY bucket
HAVING SUM(totalSessions) > 0 OR SUM(totalVisitors) > 0
ORDER BY bucket ASC
`,
    [
      ...dataset.bindings.map((binding) => binding.value),
      ...goal.bindings.map((binding) => binding.value),
    ],
  );

  return new Map(
    rows.map((row) => [
      Number(row.bucket ?? -1),
      {
        totalSessions: goalCount(row.totalSessions),
        convertedSessions: goalCount(row.convertedSessions),
        totalVisitors: goalCount(row.totalVisitors),
        convertedVisitors: goalCount(row.convertedVisitors),
      },
    ]),
  );
}

/** Resolve a sparse SQL result to bucket timestamps for low-level consumers. */
export function withGoalTimeseriesTimestamps(
  rows: readonly GoalTimeseriesAggregateRow[],
  window: QueryWindow,
  interval: Interval,
) {
  const buckets = buildTimeBuckets(window, interval);
  return rows.map((row) => ({
    ...row,
    timestampMs: timeBucketTimestamp(buckets, row.bucket),
  }));
}

/** Short alias for callers that use the operation name without the D1 suffix. */
export const queryGoalTimeseries = queryGoalTimeseriesFromD1;
