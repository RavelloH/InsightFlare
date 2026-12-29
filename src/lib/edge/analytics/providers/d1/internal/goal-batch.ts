import type { FilterDocument } from "@/lib/edge/analytics/contract";
import { runWithQueryIdentity } from "@/lib/edge/analytics-engine/query-registry";
import type { Env } from "@/lib/edge/types";

import {
  createConversionBatch,
  fitsConversionBatch,
  queryD1All,
} from "./core-sources";
import { type TimeBucket, timeBucketCase } from "./core-time";
import {
  compileMarkedObservationSource,
  type ScopedDatasetSql,
} from "./scoped-dataset";

/** The sessions and visitors of a period, and how many of them converted. */
export interface GoalCounts {
  readonly totalSessions: number;
  readonly convertedSessions: number;
  readonly totalVisitors: number;
  readonly convertedVisitors: number;
}
/** The counts of one goal: of the whole period, or of each of its buckets that
 * has any, by the index of the bucket. */
export type GoalBatchResult = ReadonlyMap<number | null, GoalCounts>;

export interface GoalBatchInput {
  readonly env: Env;
  readonly dataset: ScopedDatasetSql;
  readonly filter: FilterDocument;
  /** Set for a trend. */
  readonly buckets?: readonly TimeBucket[];
}

export function goalCount(value: unknown): number {
  const count = Number(value ?? 0);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

/** D1 accepts 100 columns in a row: the bucket, the totals and two per goal. */
const MAX_GOALS = 48;

const filled = (column: string) => `TRIM(COALESCE(${column}, '')) != ''`;

function compileGoalsTogetherStatement(
  dataset: ScopedDatasetSql,
  filters: readonly FilterDocument[],
  buckets?: readonly TimeBucket[],
): { sql: string; bindings: (string | number | null)[] } | null {
  if (filters.length === 0 || filters.length > MAX_GOALS) return null;
  const bucket = buckets
    ? timeBucketCase([...buckets], "observed_at", { compactUniform: true })
    : undefined;
  const counts = [
    `COUNT(DISTINCT CASE WHEN ${filled("session_id")} THEN session_id END) AS totalSessions`,
    `COUNT(DISTINCT CASE WHEN ${filled("visitor_id")} THEN visitor_id END) AS totalVisitors`,
    ...filters.flatMap((_, slot) => [
      `COUNT(DISTINCT CASE WHEN match_${slot}=1 AND ${filled("session_id")} THEN session_id END) AS sessions_${slot}`,
      `COUNT(DISTINCT CASE WHEN match_${slot}=1 AND ${filled("visitor_id")} THEN visitor_id END) AS visitors_${slot}`,
    ]),
  ].join(",\n");
  const statement = (inlineTextLists: boolean) => {
    const source = compileMarkedObservationSource(
      dataset,
      filters[0]!,
      bucket !== undefined,
      { extraFilters: filters.slice(1), inlineTextLists },
    );
    // Private dashboard scope covers exactly one site. Reduce its rows to one
    // per session first: every count below sorts what it reads again. The base
    // counts are complete even if no conversion predicate matches.
    const sql = `WITH ${dataset.ctes.trim()}, ${source.cte},
goal_identities AS MATERIALIZED (
  SELECT ${bucket ? `${bucket.sql} AS bucket, ` : ""}session_id, visitor_id, ${filters
    .map(
      (_, slot) =>
        `MAX(${slot === 0 ? "is_goal" : "match_" + slot}) AS match_${slot}`,
    )
    .join(", ")}
  FROM source_observations WHERE site_pk IS NOT NULL
  GROUP BY ${bucket ? "bucket, " : ""}session_id, visitor_id
)
SELECT NULL AS bucket, ${counts}
FROM goal_identities${
      bucket
        ? `
UNION ALL
SELECT bucket, ${counts}
FROM goal_identities WHERE bucket IS NOT NULL
GROUP BY bucket`
        : ""
    }`;
    const bindings = [...dataset.bindings, ...source.bindings].map(
      ({ value }) => value,
    );
    return fitsConversionBatch(sql, bindings.length) ? { sql, bindings } : null;
  };
  // The first form reads less, but needs a bound parameter per listed value.
  return statement(true) ?? statement(false);
}

/** Whether `readGoalsTogether` can execute these goal filters in one D1 query. */
export function canBatchGoalsTogether(
  dataset: ScopedDatasetSql,
  goalFilters: readonly FilterDocument[],
): boolean {
  const unique: FilterDocument[] = [];
  const seen = new Set<string>();
  for (const filter of goalFilters) {
    const key = JSON.stringify(filter);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(filter);
    }
  }
  return compileGoalsTogetherStatement(dataset, unique) !== null;
}

/**
 * Several goals in one scan of the data, which all inputs share. A trend also
 * gives the total of its period, so both cards of a goal need only one read.
 */
export async function readGoalsTogether(
  inputs: readonly GoalBatchInput[],
): Promise<GoalBatchResult[] | "budgetFallback" | "sourceFallback"> {
  const { env, dataset } = inputs[0]!;
  // The trends of a period normally have the same buckets.
  const buckets = inputs.find((item) => item.buckets)?.buckets;
  const sameBuckets = JSON.stringify(buckets);
  if (
    inputs.some(
      (item) =>
        item.env.DB !== env.DB ||
        (item.buckets && JSON.stringify(item.buckets) !== sameBuckets),
    )
  )
    return "sourceFallback";
  // A goal often has a card for its total and a card for its trend.
  const filters: FilterDocument[] = [];
  const slots = new Map<string, number>();
  const slotOf = inputs.map(({ filter }) => {
    const key = JSON.stringify(filter);
    const slot = slots.get(key) ?? filters.push(filter) - 1;
    slots.set(key, slot);
    return slot;
  });
  const shared = compileGoalsTogetherStatement(dataset, filters, buckets);
  if (!shared) return "budgetFallback";
  const rows = await runWithQueryIdentity(
    { id: "analytics.goal-summary", variant: "batch" },
    () => queryD1All<Record<string, unknown>>(env, shared.sql, shared.bindings),
  );
  const results = filters.map(
    (_, slot): GoalBatchResult =>
      new Map(
        rows.map((row) => [
          row.bucket == null ? null : Number(row.bucket),
          {
            totalSessions: goalCount(row.totalSessions),
            convertedSessions: goalCount(row["sessions_" + slot]),
            totalVisitors: goalCount(row.totalVisitors),
            convertedVisitors: goalCount(row["visitors_" + slot]),
          },
        ]),
      ),
  );
  return slotOf.map((slot) => results[slot]!);
}

export const goalBatch = createConversionBatch<GoalBatchInput, GoalBatchResult>(
  readGoalsTogether,
);
export const runWithGoalBatch = goalBatch.run;
