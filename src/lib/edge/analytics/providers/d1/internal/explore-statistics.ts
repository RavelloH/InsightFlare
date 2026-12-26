import {
  decodeExploreStatisticSample,
  evaluateExploreStatistic,
  exploreDistributionCellCount,
  ExploreStatisticInputError,
  type ExploreStatisticObservations,
  resolveExploreStatisticEdges,
} from "@/lib/analytics/explore-statistic-values";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import type { EventExploreRow } from "@/lib/edge/analytics/contract/operations/events";
import {
  EXPLORE_MAX_DISTRIBUTION_CELLS,
  type ExploreStatistic,
  type ExploreStatisticValue,
} from "@/lib/edge/analytics/contract/operations/explore-statistics";
import type { Env } from "@/lib/edge/types";

import { queryD1All } from "./core";

const MAX_PROJECTED_BYTES = 1_500_000;
const MAX_FACTS = 20_000;
// Only bounded aggregate plans may scan this many visits. Frequency
// projections still have to fit the original fact, byte and cell limits.
export const MAX_GROUPED_VISITS = 150_000;

export function supportsFrequencyProjection(
  statistics: readonly ExploreStatistic<unknown>[],
) {
  return (
    statistics.length > 0 &&
    statistics.length <= 3 &&
    statistics.every(
      ({ operation }) =>
        operation === "median" ||
        operation === "percentile" ||
        operation === "histogram" ||
        operation === "density" ||
        operation === "cdf",
    )
  );
}
function invalid(code: string): never {
  throw new AnalyticsProviderDomainError({
    kind: "invalid-input",
    issues: [{ path: "statistics", code }],
  });
}
function tooExpensive(): never {
  throw new AnalyticsProviderDomainError({
    kind: "query-cost-exceeded",
    cost: 10_000,
  });
}

/** Internal trusted SQL: tagged JSON scalar projected by the Event provider. */
export function eventStatisticSql(field: string) {
  const value = "json_extract(" + field + ",'$.v')";
  return `CASE WHEN ${field} IS NULL THEN json_array('missing')
    WHEN json_extract(${field},'$.t')=0 THEN json_array('null')
    WHEN json_extract(${field},'$.t')=2 THEN ${numericStatisticSql(value)}
    ELSE json_array('invalid') END`;
}
export function numericStatisticSql(field: string) {
  return `CASE typeof(${field})
    WHEN 'null' THEN json_array('null')
    WHEN 'integer' THEN json_array('integer',CAST(${field} AS TEXT))
    WHEN 'real' THEN json_array('real',printf('%!.17g',${field}))
    ELSE json_array('invalid') END`;
}

interface SqlProjection {
  readonly ctes: string;
  readonly aggregateSql: string;
  readonly aggregateColumns: readonly string[];
  readonly from: string;
  readonly groupBy: readonly string[];
  readonly dimensions: readonly string[];
  readonly chronological: string;
  readonly frequencies?: boolean;
  readonly values: readonly (readonly [string, string?])[];
  readonly onGroup: (dimensions: readonly unknown[]) => string;
}

/**
 * Aggregate and bounded, numeric-only statistic projection share a single
 * SQLite snapshot. The Worker computes non-built-in statistical reducers;
 * fact rows are not part of the public result, even if limits are exceeded.
 */
