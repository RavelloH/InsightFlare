import type { InsightCause } from "./cause";
import { type InsightDay, UNKNOWN_COUNTRY } from "./day-summary";
import {
  countOf,
  detectInsights,
  detectTrends,
  type InsightDirection,
  type InsightExclusion,
  type InsightFamily,
  type InsightFinding,
  type InsightLevel,
  type InsightSignal,
  looksAutomated,
  perDay,
  weekdayOf,
} from "./detect";
import { isPerfMetric, perfOfDay } from "./performance";
import { engagementOfDay, followPoorSources } from "./poor-sources";
import {
  findNewReferrers,
  MAX_NEW_REFERRERS,
  REFERRER_FOLLOWED_DAYS,
  referrerSince,
} from "./referrers";
import { followRevenue, revenueOfDay } from "./revenue";
import { followSlowdowns } from "./slowdowns";
import { median } from "./statistics";

/**
 * `level` means that the numbers did not go back but are usual by now, which
 * must never be told as a recovery. A trend is told once and has no course.
 */
export type InsightStatus = "open" | "recovered" | "level" | "trend";
/**
 * What the team decided. Ignored changes are not told again, normal ones are
 * also kept out of what is usual. Both only hold for the change as it was: when
 * it grows or gets another cause, it is told again.
 */
export type InsightHandling = "ignored" | "normal";
export type InsightChangeKind =
  | "new"
  | "bigger"
  /** Another source, event or goal is behind it now. */
  | "cause"
  | "important"
  | "returned"
  | "recovered"
  | "level"
  /** Seen while the day was not over yet. */
  | "live"
  /** Over before a whole day was unusual. */
  | "ended";

export interface InsightEvidence extends InsightSignal {
  readonly day: number;
  /** When the last hours were looked at, in milliseconds. */
  readonly at?: number;
}

/** What the leading signal counted on the days around a change. */
export interface InsightSeries {
  readonly first: number;
  readonly values: readonly (number | null)[];
}

/** Different visitors in each of the hours before a change was seen. */
export interface InsightHours {
  /** When the first hour starts, in milliseconds. */
  readonly from: number;
  readonly values: readonly number[];
}

/** What was seen while a day was not over yet. */
export interface InsightLive {
  readonly active: boolean;
  /** When it was seen last, in milliseconds. */
  readonly seenAt: number;
  /**
   * When people were told, if they were, and the largest difference in the day
   * after it.
   */
  readonly toldAt: number | null;
  readonly peak: number;
  readonly signal: InsightSignal;
  /** What is behind it, which can be another one than on the days before. */
  readonly source?: string;
  readonly hourly?: InsightHours;
  /** That it was over was told already; it may come and go for some days. */
  readonly isEndTold?: boolean;
}

export interface InsightRecord {
  readonly id: string;
  readonly family:
    | InsightFamily
    | "trend"
    | "referrer"
    | "performance"
    | "poorSource"
    | "revenue";
  readonly direction: InsightDirection;
  status: InsightStatus;
  important: boolean;
  startDay: number;
  /** The last day on which the change was seen. */
  lastDay: number;
  /** The leading signal of the strongest day comes first. */
  signals: InsightEvidence[];
  /** Difference per day of the leading signal. */
  peak: number;
  /** Most of the growth looked like bots or tests on one of the days. */
  automated: boolean;
  /** Only sums of 7 days were unusual, so it is unknown how long it lasted. */
  weekly: boolean;
  /** The usual level was moved: a further change is a new matter. */
  rebased: boolean;
  handling: InsightHandling | null;
  /** The peak when the team decided. */
  handledPeak: number | null;
  /** Kept with the insight, which outlives the counted days. */
  series?: InsightSeries;
  live?: InsightLive;
  /** Until the analysis of a day has days to show. */
  hourly?: InsightHours;
  /** What the leading signal of a day or a week came from. */
  cause?: InsightCause;
  /** Of a new or poor source: its main host and the days that were read. */
  referrer?: InsightReferrer;
  /** Closed because its goal was removed or changed, or has no numbers. */
  untracked?: true;
}

export interface InsightReferrer {
  readonly host: string;
  /** All hosts of the site. Missing in older insights. */
  readonly hosts?: readonly string[];
  readonly days: number;
}

/** Nothing but some hours were unusual so far. */
export const isLiveOnly = ({
  signals,
}: Pick<InsightRecord, "signals">): boolean => signals[0]?.window === "hours";

