import {
  type InsightCounts,
  type InsightDay,
  type InsightDimension,
  MAX_INSIGHT_NAMES,
  UNKNOWN_COUNTRY,
} from "./day-summary";
import type { PerfMetric, PerfSegment } from "./performance";
import {
  countTailScore,
  fitBaseline,
  median,
  normalTails,
  shareTailScore,
} from "./statistics";

export type InsightMetric =
  | "visitors"
  | InsightDimension
  | "goal"
  | "bounceRate"
  | "duration"
  | "unknownCountry"
  | "stopped"
  /** A source site that had not been seen before. */
  | "referrer"
  /** Percent of the sessions of a source that did more than arrive. */
  | "engagement"
  /** Visitors that AI assistants brought. */
  | "ai"
  /** The amount of the purchases in one currency, in minor units. */
  | "revenue"
  /** The p75 of a Web Vital. */
  | PerfMetric;
/** Changes of one family and direction are one matter to the reader. */
export type InsightFamily =
  "traffic" | "event" | "quality" | "goal" | "unknownCountry" | "stopped";
export type InsightDirection = "up" | "down";

export interface InsightSignal {
  readonly metric: InsightMetric;
  /** Source, page, country, campaign, event or goal ID; empty for the site. */
  readonly name: string;
  /** 1, 7 or 28 days, or some hours of a day that is not over yet. */
  readonly window: "day" | "week" | "month" | "hours";
  /** How many hours; only for those. */
  readonly hours?: number;
  /** Visitors or events; percent for rates; seconds for the duration. */
  readonly value: number;
  readonly expected: number;
  /** Relative to the expected value, which is at least 1 except for goals. */
  readonly change: number;
  readonly strong: boolean;
  /** The device or browser that a slowdown is mostly in. */
  readonly segment?: PerfSegment;
  /** The orders behind a revenue. */
  readonly orders?: {
    readonly value: number;
    /** The expected amount in orders of the usual value, not a count. */
    readonly expected: number;
    /** How many orders there usually are; missing in older insights. */
    readonly usual?: number;
  };
  /** The condition of a goal when it was judged. */
  readonly goalFingerprint?: string;
  /** Missing in older insights. */
  readonly goalCounts?: InsightGoalVisitors;
  /** The name was not among those kept, so `value` is only an upper bound. */
  readonly atMost?: true;
}

export interface InsightFinding {
  readonly family: InsightFamily;
  readonly direction: InsightDirection;
  readonly lead: InsightSignal;
  readonly signals: readonly InsightSignal[];
  /** Difference of the leading signal per day. */
  readonly size: number;
  readonly important: boolean;
}

/** A level that became normal: days before `since` are scaled by `factor`. */
export interface InsightLevel {
  readonly metric: "visitors" | InsightDimension;
  readonly name: string;
  readonly since: number;
  readonly factor: number;
}

/** Days that people called normal but that are not what is usual. */
export interface InsightExclusion {
  readonly family: InsightFamily;
  /** Events or goals; empty for all of the site. */
  readonly names: readonly string[];
  readonly from: number;
  readonly to: number;
}
type IsExcluded = (
  day: InsightDay,
  family: InsightFamily,
  name?: string,
) => boolean;

export interface InsightTrend {
  readonly metric: "visitors" | InsightDimension | "ai";
  readonly name: string;
  readonly direction: InsightDirection;
  /** The last 28 days and the 28 days before them. */
  readonly value: number;
  readonly expected: number;
}

/** The visitors behind the rates of a goal, before any sampling. */
export interface InsightGoalVisitors {
  readonly visitors: number;
  readonly converted: number;
  /** Summed over `baselineDays` days. */
  readonly baselineVisitors: number;
  readonly baselineConverted: number;
  readonly baselineDays: number;
}

interface Hit {
  readonly window: "day" | "week";
  readonly value: number;
  readonly expected: number;
  readonly score: number;
  readonly goalFingerprint?: string;
  readonly goalCounts?: InsightGoalVisitors;
}

