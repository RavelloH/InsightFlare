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

/** For exact safe integer operands and a positive denominator, the
 * reduced fraction is binary-exact iff its denominator is a power of two. */
export function hasExactIntegerQuotient(sum: number, count: number): boolean {
  if (!Number.isSafeInteger(sum) || !Number.isSafeInteger(count) || count <= 0)
    return false;
  while (count % 2 === 0) count /= 2;
  return sum % count === 0;
}

export function observedPageRatePrecision(
  numerator: number,
  denominator: number,
) {
  return denominator === 0
    ? ("not-applicable" as const)
    : hasExactIntegerQuotient(numerator, denominator)
      ? ("exact" as const)
      : ("binary64" as const);
}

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
  views: {
    atoms: ["views"],
    label: "Views",
    unit: "count",
    semanticType: "page-views",
  },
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
export type VisitSiteMetricState = Readonly<
  | {
      [visitSiteMetricState]: true;
      metric: "views";
      count: number;
    }
  | {
      [visitSiteMetricState]: true;
      metric: Exclude<RawVisitSiteMetric, "views">;
      numerator: number;
      denominator: number;
    }
>;

export function accumulateVisitSiteMetric(
  metric: RawVisitSiteMetric,
  first: number,
  denominator?: number,
): VisitSiteMetricState | null {
  if (
    !Object.hasOwn(RAW_VISIT_SITE_METRIC_RECIPES, metric) ||
    !Number.isSafeInteger(first) ||
    first < 0
  )
    return null;
  const normalized = first === 0 ? 0 : first;
  if (metric === "views")
    return denominator === undefined
      ? Object.freeze({
          [visitSiteMetricState]: true as const,
          metric,
          count: normalized,
        })
      : null;
  if (
    denominator === undefined ||
    !Number.isSafeInteger(denominator) ||
    denominator < 0 ||
    (metric === "bounceRate" && first > denominator) ||
    (denominator === 0 && first !== 0)
  )
    return null;
  return Object.freeze({
    [visitSiteMetricState]: true as const,
    metric,
    numerator: normalized,
    denominator: denominator === 0 ? 0 : denominator,
  });
}

export function mergeVisitSiteMetricStates(
  left: VisitSiteMetricState,
  right: VisitSiteMetricState,
): VisitSiteMetricState | null {
  if (left.metric === "views" && right.metric === "views")
    return accumulateVisitSiteMetric("views", left.count + right.count);
  if (
    left.metric === "views" ||
    right.metric === "views" ||
    left.metric !== right.metric
  )
    return null;
  return accumulateVisitSiteMetric(
    left.metric,
    left.numerator + right.numerator,
    left.denominator + right.denominator,
  );
}

export function finalizeVisitSiteMetric(
  state: VisitSiteMetricState,
): number | null {
  return state.metric === "views"
    ? state.count
    : calculateArithmetic("div", state.numerator, state.denominator);
}

export const VISIT_DURATION_STATISTIC_FIELDS = [
  "durationSampleSumMs",
  "durationSampleMinMs",
  "durationSampleMaxMs",
] as const;
export type VisitDurationStatisticField =
  (typeof VISIT_DURATION_STATISTIC_FIELDS)[number];
export type RawVisitPartitionMetric =
  RawVisitSiteMetric | "durationSampleStatistics";
export interface VisitDurationSampleAtoms {
  readonly sumMs: number;
  readonly validCount: number;
  readonly minMs: number | null;
  readonly maxMs: number | null;
}
const visitDurationSamples: unique symbol = Symbol("visitDurationSamples");
export type VisitDurationSampleState = Readonly<
  VisitDurationSampleAtoms & {
    metric: "durationSampleStatistics";
    [visitDurationSamples]: true;
  }
>;

export function accumulateVisitDurationSamples(
  atoms: VisitDurationSampleAtoms,
): VisitDurationSampleState | null {
  const { sumMs, validCount, minMs, maxMs } = atoms;
  if (
    !Number.isSafeInteger(sumMs) ||
    !Number.isSafeInteger(validCount) ||
    sumMs < 0 ||
    validCount < 0
  )
    return null;
  if (validCount === 0) {
    if (sumMs !== 0 || minMs !== null || maxMs !== null) return null;
  } else {
    if (
      minMs === null ||
      maxMs === null ||
      !Number.isSafeInteger(minMs) ||
      !Number.isSafeInteger(maxMs) ||
      minMs < 0 ||
      maxMs < minMs ||
      (validCount === 1 && minMs !== maxMs)
    )
      return null;
    // Prove the total is consistent with actually observing both extrema.
    // Internal exact comparison only; no BigInt is returned to a dataset.
    const rest = BigInt(validCount - 1);
    const min = BigInt(minMs);
    const max = BigInt(maxMs);
    const sum = BigInt(sumMs);
    if (sum < rest * min + max || sum > rest * max + min) return null;
  }
  return Object.freeze({
    [visitDurationSamples]: true as const,
    metric: "durationSampleStatistics",
    sumMs,
    validCount,
    minMs,
    maxMs,
  });
}

