import { keepPreviousData, queryOptions } from "@tanstack/react-query";

import { emptyOverview, emptyTrend } from "@/lib/dashboard/client/data/empty";
import { fetchOverview, fetchTrend } from "@/lib/dashboard/client/data/index";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { OverviewData, TrendData } from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract";
import { GROWING_PRESETS } from "@/lib/realtime/report-window";
import {
  REALTIME_BASELINE_TAIL_MAX_MS,
  type RealtimeViewsBaseline,
} from "@/lib/realtime/types";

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

function fallbackUnlessAborted<T>(error: unknown, fallback: () => T): T {
  if (error instanceof Error && error.name === "AbortError") throw error;
  return fallback();
}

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
}: {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  transport?: PrivateReadTransport;
  queryEnabled?: boolean;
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
      fallbackUnlessAborted(error, () => emptyTrend(trendWindow.interval)),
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
    // A failed report fails the query. Asking for its parts one by one would
    // read the same period again while D1 is probably still overloaded.
    queryFn: async ({ signal }) => {
      if (comparisonQuery) {
        const [currentResponse, comparisonResponse] = await Promise.all([
          fetchOverview(siteId, timeWindow, filters, {
            includeChange: false,
            includeDetail: true,
            signal,
            ...(transport ? { transport } : {}),
          }),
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
          ).catch((error) =>
            fallbackUnlessAborted(error, () => ({
              ...emptyOverview(),
              detail: { interval: comparisonQuery.window.interval, data: [] },
            })),
          ),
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
          previousOverview: emptyOverview(),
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
          cancelCapture();
          throw error;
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
              .catch((error) => fallbackUnlessAborted(error, emptyOverview)),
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
                emptyTrend(timeWindow.interval),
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