const DIMENSIONS = ["source", "page", "country", "campaign", "event"] as const;
const LONG_BASELINE_DAYS = 56;
const SHORT_BASELINE_DAYS = 28;
const WEEK = 7;
const TOP_NAMES = 20;
/** The least history that a finding can be based on, the tested day included. */
export const MIN_INSIGHT_DAYS = SHORT_BASELINE_DAYS + WEEK;

/** With fewer days than this nothing can be left out of what is usual. */
const LEAST_KEPT_DAYS = 14;

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

const withoutExcluded = (
  days: readonly InsightDay[],
  isExcluded: (day: InsightDay) => boolean,
) => {
  const kept = days.filter((day) => !isExcluded(day));
  return kept.length < LEAST_KEPT_DAYS ? days : kept;
};

/** 0 is Sunday. Day 0, 1970-01-01, was a Thursday. */
export const weekdayOf = (day: number) => (((day + 4) % 7) + 7) % 7;

const leastKept = new WeakMap<InsightCounts, number>();
/** What a name that was not kept may have had at most. */
function missingCount(counts: InsightCounts): number {
  let least = leastKept.get(counts);
  if (least === undefined) {
    const values = Object.values(counts);
    least = values.length < MAX_INSIGHT_NAMES ? 0 : Math.min(...values);
    leastKept.set(counts, least);
  }
  return least;
}

export function countOf(
  day: InsightDay,
  metric: "visitors" | InsightDimension | "ai",
  name: string,
): number {
  if (metric === "visitors") return day.visitors;
  if (metric === "ai") return day.ai ?? 0;
  const counts = day.counts[metric];
  return Object.hasOwn(counts, name) ? counts[name]! : missingCount(counts);
}

/** The days since the first one with any data. */
function recordedDays(days: readonly InsightDay[]): readonly InsightDay[] {
  const first = days.findIndex(
    (day) => day.visits > 0 || Object.keys(day.counts.event).length > 0,
  );
  return first < 0 ? [] : days.slice(first);
}

export function testCounts(
  values: readonly number[],
  weekdays: readonly number[],
  baselineDays: number,
  siteLevel: number | null,
): Hit[] {
  const hits: Hit[] = [];
  const end = values.length;
  const last = values[end - 1]!;

  const beforeDay = values.slice(end - baselineDays - 1, end - 1);
  if (last > 0 || sum(beforeDay) > 0) {
    const { level, weekday, dispersion } = fitBaseline(
      beforeDay,
      weekdays.slice(end - baselineDays - 1, end - 1),
    );
    const expected = level * weekday[weekdays[end - 1]!]!;
    if (expected >= 3 || last >= 10)
      hits.push({
        window: "day",
        value: last,
        expected,
        score: countTailScore(last, Math.max(expected, 0.3), dispersion),
      });
  }

  const beforeWeek = values.slice(end - baselineDays - WEEK, end - WEEK);
  const daysBefore = weekdays.slice(end - baselineDays - WEEK, end - WEEK);
  if (sum(beforeWeek) > 0) {
    const { level, weekday, dispersion } = fitBaseline(beforeWeek, daysBefore);
    const week = values.slice(end - WEEK);
    const means = weekdays
      .slice(end - WEEK)
      .map((day) => level * weekday[day]!);
    const value = sum(week);
    const expected = sum(means);
    if (expected >= 10) {
      // Days are not independent: measure how far sums of 7 days really stray.
      const strays: number[] = [];
      for (let start = 0; start + WEEK <= baselineDays; start += 1) {
        const usual = sum(
          daysBefore
            .slice(start, start + WEEK)
            .map((day) => level * weekday[day]!),
        );
        strays.push(
          Math.abs(
            sum(beforeWeek.slice(start, start + WEEK)) / Math.max(usual, 1e-9) -
              1,
          ),
        );
      }
      const variance = Math.max(
        sum(means.map((mean) => mean + dispersion * mean ** 2)) +
          (expected ** 2 * dispersion) / 28 +
          expected / 4,
        1.3 * (1.4826 * median(strays) * expected) ** 2,
      );
      // Without its most unusual day the week has to differ as well.
      // Otherwise one spike would be reported again for a whole week.
      let odd = 0;
      for (let index = 1; index < WEEK; index += 1)
        if (
          Math.abs(week[index]! - means[index]!) >
          Math.abs(week[odd]! - means[odd]!)
        )
          odd = index;
      const rest = value - week[odd]! - (expected - means[odd]!);
      if (
        rest * (value - expected) > 0 &&
        Math.abs(rest) >= 0.15 * (expected - means[odd]!)
      )
        hits.push({
          window: "week",
          value,
          expected,
          score: normalTails(
            Math.max(0, Math.abs(value - expected) - 0.5) / Math.sqrt(variance),
          ),
        });
    }
  }

  return hits.filter(({ window, value, expected, score }) => {
    const difference = Math.abs(value - expected);
    const share =
      siteLevel === null
        ? 0
        : 0.07 * siteLevel * (window === "week" ? WEEK : 1);
    return (
      score < (siteLevel === null ? 0.005 : 0.001) &&
      difference >= Math.max(10, share) &&
      (expected < 1 || difference / expected >= 0.25)
    );
  });
}

