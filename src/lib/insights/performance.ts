export const PERF_METRICS = ["lcp", "inp", "ttfb", "cls"] as const;
export type PerfMetric = (typeof PERF_METRICS)[number];
export const isPerfMetric = (metric: string): metric is PerfMetric =>
  (PERF_METRICS as readonly string[]).includes(metric);

/** Samples by logarithmic bucket. */
export type PerfHistogram = Record<string, number>;
export type PerfCell = Partial<Record<PerfMetric, PerfHistogram>>;
export interface PerfScope {
  readonly visitors: number;
  /** By country, browser and device, as a JSON array. */
  readonly cells: Record<string, PerfCell>;
}
/** One day of the site, under an empty name, and of its most measured pages. */
export type InsightPerf = Record<string, PerfScope>;

export interface PerfDay {
  readonly day: number;
  readonly perf?: InsightPerf;
}

export interface PerfSample {
  readonly page: string;
  readonly visitor: string;
  readonly country: string;
  readonly browser: string;
  readonly device: string;
  readonly values: Readonly<Record<PerfMetric, number | null>>;
}

/** What is wrong, and how much worse it has to get to be told. */
const LIMITS: Record<PerfMetric, { good: number; least: number }> = {
  lcp: { good: 2500, least: 500 },
  inp: { good: 200, least: 50 },
  ttfb: { good: 800, least: 200 },
  cls: { good: 0.1, least: 0.05 },
};
const LEAST_RATIO = 1.25;
const NOW_DAYS = 7;
const BEFORE_DAYS = 28;
export const PERF_DAYS_READ = NOW_DAYS + BEFORE_DAYS;
const LEAST_NOW = 50;
const LEAST_BEFORE = 100;
const LEAST_VISITORS = 20;
const LEAST_DAY_SAMPLES = 5;
const LEAST_SLOW_DAYS = 4;
const MAX_PAGES = 10;
const MAX_CELLS = 16;
const OTHER_CELL = JSON.stringify(["", "", ""]);

const BUCKET = Math.log(1.08);
/** Layout shift is a small fraction; it is kept in thousandths. */
const scale = (metric: PerfMetric) => (metric === "cls" ? 1000 : 1);
const bucketOf = (metric: PerfMetric, value: number): string =>
  String(Math.round(Math.log(value * scale(metric) + 1) / BUCKET));
const valueOf = (metric: PerfMetric, bucket: number): number =>
  (Math.exp(bucket * BUCKET) - 1) / scale(metric);

function addCounts(
  into: PerfHistogram,
  from: PerfHistogram | undefined,
  factor = 1,
) {
  for (const bucket in from)
    into[bucket] = (into[bucket] ?? 0) + from[bucket]! * factor;
}

function addHistogram(into: PerfCell, from: PerfCell) {
  for (const metric of PERF_METRICS)
    if (from[metric]) addCounts((into[metric] ??= {}), from[metric]);
}

const total = (histogram: PerfHistogram | undefined): number =>
  Object.values(histogram ?? {}).reduce((sum, count) => sum + count, 0);

const cellSize = (cell: PerfCell): number =>
  PERF_METRICS.reduce((sum, metric) => sum + total(cell[metric]), 0);

function p75(metric: PerfMetric, histogram: PerfHistogram): number {
  const least = total(histogram) * 0.75;
  let seen = 0;
  const buckets = Object.keys(histogram)
    .map(Number)
    .sort((left, right) => left - right);
  for (const bucket of buckets) {
    seen += histogram[bucket]!;
    if (seen >= least) return valueOf(metric, bucket);
  }
  return 0;
}

/** Collects the samples of a day. */
export class PerfCounter {
  private readonly scopes = new Map<
    string,
    { visitors: Set<string>; cells: Map<string, PerfCell> }
  >();

  add({ page, visitor, country, browser, device, values }: PerfSample) {
    const cell: PerfCell = {};
    for (const metric of PERF_METRICS) {
      const value = values[metric];
      if (value !== null && value >= 0)
        cell[metric] = { [bucketOf(metric, value)]: 1 };
    }
    if (Object.keys(cell).length === 0) return;
    const key = JSON.stringify([country, browser, device]);
    for (const name of page ? ["", page] : [""]) {
      let scope = this.scopes.get(name);
      if (!scope) {
        scope = { visitors: new Set(), cells: new Map() };
        this.scopes.set(name, scope);
      }
      scope.visitors.add(visitor);
      const known = scope.cells.get(key);
      if (known) addHistogram(known, cell);
      else scope.cells.set(key, structuredClone(cell));
    }
  }

