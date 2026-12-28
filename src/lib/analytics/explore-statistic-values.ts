import type {
  ExploreStatistic,
  ExploreStatisticValue,
} from "./explore-statistic-contract";

type Numeric = number | bigint;
export type ExploreStatisticSample =
  { kind: "missing" } | { kind: "null" } | { kind: "value"; value: Numeric };
export type ExploreStatisticObservations = {
  first: ExploreStatisticSample[];
  second: ExploreStatisticSample[];
};
type Counts = { total: number; valid: number; null: number; missing: number };

export class ExploreStatisticInputError extends Error {
  constructor(readonly issue: string) {
    super(issue);
  }
}
function invalid(code: string): never {
  throw new ExploreStatisticInputError(code);
}
function finite(value: number) {
  if (!Number.isFinite(value)) invalid("non_finite_statistic");
  return Object.is(value, -0) ? 0 : value;
}
function approximate(value: Numeric) {
  if (
    typeof value === "bigint" &&
    (value > BigInt(Number.MAX_SAFE_INTEGER) ||
      value < BigInt(Number.MIN_SAFE_INTEGER))
  )
    invalid("statistic_requires_representable_number");
  return finite(Number(value));
}
const text = (value: Numeric | null) => (value === null ? null : String(value));

export function decodeExploreStatisticSample(
  input: unknown,
): ExploreStatisticSample {
  if (!Array.isArray(input)) invalid("invalid_statistic_projection");
  if (input[0] === "missing") return { kind: "missing" };
  if (input[0] === "null") return { kind: "null" };
  if (
    input[0] === "integer" &&
    typeof input[1] === "string" &&
    /^-?\d+$/.test(input[1])
  )
    return { kind: "value", value: BigInt(input[1]) };
  if (
    input[0] === "real" &&
    typeof input[1] === "string" &&
    /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(input[1])
  )
    return { kind: "value", value: finite(Number(input[1])) };
  return invalid("incompatible_or_container_field_type");
}

function split(input: readonly ExploreStatisticSample[]) {
  const values: Numeric[] = [];
  const sample: Counts = { total: input.length, valid: 0, null: 0, missing: 0 };
  for (const item of input)
    if (item.kind === "value") {
      values.push(item.value);
      sample.valid++;
    } else sample[item.kind]++;
  return { values, sample };
}

function pairs(
  first: readonly ExploreStatisticSample[],
  second: readonly ExploreStatisticSample[],
) {
  return first.flatMap((a, i): [Numeric, Numeric][] => {
    const b = second[i];
    return a.kind === "value" && b?.kind === "value"
      ? [[a.value, b.value]]
      : [];
  });
}
function compare(a: Numeric, b: Numeric) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function sorted(values: readonly Numeric[]) {
  return [...values].sort(compare);
}

function quantile(ascending: readonly Numeric[], p: number): Numeric | null {
  if (!ascending.length) return null;
  const rank = (ascending.length - 1) * p;
  const lower = ascending[Math.floor(rank)]!;
  const upper = ascending[Math.ceil(rank)]!;
  if (compare(lower, upper) === 0) return lower;
  const fraction = rank - Math.floor(rank);
  return finite(
    approximate(lower) * (1 - fraction) + approximate(upper) * fraction,
  );
}

function difference(
  upper: Numeric | null,
  lower: Numeric | null,
): Numeric | null {
  if (upper === null || lower === null) return null;
  if (typeof upper === "bigint" && typeof lower === "bigint")
    return upper - lower;
  return finite(approximate(upper) - approximate(lower));
}

function moments(
  values: readonly Numeric[],
  sample: boolean,
  deviation: boolean,
) {
  if (values.length < (sample ? 2 : 1)) return null;
  const usable = values.map(approximate);
  const scale = usable.reduce(
    (max, value) => Math.max(max, Math.abs(value)),
    0,
  );
  if (!scale) return 0;
  let n = 0,
    mean = 0,
    m2 = 0;
  for (const value of usable) {
    const normalized = value / scale;
    const delta = normalized - mean;
    mean += delta / ++n;
    m2 += delta * (normalized - mean);
  }
  const normalized = Math.max(0, m2) / (sample ? n - 1 : n);
  return finite(
    deviation ? Math.sqrt(normalized) * scale : normalized * scale * scale,
  );
}

