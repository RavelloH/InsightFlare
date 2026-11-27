import type * as ReactModule from "react";
import type * as ReactQueryModule from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  useQuery: vi.fn(),
  searchParams: vi.fn(),
  fetchOverview: vi.fn(),
  fetchTrend: vi.fn(),
  useRealtimeChannelSelector: vi.fn(),
  beginObservedOverviewViews: vi.fn(),
  realtimeState: null as unknown,
  selectorOptions: null as unknown,
  cleanup: null as (() => void) | null,
  stateUpdates: [] as unknown[],
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useMemo: (factory: () => unknown) => factory(),
    useEffect: (effect: () => undefined | (() => void)) => {
      mocks.cleanup = effect() ?? null;
    },
    useState: (initial: unknown) => [
      initial,
      (value: unknown) => mocks.stateUpdates.push(value),
    ],
  };
});
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactQueryModule>();
  return {
    ...actual,
    keepPreviousData: "keep-previous-data",
    useQuery: mocks.useQuery,
  };
});
vi.mock("@/lib/dashboard/client/data/index", () => ({
  fetchOverview: mocks.fetchOverview,
  fetchTrend: mocks.fetchTrend,
}));
vi.mock("@/lib/dashboard/client/history", () => ({
  useLiveSearchParams: mocks.searchParams,
}));
vi.mock("@/hooks/use-realtime-channel", () => ({
  useRealtimeChannelSelector: (
    _siteId: string,
    selector: (state: unknown) => unknown,
    _equal: unknown,
    options: unknown,
  ) => {
    mocks.selectorOptions = options;
    return selector(mocks.realtimeState);
  },
}));
vi.mock("@/lib/realtime/client", () => ({
  beginObservedOverviewViews: mocks.beginObservedOverviewViews,
}));

import { EMPTY_DASHBOARD_FILTER_DOCUMENT } from "@/lib/dashboard/filter-state";
import type { TimeWindow } from "@/lib/dashboard/query-state";

import {
  useOverviewComparisonQuery,
  useOverviewRealtimeViews,
  useOverviewSummaryQuery,
} from "./metrics-data";

const timeWindow: TimeWindow = {
  preset: "custom",
  from: 0,
  to: 1_000,
  interval: "day",
  timeZone: "UTC",
};
const filters = EMPTY_DASHBOARD_FILTER_DOCUMENT;
const detail = { interval: "day", data: [{ timestampMs: 10, views: 4 }] };

function summaryQuery(comparisonQuery: unknown = null) {
  mocks.useQuery.mockImplementation((options: unknown) => options);
  // useMemo is mocked above so the hook query function can be called directly.
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useOverviewSummaryQuery({
    siteId: "site-1",
    window: timeWindow,
    filters,
    comparisonQuery: comparisonQuery as never,
  }) as unknown as {
    queryFn: (context: {
      signal: AbortSignal;
    }) => Promise<Record<string, unknown>>;
    queryKey: unknown[];
    enabled: boolean;
    placeholderData: unknown;
  };
}

const queryContext = { signal: new AbortController().signal };

beforeEach(() => {
  mocks.useQuery.mockReset();
  mocks.searchParams.mockReset();
  mocks.fetchOverview.mockReset();
  mocks.fetchTrend.mockReset();
  mocks.useRealtimeChannelSelector.mockReset();
  mocks.beginObservedOverviewViews.mockReset();
  mocks.realtimeState = null;
  mocks.selectorOptions = null;
  mocks.cleanup = null;
  mocks.stateUpdates = [];
});

