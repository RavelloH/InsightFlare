import type * as ReactModule from "react";
import type * as ReactQueryModule from "@tanstack/react-query";
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  useQuery: vi.fn(),
  searchParams: vi.fn(),
  fetchOverview: vi.fn(),
  fetchTrend: vi.fn(),
  useRealtimeChannelSelector: vi.fn(),
  beginObservedOverviewViews: vi.fn(),
  subscribeRealtimeActivity: vi.fn(),
  realtimeState: null as unknown,
  selectorOptions: null as unknown,
  cleanup: null as (() => void) | null,
  stateUpdates: [] as unknown[],
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useCallback: (callback: unknown) => callback,
    useMemo: (factory: () => unknown) => factory(),
    useRef: (initial: unknown) => ({ current: initial }),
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
    equal: (left: unknown, right: unknown) => boolean,
    options: unknown,
  ) => {
    mocks.selectorOptions = options;
    const selected = selector(mocks.realtimeState);
    expect(equal(selected, selector(mocks.realtimeState))).toBe(true);
    return selected;
  },
}));
vi.mock("@/lib/realtime/client", () => ({
  beginObservedOverviewViews: mocks.beginObservedOverviewViews,
  subscribeRealtimeActivity: mocks.subscribeRealtimeActivity,
}));

