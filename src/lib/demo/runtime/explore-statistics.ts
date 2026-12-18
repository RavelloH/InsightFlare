import type {
  ExploreStatistic,
  ExploreStatisticResults,
} from "@/lib/analytics/explore-statistic-contract";
import {
  evaluateExploreStatistic,
  exploreDistributionCellCount,
  ExploreStatisticInputError,
  type ExploreStatisticSample,
  resolveExploreStatisticEdges,
} from "@/lib/analytics/explore-statistic-values";

/** Auto-binned distributions share edges computed over every group's facts. */
export function resolveDemoStatisticEdges<F, T>(
  statistics: readonly ExploreStatistic<F>[] | undefined,
  items: readonly T[],
  read: (item: T, field: F) => ExploreStatisticSample,
): readonly ExploreStatistic<F>[] | undefined {
  if (!statistics?.length) return statistics;
  return resolveExploreStatisticEdges(statistics, (stat) =>
    items.map((item) => read(item, stat.field)),
  );
}

export function demoStatisticCellBudget(
  statistics: readonly ExploreStatistic<unknown>[],
  groups: number,
) {
  return statistics.every(
    (stat) => groups * exploreDistributionCellCount(stat) <= 1000,
  );
}

export function demoNumericStatisticSample(
  value:
    | { kind: "null" }
    | { kind: "missing" }
    | { kind: "value"; value: boolean | number | string },
): ExploreStatisticSample {
  if (value.kind !== "value") return value;
  if (typeof value.value !== "number" || !Number.isFinite(value.value))
    throw new ExploreStatisticInputError(
      "incompatible_or_container_field_type",
    );
  return {
    kind: "value",
    value: Number.isSafeInteger(value.value)
      ? BigInt(value.value)
      : value.value,
  };
}

/** Groups contain actual, already-filtered Demo facts. Paired fields are
 * projected from each same fact (including both missing/null tags). */
export function demoStatistics<F, T>(
  statistics: readonly ExploreStatistic<F>[] | undefined,
  items: readonly T[],
  read: (item: T, field: F) => ExploreStatisticSample,
): {
  readonly statistics?: ExploreStatisticResults;
  readonly measures: Readonly<Record<string, string | null>>;
} {
  if (!statistics?.length) return { measures: {} };
  const results = statistics.map((stat) => {
    const secondary =
      stat.operation === "histogram_2d"
        ? stat.y
        : stat.operation === "weighted_avg"
          ? stat.weight
          : undefined;
    return [
      stat.id,
      evaluateExploreStatistic(stat, {
        first: items.map((item) => read(item, stat.field)),
        second:
          secondary === undefined
            ? []
            : items.map((item) => read(item, secondary)),
      }),
    ] as const;
  });
  return {
    statistics: Object.fromEntries(results),
    measures: Object.fromEntries(
      results.flatMap(([id, item]) =>
        "value" in item ? [[id, item.value]] : [],
      ),
    ),
  };
}