function testGoal(
  days: readonly InsightDay[],
  goalId: string,
  baselineDays: number,
  isExcluded: IsExcluded,
): Hit[] {
  const hits: Hit[] = [];
  for (const window of ["day", "week"] as const) {
    const length = window === "day" ? 1 : WEEK;
    const end = days.length - length;
    const counts = (day: InsightDay) =>
      day.goals[goalId] ?? { visitors: 0, converted: 0 };
    // A week that was only partly counted again would look like a loss.
    if (days.slice(end).some((day) => !day.goals[goalId])) continue;
    // Days that were called normal must not come up again as a week.
    if (days.slice(end).some((day) => isExcluded(day, "goal", goalId)))
      continue;
    const now = days.slice(end).map(counts);
    const before = withoutExcluded(days.slice(end - baselineDays, end), (day) =>
      isExcluded(day, "goal", goalId),
    )
      .map(counts)
      .filter(({ visitors }) => visitors > 0);
    let visitors = sum(now.map((day) => day.visitors));
    let converted = sum(now.map((day) => day.converted));
    const usualVisitors = sum(before.map((day) => day.visitors));
    const usualConverted = sum(before.map((day) => day.converted));
    if (visitors < 30 || usualConverted < 20 || usualConverted >= usualVisitors)
      continue;
    const rate = usualConverted / usualVisitors;
    const spread =
      sum(
        before.map(
          (day) =>
            (day.converted - day.visitors * rate) ** 2 /
            (day.visitors * rate * (1 - rate)),
        ),
      ) / Math.max(before.length - 1, 1);
    const correlation = Math.min(
      0.5,
      Math.max(
        0.0005,
        (spread - 1) / Math.max(usualVisitors / before.length - 1, 1),
      ),
    );
    const certainty =
      ((1 - correlation) / correlation) * (window === "day" ? 1 : 3);
    const value = (100 * converted) / visitors;
    // More visitors who do nothing lower the rate, but nothing got worse. The
    // traffic change already tells that, so the number has to move as well.
    const usual =
      (sum(before.slice(-SHORT_BASELINE_DAYS).map((day) => day.converted)) /
        Math.min(before.length, SHORT_BASELINE_DAYS)) *
      length;
    const moved =
      value / 100 > rate
        ? converted >= 1.15 * usual
        : converted <= 0.85 * usual;
    const enough = moved && Math.abs(converted - visitors * rate) >= 5;
    const goalCounts = {
      visitors,
      converted,
      baselineVisitors: usualVisitors,
      baselineConverted: usualConverted,
      baselineDays: before.length,
    };
    // Larger samples do not change the result, only the work.
    if (visitors > 4000) {
      converted = Math.round((converted * 4000) / visitors);
      visitors = 4000;
    }
    const score = shareTailScore(
      converted,
      visitors,
      Math.max(rate * certainty, 0.001),
      Math.max((1 - rate) * certainty, 0.001),
    );
    if (score < 0.001 && enough && Math.abs(value / 100 / rate - 1) >= 0.3)
      hits.push({
        window,
        value,
        expected: 100 * rate,
        score,
        goalFingerprint: days.at(-1)!.goals[goalId]!.fingerprint,
        goalCounts,
      });
  }
  return hits;
}

