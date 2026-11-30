import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveTimeWindow } from "@/lib/dashboard/query-state";
import type { PostCutProjector } from "@/lib/realtime/post-cut-projection";
import type {
  ShareTrendCapture,
  ShareTrendProjectionDelta,
} from "@/lib/realtime/share-trend-projection";
import type { RealtimeChannelState } from "@/lib/realtime/types";

const mocks = vi.hoisted(() => ({
  state: null as unknown as RealtimeChannelState,
  begin: vi.fn(),
  retain: vi.fn(),
  beginOverview: vi.fn(),
  refresh: vi.fn(),
  fetchOverview: vi.fn(),
  fetchTrend: vi.fn(),
}));
vi.mock("@/hooks/use-realtime-channel", () => ({
  useRealtimeChannelSelector: (
    _site: string,
    select: (s: RealtimeChannelState) => unknown,
    _equal: unknown,
    options: { enabled: boolean },
  ) =>
    select(
      options.enabled
        ? mocks.state
        : ({
            status: "disconnected",
            snapshotActiveNow: null,
            events: [],
            visits: [],
            points: [],
          } as unknown as RealtimeChannelState),
    ),
}));
vi.mock("@/lib/realtime/client", () => ({
  beginObservedPostCut: mocks.begin,
  getRealtimeChannelSnapshot: () => mocks.state,
  retainLiveOverview: mocks.retain,
  beginObservedOverviewViews: mocks.beginOverview,
  requestRealtimeSnapshotRefresh: mocks.refresh,
}));
vi.mock("@/lib/dashboard/client/data/index", () => ({
  fetchOverview: mocks.fetchOverview,
  fetchTrend: mocks.fetchTrend,
}));
import {
  useCapturedShareTrend,
  usePostCutReport,
} from "@/components/dashboard/site-pages/common/use-post-cut-report";
import {
  overviewSummaryQueryOptions,
  useOverviewLiveReport,
} from "@/components/dashboard/site-pages/overview/metrics-data";
import { EMPTY_DASHBOARD_FILTER_DOCUMENT } from "@/lib/dashboard/filter-state";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const now = Date.UTC(2026, 10, 30, 12, 0);
const win = resolveTimeWindow("today", now, {
  timeZone: "UTC",
  interval: "hour",
});
const create = () =>
  ({
    accept: () => true,
    read: () => 0,
    dispose: () => {},
  }) satisfies PostCutProjector<number>;
describe("post-cut report page lifecycle", () => {
  let container: HTMLDivElement, root: Root;
  let visibility: "visible" | "hidden";
  let result: { revision: number; value: number } | null;
  let invalidate: () => void;
  const release = vi.fn(),
    dispose = vi.fn(),
    advance = vi.fn();
  const session = { read: () => result, advance, dispose };
  const props = {
    siteId: "site",
    window: win,
    scope: "auth",
    enabled: true,
    create,
  };
  function Page(input: typeof props) {
    const value = usePostCutReport(input);
    return <div>{value === null ? "static" : String(value)}</div>;
  }
  async function render(input = props) {
    await act(async () => {
      root.render(<Page {...input} />);
    });
  }
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(
      () => visibility,
    );
    mocks.state = {
      status: "connected",
      snapshotActiveNow: 1,
      snapshotCoverage: {
        fromMs: now - 1000,
        toMs: now,
        eventsComplete: true,
        visitsComplete: true,
      },
    } as RealtimeChannelState;
    result = { revision: 0, value: 10 };
    vi.clearAllMocks();
    mocks.begin.mockImplementation((_site, _cut, _projector, stop) => {
      invalidate = stop;
      return session;
    });
    mocks.retain.mockReturnValue(release);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it("publishes once per revision and releases when hidden, disabled or replaced", async () => {
    await render();
    expect(container.textContent).toBe("10");
    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(mocks.retain).toHaveBeenCalledWith("site");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("10");
    result = { revision: 1, value: 11 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("11");
    visibility = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(1);
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).toBe("11");
    await render({ ...props, enabled: false });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(2);
    await render({ ...props, scope: "new auth" });
    expect(mocks.begin).toHaveBeenCalledTimes(3);
    await act(async () => {
      invalidate();
    });
    expect(container.textContent).toBe("static");
    await render({ ...props, enabled: false });
    expect(release).toHaveBeenCalledTimes(3);
  });
  it("does not activate uncovered or historical reports", async () => {
    mocks.state = { ...mocks.state, status: "disconnected" };
    await render();
    expect(mocks.begin).not.toHaveBeenCalled();
    mocks.state = { ...mocks.state, status: "connected" };
    await render({ ...props, window: { ...win, preset: "custom" } });
    expect(mocks.begin).not.toHaveBeenCalled();
    await render();
    expect(container.textContent).toBe("10");
    result = null;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("static");
  });
  it("stops at the calendar boundary and on pagehide", async () => {
    await render();
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(1);
    await render({ ...props, scope: "next" });
    vi.setSystemTime(now + 86400000);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(2);
  });
  it("handles synchronous invalidation without acquiring a live badge", async () => {
    mocks.begin.mockImplementation((_site, _cut, _projector, stop) => {
      stop();
      return session;
    });
    await render();
    expect(container.textContent).toBe("static");
    expect(mocks.retain).not.toHaveBeenCalled();
  });
});

