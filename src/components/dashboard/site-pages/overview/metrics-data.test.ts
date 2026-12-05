import { describe, expect, it, vi } from "vitest";

import type { AppMessages } from "@/lib/i18n/messages";

import {
  applyOverviewLiveMetricSeries,
  buildOverviewMetricSeries,
  comparisonLabelForQuery,
  createOverviewBudgetRecovery,
  overviewProjectionCapabilities,
  resolveOverviewMetricsLoading,
  selectOverviewRecoveryDisplay,
  tryTakeFreshOverviewBaseline,
} from "./metrics-data";

const messages = {
  dashboardHeader: {
    previousPeriod: "Previous period",
    compareButton: "Compare",
  },
} as AppMessages;

describe("overview metric loading policy", () => {
  const idle = {
    isPending: false,
    isFetching: false,
    isPlaceholderData: false,
  };
  it("shows the original loader for ordinary query updates even with cached data", () => {
    expect(resolveOverviewMetricsLoading(idle)).toBe(false);
    expect(resolveOverviewMetricsLoading({ ...idle, isPending: true })).toBe(
      true,
    );
    expect(resolveOverviewMetricsLoading({ ...idle, isFetching: true })).toBe(
      true,
    );
    expect(
      resolveOverviewMetricsLoading({ ...idle, isPlaceholderData: true }),
    ).toBe(true);
  });
  it("keeps a verified value visible during same-scope realtime capture and repair", () => {
    expect(
      resolveOverviewMetricsLoading({
        ...idle,
        isFetching: true,
        capturingBaseline: true,
      }),
    ).toBe(false);
    expect(
      resolveOverviewMetricsLoading({
        ...idle,
        isFetching: true,
        recovering: true,
      }),
    ).toBe(false);
    expect(
      resolveOverviewMetricsLoading({
        ...idle,
        isFetching: true,
        capturingBaseline: true,
        isPlaceholderData: true,
      }),
    ).toBe(true);
    expect(
      resolveOverviewMetricsLoading({
        ...idle,
        isPending: true,
        recovering: true,
      }),
    ).toBe(true);
  });
});
describe("overview metric data helpers", () => {
  it("reuses only a fresh connected snapshot without claiming a stale generation", () => {
    const intent = { tailFromMs: 1, isCurrent: () => true, consume: vi.fn() };
    const take = vi.fn(() => intent);
    const now = 100_000;
    for (const [ready, at] of [
      [false, now],
      [true, null],
      [true, now + 1],
      [true, now - 30_000],
      [true, NaN],
    ] as const) {
      expect(
        tryTakeFreshOverviewBaseline(ready, at, take, now),
      ).toBeUndefined();
    }
    expect(take).not.toHaveBeenCalled();
    expect(tryTakeFreshOverviewBaseline(true, now - 29_999, take, now)).toBe(
      intent,
    );
    expect(take).toHaveBeenCalledOnce();
  });
  it("builds base metric series and only derives ratios for non-empty buckets", () => {
    expect(
      buildOverviewMetricSeries([
        {
          timestampMs: 10,
          views: 12,
          visitors: 8,
          sessions: 4,
          bounces: 1,
          avgDurationMs: 2_500,
        },
        {
          timestampMs: 20,
          views: 0,
          visitors: 0,
          sessions: 0,
          bounces: 0,
          avgDurationMs: 0,
        },
      ] as never),
    ).toEqual({
      views: [
        { timestampMs: 10, value: 12 },
        { timestampMs: 20, value: 0 },
      ],
      visitors: [
        { timestampMs: 10, value: 8 },
        { timestampMs: 20, value: 0 },
      ],
      sessions: [
        { timestampMs: 10, value: 4 },
        { timestampMs: 20, value: 0 },
      ],
      bounceRate: [{ timestampMs: 10, value: 0.25 }],
      pagesPerSession: [{ timestampMs: 10, value: 3 }],
      avgDuration: [{ timestampMs: 10, value: 2_500 }],
    });
  });

  it("derives live ratios only from matching buckets and preserves unsupported metrics", () => {
    const base = () =>
      buildOverviewMetricSeries([
        {
          timestampMs: 10,
          views: 12,
          visitors: 8,
          sessions: 4,
          bounces: 1,
          avgDurationMs: 2500,
        },
      ] as never);
    const result = applyOverviewLiveMetricSeries(
      base(),
      [
        [10, 20, 20],
        [20, 30, 2],
      ],
      [
        [10, 20, 9, 5],
        [20, 30, 1, 0],
      ],
    );
    expect(result.pagesPerSession).toEqual([{ timestampMs: 10, value: 4 }]);
    expect(result.views).toEqual([
      { timestampMs: 10, value: 20 },
      { timestampMs: 20, value: 2 },
    ]);
    expect(result.bounceRate).toEqual([{ timestampMs: 10, value: 0.25 }]);
    expect(result.avgDuration).toEqual([{ timestampMs: 10, value: 2500 }]);
    expect(
      applyOverviewLiveMetricSeries(base(), [[10, 20, 20]], [[10, 21, 10, 8]])
        .pagesPerSession,
    ).toEqual([{ timestampMs: 10, value: 3 }]);
    expect(
      applyOverviewLiveMetricSeries(base(), [[10, 20, 20]], null)
        .pagesPerSession,
    ).toEqual([{ timestampMs: 10, value: 3 }]);
  });
  it("preserves sparse count trends when a dense live baseline connects", () => {
    const row = (
      timestampMs: number,
      views: number,
      visitors: number,
      sessions: number,
    ) => ({
      timestampMs,
      views,
      visitors,
      sessions,
      bounces: 0,
      avgDurationMs: 0,
    });
    const historical = [row(30, 5, 4, 2), row(40, 0, 0, 0), row(50, 3, 2, 1)];
    const ordinary = buildOverviewMetricSeries(historical as never);
    const dense = [row(10, 0, 0, 0), row(20, 0, 0, 0), ...historical];
    const projected = applyOverviewLiveMetricSeries(
      buildOverviewMetricSeries(historical as never),
      dense.map(({ timestampMs: at, views }) => [at, at + 10, views]),
      dense.map(({ timestampMs: at, visitors, sessions }) => [
        at,
        at + 10,
        visitors,
        sessions,
      ]),
    );
    for (const key of ["views", "visitors", "sessions"] as const) {
      expect(projected[key]).toEqual(ordinary[key]);
      expect(buildOverviewMetricSeries(dense as never)[key]).toEqual(
        ordinary[key],
      );
      expect(projected[key][1]).toEqual({ timestampMs: 40, value: 0 });
    }
  });
  it("keeps each count series empty until its first real activity, even across snapshots", () => {
    const empty = buildOverviewMetricSeries([]);
    expect(
      applyOverviewLiveMetricSeries(
        empty,
        [
          [10, 20, 0],
          [20, 30, 0],
        ],
        [
          [10, 20, 0, 0],
          [20, 30, 0, 0],
        ],
      ),
    ).toMatchObject({ views: [], visitors: [], sessions: [] });
    const next = applyOverviewLiveMetricSeries(
      empty,
      [
        [10, 20, 0],
        [20, 30, 3],
        [30, 40, 0],
      ],
      [
        [10, 20, 0, 0],
        [20, 30, 0, 0],
        [30, 40, 2, 1],
      ],
    );
    expect(next.views).toEqual([
      { timestampMs: 20, value: 3 },
      { timestampMs: 30, value: 0 },
    ]);
    expect(next.visitors).toEqual([{ timestampMs: 30, value: 2 }]);
    expect(next.sessions).toEqual([{ timestampMs: 30, value: 1 }]);
  });
  it("updates bounce rates from coherent session counts and omits empty buckets", () => {
    const base = buildOverviewMetricSeries([
      {
        timestampMs: 10,
        views: 12,
        visitors: 8,
        sessions: 4,
        bounces: 1,
        avgDurationMs: 2500,
      },
    ] as never);
    const result = applyOverviewLiveMetricSeries(
      base,
      [
        [10, 20, 15],
        [20, 30, 2],
      ],
      [
        [10, 20, 9, 5, 3],
        [20, 30, 1, 0, 0],
      ],
    );
    expect(result.bounceRate).toEqual([{ timestampMs: 10, value: 0.6 }]);
  });
  it("uses the previous-period label only for unfiltered previous comparisons", () => {
    expect(comparisonLabelForQuery(messages, null)).toBe("Compare");
    expect(
      comparisonLabelForQuery(messages, {
        mode: "previous",
        filters: { root: null },
      } as never),
    ).toBe("Previous period");
    expect(
      comparisonLabelForQuery(messages, {
        mode: "previous",
        filters: { root: { kind: "condition" } },
      } as never),
    ).toBe("Compare");
    expect(
      comparisonLabelForQuery(messages, {
        mode: "same",
        filters: { root: null },
      } as never),
    ).toBe("Compare");
  });
});

