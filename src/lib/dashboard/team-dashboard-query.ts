import { keepPreviousData, queryOptions } from "@tanstack/react-query";

import {
  addZonedInterval,
  startOfZonedInterval,
} from "@/lib/analytics/time-zone";
import { withFilters } from "@/lib/dashboard/client/utils";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { SiteData } from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract";

import type { RangePreset, TimeWindow } from "./query-state";
export interface TeamDashboardOverview {
  views: number;
  sessions: number;
  visitors: number;
  bounces: number;
  totalDurationMs: number;
  avgDurationMs: number;
  bounceRate: number;
  approximateVisitors: boolean;
}
export interface TeamDashboardSite extends SiteData {
  overview: TeamDashboardOverview;
  /** Optional for compatibility with snapshots from older server versions. */
  previousOverview?: TeamDashboardOverview;
  changeRates: Record<
    | "views"
    | "visitors"
    | "sessions"
    | "bounceRate"
    | "avgDurationMs"
    | "pagesPerSession",
    number | null
  >;
}
export interface TeamDashboardTrendBucket {
  bucket: number;
  timestampMs: number;
  sites: readonly {
    readonly siteId: string;
    readonly views: number;
    readonly visitors: number;
  }[];
}
export interface TeamDashboardData {
  sites: readonly TeamDashboardSite[];
  trend: readonly TeamDashboardTrendBucket[];
}
export type TeamDashboardWindow = Pick<
  TimeWindow,
  "from" | "to" | "interval" | "timeZone"
>;
export interface TeamDashboardSnapshot {
  data: TeamDashboardData;
  window: TeamDashboardWindow;
  range: RangePreset;
  fetchedAt: number;
}
export interface DeferredSidebarTeamSnapshot {
  teamId: string;
  window: TeamDashboardWindow;
  promise: Promise<TeamDashboardSnapshot | null>;
}
const consumedSidebarSnapshots = new WeakSet<object>();
const SIDEBAR_HANDOFF_FRESH_MS = 15_000;
const sidebarHandoffExpiry = new WeakMap<object, number>();

/** Observe the stream when the client shell receives it, even if the sidebar
 * is collapsed. A pending stream can finish independently; a resolved,
 * unclaimed stream is not a second cache. Never compare server and browser
 * wall clocks or renew a previous handoff on a rerender. */
export function trackSidebarTeamSnapshot(
  deferred: DeferredSidebarTeamSnapshot | null | undefined,
): void {
  if (!deferred || sidebarHandoffExpiry.has(deferred.promise)) return;
  sidebarHandoffExpiry.set(deferred.promise, Infinity);
  const settle = () => {
    sidebarHandoffExpiry.set(
      deferred.promise,
      performance.now() + SIDEBAR_HANDOFF_FRESH_MS,
    );
  };
  void deferred.promise.then(settle, settle);
}

/** Only an exact, still available team/window may claim a streamed snapshot.
 * fetchedAt remains the server's data timestamp, not a handoff deadline. */