describe("overview live report capture and recovery", () => {
  let container: HTMLDivElement, root: Root, queryClient: QueryClient;
  let visibility: "visible" | "hidden";
  let state: unknown;
  let onChange: (value: unknown) => void;
  const refreshWindow = vi.fn();
  const dispose = vi.fn();
  const baseline = { historicalViews: 10 };
  const observed = {
    phase: "observed",
    views: 10,
    additionalViews: 0,
    endExclusiveMs: now + 1,
    distinct: { visitors: 2, sessions: 2, bounces: 1 },
  };
  const session = {
    read: () => state,
    readTrend: () => null,
    readIdentityTrend: () => null,
    readDimensions: () => null,
    installBaseline: vi.fn(() => {
      state = observed;
      return true;
    }),
    invalidate: vi.fn((reason: string) => {
      state = { phase: "invalid", reason };
      onChange(state);
    }),
    advanceEnd: vi.fn(),
    dispose,
    createMockBaseline: vi.fn(() => baseline),
  };
  const props = {
    siteId: "overview-site",
    window: { ...win, to: now + 1 },
    filters: EMPTY_DASHBOARD_FILTER_DOCUMENT,
    comparisonQuery: null,
    authorizationScope: "auth",
    enabled: true,
    refreshWindow,
  };
  function Page(input: typeof props) {
    const report = useOverviewLiveReport(input);
    return <div>{report.displayResult?.phase ?? "static"}</div>;
  }
  async function render(input = props) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Page {...input} />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
  }
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.stubEnv("VITE_DEMO_MODE", "0");
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(
      () => visibility,
    );
    vi.clearAllMocks();
    state = { phase: "collecting" };
    mocks.state = {
      status: "connected",
      hasConnected: true,
      activeNow: 1,
      visitorsLast30m: 1,
      viewsLast30m: 1,
      snapshotActiveNow: 1,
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
    } as RealtimeChannelState;
    mocks.beginOverview.mockImplementation((_scope, callback) => {
      onChange = callback;
      return session;
    });
    mocks.refresh.mockResolvedValue(true);
    mocks.fetchOverview.mockResolvedValue({
      ok: true,
      data: { views: 10 },
      previousData: { views: 5 },
      detail: { interval: "hour", data: [] },
      viewsBaseline: baseline,
    });
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData<unknown>(
      overviewSummaryQueryOptions(props).queryKey,
      {
        overview: { ok: true, data: { views: 10 } },
      },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    container.remove();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  it("captures once, removes the identity baseline from the query cache, and freezes verified data during budget recovery", async () => {
    await render();
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(session.installBaseline).toHaveBeenCalledWith(baseline);
    expect(container.textContent).toBe("observed");
    expect(
      queryClient.getQueryData(overviewSummaryQueryOptions(props).queryKey),
    ).not.toHaveProperty("overview.viewsBaseline");
    await act(async () => {
      session.invalidate("budget");
    });
    expect(refreshWindow).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("observed");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30001);
    });
    expect(container.textContent).toBe("invalid");
    expect(refreshWindow).toHaveBeenCalledTimes(1);
    await render({ ...props, enabled: false });
    expect(container.textContent).toBe("static");
    expect(dispose).toHaveBeenCalledTimes(1);
  });
  it("does not capture while hidden or retry an unavailable refresh", async () => {
    visibility = "hidden";
    mocks.refresh.mockResolvedValue(false);
    await render();
    expect(mocks.refresh).not.toHaveBeenCalled();
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.beginOverview).not.toHaveBeenCalled();
    await render();
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });
  it("does not install a response from a cancelled generation", async () => {
    let resolve!: (value: boolean) => void;
    mocks.refresh.mockReturnValue(
      new Promise<boolean>((done) => {
        resolve = done;
      }),
    );
    await render();
    await render({ ...props, enabled: false });
    await act(async () => {
      resolve(true);
    });
    expect(mocks.beginOverview).not.toHaveBeenCalled();
    expect(session.installBaseline).not.toHaveBeenCalled();
  });
  it("requests a new report window rather than capturing a stale cached cut", async () => {
    vi.setSystemTime(now + 120000);
    await render();
    expect(refreshWindow).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(session.installBaseline).not.toHaveBeenCalled();
  });
});

