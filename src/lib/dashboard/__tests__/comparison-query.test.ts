import { describe, expect, it } from "vitest";

import { dashboardComparisonLabel } from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import {
  buildEmptyTrendData,
  normalizeTrendData,
} from "@/components/dashboard/site-pages/overview/overview-model";
import {
  buildMetricTrend,
  buildScoreTrend,
} from "@/components/dashboard/site-pages/performance/model";
import { resolveApiV1PreviousPeriod } from "@/lib/api-v1/analytics/time-range";
import { previousWindow } from "@/lib/custom-dashboards/query/domains";
import {
  type DashboardComparisonQuery,
  previousComparisonWindow,
  resolveDashboardComparisonQuery,
} from "@/lib/dashboard/comparison-query";
import {
  normalizeCustomDateRange,
  parseFilterDocumentFromSearchParams,
  resolveTimeWindow,
} from "@/lib/dashboard/query-state";
import { fillMissingTrafficData } from "@/lib/dashboard/traffic-chart-data";
import {
  createTimeRange,
  normalizeReportingTimeZone,
  previousComparableRange,
} from "@/lib/edge/analytics/contract/helpers";
import { completeScopedHourlyGrid } from "@/lib/edge/analytics/providers/d1/internal/core-time";
import { fullHourlyRollupBounds } from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import type { FilterFieldId } from "@/lib/filter-contract";
import { attachFilterScopePreference } from "@/lib/filter-contract";
import type { AppMessages } from "@/lib/i18n/messages";