export async function readExploreStatistics<F>(
  env: Env,
  planned: SqlProjection,
  bindings: readonly (string | number | null)[],
  statistics: readonly ExploreStatistic<F>[],
  guard: () => void,
) {
  const projection = planned.values.flatMap(([x, y], i) => [
    `${x} AS x${i}`,
    ...(y ? [`${y} AS y${i}`] : []),
  ]);
  const packed = planned.values.map(
    ([, y], i) => `json_array(json(x${i})${y ? `,json(y${i})` : ""})`,
  );
  const group = planned.groupBy.length ? planned.groupBy.join(",") : "";
  const cellsPerGroup = statistics.reduce(
    (limit, stat) => Math.max(limit, exploreDistributionCellCount(stat)),
    1,
  );
  // Order-independent, single-field reducers share the same tagged sample.
  // Collapse duplicates before ranking and keep integer/real/null distinct.
  const frequencies = planned.frequencies;
  const rankedSource = frequencies
    ? `(SELECT ${[...planned.dimensions, projection[0]].join(",")},count(*) AS occurrences
        FROM ${planned.from} GROUP BY ${[...planned.dimensions, "x0"].join(",")})`
    : planned.from;
  // Pack each group in bounded blocks. Keep integers as decimal strings
  // (including values outside JS safe integers) and retain tagged REAL/null.
  // The byte and cell guards run on the exact serialized projection.
  const payload = frequencies
    ? `SELECT group_id,json_array(group_id,min(fact_order),
        json(CASE WHEN min(fact_order)=1 THEN json_array(${planned.dimensions.join(",")}) END),
        json_group_array(json_array(CASE WHEN json_extract(x0,'$[0]')='integer'
          THEN json_extract(x0,'$[1]') ELSE x0 END,occurrences))) AS payload
       FROM stats_ranked GROUP BY group_id,(fact_order-1)/128`
    : `SELECT group_id, json_array(group_id,fact_order,
      json(CASE WHEN fact_order=1 THEN json_array(${planned.dimensions.join(",")}) END),
      json_array(${packed.join(",")})) AS payload
    FROM stats_ranked`;
  const sql = `${planned.ctes},
  stats_ranked AS (
    SELECT ${group ? `dense_rank() OVER (ORDER BY ${group})` : 1} AS group_id,
      row_number() OVER (${group ? `PARTITION BY ${group} ` : ""}ORDER BY ${frequencies ? "x0" : planned.chronological}) AS fact_order,
      ${frequencies ? "*" : [...planned.dimensions, ...projection].join(",")}
    FROM ${rankedSource}
  ),
  stats_payload AS MATERIALIZED (
    ${payload}
  ),
  stats_aggregate AS MATERIALIZED (${planned.aggregateSql}),
  stats_aggregate_payload AS MATERIALIZED (
    SELECT json_array(${planned.aggregateColumns.join(",")}) AS payload FROM stats_aggregate
  ),
  stats_guard AS MATERIALIZED (
    SELECT
      ((SELECT count(*) FROM stats_payload) <= ${MAX_FACTS}
       AND (SELECT coalesce(max(group_id),0) FROM stats_payload) * ${cellsPerGroup} <= ${EXPLORE_MAX_DISTRIBUTION_CELLS}
       AND (SELECT coalesce(sum(length(CAST(payload AS BLOB))+64),0) FROM stats_payload)
         + (SELECT coalesce(sum(length(CAST(payload AS BLOB))+64),0) FROM stats_aggregate_payload) <= ${MAX_PROJECTED_BYTES}) AS allowed
  )
  SELECT 'aggregate' AS kind,payload FROM stats_aggregate_payload, stats_guard WHERE allowed
  UNION ALL SELECT 'fact',payload FROM stats_payload, stats_guard WHERE allowed
  UNION ALL SELECT 'budget',NULL FROM stats_guard WHERE NOT allowed`;
  const raw = await queryD1All<{ kind: string; payload: string | null }>(
    env,
    sql,
    [...bindings],
  );
  guard();
  if (
    raw.some(({ kind }) => kind === "budget") ||
    raw.length > MAX_FACTS + EXPLORE_MAX_DISTRIBUTION_CELLS + 1
  )
    tooExpensive();
  const aggregates: Record<string, unknown>[] = [];
  const groups = new Map<
    number,
    {
      dimensions?: readonly unknown[];
      entries: { ordinal: number; values: unknown[]; count: number }[];
    }
  >();
  let sampleCount = 0;
  for (const [index, { kind, payload }] of raw.entries()) {
    if (index % 256 === 0) guard();
    if (payload === null) invalid("invalid_statistic_projection");
    const value: unknown = JSON.parse(payload);
    if (!Array.isArray(value)) invalid("invalid_statistic_projection");
    if (kind === "aggregate") {
      aggregates.push(
        Object.fromEntries(
          planned.aggregateColumns.map((key, i) => [key, value[i]]),
        ),
      );
      continue;
    }
    const [id, ordinal, dimensions, sample] = value;
    if (
      kind !== "fact" ||
      !Number.isSafeInteger(id) ||
      !Number.isSafeInteger(ordinal) ||
      !Array.isArray(sample)
    )
      invalid("invalid_statistic_projection");
    let group = groups.get(id);
    if (!group) groups.set(id, (group = { entries: [] }));
    if (ordinal === 1 && Array.isArray(dimensions))
      group.dimensions = dimensions;
    if (!frequencies) {
      if (sample.length !== statistics.length)
        invalid("invalid_statistic_projection");
      group.entries.push({ ordinal, values: sample, count: 1 });
      continue;
    }
    for (const pair of sample) {
      if (!Array.isArray(pair) || typeof pair[0] !== "string")
        invalid("invalid_statistic_projection");
      const [encoded, count] = pair;
      if (
        !Number.isSafeInteger(count) ||
        count < 1 ||
        (sampleCount += count) > MAX_GROUPED_VISITS
      )
        tooExpensive();
      const tagged = encoded.startsWith("[")
        ? JSON.parse(encoded)
        : ["integer", encoded];
      group.entries.push({ ordinal, values: [[tagged]], count });
    }
  }
  const byKey = new Map<string, Record<string, ExploreStatisticValue>>();
  let resolved: readonly ExploreStatistic<F>[] = statistics;
  const summarize = (entries: { values: unknown[]; count: number }[]) =>
    Object.fromEntries(
      resolved.map((stat, i) => {
        const observations: ExploreStatisticObservations = {
          first: [],
          second: [],
        };
        for (const entry of entries) {
          const values = entry.values[frequencies ? 0 : i];
          if (!Array.isArray(values)) invalid("invalid_statistic_projection");
          const first = decodeExploreStatisticSample(values[0]);
          for (let n = 0; n < entry.count; n++) observations.first.push(first);
          if (values.length === 2)
            observations.second.push(decodeExploreStatisticSample(values[1]));
        }
        return [stat.id, evaluateExploreStatistic(stat, observations)];
      }),
    );
  try {
    resolved = resolveExploreStatisticEdges(statistics, function* (_, i) {
      for (const group of groups.values())
        for (const entry of group.entries) {
          const values = entry.values[frequencies ? 0 : i];
          if (!Array.isArray(values)) invalid("invalid_statistic_projection");
          yield decodeExploreStatisticSample(values[0]);
        }
    });
    for (const group of groups.values()) {
      guard();
      if (!group.dimensions) invalid("invalid_statistic_group");
      group.entries.sort((a, b) => a.ordinal - b.ordinal);
      byKey.set(planned.onGroup(group.dimensions), summarize(group.entries));
    }
    if (!planned.dimensions.length && !groups.size)
      byKey.set("[]", summarize([]));
  } catch (error) {
    if (error instanceof ExploreStatisticInputError) invalid(error.issue);
    throw error;
  }
  guard();
  return { aggregates, byKey };
}

export function attachExploreStatistics(
  row: EventExploreRow,
  byKey:
    | ReadonlyMap<string, Readonly<Record<string, ExploreStatisticValue>>>
    | undefined,
): EventExploreRow {
  if (!byKey) return row;
  const statistics = byKey.get(row.key);
  if (!statistics) invalid("invalid_statistic_group");
  const scalar = Object.fromEntries(
    Object.entries(statistics).flatMap(([id, stat]) =>
      "value" in stat ? [[id, stat.value] as const] : [],
    ),
  );
  return { ...row, measures: { ...row.measures, ...scalar }, statistics };
}
