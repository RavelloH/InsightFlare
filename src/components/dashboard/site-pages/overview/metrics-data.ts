import { useEffect, useMemo, useRef, useState } from "react";
import { type MetricAreaPoint } from "@insightflare/product-ui/charts";
import {
  keepPreviousData,
  queryOptions,
  useQuery,
} from "@tanstack/react-query";

import { useRealtimeChannelSelector } from "@/hooks/use-realtime-channel";
import { fetchOverview, fetchTrend } from "@/lib/dashboard/client/data/index";
import { useLiveSearchParams } from "@/lib/dashboard/client/history";
import {
  type DashboardComparisonQuery,
  resolveDashboardComparisonQuery,
} from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import {
  resolveTimeWindow,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import type { OverviewData, TrendData } from "@/lib/dashboard-api/client/edge";
import { type FilterDocument } from "@/lib/filter-contract/index";
import type { AppMessages } from "@/lib/i18n/messages";
import {
  beginObservedOverviewViews,
  type RealtimeActivityUpdate,
  subscribeRealtimeActivity,
} from "@/lib/realtime/client";
import {
  type ObservedDimensionDistribution,
  type ObservedViewsResult,
  selectRealtimeCoverage,
} from "@/lib/realtime/coverage";
import type {
  RealtimeChannelState,
  RealtimeIdentityTrendBucket,
  RealtimeViewsBaseline,
  RealtimeViewsTrendBucket,
} from "@/lib/realtime/types";
import {
  REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS,
  REALTIME_BASELINE_SNAPSHOT_OVERLAP_MS,
  REALTIME_BASELINE_TAIL_MAX_MS,
} from "@/lib/realtime/types";

import {
  emptyOverviewData,
  emptyTrendData,
  fallbackUnlessAborted,
} from "./overview-model";
import {
  type OverviewDataSectionProps,
  type OverviewMetricSeries,
} from "./types";
export function buildOverviewMetricSeries(
  detailSeries: TrendData["data"],
): OverviewMetricSeries {
  const views: MetricAreaPoint[] = [];
  const visitors: MetricAreaPoint[] = [];
  const sessions: MetricAreaPoint[] = [];
  const bounceRate: MetricAreaPoint[] = [];
  const pagesPerSession: MetricAreaPoint[] = [];
  const avgDuration: MetricAreaPoint[] = [];

  for (const point of detailSeries) {
    const { timestampMs } = point;
    views.push({ timestampMs, value: point.views });
    visitors.push({ timestampMs, value: point.visitors });
    sessions.push({ timestampMs, value: point.sessions });

    if (point.sessions > 0) {
      bounceRate.push({
        timestampMs,
        value: point.bounces / point.sessions,
      });
      pagesPerSession.push({
        timestampMs,
        value: point.views / point.sessions,
      });
    }

    if (point.views > 0) {
      avgDuration.push({ timestampMs, value: point.avgDurationMs });
    }
  }

  return {
    views,
    visitors,
    sessions,
    bounceRate,
    pagesPerSession,
    avgDuration,
  };
}
export function comparisonLabelForQuery(
  messages: AppMessages,
  comparisonQuery: DashboardComparisonQuery | null,
): string {
  return comparisonQuery?.mode === "previous" && !comparisonQuery.filters.root
    ? messages.dashboardHeader.previousPeriod
    : messages.dashboardHeader.compareButton;
}
export function useOverviewComparisonQuery(
  timeWindow: TimeWindow,
  filters: FilterDocument,
  enabled = true,
): DashboardComparisonQuery | null {
  const searchParams = useLiveSearchParams();
  const searchParamsKey = searchParams.toString();

  return useMemo(
    () =>
      enabled
        ? resolveDashboardComparisonQuery(
            new URLSearchParams(searchParamsKey),
            timeWindow,
            filters,
          )
        : null,
    [enabled, filters, searchParamsKey, timeWindow],
  );
}
/** An explicit memory-only capture intent for an already necessary client read.
 * The owner must be scoped to the current authorized generation and attach its
 * event buffer before returning the intent. No refetch is triggered here.
 */
const GROWING_PRESETS: readonly TimeWindow["preset"][] = [
  "today",
  "thisWeek",
  "thisMonth",
  "thisYear",
  "7d",
  "30d",
  "90d",
  "6m",
  "12m",
];

// The preview lifetime is intentionally bounded; no background repair or
// automatic fresh historical query is allowed after a generation expires.
const OVERVIEW_PREVIEW_MAX_AGE_MS = 5 * 60_000;
const OVERVIEW_PREVIEW_TICK_MS = 1000;

export function resolveObservedOverviewEnd(
  timeWindow: TimeWindow,
  previousEnd: number,
  now: number,
): number | null {
  if (
    !GROWING_PRESETS.includes(timeWindow.preset) ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(previousEnd) ||
    now < previousEnd - 60_000
  )
    return null;
  const current = resolveTimeWindow(timeWindow.preset, now, {
    timeZone: timeWindow.timeZone,
    interval: timeWindow.interval,
  });
  if (current.from !== timeWindow.from) return null;
  return Math.max(previousEnd, now + 1);
}

/** A notice is evidence of received activity, not a count of missing SQL rows. */
export function hasOverviewPageviewActivity(
  update: RealtimeActivityUpdate,
  siteId: string,
  timeWindow: TimeWindow,
  now: number,
): boolean {
  if (update.type !== "events" || !GROWING_PRESETS.includes(timeWindow.preset))
    return false;
  const received = update.events.some(
    (event) =>
      event.siteId === siteId &&
      event.eventKind === "pageview" &&
      Number.isSafeInteger(event.eventAt) &&
      event.eventAt >= timeWindow.from &&
      event.eventAt <= now,
  );
  return (
    received &&
    resolveObservedOverviewEnd(timeWindow, timeWindow.to, now) !== null
  );
}
// Preserve generation identity across equivalent window objects while
// keeping every semantic window field explicit in the hook dependencies.
function useStableObservationWindow({
  preset,
  from,
  to,
  interval,
  timeZone,
}: TimeWindow): TimeWindow {
  return useMemo(
    () => ({ preset, from, to, interval, timeZone }),
    [preset, from, to, interval, timeZone],
  );
}
export function useOverviewActivityNotice({
  siteId,
  window: inputWindow,
  filters,
  comparisonQuery,
  authorizationScope,
  snapshotUpdatedAt,
  enabled,
}: {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  comparisonQuery: DashboardComparisonQuery | null;
  authorizationScope?: string;
  snapshotUpdatedAt: number;
  enabled: boolean;
}) {
  const timeWindow = useStableObservationWindow(inputWindow);
  const eligible =
    enabled &&
    Boolean(authorizationScope) &&
    Boolean(siteId) &&
    !siteId.startsWith("public:") &&
    import.meta.env.VITE_DEMO_MODE !== "1" &&
    !comparisonQuery &&
    filters.root === null &&
    GROWING_PRESETS.includes(timeWindow.preset) &&
    snapshotUpdatedAt > 0;
  const scope = JSON.stringify([
    authorizationScope,
    siteId,
    filterQueryKey(filters),
    timeWindow.preset,
    timeWindow.from,
    timeWindow.to,
    timeWindow.interval,
    timeWindow.timeZone,
    snapshotUpdatedAt,
    eligible,
  ]);
  const token = useMemo(() => ({ scope }), [scope]);
  const [notice, setNotice] = useState<{
    token: typeof token;
    phase: "observed" | "dismissed" | "gap";
  } | null>(null);
  useEffect(() => {
    if (!eligible) return;
    let active = true,
      observed = false;
    const unsubscribe = subscribeRealtimeActivity(siteId, (update) => {
      if (!active) return;
      if (update.type === "gap") {
        observed = false;
        setNotice((previous) =>
          previous?.token === token && previous.phase === "observed"
            ? { token, phase: "gap" }
            : previous,
        );
        return;
      }
      if (observed) return;
      if (hasOverviewPageviewActivity(update, siteId, timeWindow, Date.now())) {
        observed = true;
        setNotice((previous) =>
          previous?.token === token && previous.phase === "dismissed"
            ? previous
            : { token, phase: "observed" },
        );
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [token, eligible, siteId, timeWindow]);
  return {
    visible: eligible && notice?.token === token && notice.phase === "observed",
    dismiss: () => setNotice({ token, phase: "dismissed" }),
  };
}

export type OverviewBaselineIntent = {
  tailFromMs: number;
  isCurrent: () => boolean;
  consume: (baseline: RealtimeViewsBaseline | null) => void;
};
function stripViewsBaseline(response: OverviewData): OverviewData {
  if (!("viewsBaseline" in response)) return response;
  const { viewsBaseline: _baseline, ...ordinary } = response;
  return ordinary;
}
export function overviewSummaryQueryOptions({
  siteId,
  window: timeWindow,
  filters,
  comparisonQuery,
  transport,
  queryEnabled = true,
  takeBaselineIntent,
}: Pick<
  OverviewDataSectionProps,
  "siteId" | "window" | "filters" | "transport" | "queryEnabled"
> & {
  comparisonQuery: DashboardComparisonQuery | null;
  takeBaselineIntent?: () => OverviewBaselineIntent | undefined;
}) {
  const filtersKey = filterQueryKey(filters);
  const comparisonFiltersKey = comparisonQuery
    ? filterQueryKey(comparisonQuery.filters)
    : "none";
  const comparisonKey = comparisonQuery
    ? [
        comparisonQuery.mode,
        comparisonQuery.window.from,
        comparisonQuery.window.to,
        comparisonQuery.window.interval,
        comparisonQuery.window.timeZone,
        comparisonFiltersKey,
      ]
    : ["none"];

  const resolveTrendData = async (
    overview: OverviewData,
    trendWindow: TimeWindow,
    trendFilters: FilterDocument,
    signal: AbortSignal,
  ): Promise<TrendData> => {
    if (overview.detail) {
      return {
        ok: overview.ok,
        interval: overview.detail.interval,
        data: overview.detail.data,
      };
    }

    return fetchTrend(siteId, trendWindow, trendFilters, {
      signal,
      ...(transport ? { transport } : {}),
    }).catch((error) =>
      fallbackUnlessAborted(error, () => emptyTrendData(trendWindow.interval)),
    );
  };

  return queryOptions({
    queryKey: [
      "dashboard",
      "overview-summary",
      siteId,
      timeWindow.from,
      timeWindow.to,
      timeWindow.interval,
      timeWindow.timeZone,
      filtersKey,
      "comparison",
      ...comparisonKey,
    ],
    queryFn: async ({ signal }) => {
      if (comparisonQuery) {
        const [currentResponse, comparisonResponse] = await Promise.all([
          fetchOverview(siteId, timeWindow, filters, {
            includeChange: false,
            includeDetail: true,
            signal,
            ...(transport ? { transport } : {}),
          }).catch((error) => fallbackUnlessAborted(error, emptyOverviewData)),
          fetchOverview(
            siteId,
            comparisonQuery.window,
            comparisonQuery.filters,
            {
              includeChange: false,
              includeDetail: true,
              signal,
              ...(transport ? { transport } : {}),
            },
          ).catch((error) => fallbackUnlessAborted(error, emptyOverviewData)),
        ]);
        const current = stripViewsBaseline(currentResponse);
        const comparison = stripViewsBaseline(comparisonResponse);
        const [trend, comparisonTrend] = await Promise.all([
          resolveTrendData(current, timeWindow, filters, signal),
          resolveTrendData(
            comparison,
            comparisonQuery.window,
            comparisonQuery.filters,
            signal,
          ),
        ]);

        return {
          overview: current,
          previousOverview: emptyOverviewData(),
          trendData: trend,
          comparisonOverview: comparison,
          comparisonTrendData: comparisonTrend,
          dataWindow: {
            from: timeWindow.from,
            to: timeWindow.to,
            interval: timeWindow.interval,
            timeZone: timeWindow.timeZone,
          },
        };
      }

      // Do not intercept SSR/deferred reads, comparisons, filtered reads or
      // fixed/sliding windows. Only a real query execution may claim an intent.
      const intent =
        typeof window !== "undefined" &&
        queryEnabled &&
        !transport &&
        !signal.aborted &&
        !siteId.startsWith("public:") &&
        filters.root === null &&
        GROWING_PRESETS.includes(timeWindow.preset)
          ? takeBaselineIntent?.()
          : undefined;
      const now = Date.now();
      const capture =
        intent &&
        intent.isCurrent() &&
        Number.isSafeInteger(intent.tailFromMs) &&
        intent.tailFromMs >= timeWindow.from &&
        intent.tailFromMs < timeWindow.to &&
        timeWindow.to - intent.tailFromMs <= REALTIME_BASELINE_TAIL_MAX_MS &&
        Math.abs(timeWindow.to - now) <= 60_000;
      let settled = false;
      const settleCapture = (baseline: RealtimeViewsBaseline | null) => {
        if (settled) return;
        settled = true;
        if (intent?.isCurrent()) intent.consume(baseline);
      };
      const cancelCapture = () => settleCapture(null);
      if (intent) {
        signal.addEventListener("abort", cancelCapture, { once: true });
        if (signal.aborted) cancelCapture();
      }
      const response = await fetchOverview(siteId, timeWindow, filters, {
        includeChange: true,
        includeDetail: true,
        signal,
        ...(capture
          ? {
              includeViewsBaseline: true,
              viewsBaselineTailFromMs: intent.tailFromMs,
            }
          : transport
            ? { transport }
            : {}),
      })
        .catch((error) => {
          if (
            signal.aborted ||
            (error instanceof Error && error.name === "AbortError")
          ) {
            cancelCapture();
            throw error;
          }
          return emptyOverviewData();
        })
        .finally(() => {
          if (intent) signal.removeEventListener("abort", cancelCapture);
        });
      // Identity-bearing responses must never be returned into Query Cache.
      const current = stripViewsBaseline(response);
      const viewsBaseline = response.viewsBaseline;
      if (intent)
        settleCapture(
          !signal.aborted && capture && response.ok
            ? (viewsBaseline ?? null)
            : null,
        );
      const previousTo = Math.max(timeWindow.from - 1, 0);
      const previousFrom = Math.max(
        previousTo - (timeWindow.to - timeWindow.from),
        0,
      );
      const previousWindow: TimeWindow = {
        ...timeWindow,
        from: previousFrom,
        to: previousTo,
      };
      const [previous, trend] = await Promise.all([
        current.previousData
          ? Promise.resolve({
              ok: current.ok,
              data: current.previousData,
            } as OverviewData)
          : fetchOverview(siteId, previousWindow, filters, {
              signal,
              ...(transport ? { transport } : {}),
            })
              .then(stripViewsBaseline)
              .catch((error) =>
                fallbackUnlessAborted(error, emptyOverviewData),
              ),
        current.detail
          ? Promise.resolve({
              ok: current.ok,
              interval: current.detail.interval,
              data: current.detail.data,
            } as TrendData)
          : fetchTrend(siteId, timeWindow, filters, {
              signal,
              ...(transport ? { transport } : {}),
            }).catch((error) =>
              fallbackUnlessAborted(error, () =>
                emptyTrendData(timeWindow.interval),
              ),
            ),
      ]);

      return {
        overview: current,
        previousOverview: previous,
        trendData: trend,
        dataWindow: {
          from: timeWindow.from,
          to: timeWindow.to,
          interval: timeWindow.interval,
          timeZone: timeWindow.timeZone,
        },
      };
    },
    enabled: typeof window !== "undefined" && queryEnabled,
    placeholderData: keepPreviousData,
  });
}

export function useOverviewSummaryQuery(
  input: Parameters<typeof overviewSummaryQueryOptions>[0],
) {
  return useQuery(overviewSummaryQueryOptions(input));
}

type OverviewRealtimeReadiness = {
  status: RealtimeChannelState["status"];
  snapshotReady: boolean;
  fromMs: number | null;
  toMs: number | null;
  pendingOlderVisitsComplete: boolean;
};

function selectOverviewRealtimeReadiness(
  state: RealtimeChannelState,
): OverviewRealtimeReadiness {
  const coverage = selectRealtimeCoverage(state);
  return {
    status: state.status,
    snapshotReady: Boolean(state.snapshotCoverage && coverage.snapshotReady),
    fromMs: state.snapshotCoverage?.fromMs ?? null,
    toMs: state.snapshotCoverage?.toMs ?? null,
    pendingOlderVisitsComplete:
      state.snapshotCoverage?.pendingOlderVisitsComplete === true,
  };
}

function equalOverviewRealtimeReadiness(
  left: OverviewRealtimeReadiness,
  right: OverviewRealtimeReadiness,
): boolean {
  return (
    left.status === right.status &&
    left.snapshotReady === right.snapshotReady &&
    left.fromMs === right.fromMs &&
    left.toMs === right.toMs &&
    left.pendingOlderVisitsComplete === right.pendingOlderVisitsComplete
  );
}

/**
 * Owns a memory-only candidate generation. Arming it never issues a query.
 * The next independently necessary summary read may claim its single intent.
 * Callers must explicitly provide the current authenticated scope generation;
 * until the page has that capability the default remains disabled.
 */
export function isOverviewObservationEligible(
  siteId: string,
  timeWindow: TimeWindow,
  filters: FilterDocument,
  comparisonQuery: DashboardComparisonQuery | null,
  authorizationGeneration?: string,
): boolean {
  return (
    import.meta.env.VITE_DEMO_MODE !== "1" &&
    Boolean(authorizationGeneration) &&
    Boolean(siteId) &&
    !siteId.startsWith("public:") &&
    !comparisonQuery &&
    filters.root === null &&
    GROWING_PRESETS.includes(timeWindow.preset)
  );
}
export function useOverviewRealtimeViews(
  siteId: string,
  inputWindow: TimeWindow,
  filters: FilterDocument,
  comparisonQuery: DashboardComparisonQuery | null,
  authorizationGeneration?: string,
  enabled = false,
) {
  const timeWindow = useStableObservationWindow(inputWindow);
  const filtersKey = filterQueryKey(filters);
  const eligible =
    enabled &&
    isOverviewObservationEligible(
      siteId,
      timeWindow,
      filters,
      comparisonQuery,
      authorizationGeneration,
    );
  const readiness = useRealtimeChannelSelector(
    siteId,
    selectOverviewRealtimeReadiness,
    equalOverviewRealtimeReadiness,
    { enabled: eligible },
  );
  const scopeKey = JSON.stringify([
    authorizationGeneration,
    siteId,
    filtersKey,
    timeWindow.preset,
    timeWindow.from,
    timeWindow.to,
    timeWindow.interval,
    timeWindow.timeZone,
    eligible,
    readiness.status,
    readiness.snapshotReady,
    readiness.fromMs,
    readiness.toMs,
    readiness.pendingOlderVisitsComplete,
  ]);
  const token = useMemo(() => ({ scopeKey }), [scopeKey]);
  const owner = useRef<{
    token: typeof token;
    take: () => OverviewBaselineIntent | undefined;
  } | null>(null);
  const [published, setPublished] = useState<{
    token: typeof token;
    result: ObservedViewsResult;
    trend: readonly RealtimeViewsTrendBucket[] | null;
    identityTrend: readonly RealtimeIdentityTrendBucket[] | null;
    dimensions: ObservedDimensionDistribution | null;
  } | null>(null);

  useEffect(() => {
    if (
      !eligible ||
      readiness.status !== "connected" ||
      !readiness.snapshotReady ||
      readiness.fromMs === null ||
      readiness.toMs === null
    )
      return;
    const tailFromMs =
      timeWindow.from >= readiness.fromMs
        ? timeWindow.from
        : readiness.fromMs + REALTIME_BASELINE_SNAPSHOT_OVERLAP_MS;
    let active = true,
      claimed = false;
    let session: ReturnType<typeof beginObservedOverviewViews> | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopTimer = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const stopForVisibility = () => {
      if (document.visibilityState === "hidden") {
        stopTimer();
        session?.invalidate("scope");
      }
    };
    const stopForPageHide = () => {
      stopTimer();
      session?.invalidate("scope");
    };
    const generation = {
      token,
      take: (): OverviewBaselineIntent | undefined => {
        if (!active || claimed || owner.current !== generation) return;
        claimed = true;
        const now = Date.now();
        if (
          document.visibilityState === "hidden" ||
          resolveObservedOverviewEnd(timeWindow, timeWindow.to, now) === null ||
          tailFromMs >= timeWindow.to ||
          timeWindow.to - tailFromMs > REALTIME_BASELINE_TAIL_MAX_MS ||
          Math.abs(timeWindow.to - now) > 60_000 ||
          (timeWindow.from < tailFromMs &&
            (!readiness.pendingOlderVisitsComplete ||
              now - readiness.toMs! > REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS))
        )
          return;
        const isCurrent = () => active && owner.current === generation;
        let lastResult: ObservedViewsResult | undefined;
        let lastTrend: readonly RealtimeViewsTrendBucket[] | null = null;
        let lastIdentityTrend: readonly RealtimeIdentityTrendBucket[] | null =
          null;
        let lastDimensions: ObservedDimensionDistribution | null = null;
        const publish = (result: ObservedViewsResult) => {
          if (result.phase === "invalid") stopTimer();
          if (!isCurrent()) return;
          const trend = session?.readTrend() ?? null;
          const identityTrend = session?.readIdentityTrend?.() ?? null;
          const dimensions = session?.readDimensions?.() ?? null;
          if (
            lastResult === result &&
            lastTrend === trend &&
            lastIdentityTrend === identityTrend &&
            lastDimensions === dimensions
          )
            return;
          lastResult = result;
          lastTrend = trend;
          lastIdentityTrend = identityTrend;
          lastDimensions = dimensions;
          setPublished({ token, result, trend, dimensions, identityTrend });
        };
        session = beginObservedOverviewViews(
          {
            siteId,
            fromMs: timeWindow.from,
            tailFromMs,
            endExclusiveMs: timeWindow.to,
            observeDimensions: true,
          },
          (result) => {
            if (result.phase === "invalid") publish(result);
          },
        );
        publish(session.read());
        if (session.read().phase === "invalid") {
          session.dispose();
          session = undefined;
          return;
        }
        let consumed = false;
        let end = timeWindow.to;
        const tick = () => {
          if (!isCurrent() || !session) {
            stopTimer();
            return;
          }
          const at = Date.now();
          const next = resolveObservedOverviewEnd(timeWindow, end, at);
          if (
            next === null ||
            at < now ||
            at - now >= OVERVIEW_PREVIEW_MAX_AGE_MS ||
            document.visibilityState === "hidden"
          ) {
            session.invalidate("scope");
            stopTimer();
            return;
          }
          end = next;
          session.advanceEnd(end);
          publish(session.read());
        };
        timer = setInterval(tick, OVERVIEW_PREVIEW_TICK_MS);
        document.addEventListener("visibilitychange", stopForVisibility);
        window.addEventListener("pagehide", stopForPageHide);
        return {
          tailFromMs,
          isCurrent,
          consume(baseline) {
            if (consumed || !isCurrent() || session!.read().phase === "invalid")
              return;
            consumed = true;
            if (baseline) {
              session!.installBaseline(baseline);
              publish(session!.read());
            } else session!.invalidate("baseline");
          },
        };
      },
    };
    owner.current = generation;
    return () => {
      active = false;
      stopTimer();
      document.removeEventListener("visibilitychange", stopForVisibility);
      window.removeEventListener("pagehide", stopForPageHide);
      if (owner.current === generation) owner.current = null;
      session?.dispose();
    };
  }, [
    token,
    eligible,
    readiness.status,
    readiness.snapshotReady,
    readiness.fromMs,
    readiness.toMs,
    readiness.pendingOlderVisitsComplete,
    siteId,
    timeWindow,
  ]);

  return {
    result: eligible && published?.token === token ? published.result : null,
    trend: eligible && published?.token === token ? published.trend : null,
    identityTrend:
      eligible && published?.token === token ? published.identityTrend : null,
    dimensions:
      eligible && published?.token === token ? published.dimensions : null,
    ready:
      eligible && readiness.status === "connected" && readiness.snapshotReady,
    takeBaselineIntent: () =>
      owner.current?.token === token ? owner.current.take() : undefined,
  };
}
