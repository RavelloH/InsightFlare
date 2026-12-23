import type {
  ExploreStatistic,
  ExploreStatisticResults,
  ExploreStatisticRollup,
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

/** One statistic observation: a single fact, or every fact of one visitor
 * when a rollup is requested. An absent id marks the facts with no visitor. */
export type DemoStatisticUnit<T> = {
  readonly id?: string;
  readonly items: readonly T[];
};

/** Keeps first-seen order, so chronologically sorted facts give units
 * ordered by each visitor's first fact, as in D1. */
export function demoStatisticUnits<T>(
  items: readonly T[],
  rollup: ExploreStatisticRollup | undefined,
  visitorId: (item: T) => string | undefined,
): DemoStatisticUnit<T>[] {
  if (!rollup) return items.map((item) => ({ id: "", items: [item] }));
  const units = new Map<string | undefined, T[]>();
  for (const item of items) {
    const id = visitorId(item) || undefined;
    const unit = units.get(id);
    if (unit) unit.push(item);
    else units.set(id, [item]);
  }
  return [...units].map(([id, unitItems]) =>
    id === undefined ? { items: unitItems } : { id, items: unitItems },
  );
}

/** Mirrors the SQLite reducers: count of values, integer sums stay exact,
 * avg is real, min/max keep the chosen value. */
export function demoRollupSample(
  samples: readonly ExploreStatisticSample[],
  operation: ExploreStatisticRollup["operation"],
): ExploreStatisticSample {
  const values = samples.flatMap((s) => (s.kind === "value" ? [s.value] : []));
  if (operation === "count")
    return { kind: "value", value: BigInt(values.length) };
  if (!values.length) return { kind: "null" };
  if (operation === "avg")
    return {
      kind: "value",
      value: values.reduce<number>((s, v) => s + Number(v), 0) / values.length,
    };
  if (operation === "sum")
    return values.every((v) => typeof v === "bigint")
      ? {
          kind: "value",
          value: values.reduce<bigint>((s, v) => s + (v as bigint), 0n),
        }
      : {
          kind: "value",
          value: values.reduce<number>((s, v) => s + Number(v), 0),
        };
  const pick = values.reduce((a, b) =>
    (operation === "min" ? Number(b) < Number(a) : Number(b) > Number(a))
      ? b
      : a,
  );
  return { kind: "value", value: pick };
}

export function demoUnitStatisticReader<F, T>(
  rollup: ExploreStatisticRollup | undefined,
  read: (item: T, field: F) => ExploreStatisticSample,
): (unit: DemoStatisticUnit<T>, field: F) => ExploreStatisticSample {
  return (unit, field) => {
    if (!rollup) return read(unit.items[0]!, field);
    if (unit.id === undefined) return { kind: "missing" };
    return demoRollupSample(
      unit.items.map((item) => read(item, field)),
      rollup.operation,
    );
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