function testQuality(
  days: readonly InsightDay[],
  isExcluded: IsExcluded,
): { metric: "bounceRate" | "duration"; hit: Hit }[] {
  const today = days.at(-1)!;
  const recorded = days
    .slice(-SHORT_BASELINE_DAYS - 1, -1)
    .filter((day) => day.sessions > 0);
  const before = withoutExcluded(recorded, (day) => isExcluded(day, "quality"));
  const sessions = sum(before.map((day) => day.sessions));
  if (today.sessions < 50 || recorded.length < 21 || sessions < 600) return [];
  const found: { metric: "bounceRate" | "duration"; hit: Hit }[] = [];

  const usual = sum(before.map((day) => day.bounces)) / sessions;
  const rate = today.bounces / today.sessions;
  if (usual > 0 && usual < 1) {
    const binomial = usual * (1 - usual);
    const spread = Math.max(
      1,
      sum(
        before.map(
          (day) =>
            (day.bounces - day.sessions * usual) ** 2 /
            (day.sessions * binomial),
        ),
      ) /
        (before.length - 1),
    );
    const z =
      (rate - usual) /
      Math.sqrt(spread * binomial * (1 / today.sessions + 1 / sessions));
    if (Math.abs(z) > 3.5 && Math.abs(rate - usual) >= 0.1)
      found.push({
        metric: "bounceRate",
        hit: {
          window: "day",
          value: 100 * rate,
          expected: 100 * usual,
          score: normalTails(z),
        },
      });
  }

  const seconds = (day: InsightDay) => day.durationMs / 1000 / day.sessions;
  const logs = before.map((day) => Math.log(Math.max(seconds(day), 1)));
  const middle = median(logs);
  const spread = 1.4826 * median(logs.map((value) => Math.abs(value - middle)));
  const value = seconds(today);
  const expected = Math.exp(middle);
  const z = (Math.log(Math.max(value, 1)) - middle) / Math.max(spread, 0.08);
  if (
    Math.abs(z) > 3.5 &&
    Math.abs(value / expected - 1) >= 0.3 &&
    Math.abs(value - expected) >= 10
  )
    found.push({
      metric: "duration",
      hit: { window: "day", value, expected, score: normalTails(z) },
    });
  return found;
}

function testUnknownCountry(
  days: readonly InsightDay[],
  isExcluded: IsExcluded,
): Hit | null {
  const today = days.at(-1)!;
  const unknown = countOf(today, "country", UNKNOWN_COUNTRY);
  const before = withoutExcluded(
    days.slice(-SHORT_BASELINE_DAYS - 1, -1),
    (day) => isExcluded(day, "unknownCountry"),
  );
  const share = unknown / Math.max(today.visitors, 1);
  const usual =
    sum(before.map((day) => countOf(day, "country", UNKNOWN_COUNTRY))) /
    Math.max(sum(before.map((day) => day.visitors)), 1);
  return unknown >= 5 && share >= 0.2 && share >= usual * 3 + 0.1
    ? { window: "day", value: 100 * share, expected: 100 * usual, score: 0 }
    : null;
}

const familyOf = (metric: InsightMetric): InsightFamily =>
  metric === "event" ||
  metric === "goal" ||
  metric === "unknownCountry" ||
  metric === "stopped"
    ? metric
    : metric === "bounceRate" || metric === "duration"
      ? "quality"
      : "traffic";

/** Fewer sessions with one page are an improvement, like longer visits. */
const directionOf = (
  metric: InsightMetric,
  value: number,
  expected: number,
): InsightDirection =>
  value > expected !== (metric === "bounceRate") ? "up" : "down";

