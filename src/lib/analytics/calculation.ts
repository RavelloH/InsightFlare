/**
 * Shared numeric semantics for analytics consumers. Adapters retain their own
 * presence and unit policies (e.g. DSL Missing, calendar durations or exact
 * monetary text); a non-finite IEEE-754 value never becomes a valid number.
 */
export const ARITHMETIC_SYMBOLS = {
  add: "+",
  sub: "-",
  mul: "*",
  div: "/",
} as const;

export type ArithmeticOperator = keyof typeof ARITHMETIC_SYMBOLS;
export type ArithmeticSymbol = (typeof ARITHMETIC_SYMBOLS)[ArithmeticOperator];

export const arithmeticOperatorBySymbol: Readonly<
  Record<ArithmeticSymbol, ArithmeticOperator>
> = {
  "+": "add",
  "-": "sub",
  "*": "mul",
  "/": "div",
};

export function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function calculateArithmetic(
  operator: ArithmeticOperator,
  left: unknown,
  right: unknown,
): number | null {
  const lhs = finiteNumber(left);
  const rhs = finiteNumber(right);
  if (lhs === null || rhs === null) return null;

  switch (operator) {
    case "add":
      return finiteNumber(lhs + rhs);
    case "sub":
      return finiteNumber(lhs - rhs);
    case "mul":
      return finiteNumber(lhs * rhs);
    case "div":
      return rhs === 0 ? null : finiteNumber(lhs / rhs);
  }
}

/** Nullable session ratio; public presentation adapters own rounding and empty display. */
export function sessionBounceRatio(
  bounces: number,
  sessions: number,
): number | null {
  return sessions > 0 ? calculateArithmetic("div", bounces, sessions) : null;
}

const visitSiteMetricState: unique symbol = Symbol("visitSiteMetricState");

export const RAW_VISIT_SITE_METRIC_RECIPES = {
  bounceRate: {
    atoms: ["bounces", "sessions"],
    label: "Bounce rate",
    unit: "ratio",
    semanticType: "ratio",
  },
  durationSampleMeanMs: {
    atoms: ["totalDurationMs", "durationViews"],
    label: "Mean of valid Visit durations",
    unit: "ms",
    semanticType: "duration",
  },
} as const;

export type RawVisitSiteMetric = keyof typeof RAW_VISIT_SITE_METRIC_RECIPES;

/** Internal exact atoms of one supported metric. Scope/partition proof is
 * required separately; a finalized ratio or mean is never an atom. */
export type VisitSiteMetricState = Readonly<{
  [visitSiteMetricState]: true;
  metric: RawVisitSiteMetric;
  numerator: number;
  denominator: number;
}>;

export function accumulateVisitSiteMetric(
  metric: RawVisitSiteMetric,
  numerator: number,
  denominator: number,
): VisitSiteMetricState | null {
  if (
    !Object.hasOwn(RAW_VISIT_SITE_METRIC_RECIPES, metric) ||
    !Number.isSafeInteger(numerator) ||
    !Number.isSafeInteger(denominator) ||
    numerator < 0 ||
    denominator < 0 ||
    (metric === "bounceRate" && numerator > denominator) ||
    (denominator === 0 && numerator !== 0)
  )
    return null;
  return Object.freeze({
    [visitSiteMetricState]: true as const,
    metric,
    numerator: numerator === 0 ? 0 : numerator,
    denominator: denominator === 0 ? 0 : denominator,
  });
}

export function mergeVisitSiteMetricStates(
  left: VisitSiteMetricState,
  right: VisitSiteMetricState,
): VisitSiteMetricState | null {
  if (left.metric !== right.metric) return null;
  return accumulateVisitSiteMetric(
    left.metric,
    left.numerator + right.numerator,
    left.denominator + right.denominator,
  );
}

export function finalizeVisitSiteMetric(
  state: VisitSiteMetricState,
): number | null {
  return calculateArithmetic("div", state.numerator, state.denominator);
}

/** Closed inclusive ranges over observed views within one Session report. */
export const OBSERVED_SESSION_VIEW_BANDS = {
  one: { min: 1, max: 1 },
  two: { min: 2, max: 2 },
  threeToFive: { min: 3, max: 5 },
  sixPlus: { min: 6, max: null },
} as const;