function weighted(paired: readonly [Numeric, Numeric][]) {
  if (paired.some(([, w]) => w < 0)) invalid("negative_statistic_weight");
  const values = paired
    .filter(([, w]) => w > 0)
    .map(([x, w]) => [approximate(x), approximate(w)] as const);
  const xScale = values.reduce((max, [x]) => Math.max(max, Math.abs(x)), 0);
  const wScale = values.reduce((max, [, w]) => Math.max(max, w), 0);
  if (!wScale) return null;
  if (!xScale) return 0;
  let numerator = 0,
    denominator = 0,
    numeratorError = 0,
    denominatorError = 0;
  for (const [x, w] of values) {
    const weight = w / wScale;
    const product = (x / xScale) * weight;
    const nextN = numerator + (product - numeratorError);
    numeratorError = nextN - numerator - (product - numeratorError);
    numerator = nextN;
    const nextD = denominator + (weight - denominatorError);
    denominatorError = nextD - denominator - (weight - denominatorError);
    denominator = nextD;
  }
  return finite((numerator / denominator) * xScale);
}

function interval(edges: readonly number[], i: number) {
  return {
    lower: edges[i]!,
    upper: edges[i + 1]!,
    upperInclusive: i === edges.length - 2,
  };
}

/** Normalize by all valid observations, not solely by the displayed domain. */
function density(count: number, total: number, ...widths: number[]) {
  if (!total) return null;
  if (!count) return 0;
  const value = widths.reduce((mass, width) => mass / width, count / total);
  if (value > 0 && Number.isFinite(value)) return value;
  const scaled = Math.exp(
    Math.log(count / total) -
      widths.reduce((sum, width) => sum + Math.log(width), 0),
  );
  return scaled > 0 && Number.isFinite(scaled) ? scaled : null;
}

/** -1 underflow, endpoint-count minus 1 overflow, final upper edge included. */
function bin(edges: readonly number[], value: Numeric) {
  if (value < edges[0]!) return -1;
  const last = edges.length - 1;
  if (value > edges[last]!) return last;
  if (compare(value, edges[last]!) === 0) return last - 1;
  let lo = 0,
    hi = last;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (value < edges[mid]!) hi = mid;
    else lo = mid;
  }
  return lo;
}

export function exploreDistributionCellCount(stat: ExploreStatistic<unknown>) {
  if (stat.operation === "histogram_2d")
    return (stat.edges.length - 1) * (stat.yEdges.length - 1);
  if (
    stat.operation === "histogram" ||
    stat.operation === "density" ||
    stat.operation === "cdf"
  )
    // Auto edges never produce more bins than requested.
    return stat.edges ? stat.edges.length - 1 : (stat.bins ?? 1);
  return 1;
}

/** Bins used when an auto distribution names no count. */
export const EXPLORE_DEFAULT_AUTO_BINS = 12;
const NICE_STEPS = [1, 2, 2.5, 5] as const;
const tidy = (value: number) => Number(value.toPrecision(12));

/**
 * Round, evenly spaced edges covering every value, with at most `bins` bins.
 * Integer-only data never gets a fractional step, so each bin holds whole
 * counts like 1–2 items rather than 1.25–1.5.
 */
