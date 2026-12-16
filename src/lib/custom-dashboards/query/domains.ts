import type { TeamDashboardData } from "@/lib/dashboard/team-dashboard-query";
import type {
  EventsSummaryData,
  EventsTrendData,
  GoalSummaryData,
  GoalTimeseriesData,
  OverviewData,
  OverviewDetailPoint,
  OverviewMetrics,
  PerformanceData,
  PerformanceMetricKey,
} from "@/lib/dashboard-api/contract/types";

import type { ScalarSeries, SeriesPoint } from "./traffic";

/**
 * Projections from existing private endpoints onto the dashboard's scalar /
 * series shapes. Every function returns null for definitions it does not
 * own, and null values (not zero) where a statistic has no sample.
 */

export const EVENT_DEFINITIONS = [
  "event.count",
  "event.types",
  "event.sessions",
  "event.visitors",
  "event.avg-per-session",
] as const;

export function isEventDefinition(id: string): boolean {
  return (EVENT_DEFINITIONS as readonly string[]).includes(id);
}

const EVENT_TOTAL: Record<string, keyof EventsSummaryData["summary"]> = {
  "event.count": "events",
  "event.types": "eventTypes",
  "event.sessions": "sessions",
  "event.visitors": "visitors",
  "event.avg-per-session": "avgEventsPerSession",
};

/** Only total event counts have a per-bucket series. */
export function eventHasSeries(id: string): boolean {
  return id === "event.count";
}

export function projectEvents(
  definitionId: string,
  current: EventsSummaryData | undefined,
  reference: EventsSummaryData | undefined,
  trend: EventsTrendData | undefined,
): ScalarSeries | null {
  const key = EVENT_TOTAL[definitionId];
  if (!key || !current) return null;
  return {
    value: current.summary[key] ?? null,
    reference: reference ? (reference.summary[key] ?? null) : null,
    points:
      eventHasSeries(definitionId) && trend
        ? trend.data.map((point) => ({
            timestampMs: point.timestampMs,
            value: point.totalEvents,
          }))
        : [],
  };
}

export const GOAL_DEFINITIONS = [
  "goal.conversion-rate",
  "goal.converted",
  "goal.total",
] as const;

export function isGoalDefinition(id: string): boolean {
  return (GOAL_DEFINITIONS as readonly string[]).includes(id);
}

export type GoalBasis = "sessions" | "visitors";

export function goalBasis(value: unknown): GoalBasis {
  return value === "visitors" ? "visitors" : "sessions";
}

const GOAL_FIELD = {
  "goal.conversion-rate": "conversionRate",
  "goal.converted": "converted",
  "goal.total": "total",
} as const;

export function projectGoal(
  definitionId: string,
  basis: GoalBasis,
  current: GoalSummaryData | undefined,
  reference: GoalSummaryData | undefined,
  series: GoalTimeseriesData | undefined,
): ScalarSeries | null {
  const field = GOAL_FIELD[definitionId as keyof typeof GOAL_FIELD];
  if (!field || !current) return null;
  const read = (metric: {
    total: number;
    converted: number;
    conversionRate: number;
  }) =>
    field === "conversionRate" && metric.total === 0 ? null : metric[field];
  return {
    value: read(current.data.summary[basis]),
    reference: reference ? read(reference.data.summary[basis]) : null,
    points: (series?.data.timeseries ?? []).flatMap((point) => {
      const value = read(point[basis]);
      return value === null ? [] : [{ timestampMs: point.timestampMs, value }];
    }),
  };
}

export const PERFORMANCE_METRICS: readonly PerformanceMetricKey[] = [
  "ttfb",
  "fcp",
  "lcp",
  "inp",
  "cls",
];
export type PerformanceStatistic = "avg" | "p50" | "p75" | "p95";
export const PERFORMANCE_STATISTICS: readonly PerformanceStatistic[] = [
  "p75",
  "p50",
  "p95",
  "avg",
];

export function performanceMetric(id: string): PerformanceMetricKey | null {
  const key = id.startsWith("performance.") ? id.slice(12) : "";
  return (PERFORMANCE_METRICS as readonly string[]).includes(key)
    ? (key as PerformanceMetricKey)
    : null;
}