export interface InsightChange {
  readonly insightId: string;
  readonly kind: InsightChangeKind;
  readonly day: number;
  /** What led on that day; missing when the change was over. */
  readonly lead?: InsightSignal;
  /** The team has already decided about it. */
  readonly handled: boolean;
  /** Whoever hears about changes while they happen knows it already. */
  readonly live?: true;
}

const MAX_SIGNALS = 20;
/** A new cause with fewer visitors or events than this is not worth a word. */
const LEAST_NEW_CAUSE = 20;
/** An ended change that is seen again this soon is still the same one. */
const RETURN_DAYS = 9;
/** A goal without numbers for this long is not waited for any longer. */
const UNMEASURED_DAYS = 28;
/** Days before an analyzed day whose insights still have a say. */
export const INSIGHT_MEMORY_DAYS = 63;

const sameName = (left: InsightSignal, right: InsightSignal) =>
  left.metric === right.metric && left.name === right.name;

function mergeSignals(
  known: readonly InsightEvidence[],
  finding: InsightFinding,
  day: number,
  stronger: boolean,
): InsightEvidence[] {
  const lead = stronger ? finding.lead : known[0]!;
  const merged = [...known];
  for (const signal of finding.signals) {
    const index = merged.findIndex((other) => sameName(other, signal));
    if (index < 0) merged.push({ ...signal, day });
    else if (
      (stronger && signal === lead) ||
      perDay(signal) > perDay(merged[index]!)
    )
      merged[index] = { ...signal, day };
  }
  const rank = (signal: InsightSignal) =>
    sameName(signal, lead) ? Infinity : perDay(signal);
  return merged
    .sort((left, right) => rank(right) - rank(left))
    .slice(0, MAX_SIGNALS);
}

/** The one source, event or goal behind most of what happened on this day. */
function mainCause(finding: InsightFinding): InsightSignal | undefined {
  const clear = (signal: InsightSignal) =>
    signal.window === "day" && signal.strong;
  if (finding.lead.metric !== "visitors")
    return clear(finding.lead) ? finding.lead : undefined;
  return finding.signals
    .filter(
      (signal) =>
        signal.metric === "source" &&
        clear(signal) &&
        perDay(signal) >= finding.size / 2,
    )
    .sort((left, right) => perDay(right) - perDay(left))[0];
}

/** What a day adds that people should hear about again. */
function addedChange(
  record: InsightRecord,
  finding: InsightFinding,
): "bigger" | "cause" | "important" | null {
  const important = finding.important && !record.important ? "important" : null;
  // A decision was about the size at that time.
  const peak = record.handledPeak ?? record.peak;
  const clear = finding.signals.some(
    ({ window, strong }) => window === "day" && strong,
  );
  if (!clear || finding.lead.window !== "day" || finding.size < 10)
    return important;
  if (finding.size >= 2 * peak) return "bigger";
  const cause = mainCause(finding);
  return cause &&
    perDay(cause) >= Math.max(LEAST_NEW_CAUSE, peak / 2) &&
    // A decision about a change without a main source did not know this one.
    (record.handling !== null ||
      record.signals.some(({ metric }) => metric === cause.metric)) &&
    !record.signals.some((signal) => sameName(signal, cause))
    ? "cause"
    : important;
}

/** The middle day; for rates and durations the average over all of the days. */
function measure(days: readonly InsightDay[], signal: InsightSignal): number {
  const total = (value: (day: InsightDay) => number) =>
    days.reduce((sum, day) => sum + value(day), 0);
  const ratio = (
    value: (day: InsightDay) => number,
    of: (day: InsightDay) => number,
  ) => total(value) / Math.max(total(of), 1);
  const { metric, name } = signal;
  switch (metric) {
    case "goal":
      return (
        100 *
        ratio(
          (day) => day.goals[name]?.converted ?? 0,
          (day) => day.goals[name]?.visitors ?? 0,
        )
      );
    case "bounceRate":
      return (
        100 *
        ratio(
          (day) => day.bounces,
          (day) => day.sessions,
        )
      );
    case "duration":
      return ratio(
        (day) => day.durationMs / 1000,
        (day) => day.sessions,
      );
    case "unknownCountry":
      return (
        100 *
        ratio(
          (day) => countOf(day, "country", UNKNOWN_COUNTRY),
          (day) => day.visitors,
        )
      );
    // These are never measured again from the counts of days.
    case "referrer":
    case "engagement":
    case "revenue":
    case "lcp":
    case "inp":
    case "ttfb":
    case "cls":
      return signal.value;
    default:
      return median(
        days.map((day) =>
          countOf(day, metric === "stopped" ? "visitors" : metric, name),
        ),
      );
  }
}

