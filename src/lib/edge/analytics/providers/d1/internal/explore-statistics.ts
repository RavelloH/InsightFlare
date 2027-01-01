import {
  decodeExploreStatisticSample,
  evaluateExploreStatistic,
  exploreDistributionCellCount,
  ExploreStatisticInputError,
  type ExploreStatisticObservations,
  type ExploreStatisticSample,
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
import { refuseExplore } from "./explore-budget";

const MAX_PROJECTED_BYTES = 1_500_000;
/** Samples travel to the Worker, which has little time to go through them. */
export const MAX_SAMPLES = 20_000;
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

/** Internal trusted SQL: tagged JSON scalar projected by the Event provider. */
export function eventStatisticSql(field: string) {
  const value = "json_extract(" + field + ",'$.v')";
  return `CASE WHEN ${field} IS NULL THEN json_array('missing')
    WHEN json_extract(${field},'$.t')=0 THEN json_array('null')
    WHEN json_extract(${field},'$.t')=2 THEN ${numericStatisticSql(value)}
    ELSE json_array('invalid') END`;
}
/** The same values, each of them once with how often it occurs. A missing one is
 * kept apart from null, and one of another type is refused as it is there. */
export function eventFrequencies(field: string): FrequencyProjection {
  return {
    value: `CASE WHEN ${field} IS NULL THEN x''
      WHEN json_extract(${field},'$.t')=0 THEN NULL
      WHEN json_extract(${field},'$.t')=2 THEN json_extract(${field},'$.v')
      ELSE '' END`,
    tagged: `CASE typeof(value) WHEN 'blob' THEN json_array('missing')
      ELSE ${numericStatisticSql("value")} END`,
  };
}
export function numericStatisticSql(field: string) {
  return `CASE typeof(${field})
    WHEN 'null' THEN json_array('null')
    WHEN 'integer' THEN json_array('integer',CAST(${field} AS TEXT))
    WHEN 'real' THEN json_array('real',printf('%!.17g',${field}))
    ELSE json_array('invalid') END`;
}

/** Order-independent reducers of one field need only how often each value
 * occurs. */
interface FrequencyProjection {
  /** The numeric column that every statistic reads. */
  readonly value: string;
  /** More columns of `stats_groups`, added up from each distinct `value` and
   * its `occurrences`, so that an aggregate need not read the facts again. */
  readonly totals?: readonly string[];
  /** Keeps the groups that the result shows. */
  readonly groups?: string;
  /** How `value` is written where it is no integer that JavaScript holds. */
  readonly tagged?: string;
}
interface SqlProjection {
  readonly ctes: string;
  readonly aggregateSql: string;
  readonly aggregateColumns: readonly string[];
  readonly from: string;
  readonly groupBy: readonly string[];
  readonly dimensions: readonly string[];
  readonly chronological: string;
  readonly frequencies?: FrequencyProjection;
  readonly values: readonly (readonly [string, string?])[];
  readonly onGroup: (dimensions: readonly unknown[]) => string;
}

/** The facts of each group, numbered in order and one per row. */
function factProjectionSql(planned: SqlProjection) {
  const group = planned.groupBy.join(",");
  const projection = planned.values.flatMap(([x, y], i) => [
    `${x} AS x${i}`,
    ...(y ? [`${y} AS y${i}`] : []),
  ]);
  const packed = planned.values.map(
    ([, y], i) => `json_array(json(x${i})${y ? `,json(y${i})` : ""})`,
  );
  return {
    ctes: `
  stats_ranked AS (
    SELECT ${group ? `dense_rank() OVER (ORDER BY ${group})` : 1} AS group_id,
      row_number() OVER (${group ? `PARTITION BY ${group} ` : ""}ORDER BY ${planned.chronological}) AS fact_order,
      ${[...planned.dimensions, ...projection].join(",")}
    FROM ${planned.from}
  ),
  stats_payload AS MATERIALIZED (
    SELECT group_id, json_array(group_id,fact_order,
      json(CASE WHEN fact_order=1 THEN json_array(${planned.dimensions.join(",")}) END),
      json_array(${packed.join(",")})) AS payload
    FROM stats_ranked
  ),`,
    rows: "SELECT 'fact',payload FROM stats_payload, stats_guard WHERE allowed",
    facts: "(SELECT count(*) FROM stats_payload)",
    groups: "(SELECT coalesce(max(group_id),0) FROM stats_payload)",
    bytes:
      "(SELECT coalesce(sum(length(CAST(payload AS BLOB))+64),0) FROM stats_payload)",
  };
}

/** Each group in one row: `[dimensions,[value or [value,occurrences],...]]`.
 * Integers that JavaScript cannot hold, REAL and null stay tagged text. */
function frequencyProjectionSql(
  { dimensions, from, groupBy }: SqlProjection,
  {
    value,
    totals = [],
    groups,
    tagged: written = numericStatisticSql("value"),
  }: FrequencyProjection,
) {
  const key = dimensions.join(",");
  const tagged = `json_array(''||${written},occurrences)`;
  const shown = `distinct_values>0${groups ? ` AND ${groups}` : ""}`;
  const safe = Number.MAX_SAFE_INTEGER;
  return {
    ctes: `
  stats_groups AS MATERIALIZED (
    SELECT ${[
      ...dimensions,
      "count(*) AS distinct_values",
      `sum(CASE typeof(value) WHEN 'integer'
        THEN length(value)+length(occurrences)+5 ELSE length(${tagged}) END) AS sample_bytes`,
      `'['||group_concat(CASE WHEN typeof(value)='integer' AND value BETWEEN -${safe} AND ${safe}
        THEN CASE occurrences WHEN 1 THEN value ELSE '['||value||','||occurrences||']' END
        ELSE ${tagged} END)||']' AS samples`,
      ...totals,
    ].join(",\n      ")}
    FROM (SELECT ${[...dimensions, `${value} AS value`].join(",")},count(*) AS occurrences
      FROM ${from} GROUP BY ${[...groupBy, `typeof(${value})`, value].join(",")})
    ${key ? `GROUP BY ${groupBy.join(",")}` : ""}
  ),
  stats_blocks AS MATERIALIZED (
    SELECT distinct_values,sample_bytes,(distinct_values+127)/128 AS blocks,
      length(CAST(json_array(${key}) AS BLOB)) AS key_bytes,
      length(row_number() OVER (${key ? `ORDER BY ${key}` : ""})) AS id_bytes
    FROM stats_groups WHERE ${shown}
  ),`,
    rows: `SELECT 'group','['||json_array(${key})||','||samples||']'
    FROM stats_groups, stats_guard WHERE allowed AND ${shown}`,
    // The budget is that of `[group,first,dimensions or null,[["value",n],...]]`
    // for every 128 values, where `first` is 1, 129, 257 and so on.
    facts: "(SELECT coalesce(sum(blocks),0) FROM stats_blocks)",
    groups: "(SELECT count(*) FROM stats_blocks)",
    bytes: `(SELECT coalesce(sum(sample_bytes+distinct_values+key_bytes-4
        +blocks*(id_bytes+75)+2*(blocks-1)
        +max(blocks-8,0)+max(blocks-79,0)+max(blocks-782,0)),0) FROM stats_blocks)`,
  };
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
  const cellsPerGroup = statistics.reduce(
    (limit, stat) => Math.max(limit, exploreDistributionCellCount(stat)),
    1,
  );
  const { frequencies } = planned;
  const projection = frequencies
    ? frequencyProjectionSql(planned, frequencies)
    : factProjectionSql(planned);
  // The byte and cell guards run on the exact serialized projection.
  const sql = `${planned.ctes},${projection.ctes}
  stats_aggregate AS MATERIALIZED (${planned.aggregateSql}),
  stats_aggregate_payload AS MATERIALIZED (
    SELECT json_array(${planned.aggregateColumns.join(",")}) AS payload FROM stats_aggregate
  ),
  stats_size AS MATERIALIZED (
    SELECT ${projection.facts} AS samples,
      ${projection.groups} * ${cellsPerGroup} AS cells,
      ${projection.bytes}
        + (SELECT coalesce(sum(length(CAST(payload AS BLOB))+64),0) FROM stats_aggregate_payload) AS bytes
  ),
  stats_guard AS MATERIALIZED (
    SELECT samples <= ${MAX_SAMPLES}
      AND cells <= ${EXPLORE_MAX_DISTRIBUTION_CELLS}
      AND bytes <= ${MAX_PROJECTED_BYTES} AS allowed
    FROM stats_size
  )
  SELECT 'aggregate' AS kind,payload FROM stats_aggregate_payload, stats_guard WHERE allowed
  UNION ALL ${projection.rows}
  UNION ALL SELECT 'budget',json_array(samples,cells,bytes)
    FROM stats_size, stats_guard WHERE NOT allowed`;
  const raw = await queryD1All<{ kind: string; payload: string | null }>(
    env,
    sql,
    [...bindings],
  );
  guard();
  const refused = raw.find(({ kind }) => kind === "budget");
  if (refused) {
    const sizes = refused.payload && (JSON.parse(refused.payload) as number[]);
    if (!sizes) refuseExplore();
    const limits = [
      ["samples", MAX_SAMPLES],
      ["cells", EXPLORE_MAX_DISTRIBUTION_CELLS],
      ["sampleBytes", MAX_PROJECTED_BYTES],
    ] as const;
    const index = limits.findIndex(([, limit], i) => sizes[i]! > limit);
    refuseExplore(
      limits[index] && {
        resource: limits[index][0],
        limit: limits[index][1],
        actual: sizes[index]!,
      },
    );
  }
  if (raw.length > MAX_SAMPLES + EXPLORE_MAX_DISTRIBUTION_CELLS + 1)
    refuseExplore();
  const aggregates: Record<string, unknown>[] = [];
  const facts = new Map<
    number,
    {
      dimensions?: readonly unknown[];
      entries: { ordinal: number; values: unknown[] }[];
    }
  >();
  /** Each group, and the samples of each of its statistics. */
  const groups: {
    readonly dimensions: readonly unknown[];
    readonly samples: (index: number) => ExploreStatisticObservations;
  }[] = [];
  let sampleCount = 0;
  const readGroup = (dimensions: unknown, samples: unknown) => {
    if (!Array.isArray(dimensions) || !Array.isArray(samples))
      invalid("invalid_statistic_projection");
    const first: ExploreStatisticSample[] = [];
    for (const item of samples) {
      const [value, count] = Array.isArray(item) ? item : [item, 1];
      if (
        !Number.isSafeInteger(count) ||
        count < 1 ||
        (sampleCount += count) > MAX_GROUPED_VISITS
      )
        refuseExplore();
      const sample = Number.isSafeInteger(value)
        ? ({ kind: "value", value: BigInt(value) } as const)
        : decodeExploreStatisticSample(
            typeof value === "string" ? JSON.parse(value) : value,
          );
      for (let n = 0; n < count; n++) first.push(sample);
    }
    // Every statistic reads the same field.
    groups.push({ dimensions, samples: () => ({ first, second: [] }) });
  };
  const readFact = (value: readonly unknown[]) => {
    const [id, ordinal, dimensions, sample] = value;
    if (
      !Number.isSafeInteger(id) ||
      !Number.isSafeInteger(ordinal) ||
      !Array.isArray(sample) ||
      sample.length !== statistics.length
    )
      invalid("invalid_statistic_projection");
    let group = facts.get(id as number);
    if (!group) facts.set(id as number, (group = { entries: [] }));
    if (ordinal === 1 && Array.isArray(dimensions))
      group.dimensions = dimensions;
    group.entries.push({ ordinal: ordinal as number, values: sample });
  };
  const byKey = new Map<string, Record<string, ExploreStatisticValue>>();
  try {
    for (const [index, { kind, payload }] of raw.entries()) {
      if (index % 256 === 0) guard();
      if (payload === null) invalid("invalid_statistic_projection");
      const value: unknown = JSON.parse(payload);
      if (!Array.isArray(value)) invalid("invalid_statistic_projection");
      if (kind === "aggregate")
        aggregates.push(
          Object.fromEntries(
            planned.aggregateColumns.map((key, i) => [key, value[i]]),
          ),
        );
      else if (kind === "group" && frequencies) readGroup(value[0], value[1]);
      else if (kind === "fact" && !frequencies) readFact(value);
      else invalid("invalid_statistic_projection");
    }
    for (const { dimensions, entries } of facts.values()) {
      if (!dimensions) invalid("invalid_statistic_group");
      entries.sort((a, b) => a.ordinal - b.ordinal);
      groups.push({
        dimensions,
        samples: (index) => {
          const observations: ExploreStatisticObservations = {
            first: [],
            second: [],
          };
          for (const { values } of entries) {
            const sample = values[index];
            if (!Array.isArray(sample)) invalid("invalid_statistic_projection");
            observations.first.push(decodeExploreStatisticSample(sample[0]));
            if (sample.length === 2)
              observations.second.push(decodeExploreStatisticSample(sample[1]));
          }
          return observations;
        },
      });
    }
    const resolved = resolveExploreStatisticEdges(
      statistics,
      function* (_, index) {
        for (const group of groups) yield* group.samples(index).first;
      },
    );
    const summarize = (
      samples: (index: number) => ExploreStatisticObservations,
    ) =>
      Object.fromEntries(
        resolved.map((stat, i) => [
          stat.id,
          evaluateExploreStatistic(stat, samples(i)),
        ]),
      );
    for (const group of groups) {
      guard();
      byKey.set(planned.onGroup(group.dimensions), summarize(group.samples));
    }
    if (!planned.dimensions.length && !groups.length)
      byKey.set(
        "[]",
        summarize(() => ({ first: [], second: [] })),
      );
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
