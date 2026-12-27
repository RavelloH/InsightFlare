import {
  aggregate,
  compileD1Query,
  createD1DatabaseClient,
  eq,
  filter,
  limit,
  max,
  param,
  project,
  scan,
  schema,
} from "@/lib/db";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import type {
  FilterDocument,
  QueryWindow,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  queryOverviewAggregate,
  queryTrendAggregate,
} from "@/lib/edge/analytics/providers/d1/internal/overview";
import { queryTopPagesFromD1 } from "@/lib/edge/analytics/providers/d1/internal/pages";
import { queryTopReferrersFromD1 } from "@/lib/edge/analytics/providers/d1/internal/referrers";
import { sitePkForSiteId } from "@/lib/edge/sites/identity-query";
import type { Env } from "@/lib/edge/types";
import type { NotificationChart } from "@/lib/notifications/chart";

import {
  getOrCreateCachedPromise,
  notificationCacheKey,
  type NotificationInvocationCache,
  type NotificationReportCacheKey,
  type NotificationSiteInfo,
} from "./notification-cache";
import { alignedTo, calendarCourse, type TrendCourse } from "./trend-values";

export type NotificationMetric = "views" | "visitors" | "sessions";
export type NotificationReportType =
  "daily" | "weekly" | "monthly" | "quarterly" | "yearly";