import { createEventTrendRenderData } from "../../../../packages/product-ui/src/charts/event-trend-bar-chart";
const currentWindow = {
  preset: "7d" as const,
  from: 1_000_000,
  to: 1_604_800,
  interval: "day" as const,
  timeZone: "UTC",
};
const currentFilters = parseFilterDocumentFromSearchParams(
  new URLSearchParams({ "filter[page.path]": "/docs" }),
);
const messages = {
  dashboardHeader: {
    compareButton: "对比",
    previousPeriod: "上个周期",
  },
} as AppMessages;
describe("resolveDashboardComparisonQuery", () => {
  it("returns null when comparison is not active", () => {
    expect(
      resolveDashboardComparisonQuery(
        new URLSearchParams(),
        currentWindow,
        currentFilters,
      ),
    ).toBeNull();
  });

  it("returns null for same-period comparison without a comparison filter", () => {
    expect(
      resolveDashboardComparisonQuery(
        new URLSearchParams("compare=same"),
        currentWindow,
        currentFilters,
      ),
    ).toBeNull();
  });

  it("uses the current window and comparison filter for same-period comparison", () => {
    const result = resolveDashboardComparisonQuery(
      new URLSearchParams(
        "compare=same&compareFilter%5Bpage.path%5D=%2Fpricing",
      ),
      currentWindow,
      attachFilterScopePreference(currentFilters, "session"),
    );

    expect(result).toMatchObject({
      mode: "same",
      window: currentWindow,
      filters: {
        root: {
          kind: "condition",
          value: "/pricing",
        },
      },
    });
  });

  it("preserves explicit reference provenance even when the active filter is identical", () => {
    const samePredicate = resolveDashboardComparisonQuery(
      new URLSearchParams(
        "compare=previous&compareFilter%5Bpage.path%5D=%2Fdocs",
      ),
      currentWindow,
      currentFilters,
    );
    expect(samePredicate?.explicitFilter?.root).toEqual(currentFilters.root);
    const inherited = resolveDashboardComparisonQuery(
      new URLSearchParams("compare=previous"),
      currentWindow,
      currentFilters,
    );
    expect(inherited?.explicitFilter).toBeUndefined();
    expect(inherited?.filters).toEqual(currentFilters);
  });

  it("defaults a custom comparison filter to auto scope", () => {
    const result = resolveDashboardComparisonQuery(
      new URLSearchParams(
        "compare=previous&compareFilter%5Bpage.path%5D=%2Fpricing",
      ),
      currentWindow,
      parseFilterDocumentFromSearchParams(new URLSearchParams()),
    );

    expect(result?.filters.root).toMatchObject({
      kind: "condition",
      value: "/pricing",
    });
  });

  it("falls back to auto scope when the current filter has no scope metadata", () => {
    const result = resolveDashboardComparisonQuery(
      new URLSearchParams(
        "compare=previous&compareFilter%5Bpage.path%5D=%2Fpricing",
      ),
      currentWindow,
      {
        version: 1,
        root: {
          kind: "condition",
          target: {
            kind: "field",
            field: "page.path" as FilterFieldId,
          },
          operator: "eq",
          value: "/docs",
        },
      },
    );

    expect(result?.filters.root).toMatchObject({
      kind: "condition",
      value: "/pricing",
    });
  });

  it("shifts previous-period comparison and follows current filters by default", () => {
    const result = resolveDashboardComparisonQuery(
      new URLSearchParams("compare=previous"),
      currentWindow,
      attachFilterScopePreference(currentFilters, "visitor"),
    );

    expect(result).toMatchObject({
      mode: "previous",
      window: {
        from: 395_200,
        to: 1_000_000,
      },
      filters: currentFilters,
    });
  });

  it("ignores legacy comparison evaluation parameters", () => {
    const result = resolveDashboardComparisonQuery(
      new URLSearchParams(
        "compare=previous&compareEvalFrom=2026-01-01T00%3A00%3A00Z&compareEvalTo=2026-02-01T00%3A00%3A00Z",
      ),
      currentWindow,
      currentFilters,
    );

    expect(result?.window).toEqual({
      ...currentWindow,
      from: 395_200,
      to: 1_000_000,
    });
  });

  it("returns null when no previous window is available", () => {
    expect(
      resolveDashboardComparisonQuery(
        new URLSearchParams("compare=previous"),
        { ...currentWindow, from: 0, to: 100 },
        currentFilters,
      ),
    ).toBeNull();
  });

  it("labels an unfiltered previous comparison as the previous period", () => {
    const comparisonQuery: DashboardComparisonQuery = {
      mode: "previous",
      window: currentWindow,
      filters: { version: 1, root: null },
    };

    expect(dashboardComparisonLabel(messages, comparisonQuery)).toBe(
      "上个周期",
    );
  });

  it("labels filtered comparisons consistently as comparisons", () => {
    const comparisonQuery: DashboardComparisonQuery = {
      mode: "previous",
      window: currentWindow,
      filters: currentFilters,
    };

    expect(dashboardComparisonLabel(messages, comparisonQuery)).toBe("对比");
  });
});