describe("overview query hooks", () => {
  it("starts observing before the private D1 baseline request and disposes its generation", async () => {
    const now = Date.now();
    const window = {
      preset: "30d" as const,
      from: now - 86400000,
      to: now + 30000,
      interval: "day" as const,
      timeZone: "UTC",
    };
    mocks.realtimeState = {
      status: "connected",
      hasConnected: true,
      activeNow: 0,
      visitorsLast30m: 0,
      viewsLast30m: 0,
      snapshotActiveNow: 0,
      events: [],
      points: [],
      visits: [],
      snapshotCoverage: {
        fromMs: now - 1800000,
        toMs: now,
        eventsComplete: true,
        visitsComplete: true,
        pendingOlderVisitsComplete: true,
      },
    };
    const baseline = {
      version: 1 as const,
      siteId: "site-1",
      fromMs: window.from,
      tailFromMs: now - 1740000,
      endExclusiveMs: window.to,
      capturedAtMs: now,
      historicalViews: 100,
      persistedTail: [] as const,
    };
    let onChange: ((value: unknown) => void) | undefined;
    const installBaseline = vi.fn((_value: unknown) => {
      onChange?.({
        phase: "observed",
        views: 101,
        additionalViews: 1,
        endExclusiveMs: window.to,
      });
      return true;
    });
    const session = {
      read: () => ({ phase: "collecting" as const }),
      installBaseline,
      invalidate: vi.fn(),
      advanceEnd: vi.fn(),
      dispose: vi.fn(),
    };
    mocks.beginObservedOverviewViews.mockImplementation((scope, onUpdate) => {
      expect(scope).toEqual({
        siteId: "site-1",
        fromMs: window.from,
        tailFromMs: now - 1740000,
        endExclusiveMs: window.to,
      });
      onChange = onUpdate;
      return session;
    });
    mocks.fetchOverview.mockResolvedValue({
      ok: true,
      viewsBaseline: baseline,
    });
    const result = useOverviewRealtimeViews("site-1", window, filters, null);
    expect(result).toBeNull();
    expect(mocks.selectorOptions).toEqual({ enabled: true });
    expect(mocks.beginObservedOverviewViews).toHaveBeenCalledTimes(1);
    expect(mocks.fetchOverview).toHaveBeenCalledWith(
      "site-1",
      window,
      filters,
      expect.objectContaining({
        includeViewsBaseline: true,
        viewsBaselineTailFromMs: now - 1740000,
        signal: expect.any(AbortSignal),
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(installBaseline).toHaveBeenCalledWith(baseline);
    expect(mocks.stateUpdates).toContainEqual({
      phase: "observed",
      views: 101,
      additionalViews: 1,
      endExclusiveMs: window.to,
    });
    mocks.cleanup?.();
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it("does not request a long-window baseline when DO reports dirty older visits", () => {
    const now = Date.now();
    const window = {
      preset: "30d" as const,
      from: now - 86400000,
      to: now + 30000,
      interval: "day" as const,
      timeZone: "UTC",
    };
    mocks.realtimeState = {
      status: "connected",
      hasConnected: true,
      activeNow: 0,
      visitorsLast30m: 0,
      viewsLast30m: 0,
      snapshotActiveNow: 0,
      events: [],
      points: [],
      visits: [],
      snapshotCoverage: {
        fromMs: now - 1800000,
        toMs: now,
        eventsComplete: true,
        visitsComplete: true,
        pendingOlderVisitsComplete: false,
      },
    };
    useOverviewRealtimeViews("site-1", window, filters, null);
    expect(mocks.beginObservedOverviewViews).not.toHaveBeenCalled();
    expect(mocks.fetchOverview).not.toHaveBeenCalled();
  });

  it("resolves comparison state from live search params and respects disabled queries", () => {
    const comparableWindow = { ...timeWindow, from: 1_000, to: 2_000 };
    mocks.searchParams.mockReturnValue(new URLSearchParams("compare=previous"));
    expect(
      useOverviewComparisonQuery(comparableWindow, filters, false),
    ).toBeNull();
    expect(useOverviewComparisonQuery(comparableWindow, filters)).toMatchObject(
      {
        mode: "previous",
        window: { from: 0, to: 999 },
        filters,
      },
    );

    mocks.searchParams.mockReturnValue(new URLSearchParams("compare=same"));
    expect(useOverviewComparisonQuery(comparableWindow, filters)).toBeNull();
  });

  it("uses embedded previous and detail data without issuing follow-up requests", async () => {
    const current = {
      ok: true,
      data: { views: 10 },
      previousData: { views: 5 },
      detail,
    };
    mocks.fetchOverview.mockResolvedValue(current);
    const options = summaryQuery();
    const result = await options.queryFn(queryContext);

    expect(options.enabled).toBe(true);
    expect(options.placeholderData).toBe("keep-previous-data");
    expect(options.queryKey).toContain("site-1");
    expect(result).toMatchObject({
      overview: current,
      previousOverview: { ok: true, data: { views: 5 } },
      trendData: { interval: "day", data: detail.data },
      dataWindow: { from: 0, to: 1_000, interval: "day", timeZone: "UTC" },
    });
    expect(mocks.fetchOverview).toHaveBeenCalledTimes(1);
    expect(mocks.fetchTrend).not.toHaveBeenCalled();
  });

  it("fetches previous metrics and trend when the overview omits embedded data", async () => {
    mocks.fetchOverview
      .mockResolvedValueOnce({ ok: false, data: { views: 8 } })
      .mockResolvedValueOnce({ ok: true, data: { views: 3 } });
    mocks.fetchTrend.mockResolvedValue({ ok: true, interval: "day", data: [] });
    const options = summaryQuery();
    const result = await options.queryFn(queryContext);

    expect(mocks.fetchOverview).toHaveBeenCalledTimes(2);
    expect(mocks.fetchOverview.mock.calls[1]?.[1]).toMatchObject({
      from: 0,
      to: 0,
    });
    expect(mocks.fetchTrend).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      overview: { ok: false },
      previousOverview: { ok: true, data: { views: 3 } },
      trendData: { interval: "day", data: [] },
    });
  });

  it("loads comparison trends independently and returns comparison payloads", async () => {
    const comparisonQuery = {
      mode: "previous",
      window: { ...timeWindow, from: 0, to: 500 },
      filters,
    };
    mocks.fetchOverview
      .mockResolvedValueOnce({ ok: true, data: { views: 10 }, detail })
      .mockResolvedValueOnce({ ok: true, data: { views: 6 } });
    mocks.fetchTrend.mockResolvedValue({
      ok: true,
      interval: "day",
      data: [{ timestampMs: 20 }],
    });
    const options = summaryQuery(comparisonQuery);
    const result = await options.queryFn(queryContext);

    expect(options.queryKey).toContain("previous");
    expect(mocks.fetchOverview).toHaveBeenCalledTimes(2);
    expect(mocks.fetchTrend).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      overview: { data: { views: 10 } },
      previousOverview: { ok: true },
      comparisonOverview: { data: { views: 6 } },
      trendData: { data: detail.data },
      comparisonTrendData: { data: [{ timestampMs: 20 }] },
    });
  });

  it("falls back on ordinary request errors and rethrows abort errors", async () => {
    mocks.fetchOverview.mockRejectedValue(new Error("offline"));
    mocks.fetchTrend.mockRejectedValue(new Error("offline"));
    const options = summaryQuery();
    const result = await options.queryFn(queryContext);
    expect(result).toMatchObject({
      overview: { ok: true, data: { views: 0 } },
      previousOverview: { ok: true, data: { views: 0 } },
      trendData: { ok: true, interval: "day", data: [] },
    });

    const abort = new Error("aborted");
    abort.name = "AbortError";
    mocks.fetchOverview.mockRejectedValueOnce(abort);
    await expect(summaryQuery().queryFn(queryContext)).rejects.toBe(abort);
  });
});