export interface NotificationReportRange {
  from: number;
  to: number;
  label: string;
}
export interface ReportData {
  siteName: string;
  siteDomain: string;
  reportType: NotificationReportType;
  range: NotificationReportRange;
  metrics: Record<NotificationMetric, number>;
  /** The same period before this one, unless it could not be read. */
  previous?: Record<NotificationMetric, number>;
  chart?: NotificationChart;
  topPages: Array<{
    path: string;
    views: number;
  }>;
  topReferrers: Array<{
    referrer: string;
    visits: number;
  }>;
}
export type DailyReportData = ReportData;
export function partsInTimezone(date: Date, timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = new Map(
    formatter.formatToParts(date).map((part) => [part.type, part.value]),
  );
  const hour = Number(parts.get("hour") ?? 0);
  return {
    year: Number(parts.get("year") ?? 1970),
    month: Number(parts.get("month") ?? 1),
    day: Number(parts.get("day") ?? 1),
    hour: hour === 24 ? 0 : hour,
    minute: Number(parts.get("minute") ?? 0),
    second: Number(parts.get("second") ?? 0),
  };
}
function timezoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = partsInTimezone(new Date(utcMs), timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - utcMs;
}
export function zonedTimeToUtcMs(input: {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second?: number;
  timeZone: string;
}): number {
  const localAsUtc = Date.UTC(
    input.year,
    input.month - 1,
    input.day,
    input.hour,
    input.minute,
    input.second ?? 0,
  );
  const firstGuess = localAsUtc - timezoneOffsetMs(localAsUtc, input.timeZone);
  const result = localAsUtc - timezoneOffsetMs(firstGuess, input.timeZone);
  // Where clocks skip this local time (midnight, in some zones), one of the two
  // lies before the gap. Take the later one, so a day never starts early.
  return result + timezoneOffsetMs(result, input.timeZone) === localAsUtc
    ? result
    : Math.max(firstGuess, result);
}
export function cleanTimezone(value: unknown): string {
  const timeZone =
    typeof value === "string" && value.trim() ? value.trim() : "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return timeZone;
  } catch {
    return "UTC";
  }
}
function dateLabel(parts: { year: number; month: number; day: number }) {
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}
function rangeLabel(
  startMs: number,
  endExclusiveMs: number,
  timeZone: string,
): string {
  const from = dateLabel(partsInTimezone(new Date(startMs), timeZone));
  const to = dateLabel(
    partsInTimezone(new Date(Math.max(startMs, endExclusiveMs - 1)), timeZone),
  );
  return from === to ? from : `${from} to ${to}`;
}
function previousDayWindow(
  nowMs: number,
  timeZone: string,
): QueryWindow & { label: string } {
  const local = partsInTimezone(new Date(nowMs), timeZone);
  const startToday = zonedTimeToUtcMs({
    year: local.year,
    month: local.month,
    day: local.day,
    hour: 0,
    minute: 0,
    timeZone,
  });
  const startYesterday = zonedTimeToUtcMs({
    year: local.year,
    month: local.month,
    day: local.day - 1,
    hour: 0,
    minute: 0,
    timeZone,
  });
  const yesterdayParts = partsInTimezone(new Date(startYesterday), timeZone);
  return {
    startMs: startYesterday,
    endExclusiveMs: startToday,
    nowMs,
    timeZone,
    label: dateLabel(yesterdayParts),
  };
}
export function notificationReportWindowFor(input: {
  reportType: NotificationReportType;
  now: number;
  timezone?: string;
}): QueryWindow & { label: string } {
  const nowMs = Math.max(0, Math.trunc(input.now)) * 1000;
  const timeZone = cleanTimezone(input.timezone);
  const local = partsInTimezone(new Date(nowMs), timeZone);

  if (input.reportType === "daily") {
    return previousDayWindow(nowMs, timeZone);
  }

  if (input.reportType === "weekly") {
    const dayIndex = new Date(
      Date.UTC(local.year, local.month - 1, local.day),
    ).getUTCDay();
    const daysSinceMonday = (dayIndex + 6) % 7;
    const startThisWeek = zonedTimeToUtcMs({
      year: local.year,
      month: local.month,
      day: local.day - daysSinceMonday,
      hour: 0,
      minute: 0,
      timeZone,
    });
    const startMs = zonedTimeToUtcMs({
      year: local.year,
      month: local.month,
      day: local.day - daysSinceMonday - 7,
      hour: 0,
      minute: 0,
      timeZone,
    });
    const endExclusiveMs = startThisWeek;
    return {
      startMs,
      endExclusiveMs,
      nowMs,
      timeZone,
      label: rangeLabel(startMs, endExclusiveMs, timeZone),
    };
  }

  if (input.reportType === "monthly") {
    const startThisMonth = zonedTimeToUtcMs({
      year: local.year,
      month: local.month,
      day: 1,
      hour: 0,
      minute: 0,
      timeZone,
    });
    const previousMonth = local.month === 1 ? 12 : local.month - 1;
    const previousYear = local.month === 1 ? local.year - 1 : local.year;
    const startMs = zonedTimeToUtcMs({
      year: previousYear,
      month: previousMonth,
      day: 1,
      hour: 0,
      minute: 0,
      timeZone,
    });
    return {
      startMs,
      endExclusiveMs: startThisMonth,
      nowMs,
      timeZone,
      label: `${previousYear}-${String(previousMonth).padStart(2, "0")}`,
    };
  }

  if (input.reportType === "quarterly") {
    const currentQuarterStartMonth = Math.floor((local.month - 1) / 3) * 3 + 1;
    const startThisQuarter = zonedTimeToUtcMs({
      year: local.year,
      month: currentQuarterStartMonth,
      day: 1,
      hour: 0,
      minute: 0,
      timeZone,
    });
    const previousQuarterStartMonth =
      currentQuarterStartMonth === 1 ? 10 : currentQuarterStartMonth - 3;
    const previousQuarterYear =
      currentQuarterStartMonth === 1 ? local.year - 1 : local.year;
    const startMs = zonedTimeToUtcMs({
      year: previousQuarterYear,
      month: previousQuarterStartMonth,
      day: 1,
      hour: 0,
      minute: 0,
      timeZone,
    });
    const quarter = Math.floor((previousQuarterStartMonth - 1) / 3) + 1;
    return {
      startMs,
      endExclusiveMs: startThisQuarter,
      nowMs,
      timeZone,
      label: `${previousQuarterYear} Q${quarter}`,
    };
  }

  const startThisYear = zonedTimeToUtcMs({
    year: local.year,
    month: 1,
    day: 1,
    hour: 0,
    minute: 0,
    timeZone,
  });
  const previousYear = local.year - 1;
  const startMs = zonedTimeToUtcMs({
    year: previousYear,
    month: 1,
    day: 1,
    hour: 0,
    minute: 0,
    timeZone,
  });
  return {
    startMs,
    endExclusiveMs: startThisYear,
    nowMs,
    timeZone,
    label: String(previousYear),
  };
}
export async function loadSiteInfo(
  env: Env,
  siteId: string,
  cache?: NotificationInvocationCache,
): Promise<NotificationSiteInfo | null> {
  if (!cache) return loadSiteInfoUncached(env, siteId);
  return getOrCreateCachedPromise(cache.sites, siteId, () =>
    loadSiteInfoUncached(env, siteId),
  );
}
async function loadSiteInfoUncached(
  env: Env,
  siteId: string,
): Promise<NotificationSiteInfo | null> {
  const sites = scan(schema.sites);
  const matchingSite = filter(sites, eq(sites.columns.id, param(siteId)));
  const query = limit(
    project(matchingSite, {
      name: matchingSite.columns.name,
      domain: matchingSite.columns.domain,
      teamId: matchingSite.columns.team_id,
    }),
    1,
  );
  const row = await createD1DatabaseClient(env.DB).first(
    compileD1Query(query, { tag: "notifications.sites.first" }),
  );
  return row ?? null;
}
export async function loadDailyReportData(
  env: Env,
  input: {
    siteId: string;
    now: number;
    timezone?: string;
    cache?: NotificationInvocationCache;
  },
): Promise<DailyReportData | null> {
  return loadReportData(env, { ...input, reportType: "daily" });
}
export async function loadReportData(
  env: Env,
  input: {
    siteId: string;
    now: number;
    timezone?: string;
    reportType: NotificationReportType;
    cache?: NotificationInvocationCache;
  },
): Promise<ReportData | null> {
  const key = notificationCacheKey([
    input.siteId,
    input.reportType,
    Math.trunc(input.now),
    cleanTimezone(input.timezone),
  ] satisfies NotificationReportCacheKey);
  if (input.cache) {
    return getOrCreateCachedPromise(input.cache.reports, key, () =>
      loadReportDataUncached(env, input),
    );
  }
  return loadReportDataUncached(env, input);
}
const REPORT_INTERVALS = {
  daily: "hour",
  weekly: "day",
  monthly: "day",
  quarterly: "week",
  yearly: "month",
} as const satisfies Record<NotificationReportType, string>;