/** The number of one day as a signal counts it; null for a share of nothing. */
export function insightDayValue(
  day: InsightDay,
  signal: InsightSignal,
): number | null {
  if (isPerfMetric(signal.metric))
    return perfOfDay(day, signal.name, signal.metric);
  if (signal.metric === "engagement") return engagementOfDay(day, signal.name);
  if (signal.metric === "revenue") return revenueOfDay(day, signal.name);
  if (signal.metric === "ai") return day.ai ?? null;
  const of =
    signal.metric === "goal"
      ? day.goals[signal.name]?.visitors
      : signal.metric === "bounceRate" || signal.metric === "duration"
        ? day.sessions
        : signal.metric === "unknownCountry"
          ? day.visitors
          : 1;
  return of ? measure([day], signal) : null;
}

export const SERIES_DAYS_AFTER = 7;
const MAX_SERIES_DAYS = 90;

/** Goes on for a week, to show what became of it. */
export function insightSeriesOf(
  days: readonly InsightDay[],
  { family, startDay, lastDay, signals, series }: InsightRecord,
): InsightSeries | undefined {
  // A new source is told with its numbers alone.
  if (family === "referrer" || isLiveOnly({ signals })) return undefined;
  const until = lastDay + SERIES_DAYS_AFTER;
  if (series && series.first + series.values.length > until) return series;
  const last = Math.min(until, days.at(-1)?.day ?? 0);
  const from = Math.max(
    startDay - (family === "trend" ? 55 : 28),
    last - MAX_SERIES_DAYS + 1,
  );
  const shown = days.filter(({ day }) => day >= from && day <= last);
  if (shown.length === 0) return series;
  // Layout shift is a small fraction.
  const digits = signals[0]!.metric === "cls" ? 1000 : 100;
  const values = shown.map((day) => {
    const value = insightDayValue(day, signals[0]!);
    return value === null ? null : Math.round(value * digits) / digits;
  });
  // Days that were read without what is counted for them show nothing.
  if (values.every((value) => value === null)) return series;
  return { first: shown[0]!.day, values };
}

/**
 * Whether a change that is no longer unusual is still there. After about ten
 * days the usual level has followed it, although nothing went back. A quarter
 * of a large change has to be left, and half of a small one, which is not
 * easy to tell from the usual ups and downs.
 */
function isStillThere(
  days: readonly InsightDay[],
  record: InsightRecord,
): boolean {
  const lead = record.signals[0]!;
  const before = days.filter(
    ({ day }) => day >= record.startDay - 28 && day < record.startDay,
  );
  if (before.length < 7) return true;
  const size = perDay(lead);
  // Now, and not only for a day or two of the last week.
  return [2, 7].every((length) => {
    const now = days.slice(-length);
    const weekdays = new Set(now.map(({ day }) => weekdayOf(day)));
    const usual = measure(
      before.filter(({ day }) => weekdays.has(weekdayOf(day))),
      lead,
    );
    const change =
      (measure(now, lead) - usual) * (lead.value > lead.expected ? 1 : -1);
    const least = Math.min(Math.max(size, usual) / 4, size / 2);
    return change > 0 && change >= least;
  });
}

/** Without visitors of a goal there is no rate to compare with the usual one. */
function canMeasureGoal(
  days: readonly InsightDay[],
  { startDay, signals }: InsightRecord,
): boolean {
  const { name } = signals[0]!;
  const visitors = (some: readonly InsightDay[]) =>
    some.reduce((sum, day) => sum + (day.goals[name]?.visitors ?? 0), 0);
  const before = days.filter(
    ({ day }) => day >= startDay - 28 && day < startDay,
  );
  return (
    days.slice(-7).every((day) => day.goals[name]) &&
    [2, 7].every((length) => {
      const now = days.slice(-length);
      const weekdays = new Set(now.map(({ day }) => weekdayOf(day)));
      return (
        visitors(now) > 0 &&
        (before.length < 7 ||
          visitors(before.filter(({ day }) => weekdays.has(weekdayOf(day)))) >
            0)
      );
    })
  );
}

function stopTracking(record: InsightRecord): void {
  record.status = "level";
  record.untracked = true;
  record.rebased = true;
}