/** How far off a signal is; sums of 7 days are divided by the days. */
export const perDay = (signal: InsightSignal) =>
  Math.abs(signal.value - signal.expected) /
  (signal.window === "week" ? WEEK : 1);

function isImportant(
  family: InsightFamily,
  lead: InsightSignal,
  siteLevel: number,
): boolean {
  if (family === "unknownCountry" || family === "stopped") return true;
  if (!lead.strong) return false;
  if (family === "goal") return lead.change >= 1 || lead.change <= -0.5;
  const ratio = lead.value / Math.max(lead.expected, 1);
  // A few visitors more or less are worth a line, but not a message.
  if (perDay(lead) < 20) return false;
  if (family === "event") return ratio >= 3 || ratio <= 0.3;
  return (
    family === "traffic" &&
    (lead.change >= 1 || lead.change <= -0.5) &&
    (lead.metric === "visitors" || perDay(lead) >= 0.3 * siteLevel)
  );
}

/**
 * Looks for unusual changes on the last of the given days. `days` has no gaps
 * and is in order; 63 days or more give the best baseline, fewer than
 * `MIN_INSIGHT_DAYS` none.
 */
export function detectInsights(
  days: readonly InsightDay[],
  levels: readonly InsightLevel[] = [],
  exclusions: readonly InsightExclusion[] = [],
): InsightFinding[] {
  const recorded = recordedDays(days);
  if (recorded.length < MIN_INSIGHT_DAYS) return [];
  const baselineDays =
    recorded.length >= LONG_BASELINE_DAYS + WEEK
      ? LONG_BASELINE_DAYS
      : SHORT_BASELINE_DAYS;
  const window = recorded.slice(-baselineDays - WEEK);
  const older = recorded.slice(0, recorded.length - window.length + 1);
  const today = window.at(-1)!;
  const recent = window.slice(-SHORT_BASELINE_DAYS - 1, -1);
  const weekdays = window.map(({ day }) => weekdayOf(day));
  const isExcluded: IsExcluded = (day, family, name = "") =>
    day !== today &&
    exclusions.some(
      (excluded) =>
        day.day >= excluded.from &&
        day.day <= excluded.to &&
        // Without data nothing is as usual, and how visitors behave depends
        // on who came.
        (excluded.family === "stopped" ||
          (excluded.family === "traffic" && family === "quality") ||
          (excluded.family === family &&
            (excluded.names.length === 0 || excluded.names.includes(name)))),
    );
  /** Days in a row are needed, so a day gets what its weekday usually has. */
  const withoutNormal = (
    values: readonly number[],
    metric: "visitors" | InsightDimension,
    name: string,
  ): readonly number[] => {
    const family = familyOf(metric);
    const isOut = window.map((day) => isExcluded(day, family, name));
    const kept = values.filter((_, index) => !isOut[index]);
    if (kept.length === values.length || kept.length <= LEAST_KEPT_DAYS)
      return values;
    return values.map((value, index) => {
      if (!isOut[index]) return value;
      const alike = values.filter(
        (_, other) =>
          !isOut[other] &&
          other < window.length - 1 &&
          weekdays[other] === weekdays[index],
      );
      return median(alike.length > 0 ? alike : kept);
    });
  };
  const siteLevel =
    sum(
      withoutNormal(
        window.map((day) => day.visitors),
        "visitors",
        "",
      ),
    ) / window.length;
  const series = (metric: "visitors" | InsightDimension, name: string) =>
    withoutNormal(scaled(metric, name), metric, name);
  const scaled = (metric: "visitors" | InsightDimension, name: string) =>
    window.map((day) =>
      levels.reduce(
        (value, level) =>
          level.metric === metric &&
          level.name === name &&
          day.day < level.since
            ? value * level.factor
            : value,
        countOf(day, metric, name),
      ),
    );

  const isUpperBound = (
    metric: InsightMetric,
    name: string,
    length: Hit["window"],
  ) =>
    DIMENSIONS.some(
      (dimension) =>
        dimension === metric &&
        window
          .slice(length === "day" ? -1 : -WEEK)
          .some(
            (day) =>
              !Object.hasOwn(day.counts[dimension], name) &&
              missingCount(day.counts[dimension]) > 0,
          ),
    );

  const signals: InsightSignal[] = [];
  const add = (metric: InsightMetric, name: string, hits: readonly Hit[]) => {
    const byDirection = new Map<InsightDirection, Hit>();
    for (const hit of hits) {
      const direction = directionOf(metric, hit.value, hit.expected);
      if (!byDirection.has(direction) || hit.window === "day")
        byDirection.set(direction, hit);
    }
    for (const {
      window: length,
      value,
      expected,
      score,
      goalFingerprint,
      goalCounts,
    } of byDirection.values())
      signals.push({
        metric,
        name,
        ...(isUpperBound(metric, name, length) ? { atMost: true } : {}),
        window: length,
        value,
        expected,
        // Goals often convert less than 1 %, and never start from nothing.
        change:
          (value - expected) /
          (metric === "goal" ? expected : Math.max(expected, 1)),
        strong:
          score <
          (metric === "visitors" || familyOf(metric) === "quality"
            ? 0.001
            : 0.0002),
        ...(goalFingerprint ? { goalFingerprint } : {}),
        ...(goalCounts ? { goalCounts } : {}),
      });
  };

  const visitors = testCounts(
    series("visitors", ""),
    weekdays,
    baselineDays,
    null,
  );
  const lastDay = visitors.find((hit) => hit.window === "day");
  // Missing data comes first: everything else would only repeat it.
  if (
    lastDay &&
    lastDay.expected >= 10 &&
    lastDay.value <= 0.1 * lastDay.expected
  ) {
    add("stopped", "", [lastDay]);
  } else {
    add("visitors", "", visitors);
    const unknownCountry = testUnknownCountry(window, isExcluded);
    if (unknownCountry) add("unknownCountry", "", [unknownCountry]);
    for (const metric of DIMENSIONS) {
      if (metric === "country" && unknownCountry) continue;
      const totals = new Map<string, number>();
      for (const day of recent)
        for (const [name, count] of Object.entries(day.counts[metric]))
          totals.set(name, (totals.get(name) ?? 0) + count);
      const names = new Set(
        [...totals]
          .sort((left, right) => right[1] - left[1])
          .slice(0, TOP_NAMES)
          .map(([name]) => name),
      );
      for (const [name, count] of Object.entries(today.counts[metric]))
        if (count >= 10) names.add(name);
      if (metric === "country") names.delete(UNKNOWN_COUNTRY);
      for (const name of names) {
        // An event that was only just added has no usual count yet.
        if (
          metric === "event" &&
          !older.some((day) => Object.hasOwn(day.counts[metric], name))
        )
          continue;
        add(
          metric,
          name,
          testCounts(
            series(metric, name),
            weekdays,
            baselineDays,
            metric === "event" ? 0 : siteLevel,
          ),
        );
      }
    }
    for (const { metric, hit } of testQuality(window, isExcluded))
      add(metric, "", [hit]);
    for (const goalId of Object.keys(today.goals))
      if (older.some((day) => (day.goals[goalId]?.converted ?? 0) > 0))
        add("goal", goalId, testGoal(window, goalId, baselineDays, isExcluded));
  }

  const groups = new Map<
    string,
    {
      family: InsightFamily;
      direction: InsightDirection;
      signals: InsightSignal[];
    }
  >();
  const siteChange = signals.find(({ metric }) => metric === "visitors");
  for (const signal of signals) {
    let family = familyOf(signal.metric);
    let direction = directionOf(signal.metric, signal.value, signal.expected);
    // How visitors behave belongs to the change of who came that day.
    if (family === "quality" && siteChange) {
      family = "traffic";
      if (
        !signals.some(
          (other) =>
            other.metric === "visitors" &&
            directionOf("visitors", other.value, other.expected) === direction,
        )
      )
        direction = directionOf(
          "visitors",
          siteChange.value,
          siteChange.expected,
        );
    }
    const key = `${family}:${direction}`;
    const group = groups.get(key) ?? { family, direction, signals: [] };
    group.signals.push(signal);
    groups.set(key, group);
  }

  return [...groups.values()].map((group) => {
    const lead =
      group.signals.find(({ metric }) => metric === "visitors") ??
      group.signals.reduce((best, signal) =>
        perDay(signal) > perDay(best) ? signal : best,
      );
    return {
      ...group,
      lead,
      size: perDay(lead),
      important: isImportant(group.family, lead, siteLevel),
    };
  });
}