  result(): InsightPerf {
    const size = (cells: Map<string, PerfCell>) =>
      [...cells.values()].reduce((sum, cell) => sum + cellSize(cell), 0);
    const pages = [...this.scopes]
      .filter(([name]) => name !== "")
      .sort(
        ([leftName, left], [rightName, right]) =>
          size(right.cells) - size(left.cells) ||
          (leftName < rightName ? -1 : leftName > rightName ? 1 : 0),
      )
      .slice(0, MAX_PAGES);
    const site = this.scopes.get("");
    return Object.fromEntries(
      [...(site ? [["", site] as const] : []), ...pages].map(
        ([name, { visitors, cells }]) => {
          const sorted = [...cells].sort(
            ([leftKey, left], [rightKey, right]) =>
              cellSize(right) - cellSize(left) ||
              (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0),
          );
          const kept = new Map(sorted.slice(0, MAX_CELLS));
          for (const [, cell] of sorted.slice(MAX_CELLS)) {
            const other = kept.get(OTHER_CELL) ?? {};
            addHistogram(other, cell);
            kept.set(OTHER_CELL, other);
          }
          return [
            name,
            { visitors: visitors.size, cells: Object.fromEntries(kept) },
          ];
        },
      ),
    );
  }
}

/** The cells of a scope over some days, added up. */
function sumCells(
  days: readonly PerfDay[],
  name: string,
): Map<string, PerfCell> {
  const sum = new Map<string, PerfCell>();
  for (const { perf } of days)
    for (const [key, cell] of Object.entries(perf?.[name]?.cells ?? {})) {
      let known = sum.get(key);
      if (!known) sum.set(key, (known = {}));
      addHistogram(known, cell);
    }
  return sum;
}

/** Added up once: the past is looked at day by day over the same weeks. */
const totals = new WeakMap<PerfScope, PerfCell>();

function totalOf(scope: PerfScope): PerfCell {
  let sum = totals.get(scope);
  if (!sum) {
    totals.set(scope, (sum = {}));
    for (const cell of Object.values(scope.cells)) addHistogram(sum, cell);
  }
  return sum;
}

/** The samples of a metric over some days, whoever they are from. */
function histogramOf(
  days: readonly PerfDay[],
  name: string,
  metric: PerfMetric,
): PerfHistogram {
  const sum: PerfHistogram = {};
  for (const { perf } of days) {
    const scope = perf?.[name];
    if (scope) addCounts(sum, totalOf(scope)[metric]);
  }
  return sum;
}

function merged(
  cells: ReadonlyMap<string, PerfCell>,
  metric: PerfMetric,
  isIn: (key: string) => boolean = () => true,
): PerfHistogram {
  const sum: PerfHistogram = {};
  for (const [key, cell] of cells) if (isIn(key)) addCounts(sum, cell[metric]);
  return sum;
}

/** What differs between visitors. Apart, so that the groups do not get small. */
const MIXES: readonly ((key: string) => string)[] = [
  (key) => JSON.stringify((JSON.parse(key) as string[]).slice(0, 2)),
  (key) => (JSON.parse(key) as string[])[2]!,
];

/** The earlier samples, weighted to how much each group has now. */
function reweighted(
  now: ReadonlyMap<string, PerfCell>,
  before: ReadonlyMap<string, PerfCell>,
  metric: PerfMetric,
  mixOf: (key: string) => string,
): PerfHistogram {
  const counts = (cells: ReadonlyMap<string, PerfCell>) => {
    const byMix = new Map<string, number>();
    for (const [key, cell] of cells)
      byMix.set(mixOf(key), (byMix.get(mixOf(key)) ?? 0) + total(cell[metric]));
    return byMix;
  };
  const current = counts(now);
  const earlier = counts(before);
  const sum: PerfHistogram = {};
  for (const [key, cell] of before) {
    const mix = mixOf(key);
    const known = earlier.get(mix);
    if (known) addCounts(sum, cell[metric], (current.get(mix) ?? 0) / known);
  }
  return sum;
}

export interface PerfSegment {
  readonly by: "device" | "browser";
  readonly name: string;
}

