import { systemEventId } from "@insightflare/sdk-core/protocol";

import type { QueryWindow } from "@/lib/edge/analytics/contract";
import {
  readEventNameId,
  readUnfilteredEventCounts,
} from "@/lib/edge/analytics/providers/d1/internal/events-hybrid-counts";
import { queryEventTotalFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-summary";
import type { Env } from "@/lib/edge/types";
import type {
  MetricComparison,
  MetricCondition,
  MetricWindow,
} from "@/lib/notifications/metric-condition";

import { metricConditionFilter } from "./metric-filter";
import {
  getOrCreateCachedPromise,
  notificationCacheKey,
  type NotificationInvocationCache,
} from "./notification-cache";
import {
  cleanTimezone,
  loadOverviewAggregate,
  partsInTimezone,
  zonedTimeToUtcMs,
} from "./report-data";

const HOUR_MS = 60 * 60 * 1000;

export interface MetricReading {
  value: number;
  /** What the value was computed from: sessions for rates, itself for counts. */
  sample: number;
  range: { from: number; to: number };
}

/** The same wall-clock time a number of local days away. */
function shiftLocalDays(ms: number, days: number, timeZone: string): number {
  const local = partsInTimezone(new Date(ms), timeZone);
  return (
    zonedTimeToUtcMs({ ...local, day: local.day + days, timeZone }) +
    (ms % 1000)
  );
}

/** Midnight at the start of the day, week or month, a number of them ago. */
export function calendarStart(
  unit: "day" | "week" | "month",
  nowMs: number,
  back: number,
  timeZone: string,
): number {
  const local = partsInTimezone(new Date(nowMs), timeZone);
  const midnight = { hour: 0, minute: 0, timeZone };
  if (unit === "month") {
    return zonedTimeToUtcMs({
      year: local.year,
      month: local.month - back,
      day: 1,
      ...midnight,
    });
  }
  const weekday = new Date(
    Date.UTC(local.year, local.month - 1, local.day),
  ).getUTCDay();
  const day =
    unit === "week"
      ? local.day - ((weekday + 6) % 7) - back * 7
      : local.day - back;
  return zonedTimeToUtcMs({
    year: local.year,
    month: local.month,
    day,
    ...midnight,
  });
}

/** The window of a condition, or the one it is compared with. */
export function metricWindowFor(input: {
  window: MetricWindow;
  now: number;
  timezone?: string;
  compareTo?: Exclude<MetricComparison, "value">;
}): QueryWindow {
  const { window, compareTo } = input;
  const nowMs = Math.max(0, Math.trunc(input.now)) * 1000;
  const timeZone = cleanTimezone(input.timezone);
  let startMs: number;
  let endExclusiveMs: number;
  if (window.kind === "rolling") {
    const width = window.hours * HOUR_MS;
    endExclusiveMs =
      compareTo === "previous_period"
        ? nowMs - width
        : compareTo === "same_period_last_week"
          ? shiftLocalDays(nowMs, -7, timeZone)
          : nowMs;
    startMs = endExclusiveMs - width;
  } else {
    // "Same period last week" is only offered for single days.
    const back =
      compareTo === "previous_period"
        ? 1
        : compareTo === "same_period_last_week"
          ? 7
          : 0;
    startMs = calendarStart(window.unit, nowMs, back + 1, timeZone);
    endExclusiveMs = calendarStart(window.unit, nowMs, back, timeZone);
  }
  return {
    startMs: Math.max(0, startMs),
    endExclusiveMs: Math.max(1, endExclusiveMs),
    nowMs,
    timeZone,
  };
}

function cached<T>(
  store: Map<string, Promise<T>> | undefined,
  key: readonly unknown[],
  load: () => Promise<T>,
): Promise<T> {
  return store
    ? getOrCreateCachedPromise(store, notificationCacheKey(key), load)
    : load();
}

async function loadEventTotal(
  env: Env,
  siteId: string,
  condition: MetricCondition,
  window: QueryWindow,
  cache?: NotificationInvocationCache,
): Promise<number> {
  const { eventName, eventSystem } = condition;
  if (!condition.filter) {
    const counts = await cached(
      cache?.eventCounts,
      [siteId, window.startMs, window.endExclusiveMs],
      async () =>
        (await readUnfilteredEventCounts(env, siteId, window)) ??
        new Map<number, number>(),
    );
    if (!eventName) {
      return [...counts.values()].reduce((sum, count) => sum + count, 0);
    }
    const id = eventSystem
      ? systemEventId(eventName)
      : await readEventNameId(env, siteId, eventName);
    return id === null ? 0 : (counts.get(id) ?? 0);
  }
  return cached(
    cache?.eventTotals,
    [
      siteId,
      window.startMs,
      window.endExclusiveMs,
      window.timeZone,
      eventSystem ? "system" : "custom",
      eventName ?? "",
      condition.filter.filterDsl,
    ],
    () =>
      queryEventTotalFromD1(
        env,
        siteId,
        window,
        metricConditionFilter(condition, siteId, window),
        eventName
          ? {
              event: eventSystem
                ? { system: true, name: eventName }
                : eventName,
            }
          : undefined,
      ),
  );
}

/** Read the metric of a condition in one window. Filters always run in SQL. */
export async function loadConditionMetric(
  env: Env,
  input: {
    siteId: string;
    condition: MetricCondition;
    window: QueryWindow;
    cache?: NotificationInvocationCache;
  },
): Promise<MetricReading> {
  const { siteId, condition, window, cache } = input;
  const range = {
    from: Math.floor(window.startMs / 1000),
    to: Math.floor(window.endExclusiveMs / 1000),
  };
  if (condition.metric === "events") {
    const value = await loadEventTotal(env, siteId, condition, window, cache);
    return { value, sample: value, range };
  }
  const { value: overview } = await loadOverviewAggregate(
    env,
    siteId,
    window,
    metricConditionFilter(condition, siteId, window),
    cache,
  );
  const { sessions } = overview;
  if (condition.metric === "bounceRate") {
    return {
      value: sessions > 0 ? (overview.bounces / sessions) * 100 : 0,
      sample: sessions,
      range,
    };
  }
  if (condition.metric === "avgDuration") {
    return {
      value: sessions > 0 ? overview.totalDuration / sessions / 1000 : 0,
      sample: sessions,
      range,
    };
  }
  const value = overview[condition.metric];
  return { value, sample: value, range };
}