export function autoExploreEdges(
  values: Iterable<Numeric>,
  bins: number,
): number[] {
  let min = Infinity,
    max = -Infinity,
    integral = true;
  for (const raw of values) {
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
    if (!Number.isInteger(value)) integral = false;
  }
  if (min === Infinity) return [0, 1];
  if (min === max) {
    const width = integral ? 1 : tidy(Math.abs(min) * 0.1) || 1;
    return [min, min + width];
  }
  const limit = Math.max(1, Math.floor(bins));
  let exponent = Math.floor(Math.log10((max - min) / limit));
  for (let attempt = 0; attempt < 40; attempt++, exponent++) {
    for (const multiple of NICE_STEPS) {
      const step = tidy(multiple * 10 ** exponent);
      if (integral && (step < 1 || !Number.isInteger(step))) continue;
      const lower = Math.floor(min / step) * step;
      const upper = Math.ceil(max / step) * step;
      const count = Math.max(1, Math.round((upper - lower) / step));
      if (count > limit) continue;
      const edges = Array.from({ length: count + 1 }, (_, i) =>
        tidy(lower + i * step),
      );
      edges[0] = Math.min(edges[0]!, min);
      edges[count] = Math.max(edges[count]!, max);
      return edges;
    }
  }
  return [min, max];
}

const DAY = 86_400_000;
/** Lengths of time that a reader knows, in ms. Shorter and longer ones follow
 * the 1-2-5 steps of milliseconds and days. */
const CLOCK_STEPS = [
  1, 2, 5, 10, 30, 60, 120, 300, 600, 1_800, 3_600, 7_200, 18_000, 43_200,
].map((seconds) => seconds * 1_000);

/** Round values that grow in near-even ratios, from one at or below `from` to
 * one at or above `to`. */
function roundSteps(from: number, to: number, duration: boolean): number[] {
  const between = (unit: number, start: number, end: number) => {
    const steps: number[] = [];
    for (
      let exponent = Math.floor(Math.log10(start / unit));
      exponent <= Math.ceil(Math.log10(end / unit));
      exponent++
    )
      for (const multiple of [1, 2, 5])
        steps.push(tidy(multiple * 10 ** exponent) * unit);
    return steps;
  };
  const steps = duration
    ? [
        ...between(1, Math.min(from, 100), 100).filter((step) => step < 1_000),
        ...CLOCK_STEPS,
        ...between(DAY, DAY, Math.max(to, DAY)),
      ]
    : between(1, from, to);
  const first = steps.filter((step) => step <= from).at(-1) ?? from;
  const last = steps.findIndex((step) => step >= to && step > first);
  return [first, ...steps.slice(0, last + 1).filter((step) => step > first)];
}

/** How many values each bin holds; the outer bins take any beyond them. */
function countBins(edges: readonly number[], values: readonly number[]) {
  const counts = Array.from({ length: edges.length - 1 }, () => 0);
  for (const value of values) {
    let index = 0;
    for (let end = counts.length; index + 1 < end;) {
      const middle = (index + end) >> 1;
      if (value < edges[middle]!) end = middle;
      else index = middle;
    }
    counts[index]!++;
  }
  return counts;
}

/**
 * Round edges that widen away from zero and cover every value, for values of
 * many magnitudes. Bins beyond the budget join the first or the last one,
 * whichever then holds fewer values.
 */
function widenExploreEdges(
  values: readonly number[],
  bins: number,
  duration: boolean,
) {
  let max = 0,
    smallest = Infinity;
  for (const value of values) {
    if (value > max) max = value;
    if (value > 0 && value < smallest) smallest = value;
  }
  const edges = [0, ...roundSteps(smallest, max, duration)];
  const counts = countBins(edges, values);
  // An empty first bin is dropped below.
  while (counts.length - (counts[0] ? 0 : 1) > bins) {
    const low = counts[0]! + counts[1]!,
      high = counts.at(-2)! + counts.at(-1)!;
    if (low <= high) {
      counts.splice(0, 2, low);
      edges.splice(1, 1);
    } else {
      counts.splice(-2, 2, high);
      edges.splice(-2, 1);
    }
  }
  if (!counts[0]) {
    counts.shift();
    edges.shift();
  }
  return { edges, fullest: Math.max(...counts) };
}

/** Even bins show little once one of them holds more than this share. */
const CROWDED_BIN = 0.75;

/**
 * The bins of an auto distribution: evenly wide, unless a few large values
 * stretch them so far that most values share one. Then they widen away from
 * zero, if that does tell more values apart.
 */