export function takeSidebarTeamSnapshot(
  deferred: DeferredSidebarTeamSnapshot | null | undefined,
  teamId: string,
  window: TeamDashboardWindow,
): Promise<TeamDashboardSnapshot | null> | undefined {
  if (
    !deferred ||
    deferred.teamId !== teamId ||
    !sameTeamDashboardWindow(deferred.window, window) ||
    consumedSidebarSnapshots.has(deferred.promise) ||
    performance.now() >= (sidebarHandoffExpiry.get(deferred.promise) ?? 0)
  )
    return undefined;
  consumedSidebarSnapshots.add(deferred.promise);
  return deferred.promise;
}
export interface TeamTrafficPoint {
  timestampMs: number;
  views: number;
  visitors: number;
}
export interface TeamAggregateTrendPoint {
  timestampMs: number;
  sites: Array<{ siteId: string; views: number; visitors: number }>;
}
function intervalStepMs(interval: TeamDashboardWindow["interval"]): number {
  if (interval === "minute") return 60_000;
  if (interval === "hour") return 60 * 60_000;
  if (interval === "day") return 24 * 60 * 60_000;
  if (interval === "week") return 7 * 24 * 60 * 60_000;
  return 30 * 24 * 60 * 60_000;
}
function safeCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}
function bucketStarts(
  window: TeamDashboardWindow,
  firstDataTimestamp?: number,
): number[] {
  const starts: number[] = [];
  let current = startOfZonedInterval(
    window.from > 0 ? window.from : (firstDataTimestamp ?? window.from),
    window.interval,
    window.timeZone,
  );
  const endExclusive = Number.isFinite(window.to)
    ? Math.max(current, window.to)
    : current;
  const hardLimit = 2000;

  for (let index = 0; index < hardLimit && current < endExclusive; index += 1) {
    starts.push(current);
    let next = addZonedInterval(current, window.interval, window.timeZone);
    if (!Number.isFinite(next) || next <= current) {
      next = current + intervalStepMs(window.interval);
    }
    current = next;
  }
  return starts;
}
export function teamDashboardQueryKey(
  teamId: string,
  window: TeamDashboardWindow,
  filters?: FilterDocument,
) {
  return [
    "dashboard",
    "team-dashboard",
    teamId,
    window.from,
    window.to,
    window.interval,
    window.timeZone,
    ...(filters?.root ? [filterQueryKey(filters)] : []),
  ] as const;
}
export function sameTeamDashboardWindow(
  left: TeamDashboardWindow,
  right: TeamDashboardWindow,
): boolean {
  return (
    left.from === right.from &&
    left.to === right.to &&
    left.interval === right.interval &&
    left.timeZone === right.timeZone
  );
}
export async function fetchTeamDashboard(
  teamId: string,
  window: TeamDashboardWindow,
  signal?: AbortSignal,
  filters?: FilterDocument,
): Promise<TeamDashboardData> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(
    withFilters(
      {
        teamId,
        from: window.from,
        to: window.to,
        interval: window.interval,
        timeZone: window.timeZone,
      },
      filters,
    ),
  )) {
    if (value != null) params.set(key, String(value));
  }
  const url = `/api/private/team-dashboard?${params}`;
  type Payload = { ok: boolean; data?: Partial<TeamDashboardData> };
  let payload: Payload;
  if (
    import.meta.env.VITE_DEMO_MODE === "1" &&
    typeof window !== "undefined" &&
    teamId.startsWith("demo-team-")
  ) {
    const { fetchDemoBrowserJson } =
      await import("@/lib/demo/transport/client");
    payload = await fetchDemoBrowserJson<Payload>(url, signal);
  } else {
    const response = await fetch(url, {
      method: "GET",
      credentials: "include",
      signal,
    });
    if (!response.ok) throw new Error("fetch_team_dashboard_failed");
    payload = (await response.json()) as Payload;
  }
  if (!payload.ok || !payload.data)
    throw new Error("fetch_team_dashboard_failed");
  return {
    sites: Array.isArray(payload.data.sites) ? payload.data.sites : [],
    trend: Array.isArray(payload.data.trend) ? payload.data.trend : [],
  };
}
export function teamDashboardQueryOptions(input: {
  teamId: string;
  window: TeamDashboardWindow;
  range?: RangePreset;
  snapshot?: TeamDashboardSnapshot | null;
  readDeferredSnapshot?: () =>
    Promise<TeamDashboardSnapshot | null> | undefined;
  enabled?: boolean;
  retainInFlight?: boolean;
  filters?: FilterDocument;
  /** Custom dashboards may share their bounded client-side read budget. */
  schedule?: <T>(signal: AbortSignal, run: () => Promise<T>) => Promise<T>;
}) {
  const filtered = Boolean(input.filters?.root);
  const initialSnapshot =
    !filtered &&
    input.snapshot &&
    sameTeamDashboardWindow(input.snapshot.window, input.window)
      ? input.snapshot
      : null;
  return queryOptions({
    queryKey: teamDashboardQueryKey(input.teamId, input.window, input.filters),
    queryFn: async (context) => {
      const deferred = filtered ? undefined : input.readDeferredSnapshot?.();
      if (deferred) {
        const snapshot = await deferred.catch(() => null);
        if (
          snapshot &&
          sameTeamDashboardWindow(snapshot.window, input.window)
        ) {
          return snapshot;
        }
      }
      // Route prefetch should survive transient observer detach/reattach
      // during navigation. Do not consume the query abort signal while
      // joining an already-running server snapshot, either.
      const signal = input.retainInFlight ? undefined : context.signal;
      const read = () =>
        fetchTeamDashboard(input.teamId, input.window, signal, input.filters);
      return {
        data: await (input.schedule && signal
          ? input.schedule(signal, read)
          : read()),
        window: input.window,
        range: input.range ?? "30d",
        fetchedAt: Date.now(),
      };
    },
    enabled: input.enabled ?? Boolean(input.teamId),
    initialData: initialSnapshot ?? undefined,
    initialDataUpdatedAt: initialSnapshot?.fetchedAt,
    placeholderData: filtered || input.schedule ? undefined : keepPreviousData,
  });
}
export function buildTeamAggregateTrend(
  trend: readonly TeamDashboardTrendBucket[],
  window: TeamDashboardWindow,
): TeamAggregateTrendPoint[] {
  const firstDataTimestamp = trend.reduce<number | undefined>(
    (earliest, point) =>
      earliest === undefined
        ? point.timestampMs
        : Math.min(earliest, point.timestampMs),
    undefined,
  );
  const timeline = new Map<
    number,
    {
      timestampMs: number;
      sites: Map<string, { views: number; visitors: number }>;
    }
  >(
    bucketStarts(window, firstDataTimestamp).map((timestampMs) => [
      timestampMs,
      { timestampMs, sites: new Map() },
    ]),
  );

  for (const point of trend) {
    const bucket = startOfZonedInterval(
      point.timestampMs,
      window.interval,
      window.timeZone,
    );
    const target = timeline.get(bucket) ?? {
      timestampMs: bucket,
      sites: new Map(),
    };
    for (const sitePoint of point.sites) {
      const previous = target.sites.get(sitePoint.siteId) ?? {
        views: 0,
        visitors: 0,
      };
      target.sites.set(sitePoint.siteId, {
        views: previous.views + safeCount(sitePoint.views),
        visitors: previous.visitors + safeCount(sitePoint.visitors),
      });
    }
    timeline.set(bucket, target);
  }

  return [...timeline.values()]
    .sort((left, right) => left.timestampMs - right.timestampMs)
    .map((point) => ({
      timestampMs: point.timestampMs,
      sites: [...point.sites].map(([siteId, value]) => ({ siteId, ...value })),
    }));
}
export function buildTeamSiteTrends(
  siteIds: readonly string[],
  trend: readonly TeamDashboardTrendBucket[],
  window: TeamDashboardWindow,
): Record<string, TeamTrafficPoint[]> {
  const firstDataTimestamp = trend.reduce<number | undefined>(
    (earliest, point) =>
      earliest === undefined
        ? point.timestampMs
        : Math.min(earliest, point.timestampMs),
    undefined,
  );
  const starts = bucketStarts(window, firstDataTimestamp);
  const bySite = new Map<string, Map<number, TeamTrafficPoint>>();
  for (const siteId of siteIds) {
    bySite.set(
      siteId,
      new Map(
        starts.map((timestampMs) => [
          timestampMs,
          { timestampMs, views: 0, visitors: 0 },
        ]),
      ),
    );
  }

  for (const point of trend) {
    const bucket = startOfZonedInterval(
      point.timestampMs,
      window.interval,
      window.timeZone,
    );
    for (const sitePoint of point.sites) {
      const site = bySite.get(sitePoint.siteId);
      if (!site) continue;
      const current = site.get(bucket) ?? {
        timestampMs: bucket,
        views: 0,
        visitors: 0,
      };
      current.views += safeCount(sitePoint.views);
      current.visitors += safeCount(sitePoint.visitors);
      site.set(bucket, current);
    }
  }

  return Object.fromEntries(
    [...bySite].map(([siteId, points]) => [
      siteId,
      [...points.values()].sort(
        (left, right) => left.timestampMs - right.timestampMs,
      ),
    ]),
  );
}

// Compact sidebar charts have no axes or tooltip for individual buckets.
// With no positive counts their rendered paths are empty regardless of range.
const EMPTY_SIDEBAR_TRENDS: Record<string, TeamTrafficPoint[]> = {};
export function buildSidebarSiteTrends(
  siteIds: readonly string[],
  trend: readonly TeamDashboardTrendBucket[] | undefined,
  window: TeamDashboardWindow,
  visible: boolean,
): Record<string, TeamTrafficPoint[]> {
  if (!visible || !trend?.length || siteIds.length === 0)
    return EMPTY_SIDEBAR_TRENDS;
  const activeIds = new Set<string>();
  for (const bucket of trend) {
    for (const point of bucket.sites) {
      if (safeCount(point.views) > 0 || safeCount(point.visitors) > 0)
        activeIds.add(point.siteId);
    }
  }
  const chartSiteIds = siteIds.filter((id) => activeIds.has(id));
  if (chartSiteIds.length === 0) return EMPTY_SIDEBAR_TRENDS;
  return buildTeamSiteTrends(chartSiteIds, trend, window);
}