import { EMPTY_DASHBOARD_FILTER_DOCUMENT } from "@/lib/dashboard/filter-state";
import {
  resolveTimeWindow,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import type { RealtimeActivityUpdate } from "@/lib/realtime/client";
import { RealtimeEventSchema } from "@/schemas/realtime";

import {
  hasOverviewPageviewActivity,
  isOverviewObservationEligible,
  overviewSummaryQueryOptions,
  resolveObservedOverviewEnd,
  useOverviewActivityNotice,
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

function runSummaryQuery(
  options: ReturnType<typeof overviewSummaryQueryOptions>,
  signal = queryContext.signal,
) {
  const queryFn = options.queryFn;
  if (typeof queryFn !== "function") throw new Error("Missing summary query");
  return queryFn({
    client: new QueryClient(),
    queryKey: options.queryKey,
    signal,
    meta: undefined,
  });
}

beforeEach(() => {
  mocks.useQuery.mockReset();
  mocks.searchParams.mockReset();
  mocks.fetchOverview.mockReset();
  mocks.fetchTrend.mockReset();
  mocks.useRealtimeChannelSelector.mockReset();
  mocks.beginObservedOverviewViews.mockReset();
  mocks.subscribeRealtimeActivity.mockReset();
  mocks.realtimeState = null;
  mocks.selectorOptions = null;
  mocks.cleanup = null;
  mocks.stateUpdates = [];
});

describe("overview query hooks", () => {
  it("allows observation only for authorized, unfiltered growing private reports", () => {
    const now = Date.now(),
      window = resolveTimeWindow("today", now, {
        timeZone: "UTC",
        interval: "hour",
      });
    expect(
      isOverviewObservationEligible("site-1", window, filters, null, "scope"),
    ).toBe(true);
    expect(
      isOverviewObservationEligible(
        "public:site-1",
        window,
        filters,
        null,
        "scope",
      ),
    ).toBe(false);
    expect(
      isOverviewObservationEligible("site-1", window, filters, null, undefined),
    ).toBe(false);
    expect(
      isOverviewObservationEligible(
        "site-1",
        { ...window, preset: "yesterday" },
        filters,
        null,
        "scope",
      ),
    ).toBe(false);
    expect(
      isOverviewObservationEligible(
        "site-1",
        { ...window, preset: "24h" },
        filters,
        null,
        "scope",
      ),
    ).toBe(false);
    expect(
      isOverviewObservationEligible(
        "site-1",
        window,
        filters,
        {} as never,
        "scope",
      ),
    ).toBe(false);
    expect(
      isOverviewObservationEligible(
        "site-1",
        window,
        { ...filters, root: {} as never },
        null,
        "scope",
      ),
    ).toBe(false);
    vi.stubEnv("VITE_DEMO_MODE", "1");
    vi.stubEnv("DEV", false);
    try {
      expect(
        isOverviewObservationEligible("site-1", window, filters, null, "scope"),
      ).toBe(false);
      vi.stubEnv("DEV", true);
      expect(
        isOverviewObservationEligible("site-1", window, filters, null, "scope"),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("recognizes only current scoped pageview activity, not custom visit names, future facts or gaps", () => {
    const now = Date.UTC(2026, 10, 28, 12);
    const window = resolveTimeWindow("today", now, {
      timeZone: "UTC",
      interval: "hour",
    });
    const event = RealtimeEventSchema.parse({
      id: "v",
      eventType: "visit",
      eventKind: "pageview",
      eventAt: now,
      visitId: "v",
      visitorId: "visitor",
      siteId: "site-1",
    });
    const check = (updates: Partial<typeof event>, target = window, at = now) =>
      hasOverviewPageviewActivity(
        { type: "events", events: [{ ...event, ...updates }] },
        "site-1",
        target,
        at,
      );
    expect(check({})).toBe(true);
    expect(check({ eventKind: "custom_event" })).toBe(false);
    expect(check({ siteId: "other" })).toBe(false);
    expect(check({ eventAt: now + 1 })).toBe(false);
    expect(check({ eventAt: window.from - 1 })).toBe(false);
    expect(check({}, { ...window, preset: "24h" })).toBe(false);
    expect(check({}, window, Date.UTC(2026, 10, 29))).toBe(false);
    expect(
      hasOverviewPageviewActivity({ type: "gap" }, "site-1", window, now),
    ).toBe(false);
  });
  it("observes passively, publishes at most once until a gap, preserves dismissal and cleans up", () => {
    const now = Date.now(),
      window = resolveTimeWindow("today", now, {
        timeZone: "UTC",
        interval: "hour",
      });
    const event = RealtimeEventSchema.parse({
      id: "v",
      eventType: "visit",
      eventKind: "pageview",
      eventAt: now,
      visitId: "v",
      visitorId: "visitor",
      siteId: "site-1",
    });
    const dispose = vi.fn();
    let callback: ((update: RealtimeActivityUpdate) => void) | undefined;
    mocks.subscribeRealtimeActivity.mockImplementation((_site, listener) => {
      callback = listener;
      return dispose;
    });
    const notice = useOverviewActivityNotice({
      siteId: "site-1",
      window,
      filters,
      comparisonQuery: null,
      authorizationScope: "scope",
      snapshotUpdatedAt: now,
      enabled: true,
    });
    expect(notice.visible).toBe(false);
    expect(mocks.subscribeRealtimeActivity).toHaveBeenCalledOnce();
    expect(mocks.useRealtimeChannelSelector).not.toHaveBeenCalled();
    callback?.({ type: "events", events: [event] });
    callback?.({ type: "events", events: [event] });
    expect(mocks.stateUpdates).toHaveLength(1);
    notice.dismiss();
    const dismissed = mocks.stateUpdates[1];
    callback?.({ type: "gap" });
    callback?.({ type: "events", events: [event] });
    for (const update of mocks.stateUpdates.slice(2)) {
      expect(typeof update).toBe("function");
      expect((update as (value: unknown) => unknown)(dismissed)).toBe(
        dismissed,
      );
    }
    mocks.cleanup?.();
    expect(dispose).toHaveBeenCalledOnce();
    const count = mocks.stateUpdates.length;
    callback?.({ type: "events", events: [event] });
    expect(mocks.stateUpdates).toHaveLength(count);
    expect(mocks.fetchOverview).not.toHaveBeenCalled();
  });
  it("never observes public, unauthorized or fixed-window summaries", () => {
    const now = Date.now(),
      window = resolveTimeWindow("today", now, {
        timeZone: "UTC",
        interval: "hour",
      });
    const input = {
      siteId: "site-1",
      window,
      filters,
      comparisonQuery: null,
      authorizationScope: "scope",
      snapshotUpdatedAt: now,
      enabled: true,
    };
    const publicNotice = useOverviewActivityNotice({
      ...input,
      siteId: "public:site-1",
    });
    const unauthorized = useOverviewActivityNotice({
      ...input,
      authorizationScope: undefined,
    });
    const fixed = useOverviewActivityNotice({
      ...input,
      window: { ...window, preset: "yesterday" },
    });
    expect([publicNotice.visible, unauthorized.visible, fixed.visible]).toEqual(
      [false, false, false],
    );
    expect(mocks.subscribeRealtimeActivity).not.toHaveBeenCalled();
  });

  it("advances the local end without changing the report start, and stops on a day boundary or clock regression", () => {
    const now = Date.UTC(2026, 10, 28, 23, 58, 20);
    const window = resolveTimeWindow("30d", now, {
      timeZone: "UTC",
      interval: "day",
    });
    expect(resolveObservedOverviewEnd(window, window.to, now)).toBe(window.to);
    const next = Date.UTC(2026, 10, 28, 23, 59, 30);
    expect(resolveObservedOverviewEnd(window, window.to, next)).toBe(next + 1);
    expect(
      resolveObservedOverviewEnd(window, next + 1, Date.UTC(2026, 10, 29)),
    ).toBeNull();
    expect(
      resolveObservedOverviewEnd(window, next + 1, now - 60000),
    ).toBeNull();
    expect(
      resolveObservedOverviewEnd({ ...window, preset: "24h" }, window.to, now),
    ).toBeNull();
    const ny = Date.UTC(2026, 10, 1, 5, 30);
    const nyWindow = resolveTimeWindow("today", ny, {
      timeZone: "America/New_York",
    });
    expect(
      resolveObservedOverviewEnd(nyWindow, nyWindow.to, ny + 3600000),
    ).toBe(ny + 3600000 + 1);
    expect(
      resolveObservedOverviewEnd(
        nyWindow,
        nyWindow.to,
        Date.UTC(2026, 10, 2, 5),
      ),
    ).toBeNull();
  });
  it("starts a local clock only after claiming, then expires without network or timer retention", () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2026, 10, 28, 12, 0, 30);
      vi.setSystemTime(now);
      const window = resolveTimeWindow("30d", now, {
        timeZone: "UTC",
        interval: "day",
      });
      mocks.realtimeState = {
        status: "connected",
        hasConnected: true,
        snapshotActiveNow: 0,
        events: [],
        visits: [],
        points: [],
        snapshotCoverage: {
          fromMs: now - 1800000,
          toMs: now,
          eventsComplete: true,
          visitsComplete: true,
          pendingOlderVisitsComplete: true,
        },
      };
      let callback: ((value: unknown) => void) | undefined;
      let state: unknown = { phase: "collecting" };
      const session = {
        read: () => state,
        readTrend: () => null,
        installBaseline: vi.fn(),
        advanceEnd: vi.fn((end: number) => {
          state = {
            phase: "observed",
            views: 100,
            additionalViews: 1,
            endExclusiveMs: end,
          };
        }),
        invalidate: vi.fn((reason: string) => {
          state = { phase: "invalid", reason };
          callback?.(state);
        }),
        dispose: vi.fn(),
      };
      mocks.beginObservedOverviewViews.mockImplementation(
        (_scope, onChange) => {
          callback = onChange;
          return session;
        },
      );
      const generation = useOverviewRealtimeViews(
        "site-1",
        window,
        filters,
        null,
        "auth-1",
        true,
      );
      expect(vi.getTimerCount()).toBe(0);
      expect(generation.takeBaselineIntent()).toBeDefined();
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(31000);
      expect(session.advanceEnd).toHaveBeenLastCalledWith(now + 31000 + 1);
      expect(mocks.fetchOverview).not.toHaveBeenCalled();
      vi.advanceTimersByTime(269000);
      expect(session.invalidate).toHaveBeenCalledExactlyOnceWith("scope");
      expect(vi.getTimerCount()).toBe(0);
      mocks.cleanup?.();
      expect(session.dispose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["visibility", "pagehide", "missing-baseline", "already-invalid"])(
    "retires observation on %s without starting new requests",
    (reason) => {
      vi.useFakeTimers();
      const now = Date.UTC(2026, 10, 28, 12, 0, 30);
      vi.setSystemTime(now);
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue("visible");
      try {
        const window = resolveTimeWindow("30d", now, {
          timeZone: "UTC",
          interval: "day",
        });
        mocks.realtimeState = {
          status: "connected",
          hasConnected: true,
          snapshotActiveNow: 0,
          events: [],
          visits: [],
          points: [],
          snapshotCoverage: {
            fromMs: now - 1800000,
            toMs: now,
            eventsComplete: true,
            visitsComplete: true,
            pendingOlderVisitsComplete: true,
          },
        };
        let state: unknown =
          reason === "already-invalid"
            ? { phase: "invalid", reason: "gap" }
            : { phase: "collecting" };
        let notify: ((value: unknown) => void) | undefined;
        const session = {
          read: () => state,
          readTrend: () => null,
          advanceEnd: vi.fn(),
          installBaseline: vi.fn(),
          dispose: vi.fn(),
          invalidate: vi.fn((reason: string) => {
            state = { phase: "invalid", reason };
            notify?.(state);
          }),
        };
        mocks.beginObservedOverviewViews.mockImplementation(
          (_scope, callback) => {
            notify = callback;
            return session;
          },
        );
        const generation = useOverviewRealtimeViews(
          "site-1",
          window,
          filters,
          null,
          "auth",
          true,
        );
        const intent = generation.takeBaselineIntent();
        if (reason === "already-invalid") {
          expect(intent).toBeUndefined();
          expect(session.dispose).toHaveBeenCalledOnce();
        } else {
          expect(intent).toBeDefined();
          if (reason === "visibility") {
            visibility.mockReturnValue("hidden");
            document.dispatchEvent(new Event("visibilitychange"));
          }
          if (reason === "pagehide")
            globalThis.window.dispatchEvent(new Event("pagehide"));
          if (reason === "missing-baseline") intent!.consume(null);
          expect(session.invalidate).toHaveBeenCalledExactlyOnceWith(
            reason === "missing-baseline" ? "baseline" : "scope",
          );
          expect(vi.getTimerCount()).toBe(0);
          expect(session.installBaseline).not.toHaveBeenCalled();
        }
        expect(mocks.fetchOverview).not.toHaveBeenCalled();
      } finally {
        mocks.cleanup?.();
        visibility.mockRestore();
        vi.useRealTimers();
      }
    },
  );
  it("starts observing before the private D1 baseline request and disposes its generation", async () => {
    const now = Date.now();
    const window = {
      ...resolveTimeWindow("30d", now, { timeZone: "UTC", interval: "day" }),
      to: now + 30000,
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
    let resultState: unknown = { phase: "collecting" };
    const installBaseline = vi.fn((_value: unknown) => {
      resultState = {
        phase: "observed",
        views: 101,
        additionalViews: 1,
        endExclusiveMs: window.to,
      };
      onChange?.(resultState);
      return true;
    });
    const session = {
      read: () => resultState,
      readTrend: () => null,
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
        observeDimensions: true,
      });
      onChange = onUpdate;
      return session;
    });
    mocks.fetchOverview.mockResolvedValue({
      ok: true,
      data: { views: 100 },
      previousData: { views: 50 },
      detail,
      viewsBaseline: baseline,
    });
    const generation = useOverviewRealtimeViews(
      "site-1",
      window,
      filters,
      null,
      "auth-1",
      true,
    );
    expect(generation.result).toBeNull();
    expect(mocks.fetchOverview).not.toHaveBeenCalled();
    expect(mocks.beginObservedOverviewViews).not.toHaveBeenCalled();
    const options = overviewSummaryQueryOptions({
      siteId: "site-1",
      window,
      filters,
      comparisonQuery: null,
      takeBaselineIntent: generation.takeBaselineIntent,
    });
    const result = await runSummaryQuery(options);
    expect(result.overview).not.toHaveProperty("viewsBaseline");
    expect(result.overview.data.views).toBe(100);
    expect(mocks.fetchOverview).toHaveBeenCalledTimes(1);
    expect(mocks.fetchTrend).not.toHaveBeenCalled();
    expect(generation.takeBaselineIntent()).toBeUndefined();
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
    expect(mocks.stateUpdates).toContainEqual(
      expect.objectContaining({
        result: {
          phase: "observed",
          views: 101,
          additionalViews: 1,
          endExclusiveMs: window.to,
        },
      }),
    );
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
    const generation = useOverviewRealtimeViews(
      "site-1",
      window,
      filters,
      null,
      "auth-1",
      true,
    );
    expect(generation.takeBaselineIntent()).toBeUndefined();
    expect(mocks.beginObservedOverviewViews).not.toHaveBeenCalled();
    expect(mocks.fetchOverview).not.toHaveBeenCalled();
  });

  it("never installs a late baseline after the owner generation is disposed", async () => {
    const now = Date.now(),
      window = {
        preset: "30d" as const,
        from: now - 86400000,
        to: now + 30000,
        interval: "day" as const,
        timeZone: "UTC",
      };
    let active = true;
    const consume = vi.fn();
    const take = vi.fn(() => ({
      tailFromMs: now - 1740000,
      isCurrent: () => active,
      consume,
    }));
    let resolve!: (v: unknown) => void;
    mocks.fetchOverview.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const opts = overviewSummaryQueryOptions({
      siteId: "site-1",
      window,
      filters,
      comparisonQuery: null,
      takeBaselineIntent: take,
    });
    const pending = runSummaryQuery(opts);
    active = false;
    resolve({
      ok: true,
      data: { views: 10 },
      previousData: { views: 5 },
      detail,
      viewsBaseline: { persistedTail: [["private-id", now]] },
    });
    const result = await pending;
    expect(consume).not.toHaveBeenCalled();
    expect(result.overview).not.toHaveProperty("viewsBaseline");
    expect(mocks.fetchOverview).toHaveBeenCalledTimes(1);
  });

  it("settles an aborted capture exactly once and never installs the late identity set", async () => {
    const now = Date.now(),
      window: TimeWindow = {
        preset: "30d",
        from: now - 86400000,
        to: now,
        interval: "day",
        timeZone: "UTC",
      };
    const controller = new AbortController();
    const consume = vi.fn();
    let reject!: (error: Error) => void;
    mocks.fetchOverview.mockReturnValue(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    );
    const options = overviewSummaryQueryOptions({
      siteId: "site-1",
      window,
      filters,
      comparisonQuery: null,
      takeBaselineIntent: () => ({
        tailFromMs: now - 1740000,
        isCurrent: () => true,
        consume,
      }),
    });
    const ordinary = overviewSummaryQueryOptions({
      siteId: "site-1",
      window,
      filters,
      comparisonQuery: null,
    });
    expect(options.queryKey).toEqual(ordinary.queryKey);
    const pending = runSummaryQuery(options, controller.signal);
    const error = new Error("cancelled");
    error.name = "AbortError";
    controller.abort();
    expect(consume).toHaveBeenCalledExactlyOnceWith(null);
    reject(error);
    await expect(pending).rejects.toBe(error);
    expect(consume).toHaveBeenCalledTimes(1);
  });

  it("requires an explicit authorization generation and enable flag", () => {
    const now = Date.now(),
      window: TimeWindow = {
        preset: "30d",
        from: now - 86400000,
        to: now,
        interval: "day",
        timeZone: "UTC",
      };
    mocks.realtimeState = {
      status: "connected",
      hasConnected: true,
      snapshotActiveNow: 0,
      events: [],
      visits: [],
      points: [],
      snapshotCoverage: {
        fromMs: now - 1800000,
        toMs: now,
        eventsComplete: true,
        visitsComplete: true,
        pendingOlderVisitsComplete: true,
      },
    };
    const unauthorized = useOverviewRealtimeViews(
      "site-1",
      window,
      filters,
      null,
      undefined,
      true,
    );
    expect(unauthorized.takeBaselineIntent()).toBeUndefined();
    expect(unauthorized.result).toBeNull();
    expect(mocks.selectorOptions).toEqual({ enabled: false });
    const disabled = useOverviewRealtimeViews(
      "site-1",
      window,
      filters,
      null,
      "auth-1",
      false,
    );
    expect(disabled.takeBaselineIntent()).toBeUndefined();
    expect(disabled.result).toBeNull();
    expect(mocks.selectorOptions).toEqual({ enabled: false });
    expect(mocks.beginObservedOverviewViews).not.toHaveBeenCalled();
    expect(mocks.fetchOverview).not.toHaveBeenCalled();
  });

  it("does not claim a capture intent for sliding windows or deferred transport", async () => {
    const now = Date.now(),
      take = vi.fn();
    const window = {
      preset: "24h" as const,
      from: now - 86400000,
      to: now,
      interval: "hour" as const,
      timeZone: "UTC",
    };
    mocks.fetchOverview.mockResolvedValue({
      ok: true,
      data: { views: 10 },
      previousData: { views: 5 },
      detail,
    });
    for (const [w, transport] of [
      [window, undefined],
      [{ ...window, preset: "30d" }, vi.fn()],
    ] as const) {
      const opts = overviewSummaryQueryOptions({
        siteId: "site-1",
        window: w as TimeWindow,
        filters,
        comparisonQuery: null,
        transport,
        takeBaselineIntent: take,
      });
      await runSummaryQuery(opts);
    }
    expect(take).not.toHaveBeenCalled();
    expect(mocks.fetchOverview).toHaveBeenCalledTimes(2);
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

  it("retains independent empty comparison and trend fallbacks on ordinary errors", async () => {
    mocks.fetchOverview.mockRejectedValue(new Error("offline"));
    mocks.fetchTrend.mockRejectedValue(new Error("offline"));
    const result = await summaryQuery({
      mode: "previous",
      window: { ...timeWindow, from: 0, to: 500 },
      filters,
    }).queryFn(queryContext);
    expect(result).toMatchObject({
      overview: { data: { views: 0 } },
      comparisonOverview: { data: { views: 0 } },
      trendData: { data: [] },
      comparisonTrendData: { data: [] },
    });
    expect(mocks.fetchOverview).toHaveBeenCalledTimes(2);
    expect(mocks.fetchTrend).toHaveBeenCalledTimes(2);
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