describe("half-open previousComparisonWindow and chart padding alignment", () => {
  it("matches Edge, API v1, and Canvas previous-window contracts", () => {
    const window = {
      preset: "custom" as const,
      from: Date.UTC(2026, 5, 8),
      to: Date.UTC(2026, 5, 15),
      interval: "day" as const,
      timeZone: "UTC",
    };
    const previous = previousComparisonWindow(window);
    expect(previous).toEqual({
      ...window,
      from: Date.UTC(2026, 5, 1),
      to: Date.UTC(2026, 5, 8),
    });

    const edgePrevious = previousComparableRange(
      createTimeRange(window.from, window.to),
    );
    expect(previous?.from).toBe(edgePrevious.startMs);
    expect(previous?.to).toBe(edgePrevious.endExclusiveMs);

    const apiPrevious = resolveApiV1PreviousPeriod({
      from: new Date(window.from).toISOString(),
      to: new Date(window.to).toISOString(),
      timeZone: "UTC",
    });
    expect(previous?.from).toBe(Date.parse(apiPrevious!.b.from));
    expect(previous?.to).toBe(Date.parse(apiPrevious!.b.to));

    const canvasPrevious = previousWindow(window);
    expect(previous).toEqual(canvasPrevious);

    expect(previousComparisonWindow({ ...window, from: 0 })).toBeNull();
  });

  it("aligns a 7-day custom UTC comparison to 7 exact buckets without ghost endpoints", () => {
    const customRange = normalizeCustomDateRange(
      {
        from: new Date(2026, 5, 8),
        to: new Date(2026, 5, 14),
      },
      "UTC",
    );
    expect(customRange).toEqual({
      from: Date.UTC(2026, 5, 8),
      to: Date.UTC(2026, 5, 15),
    });

    const current = {
      preset: "custom" as const,
      from: customRange!.from,
      to: customRange!.to,
      interval: "day" as const,
      timeZone: "UTC",
    };
    const previous = previousComparisonWindow(current)!;

    const currentDays = Array.from({ length: 7 }, (_, i) =>
      Date.UTC(2026, 5, 8 + i),
    );
    const previousDays = Array.from({ length: 7 }, (_, i) =>
      Date.UTC(2026, 5, 1 + i),
    );

    const currentTrend = normalizeTrendData(current, [
      { timestampMs: Date.UTC(2026, 5, 8), views: 10, visitors: 5 },
      { timestampMs: Date.UTC(2026, 5, 15), views: 99, visitors: 99 },
    ]);
    const previousTrend = normalizeTrendData(previous, [
      { timestampMs: Date.UTC(2026, 5, 1), views: 4, visitors: 2 },
      { timestampMs: Date.UTC(2026, 4, 31), views: 88, visitors: 88 },
    ]);
    expect(currentTrend.map((point) => point.timestampMs)).toEqual(currentDays);
    expect(previousTrend.map((point) => point.timestampMs)).toEqual(
      previousDays,
    );
    expect(buildEmptyTrendData(current).map((p) => p.timestampMs)).toEqual(
      currentDays,
    );
    expect(buildEmptyTrendData(previous).map((p) => p.timestampMs)).toEqual(
      previousDays,
    );

    const currentTraffic = fillMissingTrafficData(
      [{ timestampMs: Date.UTC(2026, 5, 8), views: 10, visitors: 5 }],
      "day",
      "UTC",
      { from: current.from, to: current.to },
    );
    const previousTraffic = fillMissingTrafficData(
      [{ timestampMs: Date.UTC(2026, 5, 1), views: 4, visitors: 2 }],
      "day",
      "UTC",
      { from: previous.from, to: previous.to },
    );
    expect(currentTraffic.map((p) => p.timestampMs)).toEqual(currentDays);
    expect(previousTraffic.map((p) => p.timestampMs)).toEqual(previousDays);

    const currentEventScaffold = createEventTrendRenderData(
      [],
      [],
      current.from,
      current.to,
      "day",
      "UTC",
    );
    const previousEventScaffold = createEventTrendRenderData(
      [],
      [],
      previous.from,
      previous.to,
      "day",
      "UTC",
    );
    expect(currentEventScaffold.map((p) => p.timestampMs)).toEqual(currentDays);
    expect(previousEventScaffold.map((p) => p.timestampMs)).toEqual(
      previousDays,
    );

    const emptyPerf = {
      trends: {
        lcp: [
          {
            timestampMs: Date.UTC(2026, 5, 8),
            p50: 100,
            p75: 200,
            p95: 300,
            avg: 150,
            samples: 1,
          },
        ],
        cls: [],
        fcp: [],
        ttfb: [],
        inp: [],
      },
    } as unknown as Parameters<typeof buildMetricTrend>[0];
    expect(
      buildMetricTrend(emptyPerf, "lcp", current).map((p) => p.timestampMs),
    ).toEqual(currentDays);
    expect(
      buildMetricTrend(emptyPerf, "lcp", previous).map((p) => p.timestampMs),
    ).toEqual(previousDays);
    expect(
      buildScoreTrend(emptyPerf, current).map((p) => p.timestampMs),
    ).toEqual(currentDays);
    expect(
      buildScoreTrend(emptyPerf, previous).map((p) => p.timestampMs),
    ).toEqual(previousDays);
  });

  it("keeps yesterday hourly comparisons valid for completeScopedHourlyGrid and full hourly rollups", () => {
    const now = Date.UTC(2026, 5, 15, 12, 30, 0);
    const yesterday = resolveTimeWindow("yesterday", now, {
      timeZone: "UTC",
      interval: "hour",
    });
    const dayBefore = previousComparisonWindow(yesterday)!;

    expect(dayBefore.from).toBe(Date.UTC(2026, 5, 13));
    expect(dayBefore.to).toBe(Date.UTC(2026, 5, 14));

    const grid = completeScopedHourlyGrid({
      range: createTimeRange(dayBefore.from, dayBefore.to),
      reportingTimeZone: normalizeReportingTimeZone("UTC"),
    });
    expect(grid).toHaveLength(24);
    expect(grid[0]?.startMs).toBe(dayBefore.from);
    expect(grid.at(-1)?.endExclusiveMs).toBe(dayBefore.to);

    const rollupBounds = fullHourlyRollupBounds({
      startMs: dayBefore.from,
      endExclusiveMs: dayBefore.to,
      nowMs: now,
      timeZone: "UTC",
    });
    expect(rollupBounds).toEqual({
      firstFullHour: dayBefore.from / 3_600_000,
      endExclusiveHour: dayBefore.to / 3_600_000,
    });
    expect(rollupBounds!.endExclusiveHour - rollupBounds!.firstFullHour).toBe(
      24,
    );
    expect(rollupBounds!.firstFullHour * 3_600_000).toBe(dayBefore.from);
    expect(rollupBounds!.endExclusiveHour * 3_600_000).toBe(dayBefore.to);
  });

  it("keeps aligned 1-hour previous-period comparisons eligible for hourly rollups", () => {
    const currentHour = {
      preset: "custom" as const,
      from: Date.UTC(2026, 5, 15, 10, 0, 0),
      to: Date.UTC(2026, 5, 15, 11, 0, 0),
      interval: "hour" as const,
      timeZone: "UTC",
    };
    const previousHour = previousComparisonWindow(currentHour)!;
    const rollupBounds = fullHourlyRollupBounds({
      startMs: previousHour.from,
      endExclusiveMs: previousHour.to,
      nowMs: Date.UTC(2026, 5, 15, 12, 0, 0),
      timeZone: "UTC",
    });
    expect(rollupBounds).toEqual({
      firstFullHour: previousHour.from / 3_600_000,
      endExclusiveHour: previousHour.to / 3_600_000,
    });
  });

  it("includes the active partial bucket for rolling presets ending at :59.999", () => {
    const now = Date.UTC(2026, 5, 15, 14, 30, 12);
    for (const [preset, expectedLastBucket] of [
      ["24h", Date.UTC(2026, 5, 15, 14, 0, 0)],
      ["7d", Date.UTC(2026, 5, 15, 0, 0, 0)],
      ["30d", Date.UTC(2026, 5, 15, 0, 0, 0)],
    ] as const) {
      const window = resolveTimeWindow(preset, now, { timeZone: "UTC" });
      expect(window.to % 60_000).toBe(59_999);
      const trend = normalizeTrendData(window, [
        { timestampMs: expectedLastBucket, views: 3, visitors: 2 },
      ]);
      expect(trend.at(-1)?.timestampMs).toBe(expectedLastBucket);
      expect(trend.at(-1)?.views).toBe(3);

      const traffic = fillMissingTrafficData(
        [{ timestampMs: expectedLastBucket, views: 3, visitors: 2 }],
        window.interval,
        window.timeZone,
        { from: window.from, to: window.to },
      );
      expect(traffic.at(-1)?.timestampMs).toBe(expectedLastBucket);

      const events = createEventTrendRenderData(
        [],
        [],
        window.from,
        window.to,
        window.interval,
        window.timeZone,
      );
      expect(events.at(-1)?.timestampMs).toBe(expectedLastBucket);
    }
  });
});