export function performanceStatistic(value: unknown): PerformanceStatistic {
  return (PERFORMANCE_STATISTICS as readonly unknown[]).includes(value)
    ? (value as PerformanceStatistic)
    : "p75";
}

export function projectPerformance(
  definitionId: string,
  statistic: PerformanceStatistic,
  current: PerformanceData | undefined,
  reference: PerformanceData | undefined,
): ScalarSeries | null {
  const metric = performanceMetric(definitionId);
  if (!metric || !current) return null;
  const read = (data: PerformanceData) => {
    const summary = data.summaries[metric];
    return summary && summary.samples > 0 ? (summary[statistic] ?? null) : null;
  };
  return {
    value: read(current),
    reference: reference ? read(reference) : null,
    points: (current.trends[metric] ?? []).flatMap((point) => {
      const value = point.samples > 0 ? point[statistic] : null;
      return value === null || value === undefined
        ? []
        : [{ timestampMs: point.timestampMs, value }];
    }),
  };
}

/**
 * Team totals sum each site's own distinct counts (a visitor of two sites
 * counts twice); ratios are recomputed from the summed parts. The team
 * endpoint only has per-bucket views and visitors.
 */
export function projectTeamTraffic(
  definitionId: string,
  data: TeamDashboardData | undefined,
): ScalarSeries | null {
  if (!data) return null;
  const sum = (pick: "overview" | "previousOverview") => {
    const totals = {
      views: 0,
      sessions: 0,
      visitors: 0,
      bounces: 0,
      totalDurationMs: 0,
    };
    let present = false;
    for (const site of data.sites) {
      const overview = site[pick];
      if (!overview) continue;
      present = true;
      totals.views += overview.views;
      totals.sessions += overview.sessions;
      totals.visitors += overview.visitors;
      totals.bounces += overview.bounces;
      totals.totalDurationMs += overview.totalDurationMs;
    }
    return present ? totals : null;
  };
  const value = (totals: ReturnType<typeof sum>): number | null => {
    if (!totals) return null;
    switch (definitionId) {
      case "traffic.views":
        return totals.views;
      case "traffic.sessions":
        return totals.sessions;
      case "traffic.visitors":
        return totals.visitors;
      case "traffic.bounces":
        return totals.bounces;
      case "traffic.bounce-rate":
        return totals.sessions > 0 ? totals.bounces / totals.sessions : null;
      case "traffic.avg-duration":
        return totals.sessions > 0
          ? totals.totalDurationMs / totals.sessions
          : null;
      case "traffic.views-per-session":
        return totals.sessions > 0 ? totals.views / totals.sessions : null;
      default:
        return null;
    }
  };
  if (value(sum("overview")) === null && !teamTrafficSupported(definitionId))
    return null;
  const measure =
    definitionId === "traffic.views"
      ? "views"
      : definitionId === "traffic.visitors"
        ? "visitors"
        : null;
  return {
    value: value(sum("overview")),
    reference: value(sum("previousOverview")),
    points: measure
      ? data.trend.map((bucket) => ({
          timestampMs: bucket.timestampMs,
          value: bucket.sites.reduce((total, site) => total + site[measure], 0),
        }))
      : [],
  };
}

export function teamTrafficSupported(definitionId: string): boolean {
  return [
    "traffic.views",
    "traffic.sessions",
    "traffic.visitors",
    "traffic.bounces",
    "traffic.bounce-rate",
    "traffic.avg-duration",
    "traffic.views-per-session",
  ].includes(definitionId);
}

/**
 * Several sites' overview responses as one: counts are summed (each site's
 * own distinct counts, like team totals), average duration is derived from
 * total duration and sessions, and the per-bucket detail is summed by timestamp. Returns null
 * unless every site answered, so a partial set never looks complete.
 */