/**
 * Whether the growth of the last day comes from hardly more than one kind of
 * browser, system, country and time zone, and leaves after one page. That is
 * typical of bots and tests, unless the site always looks like this.
 */
export function looksAutomated(days: readonly InsightDay[]): boolean {
  const today = days.at(-1);
  const before = days.slice(-SHORT_BASELINE_DAYS - 1, -1);
  if (!today || today.sessions === 0 || before.length === 0) return false;
  const totals = new Map<string, number>();
  for (const day of before)
    for (const [kind, count] of Object.entries(day.clients))
      totals.set(kind, (totals.get(kind) ?? 0) + count);
  const growth = Object.entries(today.clients)
    .map(([kind, count]) => count - (totals.get(kind) ?? 0) / before.length)
    .filter((count) => count > 0)
    .sort((left, right) => right - left);
  const grown = sum(growth);
  if (grown < 10) return false;

  const share = sum(growth.slice(0, 2)) / grown;
  const usualShare =
    sum([...totals.values()].sort((left, right) => right - left).slice(0, 2)) /
    Math.max(sum([...totals.values()]), 1);
  const bounceRate = today.bounces / today.sessions;
  const usualBounceRate = median(
    before
      .filter((day) => day.sessions > 0)
      .map((day) => day.bounces / day.sessions),
  );
  return (
    ((share >= 0.6 && bounceRate >= 0.8) ||
      (share >= 0.4 && bounceRate >= 0.9)) &&
    (bounceRate >= usualBounceRate + 0.15 || share >= usualShare + 0.25)
  );
}