describe("captured share trend report", () => {
  const time = now + 30_000;
  const reportWindow = { ...win, to: time };
  const point = {
    bucket: 12,
    timestampMs: now,
    totalVisitors: 1,
    visitorsBySeries: { chrome: 1 },
  };
  const capture: ShareTrendCapture = {
    ok: true,
    interval: "hour",
    liveCutMs: time,
    series: [
      { key: "chrome", label: "Chrome", visitors: 1, views: 1, sessions: 1 },
    ],
    data: [
      ...Array.from({ length: 12 }, (_, index) => ({
        bucket: index,
        timestampMs: win.from + index * 3600000,
        totalVisitors: 0,
        visitorsBySeries: { chrome: 0 },
      })),
      point,
    ],
    partialSeed: { point, identities: [["v", now + 1, "visit", "Chrome"]] },
  };
  const release = vi.fn(),
    dispose = vi.fn(),
    advance = vi.fn();
  const fetchCapture =
    vi.fn<
      NonNullable<Parameters<typeof useCapturedShareTrend>[0]["fetchCapture"]>
    >();
  const resolveLabel = () => "Chrome";
  const props = {
    siteId: "site",
    window: reportWindow,
    scope: "auth",
    enabled: true,
    limit: 5,
    fetchCapture,
    resolveLabel,
  };
  let root: Root, container: HTMLDivElement;
  let visibility: "visible" | "hidden";
  let result: { revision: number; value: ShareTrendProjectionDelta } | null;
  function Page(input: typeof props) {
    const value = useCapturedShareTrend(input);
    return (
      <div>{value ? (value.data.at(-1)?.totalVisitors ?? 0) : "static"}</div>
    );
  }
  const render = async (input = props) => {
    await act(async () => {
      root.render(<Page {...input} />);
    });
  };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(time);
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(
      () => visibility,
    );
    mocks.state = {
      status: "connected",
      snapshotActiveNow: 1,
      snapshotCoverage: { fromMs: now - 1000, toMs: now, eventsComplete: true },
    } as RealtimeChannelState;
    result = { revision: 0, value: { points: [], needsOther: false } };
    fetchCapture.mockReset().mockResolvedValue(capture);
    mocks.begin.mockReturnValue({ read: () => result, advance, dispose });
    mocks.retain.mockReturnValue(release);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it("captures once, replaces buckets and releases on hidden or disabled", async () => {
    await render();
    expect(fetchCapture).toHaveBeenCalledTimes(1);
    expect(mocks.begin).toHaveBeenCalledWith(
      "site",
      time,
      expect.any(Object),
      expect.any(Function),
    );
    expect(container.textContent).toBe("1");
    expect(mocks.retain).toHaveBeenCalledTimes(1);
    result = {
      revision: 1,
      value: {
        points: [
          { ...point, totalVisitors: 2, visitorsBySeries: { chrome: 2 } },
        ],
        needsOther: false,
      },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("2");
    expect(fetchCapture).toHaveBeenCalledTimes(1);
    visibility = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(1);
    expect(fetchCapture.mock.calls[0][3].aborted).toBe(true);
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fetchCapture).toHaveBeenCalledTimes(2);
    await render({ ...props, enabled: false });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("uses only local mock facts to reconcile weighted history in development Demo", async () => {
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_DEMO_MODE", "1");
    try {
      const weightedPoint = {
        ...point,
        totalVisitors: 100,
        visitorsBySeries: { chrome: 100 },
      };
      fetchCapture.mockResolvedValue({
        ...capture,
        partialSeed: undefined,
        data: [...capture.data.slice(0, 12), weightedPoint],
      });
      mocks.state = {
        ...mocks.state,
        events: [
          {
            siteId: "site",
            eventKind: "pageview",
            visitorId: "v",
            visitId: "visit",
            startedAt: now + 1,
            eventAt: now + 1,
            browser: "Chrome",
          } as RealtimeChannelState["events"][number],
        ],
      };
      await render();
      expect(container.textContent).toBe("100");
      const projector = mocks.begin.mock
        .calls[0][2] as PostCutProjector<ShareTrendProjectionDelta>;
      expect(projector.read().unavailableBucket).toBeUndefined();
      expect(
        projector.accept(
          {
            ...mocks.state.events[0],
            visitId: "next",
            startedAt: time,
            eventAt: time,
          },
          time,
        ),
      ).toBe(true);
      expect(projector.read().points).toEqual([]);
      expect(
        projector.accept(
          {
            ...mocks.state.events[0],
            visitorId: "new",
            visitId: "next2",
            startedAt: time + 1,
            eventAt: time + 1,
          },
          time + 1,
        ),
      ).toBe(true);
      expect(projector.read().points[0].totalVisitors).toBe(101);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("cancels stale capture on scope change and ignores a late result", async () => {
    let resolveOld!: (value: ShareTrendCapture) => void;
    fetchCapture.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    await render();
    expect(container.textContent).toBe("static");
    await render({ ...props, scope: "other" });
    expect(fetchCapture.mock.calls[0][3].aborted).toBe(true);
    expect(container.textContent).toBe("1");
    await act(async () => {
      resolveOld(capture);
    });
    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("1");
  });
  it("does not claim live until a complete later bucket exists when the seed is unavailable", async () => {
    fetchCapture.mockResolvedValue({ ...capture, partialSeed: undefined });
    result = {
      revision: 0,
      value: { points: [], unavailableBucket: 12, needsOther: false },
    };
    await render();
    expect(container.textContent).toBe("static");
    expect(mocks.retain).not.toHaveBeenCalled();
    result = {
      revision: 1,
      value: {
        points: [
          {
            bucket: 13,
            timestampMs: now + 3600000,
            totalVisitors: 2,
            visitorsBySeries: { chrome: 2 },
          },
        ],
        unavailableBucket: 12,
        needsOther: false,
      },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("2");
    expect(mocks.retain).toHaveBeenCalledTimes(1);
    result = null;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(1);
  });
  it("never captures disconnected or fixed ranges and rejects failed capture", async () => {
    mocks.state = { ...mocks.state, status: "disconnected" };
    await render();
    expect(fetchCapture).not.toHaveBeenCalled();
    mocks.state = { ...mocks.state, status: "connected" };
    await render({ ...props, window: { ...reportWindow, preset: "custom" } });
    expect(fetchCapture).not.toHaveBeenCalled();
    fetchCapture.mockRejectedValueOnce(new Error("failed"));
    await render();
    expect(fetchCapture).toHaveBeenCalledTimes(1);
    expect(mocks.begin).not.toHaveBeenCalled();
    expect(container.textContent).toBe("static");
  });
});