/** A segment that the slowdown is mostly in: without it, little is left. */
function segmentOf(
  now: ReadonlyMap<string, PerfCell>,
  before: ReadonlyMap<string, PerfCell>,
  metric: PerfMetric,
  change: number,
): PerfSegment | undefined {
  const all = total(merged(now, metric));
  let best: (PerfSegment & { rest: number }) | undefined;
  for (const [by, at] of [
    ["device", 2],
    ["browser", 1],
  ] as const) {
    const nameOf = (key: string) => (JSON.parse(key) as string[])[at]!;
    for (const name of new Set([...now.keys()].map(nameOf))) {
      if (!name) continue;
      const isRest = (key: string) => nameOf(key) !== name;
      const restNow = merged(now, metric, isRest);
      const restBefore = merged(before, metric, isRest);
      const share = 1 - total(restNow) / all;
      if (
        share < 0.2 ||
        share > 0.8 ||
        total(restNow) < LEAST_NOW ||
        total(restBefore) < LEAST_BEFORE
      )
        continue;
      const rest = (p75(metric, restNow) - p75(metric, restBefore)) / change;
      if (rest < 0.25 && (!best || rest < best.rest)) best = { by, name, rest };
    }
  }
  return best && { by: best.by, name: best.name };
}

export interface PerfSlowdown {
  /** The page; empty for the site. */
  readonly name: string;
  readonly metric: PerfMetric;
  readonly value: number;
  readonly expected: number;
  readonly segment?: PerfSegment;
}

/** The p75 of one day; null with too few samples to say anything. */
export function perfOfDay(
  day: PerfDay,
  name: string,
  metric: PerfMetric,
): number | null {
  const histogram = histogramOf([day], name, metric);
  return total(histogram) >= LEAST_DAY_SAMPLES ? p75(metric, histogram) : null;
}

/** The p75 of a scope over the last days of `days`. */
export function perfNow(
  days: readonly PerfDay[],
  name: string,
  metric: PerfMetric,
): number | null {
  const histogram = histogramOf(days.slice(-NOW_DAYS), name, metric);
  return total(histogram) >= LEAST_NOW ? p75(metric, histogram) : null;
}

export const isPerfGood = (metric: PerfMetric, value: number): boolean =>
  value <= LIMITS[metric].good;

/**
 * What got slower in the last 7 days than in the 28 days before. `days` has no
 * gaps and ends with the day that is looked at.
 */
export function findSlowdowns(days: readonly PerfDay[]): PerfSlowdown[] {
  if (days.length < PERF_DAYS_READ) return [];
  const recent = days.slice(-NOW_DAYS);
  const earlier = days.slice(-PERF_DAYS_READ, -NOW_DAYS);
  const names = new Set(recent.flatMap(({ perf }) => Object.keys(perf ?? {})));
  const found: PerfSlowdown[] = [];
  for (const name of names) {
    const visitors = recent.reduce(
      (sum, { perf }) => sum + (perf?.[name]?.visitors ?? 0),
      0,
    );
    if (visitors < LEAST_VISITORS) continue;
    for (const metric of PERF_METRICS) {
      const { good, least } = LIMITS[metric];
      const current = histogramOf(recent, name, metric);
      if (total(current) < LEAST_NOW) continue;
      const value = p75(metric, current);
      // Most are still good, and then the weeks before need not be read.
      if (value <= good) continue;
      const usual = histogramOf(earlier, name, metric);
      if (total(usual) < LEAST_BEFORE) continue;
      const expected = p75(metric, usual);
      const change = value - expected;
      if (change < least || value < LEAST_RATIO * expected) continue;
      const slowDays = recent.filter(
        (day) => (perfOfDay(day, name, metric) ?? 0) > expected,
      ).length;
      if (slowDays < LEAST_SLOW_DAYS) continue;
      // Slower only because other people came is not the site getting slower.
      const now = sumCells(recent, name);
      const before = sumCells(earlier, name);
      const isOtherPeople = MIXES.some(
        (mixOf) =>
          p75(metric, reweighted(now, before, metric, mixOf)) - expected >=
          change / 2,
      );
      if (isOtherPeople) continue;
      const segment = segmentOf(now, before, metric, change);
      found.push({
        name,
        metric,
        value,
        expected,
        ...(segment ? { segment } : {}),
      });
    }
  }
  return found;
}