export function autoExploreBinning(
  samples: readonly Numeric[],
  bins: number = EXPLORE_DEFAULT_AUTO_BINS,
  duration = false,
): { readonly edges: readonly number[]; readonly spacing?: "widening" } {
  const values = samples.map(Number).filter(Number.isFinite);
  const edges = autoExploreEdges(values, bins);
  const fullest = Math.max(...countBins(edges, values));
  // Even edges start below zero when a value does, equal values share any bin,
  // and integers beyond the safe ones could round past a widening edge.
  if (
    fullest <= values.length * CROWDED_BIN ||
    edges[0]! < 0 ||
    edges.at(-1)! > Number.MAX_SAFE_INTEGER ||
    values.every((value) => value === values[0])
  )
    return { edges };
  const widening = widenExploreEdges(values, bins, duration);
  return widening.fullest < fullest
    ? { edges: widening.edges, spacing: "widening" }
    : { edges };
}

/** Whether a statistic reads one of the durations that Explore measures. */
function isDurationField(field: unknown) {
  const name = (field as { readonly field?: unknown } | null)?.field;
  return name === "durationMs" || name === "activeSpanMs";
}

/**
 * Fill auto-binned distributions with edges computed from every group's
 * values, so grouped histograms share one x-axis.
 */
export function resolveExploreStatisticEdges<F>(
  statistics: readonly ExploreStatistic<F>[],
  samplesFor: (
    stat: ExploreStatistic<F>,
    index: number,
  ) => Iterable<ExploreStatisticSample>,
): ExploreStatistic<F>[] {
  return statistics.map((stat, index) => {
    if (
      (stat.operation !== "histogram" &&
        stat.operation !== "density" &&
        stat.operation !== "cdf") ||
      stat.edges
    )
      return stat;
    const values: Numeric[] = [];
    for (const sample of samplesFor(stat, index))
      if (sample.kind === "value") values.push(sample.value);
    return {
      ...stat,
      ...autoExploreBinning(values, stat.bins, isDurationField(stat.field)),
    };
  });
}

/**
 * A compared window counts into the edges the current one resolved, so both
 * line up; its samples outside them count as under- or overflow. Without
 * current values it chooses its own.
 */
export function pinExploreStatisticEdges<
  S extends readonly ExploreStatistic<unknown>[] | undefined,
>(
  statistics: S,
  rows: readonly {
    readonly statistics?: Readonly<Record<string, ExploreStatisticValue>>;
  }[],
): S {
  return statistics?.map((stat) => {
    if (
      (stat.operation !== "histogram" &&
        stat.operation !== "density" &&
        stat.operation !== "cdf") ||
      stat.edges
    )
      return stat;
    for (const row of rows) {
      const value: ExploreStatisticValue | undefined =
        row.statistics?.[stat.id];
      if (
        !value ||
        !("bins" in value) ||
        value.operation === "histogram_2d" ||
        !value.sample.valid
      )
        continue;
      const first = value.bins[0];
      if (!first) continue;
      return {
        ...stat,
        bins: undefined,
        edges: [
          first.interval.lower,
          ...value.bins.map(({ interval }) => interval.upper),
        ],
      };
    }
    return stat;
  }) as S;
}

