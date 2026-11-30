import {
  GROWING_PRESETS,
  isReportObservationEligible as isOverviewObservationEligible,
  resolveObservedOverviewEnd,
} from "@/lib/realtime/report-window";
export {
  isReportObservationEligible as isOverviewObservationEligible,
  resolveObservedOverviewEnd,
} from "@/lib/realtime/report-window";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type MetricAreaPoint } from "@insightflare/product-ui/charts";
import {
  keepPreviousData,
  queryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { useRealtimeChannelSelector } from "@/hooks/use-realtime-channel";
import { fetchOverview, fetchTrend } from "@/lib/dashboard/client/data/index";
import { useLiveSearchParams } from "@/lib/dashboard/client/history";
import {
  type DashboardComparisonQuery,
  resolveDashboardComparisonQuery,
} from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { OverviewData, TrendData } from "@/lib/dashboard-api/client/edge";
import { type FilterDocument } from "@/lib/filter-contract/index";
import type { AppMessages } from "@/lib/i18n/messages";
import {
  beginObservedOverviewViews,
  type RealtimeActivityUpdate,
  requestRealtimeSnapshotRefresh,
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
/** Derive the live ratio from the same two projections, never from a stale
 * session denominator. Zero-session buckets remain omitted as in SQL. */
export function applyOverviewLiveMetricSeries(
  series: OverviewMetricSeries,
  views: readonly RealtimeViewsTrendBucket[] | null | undefined,
  identities: readonly RealtimeIdentityTrendBucket[] | null | undefined,
): OverviewMetricSeries {
  if (views)
    series.views = views.map(([timestampMs, , value]) => ({
      timestampMs,
      value,
    }));
  if (identities) {
    series.visitors = identities.map(([timestampMs, , value]) => ({
      timestampMs,
      value,
    }));
    series.sessions = identities.map(([timestampMs, , , value]) => ({
      timestampMs,
      value,
    }));
    if (identities.every((row) => row[5] !== undefined)) {
      series.avgDuration = identities.flatMap(
        ([timestampMs, , , sessions, , totalDuration]) =>
          sessions > 0
            ? [{ timestampMs, value: Math.round(totalDuration! / sessions) }]
            : [],
      );
    }
    // Optional fifth tuple component is a coherent bounce projection.
    // Do not combine a historical bounce numerator with live denominators.
    if (identities.every((row) => row[4] !== undefined)) {
      series.bounceRate = identities.flatMap(
        ([timestampMs, , , sessions, bounces]) =>
          sessions > 0 ? [{ timestampMs, value: bounces! / sessions }] : [],
      );
    }
    if (
      views &&
      views.length === identities.length &&
      views.every(
        ([at, end], i) => at === identities[i][0] && end === identities[i][1],
      )
    ) {
      const ratios: MetricAreaPoint[] = [];
      for (let i = 0; i < views.length; i++) {
        const sessions = identities[i][3];
        if (sessions > 0)
          ratios.push({
            timestampMs: views[i][0],
            value: views[i][2] / sessions,
          });
      }
      series.pagesPerSession = ratios;
    }
  }
  return series;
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
// The preview lifetime is intentionally bounded; no background repair or
// automatic fresh historical query is allowed after a generation expires.
const OVERVIEW_PREVIEW_MAX_AGE_MS = 5 * 60_000;
const OVERVIEW_PREVIEW_TICK_MS = 1000;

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
    (import.meta.env.VITE_DEMO_MODE !== "1" || import.meta.env.DEV) &&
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
  createMockBaseline?: (
    views: number,
    template?: RealtimeViewsBaseline,
    summary?: Pick<OverviewData, "data" | "detail">,
  ) => RealtimeViewsBaseline | null;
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
            ? intent.createMockBaseline
              ? intent.createMockBaseline(
                  response.data.views,
                  viewsBaseline,
                  response,
                )
              : (viewsBaseline ?? null)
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
export function useOverviewRealtimeViews(
  siteId: string,
  inputWindow: TimeWindow,
  filters: FilterDocument,
  comparisonQuery: DashboardComparisonQuery | null,
  authorizationGeneration?: string,
  enabled = false,
  continuous = false,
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
            (!continuous && at - now >= OVERVIEW_PREVIEW_MAX_AGE_MS) ||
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
          ...(import.meta.env.DEV && import.meta.env.VITE_DEMO_MODE === "1"
            ? {
                createMockBaseline: (
                  views: number,
                  template?: RealtimeViewsBaseline,
                  summary?: Pick<OverviewData, "data" | "detail">,
                ) =>
                  session?.createMockBaseline(views, template, summary) ?? null,
              }
            : {}),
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
    continuous,
  ]);

  const takeBaselineIntent = useCallback(
    () => (owner.current?.token === token ? owner.current.take() : undefined),
    [token],
  );
  return {
    generationToken: token,
    result: eligible && published?.token === token ? published.result : null,
    trend: eligible && published?.token === token ? published.trend : null,
    identityTrend:
      eligible && published?.token === token ? published.identityTrend : null,
    dimensions:
      eligible && published?.token === token ? published.dimensions : null,
    ready:
      eligible && readiness.status === "connected" && readiness.snapshotReady,
    takeBaselineIntent,
  };
}

type LiveProjection = Pick<
  ReturnType<typeof useOverviewRealtimeViews>,
  "result" | "trend" | "identityTrend" | "dimensions"
>;
type ObservedProjection = LiveProjection & {
  result: Extract<ObservedViewsResult, { phase: "observed" }>;
};

/** Only a capability that was actually available and later disappeared
 * warrants repair. A missing optional baseline fragment is not a retry loop.
 * The accumulated capability set belongs to one verified report generation. */
export function overviewProjectionCapabilities(
  report: LiveProjection,
): readonly string[] {
  if (report.result?.phase !== "observed") return [];
  const result: string[] = [];
  if (report.result.distinct) result.push("distinct");
  if (report.result.distinct?.bounces !== undefined) result.push("bounce");
  if (report.result.totalDurationMs !== undefined) result.push("duration");
  if (report.trend) result.push("trend");
  if (report.identityTrend?.length) {
    result.push("identityTrend");
    if (report.identityTrend.every((row) => row[4] !== undefined))
      result.push("bounceTrend");
    if (report.identityTrend.every((row) => row[5] !== undefined))
      result.push("durationTrend");
  }
  const dimensions = report.dimensions;
  if (dimensions?.completeTotals) result.push("completeDimensions");
  const delta = dimensions?.afterCut;
  if (delta) {
    for (const field of Object.keys(delta.rows)) result.push("views:" + field);
    for (const field of Object.keys(delta.visitorRows ?? {}))
      result.push("visitors:" + field);
    if (delta.points?.length) result.push("geoPoints");
    if (delta.sessionPaths) result.push("sessionPaths");
  }
  return result;
}

/** Preserve only the last verified core snapshot while a requested recovery
 * is in flight. Do not overlay an old dimension delta on a new SQL cut.
 * Never retain across filter, authorization, date-boundary or site changes. */
export function selectOverviewRecoveryDisplay(
  current: LiveProjection,
  frozen: {
    scope: string;
    report: ObservedProjection;
    expiresAt: number;
  } | null,
  scope: string,
  enabled: boolean,
  now: number,
): LiveProjection {
  if (
    !enabled ||
    !frozen ||
    frozen.scope !== scope ||
    now >= frozen.expiresAt ||
    current.result?.phase === "observed" ||
    (current.result?.phase === "invalid" && current.result.reason !== "budget")
  )
    return current;
  return {
    result: frozen.report.result,
    trend: frozen.report.trend,
    identityTrend: frozen.report.identityTrend,
    dimensions: current.dimensions,
  };
}
/** A successful report may request a new generation after exhausting its
 * shared capacity. Never retry failed captures or start a polling timer.
 * Cooldown deliberately survives changes to the report's end timestamp. */
export function createOverviewBudgetRecovery(cooldownMs = 5 * 60_000) {
  let key: string | undefined,
    observed: object | undefined,
    lastAttempt: number | undefined,
    attemptedGeneration: object | undefined;
  return (
    scope: string,
    generation: object,
    result: ObservedViewsResult | null,
    ready: boolean,
    now: number,
    lostCapability = false,
  ) => {
    if (scope !== key) {
      key = scope;
      observed = undefined;
      lastAttempt = undefined;
      attemptedGeneration = undefined;
    }
    const hadLive = observed === generation;
    if (result?.phase === "observed") observed = generation;
    const exhausted = result?.phase === "invalid" && result.reason === "budget";
    const lost = lostCapability && result?.phase === "observed";
    if (
      !ready ||
      !hadLive ||
      (!exhausted && !lost) ||
      attemptedGeneration === generation ||
      !Number.isSafeInteger(now) ||
      (lastAttempt !== undefined && now - lastAttempt < cooldownMs)
    )
      return false;
    observed = undefined;
    lastAttempt = now;
    attemptedGeneration = generation;
    return true;
  };
}

/** One automatic capture per authorized report generation, never per card
 * or per event. Ordinary query cache contains no identity-bearing state. */
export function useOverviewLiveReport(
  input: Parameters<typeof overviewSummaryQueryOptions>[0] & {
    authorizationScope?: string;
    enabled: boolean;
    refreshWindow: () => void;
  },
) {
  const queryClient = useQueryClient();
  const [visible, setVisible] = useState(
    () =>
      typeof document !== "undefined" && document.visibilityState !== "hidden",
  );
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  const enabled = input.enabled && visible && input.queryEnabled !== false;
  const summary = useOverviewSummaryQuery(input);
  const live = useOverviewRealtimeViews(
    input.siteId,
    input.window,
    input.filters,
    input.comparisonQuery,
    input.authorizationScope,
    enabled,
    true,
  );
  const {
    generationToken,
    result,
    ready,
    trend,
    identityTrend,
    dimensions,
    takeBaselineIntent,
  } = live;
  const { refreshWindow } = input;
  const attempt = useRef<typeof generationToken | null>(null);
  const [captureGeneration, setCaptureGeneration] = useState<
    typeof generationToken | null
  >(null);
  const budgetRecovery = useRef<ReturnType<
    typeof createOverviewBudgetRecovery
  > | null>(null);
  if (!budgetRecovery.current)
    budgetRecovery.current = createOverviewBudgetRecovery();
  const recoveryScope = JSON.stringify([
    input.authorizationScope,
    input.siteId,
    input.window.preset,
    input.window.from,
    input.window.interval,
    input.window.timeZone,
    filterQueryKey(input.filters),
    input.comparisonQuery,
    input.queryEnabled,
  ]);
  const eligibleRecovery =
    enabled &&
    isOverviewObservationEligible(
      input.siteId,
      input.window,
      input.filters,
      input.comparisonQuery,
      input.authorizationScope,
    );
  const previousProjection = useRef<{
    scope: string;
    generation: object;
    report: ObservedProjection;
    capabilities: ReadonlySet<string>;
  } | null>(null);
  const [frozen, setFrozen] = useState<{
    scope: string;
    report: ObservedProjection;
    expiresAt: number;
  } | null>(null);
  // A single expiry timer exists only during repair; it does not fetch.
  useEffect(() => {
    if (!frozen) return;
    const timeout = setTimeout(
      () => setFrozen(null),
      Math.max(0, frozen.expiresAt - Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [frozen]);
  useEffect(() => {
    if (!eligibleRecovery) {
      previousProjection.current = null;
      if (frozen) setFrozen(null);
      return;
    }
    const previous = previousProjection.current;
    const same =
      previous?.scope === recoveryScope &&
      previous.generation === generationToken;
    const capabilities = new Set(
      overviewProjectionCapabilities({
        result,
        trend,
        identityTrend,
        dimensions,
      }),
    );
    const lost = Boolean(
      same &&
      result?.phase === "observed" &&
      [...previous!.capabilities].some((name) => !capabilities.has(name)),
    );
    if (
      budgetRecovery.current?.(
        recoveryScope,
        generationToken,
        result,
        ready,
        Date.now(),
        lost,
      )
    ) {
      const report = same ? previous!.report : undefined;
      if (report)
        setFrozen({
          scope: recoveryScope,
          report,
          expiresAt: Date.now() + 30_000,
        });
      refreshWindow();
      return;
    }
    if (result?.phase === "observed") {
      previousProjection.current = {
        scope: recoveryScope,
        generation: generationToken,
        report: {
          result: result,
          trend: trend,
          identityTrend: identityTrend,
          dimensions: dimensions,
        },
        capabilities,
      };
      if (frozen && previous?.generation !== generationToken) setFrozen(null);
    } else if (
      frozen &&
      (frozen.scope !== recoveryScope ||
        !ready ||
        (result?.phase === "invalid" && result.reason !== "budget"))
    )
      setFrozen(null);
  }, [
    eligibleRecovery,
    recoveryScope,
    generationToken,
    result,
    ready,
    trend,
    identityTrend,
    dimensions,
    refreshWindow,
    frozen,
  ]);
  useEffect(() => {
    if (
      enabled &&
      result?.phase === "invalid" &&
      result.reason === "scope" &&
      resolveObservedOverviewEnd(input.window, input.window.to, Date.now()) ===
        null &&
      Date.now() >= input.window.to
    )
      refreshWindow();
  }, [enabled, input, result, refreshWindow]);
  useEffect(() => {
    if (
      !enabled ||
      !ready ||
      result ||
      !summary.data ||
      summary.isFetching ||
      summary.isPlaceholderData ||
      attempt.current === generationToken
    )
      return;
    attempt.current = generationToken;
    if (Math.abs(Date.now() - input.window.to) > 60_000) {
      refreshWindow();
      return;
    }
    let active = true;
    const capture = async () => {
      // A stale shared snapshot can be refreshed once. A replacement
      // changes the generation, so its next effect owns the capture.
      if (!(await requestRealtimeSnapshotRefresh(input.siteId)) || !active)
        return;
      const intent = takeBaselineIntent();
      if (!intent) return;
      let pending: OverviewBaselineIntent | undefined = intent;
      setCaptureGeneration(generationToken);
      try {
        await queryClient.fetchQuery({
          ...overviewSummaryQueryOptions({
            ...input,
            transport: undefined,
            takeBaselineIntent: () => {
              const next = pending;
              pending = undefined;
              return next;
            },
          }),
          staleTime: 0,
          retry: false,
        });
      } catch {
        // The ordinary snapshot remains usable on a failed capture.
      } finally {
        pending = undefined;
        intent.consume(null);
        setCaptureGeneration((current) =>
          current === generationToken ? null : current,
        );
      }
    };
    void capture();
    return () => {
      active = false;
    };
  }, [
    enabled,
    ready,
    generationToken,
    result,
    summary.data,
    summary.isFetching,
    summary.isPlaceholderData,
    takeBaselineIntent,
    refreshWindow,
    input,
    queryClient,
  ]);
  const display = selectOverviewRecoveryDisplay(
    live,
    frozen,
    recoveryScope,
    eligibleRecovery && live.ready,
    Date.now(),
  );
  return {
    ...live,
    displayResult: display.result,
    displayTrend: display.trend,
    displayIdentityTrend: display.identityTrend,
    recovering: display.result !== live.result,
    capturingBaseline:
      eligibleRecovery && captureGeneration === generationToken,
  };
}

export type OverviewLiveReport = ReturnType<typeof useOverviewLiveReport>;
/** Ordinary report queries keep the original value -> spinner -> value
 * transition, even when React Query supplies old placeholder data. Only
 * same-scope internal realtime maintenance may keep verified values visible. */
export function resolveOverviewMetricsLoading(input: {
  isPending: boolean;
  isFetching: boolean;
  isPlaceholderData: boolean;
  capturingBaseline?: boolean;
  recovering?: boolean;
}): boolean {
  return (
    input.isPending ||
    input.isPlaceholderData ||
    (input.isFetching && !input.capturingBaseline && !input.recovering)
  );
}