export type ObservedSessionViewBand = keyof typeof OBSERVED_SESSION_VIEW_BANDS;
export const OBSERVED_SESSION_VIEW_BAND_IDS = Object.freeze(
  Object.keys(OBSERVED_SESSION_VIEW_BANDS) as ObservedSessionViewBand[],
);
export type ObservedSessionBandCounts = Readonly<
  Record<ObservedSessionViewBand, number>
>;
const exactSessionBands: unique symbol = Symbol("exactSessionBands");
export type ObservedSessionBandState = Readonly<{
  [exactSessionBands]: true;
  counts: ObservedSessionBandCounts;
  population: number;
}>;

export function accumulateObservedSessionBands(
  counts: ObservedSessionBandCounts,
): ObservedSessionBandState | null {
  if (
    Object.keys(counts).length !== OBSERVED_SESSION_VIEW_BAND_IDS.length ||
    OBSERVED_SESSION_VIEW_BAND_IDS.some((band) => !Object.hasOwn(counts, band))
  )
    return null;
  const { one, two, threeToFive, sixPlus } = counts;
  const values = [one, two, threeToFive, sixPlus];
  if (values.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  const population = values.reduce((sum, n) => sum + n, 0);
  if (!Number.isSafeInteger(population)) return null;
  return Object.freeze({
    [exactSessionBands]: true as const,
    counts: Object.freeze({ one, two, threeToFive, sixPlus }),
    population,
  });
}

export function mergeObservedSessionBands(
  left: ObservedSessionBandState,
  right: ObservedSessionBandState,
): ObservedSessionBandState | null {
  return accumulateObservedSessionBands({
    one: left.counts.one + right.counts.one,
    two: left.counts.two + right.counts.two,
    threeToFive: left.counts.threeToFive + right.counts.threeToFive,
    sixPlus: left.counts.sixPlus + right.counts.sixPlus,
  });
}

export function finalizeObservedSessionBands(state: ObservedSessionBandState) {
  return {
    observedCount: state.population,
    buckets: state.population === 0 ? null : state.counts,
  };
}

export function negateNumber(value: unknown): number | null {
  const number = finiteNumber(value);
  return number === null ? null : -number;
}

/** Names, not semantics for SQL NULL or domain-specific typed projections. */
export const AGGREGATE_OPERATORS = {
  count: "COUNT",
  countDistinct: "COUNT",
  sum: "SUM",
  avg: "AVG",
  min: "MIN",
  max: "MAX",
} as const;

export type AggregateOperator = keyof typeof AGGREGATE_OPERATORS;

function numericSummary(values: Iterable<unknown>) {
  let sum = 0;
  let count = 0;

  for (const value of values) {
    const number = finiteNumber(value);
    if (number === null) continue;
    sum += number;
    count++;
  }

  return { sum, count };
}

export function sumNumbers(
  values: Iterable<unknown>,
  empty: "zero" | "null",
): number | null {
  const { sum, count } = numericSummary(values);
  return count === 0 && empty === "null" ? null : finiteNumber(sum);
}

export function averageNumbers(values: Iterable<unknown>): number | null {
  const { sum, count } = numericSummary(values);
  return calculateArithmetic("div", sum, count);
}

/** An undefined key means excluded; adapters decide how to key explicit null. */
export function countDistinctBy<T>(
  values: Iterable<T>,
  keyOf: (value: T) => string | undefined,
): number {
  const keys = new Set<string>();
  for (const value of values) {
    const key = keyOf(value);
    if (key !== undefined) keys.add(key);
  }
  return keys.size;
}

/** Min retains the first tie and max the last, like a stable sorted sequence. */
export function scalarExtremum<T extends string | number | boolean>(
  values: Iterable<T>,
  operation: "min" | "max",
  compare: (candidate: T, current: T) => number,
): T | null {
  let result: T | null = null;
  for (const value of values) {
    if (result === null) {
      result = value;
      continue;
    }
    const order = compare(value, result);
    if (operation === "min" ? order < 0 : order >= 0) result = value;
  }
  return result;
}
