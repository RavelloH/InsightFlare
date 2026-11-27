import { useEffect, useMemo, useState } from "react";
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
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { OverviewData, TrendData } from "@/lib/dashboard-api/client/edge";
import { type FilterDocument } from "@/lib/filter-contract/index";
import type { AppMessages } from "@/lib/i18n/messages";
import { beginObservedOverviewViews } from "@/lib/realtime/client";
import {
  type ObservedViewsResult,
  selectRealtimeCoverage,
} from "@/lib/realtime/coverage";
import type { RealtimeChannelState } from "@/lib/realtime/types";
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
export function overviewSummaryQueryOptions({
  siteId,
  window: timeWindow,
  filters,
  comparisonQuery,
  transport,
  queryEnabled = true,
}: Pick<
  OverviewDataSectionProps,
  "siteId" | "window" | "filters" | "transport" | "queryEnabled"
> & {
  comparisonQuery: DashboardComparisonQuery | null;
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
        const [current, comparison] = await Promise.all([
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

      const current = await fetchOverview(siteId, timeWindow, filters, {
        includeChange: true,
        includeDetail: true,
        signal,
        ...(transport ? { transport } : {}),
      }).catch((error) => fallbackUnlessAborted(error, emptyOverviewData));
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
            }).catch((error) =>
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
 * Initializes one exact view-count generation after the existing DO snapshot
 * is ready. The listener is attached before the D1 baseline request, so all
 * events during that request are retained and merged without another socket.
 */
export function useOverviewRealtimeViews(
  siteId: string,
  timeWindow: TimeWindow,
  filters: FilterDocument,
  comparisonQuery: DashboardComparisonQuery | null,
  enabled = true,
): ObservedViewsResult | null {
  const filtersKey = useMemo(() => filterQueryKey(filters), [filters]);
  const stableFilters = useMemo(() => filters, [filtersKey]);
  const now = Date.now();
  const eligible =
    enabled &&
    Boolean(siteId) &&
    !siteId.startsWith("public:") &&
    !comparisonQuery &&
    filters.root === null &&
    timeWindow.preset !== "custom" &&
    timeWindow.to >= now - 60_000 &&
    timeWindow.to <= now + 60_000;
  const readiness = useRealtimeChannelSelector(
    siteId,
    selectOverviewRealtimeReadiness,
    equalOverviewRealtimeReadiness,
    { enabled: eligible },
  );
  const [result, setResult] = useState<ObservedViewsResult | null>(null);

  useEffect(() => {
    setResult(null);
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
    if (
      tailFromMs >= timeWindow.to ||
      timeWindow.to - tailFromMs > REALTIME_BASELINE_TAIL_MAX_MS
    )
      return;
    const historicalPrefix = timeWindow.from < tailFromMs;
    if (
      historicalPrefix &&
      (!readiness.pendingOlderVisitsComplete ||
        Date.now() - readiness.toMs > REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS)
    )
      return;

    const controller = new AbortController();
    let active = true;
    const session = beginObservedOverviewViews(
      {
        siteId,
        fromMs: timeWindow.from,
        tailFromMs,
        endExclusiveMs: timeWindow.to,
      },
      (next) => {
        if (active) setResult(next);
      },
    );
    setResult(session.read());
    if (session.read().phase === "invalid") {
      session.dispose();
      return () => {
        active = false;
        controller.abort();
      };
    }

    void fetchOverview(siteId, timeWindow, stableFilters, {
      includeViewsBaseline: true,
      viewsBaselineTailFromMs: tailFromMs,
      signal: controller.signal,
    })
      .then((overview) => {
        if (!active) return;
        if (!overview.ok || !overview.viewsBaseline) {
          session.invalidate("baseline");
          return;
        }
        session.installBaseline(overview.viewsBaseline);
      })
      .catch(() => {
        if (active) session.invalidate("baseline");
      });

    return () => {
      active = false;
      controller.abort();
      session.dispose();
      setResult(null);
    };
  }, [
    eligible,
    filtersKey,
    stableFilters,
    readiness.fromMs,
    readiness.pendingOlderVisitsComplete,
    readiness.snapshotReady,
    readiness.status,
    readiness.toMs,
    siteId,
    timeWindow.from,
    timeWindow.interval,
    timeWindow.preset,
    timeWindow.timeZone,
    timeWindow.to,
  ]);

  return result;
}