/**
 * Changes between the last 28 days and the 28 days before. Only where every
 * week lies on the same side of all weeks before, so one spike is no trend.
 */
export function detectTrends(days: readonly InsightDay[]): InsightTrend[] {
  const recorded = recordedDays(days).slice(-LONG_BASELINE_DAYS);
  if (recorded.length < LONG_BASELINE_DAYS) return [];
  const siteLevel = sum(recorded.map((day) => day.visitors)) / recorded.length;
  const trends: InsightTrend[] = [];
  // Days that were not counted for it would look like a rise from nothing.
  const hasAi = recorded.every((day) => day.ai !== undefined);
  for (const metric of ["visitors", "source", "page", "ai"] as const) {
    const names =
      metric === "visitors"
        ? [""]
        : metric === "ai"
          ? hasAi
            ? ["ai_assistant"]
            : []
          : new Set(recorded.flatMap((day) => Object.keys(day.counts[metric])));
    // AI assistants are still small on large sites, so no share is asked.
    const least =
      metric === "visitors" || metric === "ai"
        ? 50
        : Math.max(50, 0.07 * siteLevel * 28);
    for (const name of names) {
      const weeks = Array.from({ length: 8 }, (_, week) =>
        sum(
          recorded
            .slice(week * WEEK, (week + 1) * WEEK)
            .map((day) => countOf(day, metric, name)),
        ),
      );
      const before = weeks.slice(0, 4);
      const after = weeks.slice(4);
      const expected = sum(before);
      const value = sum(after);
      const difference = Math.abs(value - expected);
      if (difference < least || difference < 0.25 * Math.max(expected, 1))
        continue;
      if (Math.min(...after) > Math.max(...before))
        trends.push({ metric, name, direction: "up", value, expected });
      else if (Math.max(...after) < Math.min(...before))
        trends.push({ metric, name, direction: "down", value, expected });
    }
  }
  return trends;
}
