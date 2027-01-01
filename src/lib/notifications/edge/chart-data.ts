import {
  EMPTY_FILTER_DOCUMENT,
  type QueryWindow,
} from "@/lib/edge/analytics/contract";
import type { TimeBucket } from "@/lib/edge/analytics/providers/d1/internal/core-time";
import { queryTrendForSitesFromHourlyRollupsPartial } from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import { queryTrendAggregate } from "@/lib/edge/analytics/providers/d1/internal/overview";
import type { Env } from "@/lib/edge/types";
import type { NotificationChart } from "@/lib/notifications/chart";
import type { NotificationMessageDraft } from "@/lib/notifications/message";
import {
  type ConditionOperator,
  isMetricRuleType,
  type MetricCondition,
  readMetricRuleCondition,
} from "@/lib/notifications/metric-condition";

import { compareThreshold } from "./evaluator";
import { calendarStart, metricWindowFor } from "./metric-data";
import type { NotificationRule } from "./rule-store";
import {
  alignedTo,
  calendarCourse,
  secondsOf,
  type TrendCourse,
  type TrendMetric,
  trendValues,
} from "./trend-values";

const HOUR_MS = 3_600_000;
/** Reads as much as a report about two months. */
const MAX_HOURS = 62 * 24;
const MAX_BARS = 14;
/** Fewer do not show what is usual. */
const MIN_BARS = 4;

type Interval = NotificationChart["interval"];
/** Periods of the calendar, for example each day of a month. */
async function readCalendar(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  metric: TrendMetric,
): Promise<TrendCourse> {
  const { value: rows } = await queryTrendAggregate(
    env,
    siteId,
    window,
    interval,
    EMPTY_FILTER_DOCUMENT,
  );
  return calendarCourse(rows, window, interval, metric);
}

/**
 * Periods of some hours, one after the other, up to the last full hour. Only
 * from the counted hours: null until a site has them.
 */
async function readHours(
  env: Env,
  siteId: string,
  input: {
    readonly end: number;
    readonly hours: number;
    readonly count: number;
    /** Shorter than all periods together: the first one is cut. */
    readonly total?: number;
    readonly metric: TrendMetric;
    /** What had been reached at the end of each period since the beginning. */
    readonly isTotal?: boolean;
  },
): Promise<TrendCourse | null> {
  const { end, hours, count, metric, isTotal = false } = input;
  const width = hours * HOUR_MS;
  const start = end - (input.total ?? count * hours) * HOUR_MS;
  const buckets: TimeBucket[] = Array.from({ length: count }, (_, index) => {
    const endExclusiveMs = end - (count - 1 - index) * width;
    const startMs = Math.max(start, endExclusiveMs - width);
    return { index, startMs, timestampMs: startMs, endExclusiveMs };
  });
  if (isTotal)
    buckets.unshift({
      index: -1,
      startMs: 0,
      timestampMs: 0,
      endExclusiveMs: start,
    });
  const bySite = await queryTrendForSitesFromHourlyRollupsPartial(
    env,
    [siteId],
    {
      startMs: isTotal ? 0 : start,
      endExclusiveMs: end,
      nowMs: end,
      timeZone: "UTC",
    },
    buckets,
    undefined,
    isTotal,
  );
  const rows = bySite?.get(siteId);
  if (!rows) return null;
  const shown = buckets.filter(({ index }) => index >= 0);
  return {
    // Several hours are named after the time at which they were over.
    times: shown.map(({ startMs, endExclusiveMs }) =>
      secondsOf(hours === 1 ? startMs : endExclusiveMs - 1),
    ),
    values: trendValues(rows, shown, metric),
  };
}

const lastFullHour = (nowMs: number) => Math.floor(nowMs / HOUR_MS) * HOUR_MS;

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The windows of a condition up to now, each as long as the one it checks. */
async function windowsChart(
  env: Env,
  siteId: string,
  condition: MetricCondition,
  metric: TrendMetric,
  now: number,
  timeZone: string,
  current: number,
): Promise<NotificationChart | undefined> {
  if (!Number.isFinite(current)) return undefined;
  const { window } = condition;
  const windowNow = metricWindowFor({ window, now, timezone: timeZone });
  let interval: Interval;
  let read: TrendCourse | null;
  if (window.kind === "rolling") {
    const { hours } = window;
    const most = hours === 1 ? 24 : MAX_BARS;
    const count = Math.min(most, Math.floor(MAX_HOURS / hours));
    if (count < MIN_BARS) return undefined;
    interval = hours < 24 ? "hour" : "day";
    const end = lastFullHour(windowNow.endExclusiveMs);
    read = await readHours(env, siteId, { end, hours, count, metric });
  } else {
    const { unit } = window;
    if (unit === "month") return undefined;
    interval = unit;
    const back = unit === "day" ? MAX_BARS : 8;
    read = await readCalendar(
      env,
      siteId,
      {
        ...windowNow,
        startMs: calendarStart(unit, now * 1000, back, windowNow.timeZone),
      },
      interval,
      metric,
    );
  }
  if (
    !read ||
    read.values.length === 0 ||
    read.times.length !== read.values.length
  )
    return undefined;
  const { times } = read;
  // The message has the exact one, which can end at half past.
  const values = [...read.values.slice(0, -1), current];
  return {
    kind: "bars",
    metric,
    interval,
    timeZone: windowNow.timeZone,
    times,
    values,
  };
}

