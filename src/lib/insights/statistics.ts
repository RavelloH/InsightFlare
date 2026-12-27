/**
 * The statistics behind insights. The results rank changes and hold them
 * against thresholds that were set on real sites; they are not probabilities
 * that could be shown to anyone.
 */

/** What a series usually does: its level, weekday factors and extra spread. */
export interface Baseline {
  readonly level: number;
  /** One factor for every day of the week, on average 1. */
  readonly weekday: readonly number[];
  /** How much more the values vary than independent visits would. */
  readonly dispersion: number;
}

const LEVEL_DAYS = 28;
const NEARLY_ZERO = 1e-9;

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

const outlierWeight = (difference: number, variance: number) =>
  Math.min(1, (2.58 ** 2 * variance) / Math.max(difference ** 2, NEARLY_ZERO));

/**
 * Enough for one very large day among 28 to lose its influence. After two it
 * still hides a second one a week later.
 */
const PASSES = 4;

/**
 * Fits 28 or more days in several passes. Days that were unusual in one pass
 * count less in the next, so an old spike does not become the usual value.
 */
export function fitBaseline(
  values: readonly number[],
  weekdays: readonly number[],
): Baseline {
  const length = values.length;
  const weeks = length / 7;
  // A few weeks say little about single weekdays, so stay closer to 1 then.
  const trust = weeks / (weeks + 2);
  const usual = Math.max(median(values), 1e-6);
  const stray = 1.4826 * median(values.map((value) => Math.abs(value - usual)));
  let weights = values.map((value) =>
    outlierWeight(value - usual, Math.max(stray ** 2, usual, 1)),
  );
  let baseline: Baseline = {
    level: 0,
    weekday: Array.from({ length: 7 }, () => 1),
    dispersion: 0.1,
  };
  for (let pass = 0; pass < PASSES; pass += 1) {
    const totals = Array.from({ length: 7 }, () => ({ value: 0, weight: 0 }));
    values.forEach((value, index) => {
      const total = totals[weekdays[index]!]!;
      total.value += weights[index]! * value;
      total.weight += weights[index]!;
    });
    const means = totals.map(
      ({ value, weight }) => value / Math.max(weight, NEARLY_ZERO),
    );
    const average = sum(means) / 7 || NEARLY_ZERO;
    const weekday = means.map((mean) =>
      Math.max(0.05, 1 + trust * (mean / average - 1)),
    );

    let value = 0;
    let factor = 0;
    for (let index = length - LEVEL_DAYS; index < length; index += 1) {
      value += weights[index]! * values[index]!;
      factor += weights[index]! * weekday[weekdays[index]!]!;
    }
    const level = value / Math.max(factor, NEARLY_ZERO);
    const expected = weekdays.map((day) =>
      Math.max(level * weekday[day]!, 1e-6),
    );

    let excess = 0;
    let scale = 0;
    for (let index = length - LEVEL_DAYS; index < length; index += 1) {
      const mean = expected[index]!;
      excess +=
        weights[index]! *
        (((values[index]! - mean) ** 2 * LEVEL_DAYS) / 21 - mean);
      scale += weights[index]! * mean ** 2;
    }
    const dispersion = Math.max(0.01, excess / Math.max(scale, NEARLY_ZERO));
    weights = values.map((current, index) => {
      const mean = expected[index]!;
      return outlierWeight(current - mean, mean + dispersion * mean ** 2);
    });
    baseline = { level, weekday, dispersion };
  }
  return baseline;
}

/** Both tails of a normal distribution beyond `z` standard deviations. */
export function normalTails(z: number): number {
  // Complementary error function, accurate to about 1e-7 of its value.
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * x);
  const terms = [
    0.17087277, -0.82215223, 1.48851587, -1.13520398, 0.27886807, -0.18628806,
    0.09678418, 0.37409196, 1.00002368, -1.26551223,
  ];
  const polynomial = terms.reduce((result, term) => result * t + term, 0);
  return Math.min(1, t * Math.exp(-x * x + polynomial));
}

/** Both tails of a count distribution that starts at 0, given as logarithms. */
function countTails(
  value: number,
  logOfZero: number,
  logRatio: (count: number) => number,
): number {
  let log = logOfZero;
  let below = 0;
  for (let count = 0; count < value; count += 1) {
    below += Math.exp(log);
    log += logRatio(count);
  }
  return Math.min(1, 2 * Math.min(below + Math.exp(log), 1 - below));
}

/** How unusual a count is when `mean` was expected (negative binomial). */
export function countTailScore(
  value: number,
  mean: number,
  dispersion: number,
): number {
  // The expected value is itself an estimate, which adds to the spread.
  const spread = 1.125 * dispersion + 1 / (8 * Math.max(mean, 0.1));
  if (value > 20_000)
    return normalTails(
      Math.max(0, Math.abs(value - mean) - 0.5) /
        Math.sqrt(mean + spread * mean ** 2),
    );
  const size = 1 / spread;
  const logStep = Math.log(mean / (size + mean));
  return countTails(
    value,
    size * Math.log(size / (size + mean)),
    (count) => logStep + Math.log((count + size) / (count + 1)),
  );
}

/** How unusual `value` of `total` is for a beta-binomial distribution. */
export function shareTailScore(
  value: number,
  total: number,
  alpha: number,
  beta: number,
): number {
  let logOfZero = 0;
  for (let index = 0; index < total; index += 1)
    logOfZero += Math.log((beta + index) / (alpha + beta + index));
  return countTails(value, logOfZero, (count) =>
    // Nothing is above `total`, so its ratio is never used.
    count >= total
      ? -Infinity
      : Math.log(
          ((total - count) * (count + alpha)) /
            ((count + 1) * (total - count - 1 + beta)),
        ),
  );
}