export function mergeOverviews(
  responses: readonly (OverviewData | undefined)[],
): OverviewData | null {
  if (responses.length === 0 || responses.some((response) => !response))
    return null;
  const all = responses as OverviewData[];
  type Summable = Pick<
    OverviewMetrics,
    | "views"
    | "sessions"
    | "visitors"
    | "bounces"
    | "totalDurationMs"
    | "avgDurationMs"
  >;
  const sum = (list: readonly Summable[]): OverviewMetrics => {
    const views = list.reduce((total, item) => total + item.views, 0);
    const sessions = list.reduce((total, item) => total + item.sessions, 0);
    const bounces = list.reduce((total, item) => total + item.bounces, 0);
    return {
      views,
      sessions,
      visitors: list.reduce((total, item) => total + item.visitors, 0),
      bounces,
      totalDurationMs: list.reduce(
        (total, item) => total + item.totalDurationMs,
        0,
      ),
      avgDurationMs:
        sessions > 0
          ? list.reduce((total, item) => total + item.totalDurationMs, 0) /
            sessions
          : 0,
      bounceRate: sessions > 0 ? bounces / sessions : 0,
    };
  };
  const previous = all.map((response) => response.previousData);
  const buckets = new Map<number, OverviewDetailPoint[]>();
  for (const response of all)
    for (const point of response.detail?.data ?? []) {
      const list = buckets.get(point.timestampMs) ?? [];
      list.push(point);
      buckets.set(point.timestampMs, list);
    }
  return {
    ok: true,
    data: sum(all.map((response) => response.data)),
    previousData: previous.every(Boolean)
      ? sum(previous as OverviewMetrics[])
      : undefined,
    detail: {
      interval: all[0]?.detail?.interval ?? "day",
      data: [...buckets.entries()]
        .sort(([a], [b]) => a - b)
        .map(([timestampMs, points], bucket) => {
          const merged = sum(points);
          return {
            bucket,
            timestampMs,
            views: merged.views,
            visitors: merged.visitors,
            sessions: merged.sessions,
            bounces: merged.bounces,
            totalDurationMs: merged.totalDurationMs,
            avgDurationMs: merged.avgDurationMs,
            source: "detail" as const,
          };
        }),
    },
  };
}

/** The window right before `window`, with the same length. */
export function previousWindow<T extends { from: number; to: number }>(
  window: T,
): T {
  const length = window.to - window.from;
  return { ...window, from: window.from - length, to: window.from };
}

export interface HeatmapCell {
  readonly day: number;
  readonly hour: number;
  readonly value: number;
}

/**
 * Day-of-week × hour matrix from hourly overview buckets, in the dashboard
 * time zone. Only additive measures (views, sessions) are summed across
 * days; distinct visitors per hour cannot be added without double counting.
 */
export function hourlyMatrix(
  points: readonly Pick<
    OverviewDetailPoint,
    "timestampMs" | "views" | "sessions"
  >[],
  measure: "views" | "sessions",
  timeZone: string,
): HeatmapCell[] {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "numeric",
    hourCycle: "h23",
  });
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const grid = new Map<string, number>();
  for (const point of points) {
    const formatted = parts.formatToParts(new Date(point.timestampMs));
    const day = days.indexOf(
      formatted.find((part) => part.type === "weekday")?.value ?? "",
    );
    const hour = Number(formatted.find((part) => part.type === "hour")?.value);
    if (day < 0 || !Number.isInteger(hour)) continue;
    const key = `${day}:${hour}`;
    grid.set(key, (grid.get(key) ?? 0) + point[measure]);
  }
  const cells: HeatmapCell[] = [];
  for (let day = 0; day < 7; day++)
    for (let hour = 0; hour < 24; hour++)
      cells.push({ day, hour, value: grid.get(`${day}:${hour}`) ?? 0 });
  return cells;
}

export type { SeriesPoint };

export interface TeamSiteRow {
  readonly key: string;
  readonly label: string;
  readonly views: number;
  readonly visitors: number;
  readonly sessions: number;
}

/**
 * The team snapshot broken down by member site, largest first. Sites
 * without a reading for the window are left out rather than shown as zero.
 */
export function teamSiteRows(
  data: TeamDashboardData | undefined,
  measure: "views" | "visitors" | "sessions",
): TeamSiteRow[] {
  return (data?.sites ?? [])
    .filter((site) => site.overview)
    .map((site) => ({
      key: site.id,
      label: site.name,
      views: site.overview.views,
      visitors: site.overview.visitors,
      sessions: site.overview.sessions,
    }))
    .sort((a, b) => b[measure] - a[measure]);
}