export function evaluateExploreStatistic(
  stat: ExploreStatistic<unknown>,
  observations: ExploreStatisticObservations,
): ExploreStatisticValue {
  const { values, sample } = split(observations.first);
  const secondary = () => split(observations.second).sample;
  const { operation } = stat;

  if (operation === "histogram_2d") {
    const width = stat.edges.length - 1,
      height = stat.yEdges.length - 1;
    const counts = Array.from({ length: width * height }, () => 0);
    let inRange = 0,
      xUnderflow = 0,
      xOverflow = 0,
      yUnderflow = 0,
      yOverflow = 0;
    const paired = pairs(observations.first, observations.second);
    for (const [x, y] of paired) {
      const xb = bin(stat.edges, x),
        yb = bin(stat.yEdges, y);
      if (xb < 0) xUnderflow++;
      else if (xb === width) xOverflow++;
      if (yb < 0) yUnderflow++;
      else if (yb === height) yOverflow++;
      if (xb < 0 || xb >= width || yb < 0 || yb >= height) continue;
      counts[yb * width + xb]!++;
      inRange++;
    }
    return {
      operation,
      sample,
      pairedSample: secondary(),
      pairedValid: paired.length,
      precision: "exact",
      densityPrecision: "histogram-derived",
      inRange,
      xUnderflow,
      xOverflow,
      yUnderflow,
      yOverflow,
      bins: counts.map((count, i) => {
        const x = interval(stat.edges, i % width),
          y = interval(stat.yEdges, Math.floor(i / width));
        return {
          x,
          y,
          count,
          density: density(
            count,
            paired.length,
            x.upper - x.lower,
            y.upper - y.lower,
          ),
        };
      }),
    };
  }
  if (
    stat.operation === "histogram" ||
    stat.operation === "density" ||
    stat.operation === "cdf"
  ) {
    // Normally resolved across groups first; a lone group bins itself.
    const { edges, spacing } = stat.edges
      ? { edges: stat.edges, spacing: stat.spacing }
      : autoExploreBinning(values, stat.bins, isDurationField(stat.field));
    const counts = Array.from({ length: edges.length - 1 }, () => 0);
    let underflow = 0,
      overflow = 0,
      inRange = 0;
    for (const v of values) {
      const index = bin(edges, v);
      if (index < 0) underflow++;
      else if (index === counts.length) overflow++;
      else {
        counts[index]!++;
        inRange++;
      }
    }
    let cumulative = underflow;
    return {
      operation: stat.operation,
      sample,
      underflow,
      overflow,
      inRange,
      ...(spacing ? { spacing } : {}),
      precision: stat.operation === "histogram" ? "exact" : "histogram-derived",
      bins: counts.map((count, i) => {
        const edge = interval(edges, i);
        cumulative += count;
        return {
          interval: edge,
          count,
          value:
            stat.operation === "histogram"
              ? count
              : !sample.valid
                ? null
                : stat.operation === "density"
                  ? density(count, sample.valid, edge.upper - edge.lower)
                  : cumulative / sample.valid,
        };
      }),
    };
  }
  if (operation === "box_summary") {
    const order = sorted(values);
    const stats = [
      order[0] ?? null,
      quantile(order, 0.25),
      quantile(order, 0.5),
      quantile(order, 0.75),
      order.at(-1) ?? null,
    ];
    const [lower, q1, median, q3, upper] = stats.map(text);
    return {
      operation,
      sample,
      precision: stats.some((v) => typeof v === "number")
        ? "binary64"
        : "exact",
      whiskers: "min_max",
      lower: lower!,
      q1: q1!,
      median: median!,
      q3: q3!,
      upper: upper!,
    };
  }

  let result: Numeric | null;
  let pairedSample: Counts | undefined, pairedValid: number | undefined;
  switch (operation) {
    case "first":
      result = values[0] ?? null;
      break;
    case "last":
      result = values.at(-1) ?? null;
      break;
    case "range": {
      const order = sorted(values);
      result = difference(order.at(-1) ?? null, order[0] ?? null);
      break;
    }
    case "iqr": {
      const order = sorted(values);
      result = difference(quantile(order, 0.75), quantile(order, 0.25));
      break;
    }
    case "median":
      result = quantile(sorted(values), 0.5);
      break;
    case "percentile":
      result = quantile(sorted(values), stat.percentile);
      break;
    case "weighted_avg": {
      const paired = pairs(observations.first, observations.second);
      pairedSample = secondary();
      pairedValid = paired.length;
      result = weighted(paired);
      break;
    }
    case "variance_population":
    case "variance_sample":
    case "stddev_population":
    case "stddev_sample":
      result = moments(
        values,
        operation.endsWith("_sample"),
        operation.startsWith("stddev"),
      );
      break;
    default:
      return invalid("invalid_statistic_operation");
  }
  return {
    operation,
    sample,
    precision: typeof result === "number" ? "binary64" : "exact",
    value: text(result),
    ...(pairedSample ? { pairedSample, pairedValid } : {}),
  };
}