/** The totals of a period and how many visitors came when. */
async function loadReportPeriod(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: NotificationChart["interval"],
): Promise<{
  metrics: ReportData["metrics"];
  course: TrendCourse | null;
}> {
  const { value, detailRows } = await queryOverviewAggregate(
    env,
    siteId,
    window,
    EMPTY_FILTER_DOCUMENT,
    undefined,
    { detailInterval: interval },
  );
  const { views, visitors, sessions } = value;
  const metrics = { views, visitors, sessions };
  try {
    const rows =
      detailRows ??
      (
        await queryTrendAggregate(
          env,
          siteId,
          window,
          interval,
          EMPTY_FILTER_DOCUMENT,
        )
      ).value;
    return {
      metrics,
      course: calendarCourse(rows, window, interval, "visitors"),
    };
  } catch {
    // The numbers are worth sending without the picture.
    return { metrics, course: null };
  }
}

async function loadReportDataUncached(
  env: Env,
  input: {
    siteId: string;
    now: number;
    timezone?: string;
    reportType: NotificationReportType;
    cache?: NotificationInvocationCache;
  },
): Promise<ReportData | null> {
  const site = await loadSiteInfo(env, input.siteId, input.cache);
  if (!site) return null;
  const window = notificationReportWindowFor({
    reportType: input.reportType,
    now: input.now,
    timezone: input.timezone,
  });
  const interval = REPORT_INTERVALS[input.reportType];
  const windowBefore = notificationReportWindowFor({
    reportType: input.reportType,
    now: window.startMs / 1000,
    timezone: input.timezone,
  });
  const [current, before, pages, referrers] = await Promise.all([
    loadReportPeriod(env, input.siteId, window, interval),
    loadReportPeriod(env, input.siteId, windowBefore, interval).catch(
      () => null,
    ),
    queryTopPagesFromD1(
      env,
      input.siteId,
      window,
      5,
      false,
      EMPTY_FILTER_DOCUMENT,
    ),
    queryTopReferrersFromD1(
      env,
      input.siteId,
      window,
      EMPTY_FILTER_DOCUMENT,
      5,
      false,
    ),
  ]);
  return {
    siteName: site.name,
    siteDomain: site.domain,
    reportType: input.reportType,
    range: {
      from: Math.floor(window.startMs / 1000),
      to: Math.floor(window.endExclusiveMs / 1000),
      label: window.label,
    },
    metrics: current.metrics,
    ...(before ? { previous: before.metrics } : {}),
    ...(current.course
      ? {
          chart: {
            kind: "lines",
            metric: "visitors",
            interval,
            timeZone: window.timeZone,
            ...current.course,
            ...(before?.course && before.metrics.visitors > 0
              ? {
                  previous: alignedTo(
                    current.course.values,
                    before.course.values,
                  ),
                }
              : {}),
          },
        }
      : {}),
    topPages: pages.map((row) => ({
      path: row.pathname || "/",
      views: row.views,
    })),
    topReferrers: referrers.map((row) => ({
      referrer: row.referrer || "Direct",
      visits: row.sessions,
    })),
  };
}
export async function loadCumulativeMetricValue(
  env: Env,
  input: {
    siteId: string;
    metric: NotificationMetric;
    now: number;
    timezone?: string;
    cache?: NotificationInvocationCache;
  },
): Promise<number> {
  const nowMs = Math.max(0, Math.trunc(input.now)) * 1000;
  const window = {
    startMs: 0,
    endExclusiveMs: Math.max(1, nowMs),
    nowMs,
    timeZone: cleanTimezone(input.timezone),
  } satisfies QueryWindow;
  const key = notificationCacheKey([
    input.siteId,
    input.metric,
    Math.trunc(nowMs),
    window.timeZone,
  ]);
  if (input.cache) {
    return getOrCreateCachedPromise(input.cache.cumulativeMetrics, key, () =>
      loadCumulativeMetricValueUncached(env, input, window),
    );
  }
  return loadCumulativeMetricValueUncached(env, input, window);
}
async function loadCumulativeMetricValueUncached(
  env: Env,
  input: {
    siteId: string;
    metric: NotificationMetric;
    cache?: NotificationInvocationCache;
  },
  window: QueryWindow,
): Promise<number> {
  const overview = await loadOverviewAggregate(
    env,
    input.siteId,
    window,
    EMPTY_FILTER_DOCUMENT,
    input.cache,
  );
  return overview.value[input.metric];
}
export async function loadSiteLastSeenAt(
  env: Env,
  siteId: string,
  cache?: NotificationInvocationCache,
): Promise<number | null> {
  if (cache) {
    return getOrCreateCachedPromise(cache.lastSeenAt, siteId, () =>
      loadSiteLastSeenAtUncached(env, siteId),
    );
  }
  return loadSiteLastSeenAtUncached(env, siteId);
}
async function loadSiteLastSeenAtUncached(
  env: Env,
  siteId: string,
): Promise<number | null> {
  const visits = scan(schema.visits);
  const matchingVisits = filter(
    visits,
    eq(visits.columns.site_pk, sitePkForSiteId(siteId)),
  );
  const query = aggregate(matchingVisits, {
    groupBy: {},
    aggregates: {
      lastSeenAt: max(matchingVisits.columns.last_activity_at),
    },
  });
  const row = await createD1DatabaseClient(env.DB).first(
    compileD1Query(query, { tag: "notifications.visits.first" }),
  );
  const value = Number(row?.lastSeenAt ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value / 1000) : null;
}
export async function loadOverviewAggregate(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  cache?: NotificationInvocationCache,
) {
  if (!cache) return queryOverviewAggregate(env, siteId, window, filters);
  const key = notificationCacheKey([
    siteId,
    window.startMs,
    window.endExclusiveMs,
    window.nowMs,
    window.timeZone,
    filters,
  ]);
  return getOrCreateCachedPromise(cache.overviews, key, () =>
    queryOverviewAggregate(env, siteId, window, filters),
  );
}