describe("overview budget recovery", () => {
  it("recovers only previously live exhausted generations, at most once per cooldown", () => {
    const check = createOverviewBudgetRecovery(300000);
    const a = {},
      b = {},
      c = {},
      d = {};
    const active = {
      phase: "observed",
      views: 1,
      additionalViews: 0,
      endExclusiveMs: 100,
    } as const;
    const budget = { phase: "invalid", reason: "budget" } as const;
    expect(check("site", a, budget, true, 0)).toBe(false);
    expect(check("site", a, active, true, 1)).toBe(false);
    expect(check("site", a, budget, false, 2)).toBe(false);
    expect(check("site", a, budget, true, 3)).toBe(true);
    expect(check("site", a, budget, true, 4)).toBe(false);
    check("site", b, active, true, 5);
    expect(check("site", b, budget, true, 60000)).toBe(false);
    check("site", c, active, true, 300003);
    expect(check("site", c, budget, true, 300003)).toBe(true);
    expect(
      check("site", d, { phase: "invalid", reason: "baseline" }, true, 600003),
    ).toBe(false);
    expect(check("other", c, budget, true, 600004)).toBe(false);
  });
});

describe("overview projection recovery display", () => {
  const report = {
    result: {
      phase: "observed",
      views: 120,
      additionalViews: 20,
      endExclusiveMs: 200,
      totalDurationMs: 1000,
      distinct: { visitors: 10, sessions: 20, bounces: 2, viewsPerSession: 6 },
    } as const,
    trend: [[100, 200, 120]] as const,
    identityTrend: [[100, 200, 10, 20, 2, 1000]] as const,
    dimensions: {
      pathname: [],
      referrerHost: [],
      country: [],
      deviceType: [],
      afterCut: {
        fromMs: 100,
        rows: { path: [["/a", 20]] as const },
        visitorRows: { path: [["/a", 3, 2]] as const },
      },
    },
  };
  const empty = {
    result: null,
    trend: null,
    identityTrend: null,
    dimensions: null,
  };
  const frozen = { scope: "site", report, expiresAt: 300 };
  it("retains only the verified core during a same-scope repair", () => {
    const display = selectOverviewRecoveryDisplay(
      empty,
      frozen,
      "site",
      true,
      250,
    );
    expect(display.result).toBe(report.result);
    expect(display.trend).toBe(report.trend);
    expect(display.identityTrend).toBe(report.identityTrend);
    expect(display.dimensions).toBeNull();
    expect(
      selectOverviewRecoveryDisplay(empty, frozen, "other", true, 250),
    ).toBe(empty);
    expect(
      selectOverviewRecoveryDisplay(empty, frozen, "site", false, 250),
    ).toBe(empty);
    expect(
      selectOverviewRecoveryDisplay(empty, frozen, "site", true, 300),
    ).toBe(empty);
    const gap = {
      ...empty,
      result: { phase: "invalid", reason: "gap" } as const,
    };
    expect(selectOverviewRecoveryDisplay(gap, frozen, "site", true, 250)).toBe(
      gap,
    );
    expect(
      selectOverviewRecoveryDisplay(report, frozen, "site", true, 250),
    ).toBe(report);
  });
  it("identifies lost projections without treating absent baseline capabilities as failures", () => {
    expect(overviewProjectionCapabilities(report)).toEqual([
      "distinct",
      "bounce",
      "duration",
      "trend",
      "identityTrend",
      "bounceTrend",
      "durationTrend",
      "views:path",
      "visitors:path",
    ]);
    const check = createOverviewBudgetRecovery();
    const a = {},
      b = {};
    expect(check("site", a, report.result, true, 0, true)).toBe(false);
    expect(check("site", a, report.result, true, 1, true)).toBe(true);
    expect(check("site", a, report.result, true, 600001, true)).toBe(false);
    expect(check("site", b, report.result, true, 600002, false)).toBe(false);
    expect(check("site", b, report.result, true, 600003, true)).toBe(true);
  });
});