export function mergeVisitDurationSamples(
  left: VisitDurationSampleState,
  right: VisitDurationSampleState,
): VisitDurationSampleState | null {
  return accumulateVisitDurationSamples({
    sumMs: left.sumMs + right.sumMs,
    validCount: left.validCount + right.validCount,
    minMs:
      left.minMs === null
        ? right.minMs
        : right.minMs === null
          ? left.minMs
          : Math.min(left.minMs, right.minMs),
    maxMs:
      left.maxMs === null
        ? right.maxMs
        : right.maxMs === null
          ? left.maxMs
          : Math.max(left.maxMs, right.maxMs),
  });
}

export function finalizeVisitDurationStatistic(
  state: VisitDurationSampleState,
  field: VisitDurationStatisticField,
): number | null {
  switch (field) {
    case "durationSampleSumMs":
      return state.validCount === 0 ? null : state.sumMs;
    case "durationSampleMinMs":
      return state.minMs;
    case "durationSampleMaxMs":
      return state.maxMs;
  }
}

export function isVisitDurationStatisticField(
  field: string,
): field is VisitDurationStatisticField {
  return VISIT_DURATION_STATISTIC_FIELDS.some((allowed) => allowed === field);
}

/** Closed inclusive ranges over observed views within one Session report. */
export const OBSERVED_SESSION_VIEW_BANDS = Object.freeze({
  one: Object.freeze({ min: 1, max: 1 } as const),
  two: Object.freeze({ min: 2, max: 2 } as const),
  threeToFive: Object.freeze({ min: 3, max: 5 } as const),
  sixPlus: Object.freeze({ min: 6, max: null } as const),
});

/** Closed inclusive ranges over distinct observed Session keys for a Visitor. */
export const OBSERVED_VISITOR_SESSION_BANDS = Object.freeze({
  zero: Object.freeze({ min: 0, max: 0 } as const),
  one: Object.freeze({ min: 1, max: 1 } as const),
  two: Object.freeze({ min: 2, max: 2 } as const),
  threePlus: Object.freeze({ min: 3, max: null } as const),
});

export type ObservedFixedBandGrain = "session" | "visitor";
type ObservedFixedBandRecipe = {
  readonly fieldId: string;
  readonly valueLabel: string;
  readonly semanticType: string;
  readonly bands: Readonly<
    Record<string, { readonly min: number; readonly max: number | null }>
  >;
};
export const OBSERVED_FIXED_BAND_RECIPES: Readonly<
  Record<ObservedFixedBandGrain, ObservedFixedBandRecipe>
> = Object.freeze({
  session: Object.freeze({
    fieldId: "observedSessions",
    valueLabel: "Observed sessions",
    semanticType: "observed-site-local-sessions",
    bands: OBSERVED_SESSION_VIEW_BANDS,
  }),
  visitor: Object.freeze({
    fieldId: "observedVisitors",
    valueLabel: "Observed site-local visitors",
    semanticType: "observed-site-local-visitors",
    bands: OBSERVED_VISITOR_SESSION_BANDS,
  }),
});

type FixedBandCounts = Readonly<Record<string, number>>;
const exactFixedBands: unique symbol = Symbol("exactFixedBands");
export type ObservedFixedBandState = Readonly<{
  [exactFixedBands]: true;
  grain: ObservedFixedBandGrain;
  counts: FixedBandCounts;
  population: number;
}>;

export function accumulateObservedFixedBands(
  grain: ObservedFixedBandGrain,
  counts: FixedBandCounts,
): ObservedFixedBandState | null {
  if (!Object.hasOwn(OBSERVED_FIXED_BAND_RECIPES, grain)) return null;
  const ids = Object.keys(OBSERVED_FIXED_BAND_RECIPES[grain].bands);
  if (Object.keys(counts).length !== ids.length) return null;
  let population = 0;
  const ordered: Record<string, number> = {};
  for (const id of ids) {
    const n = Object.hasOwn(counts, id) ? counts[id] : undefined;
    if (n === undefined || !Number.isSafeInteger(n) || n < 0) return null;
    ordered[id] = n;
    population += n;
  }
  if (!Number.isSafeInteger(population)) return null;
  return Object.freeze({
    [exactFixedBands]: true as const,
    grain,
    counts: Object.freeze(ordered),
    population,
  });
}