/** The window of a condition and the one it is compared with, side by side. */
async function comparisonChart(
  env: Env,
  siteId: string,
  condition: MetricCondition,
  metric: TrendMetric,
  now: number,
  timeZone: string,
): Promise<NotificationChart | undefined> {
  const { window, compare } = condition;
  if (compare === "value") return undefined;
  const windows = [undefined, compare].map((compareTo) =>
    metricWindowFor({ window, now, timezone: timeZone, compareTo }),
  );
  const reads: (TrendCourse | null)[] = [];
  let interval: Interval;
  if (window.kind === "rolling") {
    const hours = window.hours <= 72 ? 1 : 24;
    const count = Math.ceil(window.hours / hours);
    interval = hours === 1 ? "hour" : "day";
    for (const { endExclusiveMs } of windows)
      reads.push(
        await readHours(env, siteId, {
          end: lastFullHour(endExclusiveMs),
          hours,
          count,
          total: window.hours,
          metric,
        }),
      );
  } else {
    interval = window.unit === "day" ? "hour" : "day";
    for (const period of windows)
      reads.push(await readCalendar(env, siteId, period, interval, metric));
  }
  const [current, before] = reads;
  if (!current || !before) return undefined;
  return {
    kind: "lines",
    metric,
    interval,
    timeZone: windows[0]!.timeZone,
    ...current,
    previous: alignedTo(current.values, before.values),
  };
}

async function metricChart(
  env: Env,
  rule: NotificationRule,
  siteId: string,
  type: "threshold" | "change",
  data: Record<string, unknown>,
  now: number,
): Promise<NotificationChart | undefined> {
  const scheduled =
    "timezone" in rule.schedule ? rule.schedule.timezone : undefined;
  const read = readMetricRuleCondition(type, rule.condition, scheduled);
  if (!read.ok) return undefined;
  const { conditions, timezone } = read.condition;
  const checked = Array.isArray(data.conditions)
    ? (data.conditions as { triggered?: boolean }[])
    : [];
  const at = Math.max(
    0,
    checked.findIndex(({ triggered }) => triggered),
  );
  const condition = conditions[at];
  // Those would have to go through single visits or events.
  if (!condition || condition.filter || condition.metric === "events")
    return undefined;
  const { metric, window } = condition;
  const isShort = window.kind === "rolling" && window.hours <= 3;
  if (type === "change" && !isShort)
    return comparisonChart(env, siteId, condition, metric, now, timezone);
  const chart = await windowsChart(
    env,
    siteId,
    condition,
    metric,
    now,
    timezone,
    finiteNumber(data.value) ?? Number.NaN,
  );
  if (!chart) return undefined;
  if (type === "change") return { ...chart, marks: [chart.values.length - 1] };
  const { operator, value: level } = condition;
  return { ...chart, level, marks: crossing(chart.values, operator, level) };
}

const crossing = (
  values: readonly (number | null)[],
  operator: ConditionOperator,
  level: number,
): number[] =>
  values.flatMap((value, at) =>
    value !== null && compareThreshold(value, operator, level) ? [at] : [],
  );

const TOTAL_DAYS = 30;

async function milestoneChart(
  env: Env,
  siteId: string,
  data: Record<string, unknown>,
  now: number,
): Promise<NotificationChart | undefined> {
  const current = finiteNumber(data.value);
  const level = finiteNumber(data.bucket);
  if (current === null || level === null) return undefined;
  const metric = data.metric as "views" | "visitors" | "sessions";
  const read = await readHours(env, siteId, {
    end: lastFullHour(now * 1000),
    hours: 24,
    count: TOTAL_DAYS,
    metric,
    isTotal: true,
  });
  if (
    !read ||
    read.values.length < 2 ||
    read.times.length !== read.values.length
  )
    return undefined;
  const values = [...read.values.slice(0, -1), current];
  // A new site starts with its first visit.
  const from = Math.max(0, values.findIndex((value) => Number(value) > 0) - 1);
  const shown = values.slice(from);
  const mark = shown.findIndex((value) => value !== null && value >= level);
  return {
    kind: "lines",
    metric,
    interval: "day",
    times: read.times.slice(from),
    values: shown,
    level,
    ...(mark >= 0 ? { marks: [mark] } : {}),
    total: true,
  };
}

async function silenceChart(
  env: Env,
  siteId: string,
  data: Record<string, unknown>,
  now: number,
): Promise<NotificationChart | undefined> {
  const lastSeenAt = Number(data.lastSeenAt);
  const hours = Number(data.hours);
  if (!(lastSeenAt > 0)) return undefined;
  const isShort = hours <= 24;
  const count = isShort ? 48 : 14;
  if (!isShort && hours > (count - 1) * 24) return undefined;
  const read = await readHours(env, siteId, {
    end: lastFullHour(now * 1000),
    hours: isShort ? 1 : 24,
    count,
    metric: "views",
  });
  if (!read) return undefined;
  const { values } = read;
  const seen = values.flatMap((value, at) => (Number(value) > 0 ? [at] : []));
  const from = (seen.at(-1) ?? -1) + 1;
  return {
    kind: "bars",
    metric: "views",
    interval: isShort ? "hour" : "day",
    ...read,
    ...(from < values.length
      ? { range: [from, values.length - 1] as const }
      : {}),
  };
}

/**
 * The course behind a message, read once it is certain that it is sent.
 * Reports and insights already come with theirs.
 */
export async function loadNotificationChart(
  env: Env,
  rule: NotificationRule,
  { type, data = {} }: NotificationMessageDraft,
  now: number,
): Promise<NotificationChart | undefined> {
  const { siteId } = rule;
  if (!siteId) return undefined;
  if (isMetricRuleType(type))
    return metricChart(env, rule, siteId, type, data, now);
  if (type === "milestone") return milestoneChart(env, siteId, data, now);
  if (type === "health") return silenceChart(env, siteId, data, now);
  return undefined;
}