/** A goal that was removed or changed cannot be followed as it was. */
function dropChangedGoals(
  insights: readonly InsightRecord[],
  goals: ReadonlyMap<string, string>,
): void {
  for (const record of insights) {
    if (record.family !== "goal") continue;
    const { name, goalFingerprint } = record.signals[0]!;
    const current = goals.get(name);
    if (current !== undefined && (goalFingerprint ?? current) === current)
      continue;
    if (record.status === "open") stopTracking(record);
    // What the new condition counts is a new matter.
    else record.rebased = true;
  }
}

/** The middle of the days, if the last one and most others were close to it. */
function steadyMiddle(
  days: readonly InsightDay[],
  metric: InsightLevel["metric"],
  name: string,
): number | null {
  const values = days.map((day) => countOf(day, metric, name));
  const middle = median(values);
  const isNear = (value: number) =>
    Math.abs(value - middle) <= Math.max(0.35 * middle, 2 * Math.sqrt(middle));
  return middle > 0 &&
    isNear(values.at(-1)!) &&
    values.filter(isNear).length >= (days.length * 5) / 7
    ? middle
    : null;
}

/** The levels to move when a change has been steady for so many days. */
function steadyLevels(
  days: readonly InsightDay[],
  record: InsightRecord,
  levels: readonly InsightLevel[],
  length: number,
): InsightLevel[] | null {
  const recent = days.slice(-length);
  const names = new Map<string, [InsightLevel["metric"], string]>();
  const add = (metric: InsightLevel["metric"], name: string) =>
    names.set(JSON.stringify([metric, name]), [metric, name]);
  if (record.family === "event")
    for (const { name } of record.signals) add("event", name);
  else add("visitors", "");
  for (const [metric, name] of names.values())
    if (steadyMiddle(recent, metric, name) === null) return null;
  // Everything that has settled together with it moves as well.
  const metrics =
    record.family === "event"
      ? (["event"] as const)
      : (["source", "page", "country", "campaign"] as const);
  for (const day of recent)
    for (const metric of metrics)
      for (const name of Object.keys(day.counts[metric])) add(metric, name);

  const before = days.filter(
    ({ day }) => day >= record.startDay - 28 && day < record.startDay,
  );
  if (before.length === 0) return [];
  return [...names.values()].flatMap(([metric, name]) => {
    const now = steadyMiddle(recent, metric, name);
    const moved = levels.filter(
      (level) => level.metric === metric && level.name === name,
    );
    const usual = median(
      before.map((day) =>
        moved.reduce(
          (value, level) =>
            day.day < level.since ? value * level.factor : value,
          countOf(day, metric, name),
        ),
      ),
    );
    if (now === null || now < 3 || usual < 3) return [];
    const factor = now / usual;
    return factor > 0.8 && factor < 1.25
      ? []
      : [{ metric, name, since: record.startDay, factor }];
  });
}

/**
 * Normal days that differ from what is usual. A change that did not go back
 * has become usual by itself.
 */
const exclusionsOf = (insights: readonly InsightRecord[]): InsightExclusion[] =>
  insights.flatMap(
    ({ family, handling, status, rebased, signals, startDay, lastDay }) =>
      handling === "normal" &&
      !rebased &&
      family !== "trend" &&
      family !== "referrer" &&
      family !== "performance" &&
      family !== "poorSource" &&
      family !== "revenue" &&
      (status === "open" || status === "recovered")
        ? [
            {
              family,
              names:
                family === "event" || family === "goal"
                  ? signals.map(({ name }) => name)
                  : [],
              from: startDay,
              to: lastDay,
            },
          ]
        : [],
  );

/**
 * Goes through the days from `firstDay` on, one after the other, and follows
 * the course of what is found. `days` has no gaps and includes the history
 * before `firstDay`; `insights` are the open ones and those of the last
 * `INSIGHT_MEMORY_DAYS`.
 */