export function mergeObservedFixedBands(
  left: ObservedFixedBandState,
  right: ObservedFixedBandState,
): ObservedFixedBandState | null {
  if (left.grain !== right.grain) return null;
  return accumulateObservedFixedBands(
    left.grain,
    Object.fromEntries(
      Object.keys(OBSERVED_FIXED_BAND_RECIPES[left.grain].bands).map((id) => [
        id,
        left.counts[id]! + right.counts[id]!,
      ]),
    ),
  );
}

export function finalizeObservedFixedBands(state: ObservedFixedBandState) {
  return {
    observedCount: state.population,
    buckets: state.population === 0 ? null : state.counts,
  };
}

/** Shared bounded Page carrier limit; moments carry no raw Session data. */
export const OBSERVED_PAGE_ENTITY_MAX_CANDIDATES = 20_000;
export interface ObservedSessionPageMoments {
  readonly sessions: number;
  readonly pages: number;
  readonly squaredPages: number;
}
const observedSessionMoments: unique symbol = Symbol(
  "observedSessionPageMoments",
);
export type ObservedSessionPageMomentState = Readonly<
  ObservedSessionPageMoments & { [observedSessionMoments]: true }
>;
export const OBSERVED_SESSION_PAGE_MOMENT_FIELDS = [
  "sessionPageWeightedMean",
  "sessionPagePopulationVariance",
  "sessionPageSampleVariance",
] as const;
export type ObservedSessionPageMomentField =
  (typeof OBSERVED_SESSION_PAGE_MOMENT_FIELDS)[number];

export function isObservedSessionPageMomentField(
  value: string,
): value is ObservedSessionPageMomentField {
  return OBSERVED_SESSION_PAGE_MOMENT_FIELDS.some((field) => field === value);
}

export function accumulateObservedSessionPageMoments(
  moments: ObservedSessionPageMoments,
): ObservedSessionPageMomentState | null {
  const { sessions, pages, squaredPages } = moments;
  if (
    !Number.isSafeInteger(sessions) ||
    sessions < 0 ||
    !Number.isSafeInteger(pages) ||
    pages < sessions ||
    pages > OBSERVED_PAGE_ENTITY_MAX_CANDIDATES ||
    !Number.isSafeInteger(squaredPages) ||
    squaredPages < pages ||
    (squaredPages - pages) % 2 !== 0
  )
    return null;
  if (sessions === 0) {
    if (pages !== 0 || squaredPages !== 0) return null;
  } else {
    // Positive samples sum to pages. An even split is the smallest possible
    // second moment; concentrating extras in one Session is the largest.
    const low = Math.floor(pages / sessions);
    const highCount = pages % sessions;
    const minSquares =
      (sessions - highCount) * low * low + highCount * (low + 1) ** 2;
    const maxSquares = (pages - sessions + 1) ** 2 + sessions - 1;
    if (squaredPages < minSquares || squaredPages > maxSquares) return null;
  }
  return Object.freeze({
    [observedSessionMoments]: true as const,
    sessions,
    pages,
    squaredPages,
  });
}

export function mergeObservedSessionPageMoments(
  left: ObservedSessionPageMomentState,
  right: ObservedSessionPageMomentState,
): ObservedSessionPageMomentState | null {
  return accumulateObservedSessionPageMoments({
    sessions: left.sessions + right.sessions,
    pages: left.pages + right.pages,
    squaredPages: left.squaredPages + right.squaredPages,
  });
}

export function finalizeObservedSessionPageMoment(
  state: ObservedSessionPageMomentState,
  field: ObservedSessionPageMomentField,
): number | null {
  const { sessions, pages, squaredPages } = state;
  if (field === "sessionPageWeightedMean")
    return pages === 0 ? null : squaredPages / pages;
  if (sessions === 0 || (field === "sessionPageSampleVariance" && sessions < 2))
    return null;
  // 20k Page bound makes both products (and hence subtraction) exact
  // safe integers before the single final division. No floating cancellation.
  const numerator = sessions * squaredPages - pages * pages;
  const denominator =
    sessions *
    (field === "sessionPageSampleVariance" ? sessions - 1 : sessions);
  return numerator / denominator;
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