export function analyzeInsightDays(input: {
  readonly days: readonly InsightDay[];
  readonly firstDay: number;
  readonly insights: readonly InsightRecord[];
  readonly levels: readonly InsightLevel[];
  readonly createId: () => string;
  /** The fingerprint of each goal that there is now, by ID. */
  readonly goals?: ReadonlyMap<string, string>;
}): {
  readonly insights: InsightRecord[];
  readonly levels: InsightLevel[];
  readonly changes: InsightChange[];
} {
  const insights = input.insights.map((insight) => ({ ...insight }));
  let levels = [...input.levels];
  const changes: InsightChange[] = [];
  let newReferrers = 0;
  let newSlowPages = 0;
  let newPoorSources = 0;
  if (input.goals) dropChangedGoals(insights, input.goals);

  for (let end = 1; end <= input.days.length; end += 1) {
    const days = input.days.slice(0, end);
    const today = days.at(-1)!.day;
    if (today < input.firstDay) continue;
    const log = (
      record: InsightRecord,
      kind: InsightChangeKind,
      lead?: InsightSignal,
      live?: true,
    ) =>
      changes.push({
        insightId: record.id,
        kind,
        day: today,
        handled: record.handling !== null,
        ...(lead ? { lead } : {}),
        ...(live ? { live } : {}),
      });

    for (const finding of detectInsights(
      days,
      levels,
      exclusionsOf(insights),
    )) {
      const { family, direction, lead, size, important } = finding;
      const weekly = finding.signals.every(({ window }) => window === "week");
      const alike = insights.filter((insight) => insight.family === family);
      // Coming back from a rise is not a loss, and missing data was told.
      if (
        weekly &&
        direction === "down" &&
        insights.some(
          (insight) =>
            !isLiveOnly(insight) &&
            insight.lastDay > today - 35 &&
            (insight.family === "stopped" ||
              (insight.family === family &&
                insight.direction === "up" &&
                !insight.rebased)),
        )
      )
        continue;
      const automated =
        family === "traffic" &&
        direction === "up" &&
        !weekly &&
        looksAutomated(days);
      const same = alike.filter((insight) => insight.direction === direction);
      const known =
        same.find((insight) => insight.status === "open") ??
        same.find(
          (insight) =>
            !insight.rebased &&
            today - insight.lastDay <= (isLiveOnly(insight) ? 1 : RETURN_DAYS),
        );
      if (!known) {
        const record: InsightRecord = {
          id: input.createId(),
          family,
          direction,
          status: "open",
          important,
          startDay: today,
          lastDay: today,
          signals: mergeSignals([], finding, today, true),
          peak: size,
          automated,
          weekly,
          rebased: false,
          handling: null,
          handledPeak: null,
        };
        insights.push(record);
        log(record, "new", lead);
        continue;
      }
      if (isLiveOnly(known)) {
        // The same matter, now with what a whole day has to say about it.
        known.signals = mergeSignals([], finding, today, true);
        known.peak = size;
        if (known.handling) known.handledPeak = size;
        known.status = "open";
        known.important = important;
        known.automated = automated;
        known.weekly = weekly;
        known.startDay = Math.min(known.startDay, today);
        known.lastDay = Math.max(known.lastDay, today);
        delete known.hourly;
        log(known, "new", lead, true);
        continue;
      }
      const added = addedChange(known, finding);
      if (added) {
        known.handling = null;
        known.handledPeak = null;
      }
      // Told at once already, unless the whole day was much more than that.
      const { live } = known;
      const isTold =
        added === "bigger" &&
        live !== undefined &&
        live.toldAt !== null &&
        size < 2 * live.peak;
      if (added)
        log(
          known,
          added,
          (added === "cause" && mainCause(finding)) || lead,
          isTold || undefined,
        );
      // Someone who only follows important ones has not heard of it so far.
      if (added && added !== "important" && important && !known.important)
        log(known, "important", lead);
      if (!added && known.status !== "open") log(known, "returned", lead);
      known.signals = mergeSignals(
        known.signals,
        finding,
        today,
        size > known.peak,
      );
      known.status = "open";
      // It may have been seen after the day that is analyzed as well.
      known.lastDay = Math.max(known.lastDay, today);
      known.peak = Math.max(known.peak, size);
      known.important ||= important;
      known.automated ||= automated;
      known.weekly &&= weekly;
    }

    for (const record of insights) {
      // Slowdowns, poor sources and revenue are followed on their own.
      if (
        record.status !== "open" ||
        record.family === "performance" ||
        record.family === "poorSource" ||
        record.family === "revenue"
      )
        continue;
      if (isLiveOnly(record)) {
        // The whole day was nothing special. What still goes on can wait.
        if (record.lastDay > today) continue;
        record.status = "recovered";
        const { live } = record;
        if (live && !live.isEndTold) log(record, "ended", live.signal, true);
        if (live) record.live = { ...live, active: false, isEndTold: true };
        continue;
      }
      if (today - record.lastDay >= 2) {
        // Missing numbers say nothing about whether it is over.
        if (record.family === "goal" && !canMeasureGoal(days, record)) {
          if (today - record.lastDay >= UNMEASURED_DAYS) stopTracking(record);
          continue;
        }
        record.status = isStillThere(days, record) ? "level" : "recovered";
        log(record, record.status);
        continue;
      }
      const steadyDays = record.handling === "normal" ? 7 : 14;
      if (
        today - record.startDay < steadyDays ||
        (record.family !== "traffic" && record.family !== "event")
      )
        continue;
      const moved = steadyLevels(days, record, levels, steadyDays);
      if (!moved) continue;
      levels = [...levels, ...moved];
      record.status = "level";
      record.rebased = true;
      log(record, "level");
    }

    const reported = insights.filter(({ family }) => family === "referrer");
    for (const record of reported) {
      if (today - record.startDay >= REFERRER_FOLLOWED_DAYS) continue;
      const lead = record.signals[0]!;
      const since = referrerSince(days, lead.name, record.startDay);
      if (!since || since.lastDay <= record.lastDay) continue;
      record.lastDay = since.lastDay;
      record.referrer = {
        ...record.referrer!,
        host: since.host,
        hosts: since.hosts,
      };
      record.signals = [
        {
          ...lead,
          value: since.visitors,
          change: since.visitors,
          day: since.lastDay,
        },
      ];
    }
    for (const found of findNewReferrers(days)) {
      if (newReferrers >= MAX_NEW_REFERRERS) break;
      if (reported.some(({ signals }) => signals[0]!.name === found.name))
        continue;
      newReferrers += 1;
      const signal: InsightSignal = {
        metric: "referrer",
        name: found.name,
        window: "month",
        value: found.visitors,
        expected: 0,
        change: found.visitors,
        strong: false,
      };
      const record: InsightRecord = {
        id: input.createId(),
        family: "referrer",
        direction: "up",
        status: "trend",
        important: false,
        startDay: found.firstDay,
        lastDay: found.lastDay,
        signals: [{ ...signal, day: found.lastDay }],
        peak: 0,
        automated: false,
        weekly: false,
        rebased: false,
        handling: null,
        handledPeak: null,
        referrer: {
          host: found.host,
          hosts: found.hosts,
          days: days.length,
        },
      };
      insights.push(record);
      log(record, "new", signal);
    }

    newSlowPages = followSlowdowns({
      days,
      insights,
      newPages: newSlowPages,
      createId: input.createId,
      log,
    });

    newPoorSources = followPoorSources({
      days,
      insights,
      newSources: newPoorSources,
      createId: input.createId,
      log,
    });

    followRevenue({ days, insights, createId: input.createId, log });

    // Once a week is enough for what takes eight weeks to show.
    if (weekdayOf(today) !== 0) continue;
    const trends = detectTrends(days);
    for (const [direction, isAi] of [
      ["up", false],
      ["down", false],
      ["up", true],
      ["down", true],
    ] as const) {
      const found = trends.filter(
        (trend) =>
          trend.direction === direction && (trend.metric === "ai") === isAi,
      );
      // A change of all traffic says nothing about AI assistants.
      const told = insights.some(
        (insight) =>
          !isLiveOnly(insight) &&
          ((insight.family === "stopped" && insight.lastDay > today - 56) ||
            (!isAi &&
              insight.family === "traffic" &&
              insight.lastDay >
                today - (insight.direction === direction ? 28 : 56)) ||
            (insight.family === "trend" &&
              (insight.signals[0]!.metric === "ai") === isAi &&
              insight.direction === direction &&
              insight.lastDay > today - 28)),
      );
      if (found.length === 0 || told) continue;
      const signals = found.map(({ metric, name, value, expected }) => ({
        metric,
        name,
        window: "month" as const,
        value,
        expected,
        change: (value - expected) / Math.max(expected, 1),
        strong: false,
        day: today,
      }));
      const record: InsightRecord = {
        id: input.createId(),
        family: "trend",
        direction,
        status: "trend",
        important: false,
        startDay: today,
        lastDay: today,
        signals: signals.slice(0, MAX_SIGNALS),
        peak: 0,
        automated: false,
        weekly: false,
        rebased: false,
        handling: null,
        handledPeak: null,
      };
      insights.push(record);
      const { day: _day, ...lead } = signals[0]!;
      log(record, "new", lead);
    }
  }

  for (const insight of insights) {
    const series = insightSeriesOf(input.days, insight);
    if (series) insight.series = series;
  }

  // A level only scales the days before it.
  const oldest = input.days[0]?.day ?? 0;
  return {
    insights,
    levels: levels.filter(({ since }) => since > oldest),
    changes,
  };
}
