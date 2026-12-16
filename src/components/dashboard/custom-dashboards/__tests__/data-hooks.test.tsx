import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  Binding,
  SlotType,
} from "@/lib/custom-dashboards/contract/config";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";
import type {
  RealtimeChannelState,
  RealtimeEventCollection,
} from "@/lib/realtime/types";

const mocks = vi.hoisted(() => ({
  query: {
    window: {
      preset: "7d",
      from: 1_000,
      to: 2_000,
      interval: "day",
      timeZone: "UTC",
    },
    filters: { version: 1, root: null } as { version: 1; root: unknown },
    scopePreference: "auto",
    queryReady: true,
    range: "7d",
  },
  fetchOverview: vi.fn(),
  fetchEventsSummary: vi.fn(),
  fetchEventsTrend: vi.fn(),
  fetchGoalSummary: vi.fn(),
  fetchGoalTimeseries: vi.fn(),
  fetchPerformance: vi.fn(),
  fetchGoals: vi.fn(),
  fetchAdminSites: vi.fn(),
  fetchTeamDashboard: vi.fn(),
  fetchPrivateJson: vi.fn(),
  activeNow: null as number | null,
  realtimeStatus: "connected" as RealtimeChannelState["status"],
  snapshotActiveNow: null as number | null,
  snapshotCoverage: undefined as RealtimeChannelState["snapshotCoverage"],
  retentionCoverage: undefined as RealtimeChannelState["retentionCoverage"],
  eventCollection: undefined as RealtimeEventCollection | undefined,
  replaceUrl: vi.fn(),
  search: "",
}));

vi.mock("@/components/dashboard/shell/dashboard-query-provider", () => ({
  useDashboardQuery: () => mocks.query,
}));
vi.mock("@/lib/dashboard/client/data", () => ({
  fetchOverview: mocks.fetchOverview,
  fetchEventsSummary: mocks.fetchEventsSummary,
  fetchEventsTrend: mocks.fetchEventsTrend,
  fetchGoalSummary: mocks.fetchGoalSummary,
  fetchGoalTimeseries: mocks.fetchGoalTimeseries,
  fetchPerformance: mocks.fetchPerformance,
  fetchGoals: mocks.fetchGoals,
}));
vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: mocks.fetchPrivateJson,
}));
vi.mock("@/lib/dashboard-api/client/edge", () => ({
  fetchAdminSites: mocks.fetchAdminSites,
}));
vi.mock("@/lib/dashboard/team-dashboard-query", () => ({
  teamDashboardQueryOptions: (input: {
    teamId: string;
    window: { from: number; to: number; interval: string; timeZone: string };
    enabled?: boolean;
    filters?: unknown;
  }) => ({
    queryKey: ["team", input.teamId, input.window, input.filters],
    queryFn: () =>
      mocks.fetchTeamDashboard(input.teamId, input.window, input.filters),
    enabled: input.enabled,
  }),
}));
vi.mock("@/hooks/use-realtime-channel", () => ({
  useRealtimeChannelSelector: (
    _siteId: string,
    select: (state: unknown) => unknown,
    _equal: unknown,
    options?: { enabled?: boolean },
  ) =>
    options?.enabled === false
      ? null
      : select({
          status: mocks.realtimeStatus,
          activeNow: mocks.activeNow ?? 0,
          snapshotActiveNow: mocks.snapshotActiveNow,
          snapshotCoverage: mocks.snapshotCoverage,
          retentionCoverage: mocks.retentionCoverage,
          eventCollection: mocks.eventCollection,
          events: [],
        }),
}));
vi.mock("@/lib/dashboard/client/history", () => ({
  replaceUrlWithoutNavigation: mocks.replaceUrl,
  useLiveSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock("@/lib/router", () => ({
  useSearchParams: () => new URLSearchParams(mocks.search),
  usePathname: () => "/zh/app/dashboards/d1",
}));

import {
  calculatedParams,
  formatCalculated,
  useCalculatedSeries,
} from "@/components/dashboard/custom-dashboards/calc-data";
import {
  createCardReadScheduler,
  siteCategoryQueryOptions,
  useGoalName,
  withGoalName,
} from "@/components/dashboard/custom-dashboards/card-data";
import { DashboardGrid } from "@/components/dashboard/custom-dashboards/dashboard-grid";
import { useCategoryFilterAction } from "@/components/dashboard/custom-dashboards/filter-action";
import {
  definitionLabel,
  formatDefinitionValue,
} from "@/components/dashboard/custom-dashboards/format";
import { useCardReadState } from "@/components/dashboard/custom-dashboards/read-transport";
import {
  type ScalarResult,
  useScalarSeries,
} from "@/components/dashboard/custom-dashboards/scalar-data";
import {
  bindingSourcesInScope,
  type SourceCatalog,
  useSourceCatalog,
} from "@/components/dashboard/custom-dashboards/source-catalog";

describe("team binding source scope", () => {
  it("keeps valid bindings readable without shrinking invalid sets or calculations", () => {
    const catalog: SourceCatalog = {
      teams: [{ id: "t1", name: "Team" }],
      sites: [
        { id: "s1", name: "One", domain: "one.test", teamId: "t1" },
        { id: "s2", name: "Two", domain: "two.test", teamId: "t2" },
      ],
      loading: false,
      scopeTeamId: "t1",
      label: () => "",
    };
    const valid = binding({ type: "site", siteId: "s1" });
    const invalid = binding({ type: "site", siteId: "s2" });
    const slot = { type: type("traffic.views"), bindings: [valid, invalid] };
    expect(bindingSourcesInScope(valid, slot, catalog)).toBe(true);
    expect(bindingSourcesInScope(invalid, slot, catalog)).toBe(false);
    expect(
      bindingSourcesInScope(
        binding({ type: "sites", siteIds: ["s1", "s2"] }),
        slot,
        catalog,
      ),
    ).toBe(false);
    const calculated = {
      ...slot,
      type: type("calculated", {
        formula: "A",
        operands: {
          A: {
            definitionId: "traffic.views",
            source: { type: "site", siteId: "s2" },
          },
        },
      }),
    };
    expect(bindingSourcesInScope(valid, calculated, catalog)).toBe(false);
    expect(
      bindingSourcesInScope(invalid, slot, { ...catalog, scopeTeamId: null }),
    ).toBe(true);
  });
});

describe("card read scheduler", () => {
  it("bounds active requests and skips cancelled queued work", async () => {
    const schedule = createCardReadScheduler(2);
    const controller = new AbortController();
    const cancelled = new AbortController();
    const started: number[] = [];
    const releases = new Map<number, () => void>();
    const read = (id: number) => () =>
      new Promise<number>((resolve) => {
        started.push(id);
        releases.set(id, () => resolve(id));
      });
    const first = schedule(controller.signal, read(1));
    const second = schedule(controller.signal, read(2));
    const third = schedule(cancelled.signal, read(3));
    const fourth = schedule(controller.signal, read(4));
    const rejected = expect(third).rejects.toMatchObject({
      name: "AbortError",
    });
    cancelled.abort();
    await rejected;
    await Promise.resolve();
    expect(started).toEqual([1, 2]);
    releases.get(1)?.();
    expect(await first).toBe(1);
    await vi.waitFor(() => expect(started).toEqual([1, 2, 4]));
    releases.get(2)?.();
    releases.get(4)?.();
    expect(await Promise.all([second, fourth])).toEqual([2, 4]);
  });
});

const roots: Root[] = [];

function renderHook<T>(hook: () => T) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const result = { current: undefined as T };
  function Probe() {
    result.current = hook();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  act(() => {
    root.render(
      createElement(QueryClientProvider, { client }, createElement(Probe)),
    );
  });
  return result;
}

async function flush() {
  for (let index = 0; index < 5; index++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

function binding(
  source: Binding["source"],
  extra: Partial<Binding> = {},
): Binding {
  return {
    id: "b",
    source,
    sourceParams: {},
    context: { filterMode: "inherit", filterDsl: "", scopePreference: "auto" },
    ...extra,
  };
}

const type = (definitionId: string, semanticParams = {}): SlotType => ({
  definitionId,
  shape: "scalar",
  semanticParams,
});

const metrics = (views: number) => ({
  views,
  sessions: views / 2,
  visitors: views / 4,
  bounces: 1,
  totalDurationMs: 0,
  avgDurationMs: 1_000,
  bounceRate: 0,
});

const overview = (views: number) => ({
  ok: true,
  data: metrics(views),
  previousData: metrics(views / 2),
  detail: {
    interval: "day",
    data: [{ bucket: 0, timestampMs: 5, ...metrics(views), source: "detail" }],
  },
});

const site = { type: "site" as const, siteId: "s1" };
const options = { withSeries: true, withReference: true };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.query.filters = { version: FILTER_DOCUMENT_VERSION, root: null };
  mocks.activeNow = null;
  mocks.realtimeStatus = "connected";
  mocks.snapshotActiveNow = null;
  mocks.snapshotCoverage = undefined;
  mocks.retentionCoverage = undefined;
  mocks.eventCollection = undefined;
  mocks.search = "";
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
});

describe("dashboard grid read visibility", () => {
  it("prioritizes the first rows, activates nearby cards and pauses background reads without remounting", () => {
    let notify: IntersectionObserverCallback | undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    const oldHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          notify = callback;
        }
        observe = observe;
        unobserve = vi.fn();
        disconnect = disconnect;
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: false,
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    let mounted = 0;
    function Card() {
      const { ready } = useCardReadState();
      // Keep a stable instance marker across visibility transitions.
      const [instance] = useState(() => ++mounted);
      return createElement("span", {
        "data-ready": String(ready),
        "data-instance": String(instance),
      });
    }
    try {
      act(() =>
        root.render(
          createElement(DashboardGrid, {
            layout: {
              baseColumns: 6,
              overrides: {},
              items: Array.from({ length: 13 }, (_, i) => ({
                cardId: "c" + i,
                size: "cube" as const,
              })),
            },
            renderCard: () => createElement(Card),
          }),
        ),
      );
      const tile = (i: number) =>
        host.querySelector('[data-card-id="c' + i + '"]')!;
      const ready = (i: number) =>
        tile(i).firstElementChild?.getAttribute("data-ready");
      expect(observe).toHaveBeenCalledTimes(13);
      expect(ready(0)).toBe("true");
      expect(ready(12)).toBe("false");
      const instance =
        tile(12).firstElementChild?.getAttribute("data-instance");
      const entry = (i: number, isIntersecting: boolean) =>
        ({ target: tile(i), isIntersecting }) as IntersectionObserverEntry;
      act(() =>
        notify?.(
          [entry(0, false), entry(12, true)],
          {} as IntersectionObserver,
        ),
      );
      expect(ready(0)).toBe("false");
      expect(ready(12)).toBe("true");
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      expect(ready(12)).toBe("false");
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: false,
      });
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      expect(ready(12)).toBe("true");
      expect(tile(12).firstElementChild?.getAttribute("data-instance")).toBe(
        instance,
      );
    } finally {
      act(() => root.unmount());
      if (oldHidden) Object.defineProperty(document, "hidden", oldHidden);
      else Reflect.deleteProperty(document, "hidden");
      vi.unstubAllGlobals();
    }
    expect(disconnect).toHaveBeenCalled();
  });
});

describe("useScalarSeries", () => {
  it("projects traffic and reports loading first", async () => {
    mocks.fetchOverview.mockResolvedValue(overview(40));
    const result = renderHook(() =>
      useScalarSeries(binding(site), type("traffic.views"), options),
    );
    expect(result.current.status).toBe("loading");
    await flush();
    expect(result.current).toMatchObject({
      status: "ready",
      series: { value: 40, reference: 20 },
    });
  });

  it("follows the header comparison for the reference and its series", async () => {
    mocks.search = "compare=previous";
    mocks.fetchOverview.mockImplementation(
      async (_siteId: string, window: { from: number }) =>
        window.from === 1_000 ? overview(40) : overview(30),
    );
    const result = renderHook(() =>
      useScalarSeries(binding(site), type("traffic.views"), options),
    );
    await flush();
    // The comparison window ends just before the current one.
    expect(
      mocks.fetchOverview.mock.calls.some(
        (call) => call[1].to < 1_000 && call[1].from < call[1].to,
      ),
    ).toBe(true);
    expect(result.current).toMatchObject({
      status: "ready",
      series: { value: 40, reference: 30 },
    });
    expect(result.current.series?.comparisonPoints).toEqual([
      { timestampMs: 5, value: 30 },
    ]);
  });

  it("reads comparison windows for every family under the header comparison", async () => {
    mocks.search = "compare=previous";
    const isCurrent = (window: { from: number }) => window.from === 1_000;
    const summary = (events: number) => ({
      ok: true,
      summary: {
        events,
        eventTypes: 1,
        sessions: 1,
        visitors: 1,
        avgEventsPerSession: 1,
      },
      cards: {},
    });
    mocks.fetchEventsSummary.mockImplementation(async (_s, window) =>
      summary(isCurrent(window) ? 9 : 3),
    );
    mocks.fetchEventsTrend.mockImplementation(async (_s, window) => ({
      interval: "day",
      series: [],
      data: [
        {
          bucket: 0,
          timestampMs: window.from,
          totalEvents: isCurrent(window) ? 9 : 3,
          eventsBySeries: {},
        },
      ],
    }));
    const events = renderHook(() =>
      useScalarSeries(binding(site), type("event.count"), options),
    );
    const metric = (converted: number) => ({
      total: 10,
      converted,
      conversionRate: converted / 10,
    });
    mocks.fetchGoalSummary.mockImplementation(async (_s, _g, window) => ({
      ok: true,
      data: {
        goal: {},
        summary: {
          sessions: metric(isCurrent(window) ? 4 : 2),
          visitors: metric(1),
        },
      },
    }));
    mocks.fetchGoalTimeseries.mockImplementation(async (_s, _g, window) => ({
      ok: true,
      data: {
        goal: {},
        interval: "day",
        timeseries: [
          {
            timestampMs: window.from,
            sessions: metric(isCurrent(window) ? 4 : 2),
            visitors: metric(1),
          },
        ],
      },
    }));
    const goals = renderHook(() =>
      useScalarSeries(
        binding(site, { sourceParams: { goalId: "g1" } }),
        type("goal.converted"),
        options,
      ),
    );
    const stats = (p75: number) => ({
      avg: p75,
      p50: p75,
      p75,
      p95: p75,
      samples: 2,
    });
    mocks.fetchPerformance.mockImplementation(async (_s, window) => ({
      summaries: { lcp: stats(isCurrent(window) ? 2_000 : 2_500) },
      trends: {
        lcp: [{ timestampMs: window.from, ...stats(2_000) }],
      },
      routes: [],
      countries: [],
    }));
    const performance = renderHook(() =>
      useScalarSeries(binding(site), type("performance.lcp"), options),
    );
    mocks.fetchTeamDashboard.mockImplementation(async (_t, window) => ({
      data: {
        sites: [{ overview: metrics(isCurrent(window) ? 10 : 6) }],
        trend: [],
      },
    }));
    const team = renderHook(() =>
      useScalarSeries(
        binding({ type: "team", teamId: "t1" }),
        type("traffic.views"),
        options,
      ),
    );
    mocks.fetchOverview.mockImplementation(async (_s, window) =>
      overview(isCurrent(window) ? 40 : 20),
    );
    const sites = renderHook(() =>
      useScalarSeries(
        binding({ type: "sites", siteIds: ["a", "b"] }),
        type("traffic.views"),
        options,
      ),
    );
    await flush();
    expect(events.current.series).toMatchObject({ value: 9, reference: 3 });
    expect(events.current.series?.comparisonPoints?.[0]?.value).toBe(3);
    expect(goals.current.series).toMatchObject({ value: 4, reference: 2 });
    expect(goals.current.series?.comparisonPoints).toHaveLength(1);
    expect(performance.current.series).toMatchObject({
      value: 2_000,
      reference: 2_500,
    });
    expect(team.current.series).toMatchObject({ value: 10, reference: 6 });
    expect(sites.current.series).toMatchObject({ value: 80, reference: 40 });
    expect(sites.current.series?.comparisonPoints).toEqual([
      { timestampMs: 5, value: 40 },
    ]);
  });

  it("keeps the default reference without a header comparison", async () => {
    mocks.fetchOverview.mockResolvedValue(overview(40));
    const result = renderHook(() =>
      useScalarSeries(binding(site), type("traffic.views"), options),
    );
    await flush();
    expect(mocks.fetchOverview).toHaveBeenCalledTimes(1);
    expect(result.current.series?.comparisonPoints).toBeUndefined();
  });

  it("reads events with a previous-window reference and a trend", async () => {
    const summary = (events: number) => ({
      ok: true,
      summary: {
        events,
        eventTypes: 1,
        sessions: 1,
        visitors: 1,
        avgEventsPerSession: 1,
      },
      cards: {},
    });
    mocks.fetchEventsSummary
      .mockResolvedValueOnce(summary(9))
      .mockResolvedValueOnce(summary(3));
    mocks.fetchEventsTrend.mockResolvedValue({
      interval: "day",
      series: [],
      data: [{ bucket: 0, timestampMs: 1, totalEvents: 9, eventsBySeries: {} }],
    });
    const result = renderHook(() =>
      useScalarSeries(binding(site), type("event.count"), options),
    );
    await flush();
    expect(result.current.series?.value).toBe(9);
    expect(result.current.series?.points).toHaveLength(1);
    // The reference request uses the preceding window of equal length.
    expect(
      mocks.fetchEventsSummary.mock.calls.map((call) => call[1].from),
    ).toContain(0);
  });

  it("needs a goal id and then reads the goal summary", async () => {
    const missing = renderHook(() =>
      useScalarSeries(binding(site), type("goal.converted"), options),
    );
    expect(missing.current.status).toBe("unsupported");
    const metric = { total: 10, converted: 4, conversionRate: 0.4 };
    mocks.fetchGoalSummary.mockResolvedValue({
      ok: true,
      data: { goal: {}, summary: { sessions: metric, visitors: metric } },
    });
    mocks.fetchGoalTimeseries.mockResolvedValue({
      ok: true,
      data: { goal: {}, interval: "day", timeseries: [] },
    });
    const result = renderHook(() =>
      useScalarSeries(
        binding(site, { sourceParams: { goalId: "g1" } }),
        type("goal.converted", { basis: "visitors" }),
        options,
      ),
    );
    await flush();
    expect(result.current.series?.value).toBe(4);
    expect(mocks.fetchGoalSummary.mock.calls[0]?.[1]).toBe("g1");
  });

  it("reads performance statistics", async () => {
    const stats = { avg: 1, p50: 2, p75: 3, p95: 4, samples: 2 };
    mocks.fetchPerformance.mockResolvedValue({
      summaries: { lcp: stats },
      trends: { lcp: [] },
      routes: [],
      countries: [],
    });
    const result = renderHook(() =>
      useScalarSeries(
        binding(site),
        type("performance.lcp", { statistic: "p95" }),
        {
          withSeries: false,
          withReference: false,
        },
      ),
    );
    await flush();
    expect(result.current.series?.value).toBe(4);
  });

  it("never publishes online counts before a complete presence snapshot", () => {
    const read = () =>
      renderHook(() =>
        useScalarSeries(
          binding(site),
          type("realtime.active-visitors"),
          options,
        ),
      ).current;
    mocks.activeNow = 7;
    expect(read()).toEqual({ status: "loading", series: null });
    mocks.snapshotActiveNow = 7;
    expect(read()).toMatchObject({ status: "ready", series: { value: 7 } });
    mocks.snapshotCoverage = {
      fromMs: 0,
      toMs: 1000,
      eventsComplete: false,
      visitsComplete: false,
      presenceWindowComplete: false,
      recentWindowComplete: false,
    };
    expect(read()).toEqual({ status: "realtime-limited", series: null });
    mocks.snapshotCoverage = {
      ...mocks.snapshotCoverage,
      presenceWindowComplete: true,
    };
    expect(read()).toMatchObject({
      status: "ready",
      series: { value: 7, points: [] },
    });
    mocks.snapshotCoverage = {
      ...mocks.snapshotCoverage,
      recentWindowComplete: true,
    };
    expect(read().series?.points).toHaveLength(25);
    mocks.retentionCoverage = {
      afterMs: 1000,
      presenceWindowComplete: false,
      recentWindowComplete: false,
    };
    expect(read()).toEqual({ status: "realtime-limited", series: null });
    mocks.retentionCoverage = {
      ...mocks.retentionCoverage,
      presenceWindowComplete: true,
    };
    expect(read()).toMatchObject({
      status: "ready",
      series: { value: 7, points: [] },
    });
    mocks.realtimeStatus = "disconnected";
    expect(read()).toEqual({ status: "loading", series: null });
    mocks.realtimeStatus = "connected";
    mocks.snapshotActiveNow = null;
    expect(read()).toEqual({ status: "loading", series: null });
    mocks.realtimeStatus = "failed";
    expect(read()).toEqual({ status: "error", series: null });
    mocks.realtimeStatus = "connected";
    mocks.snapshotActiveNow = 0;
    mocks.activeNow = 0;
    mocks.snapshotCoverage = undefined;
    mocks.retentionCoverage = undefined;
    expect(read()).toMatchObject({ status: "ready", series: { value: 0 } });
  });

  it("shares the bounded online projection between same-site trend cards", () => {
    mocks.activeNow = 3;
    mocks.snapshotActiveNow = 3;
    const forEach = vi.fn();
    mocks.eventCollection = {
      length: 0,
      forEach,
      slice: vi.fn(() => []),
      find: vi.fn(),
    };
    const read = () =>
      renderHook(() =>
        useScalarSeries(
          binding(site),
          type("realtime.active-visitors"),
          options,
        ),
      ).current;
    const first = read();
    const second = read();
    expect(first.series?.points).toBe(second.series?.points);
    expect(first.series?.points.at(-1)?.value).toBe(3);
    expect(forEach).toHaveBeenCalledTimes(1);
    // Expiry of active visitors alone must not rescan historical buckets.
    mocks.activeNow = 2;
    const expired = read();
    expect(expired.series?.points.at(-1)?.value).toBe(2);
    expect(first.series?.points.at(-1)?.value).toBe(3);
    expect(forEach).toHaveBeenCalledTimes(1);
    mocks.eventCollection = { ...mocks.eventCollection, forEach: vi.fn() };
    const other = read();
    expect(other.series?.points).not.toBe(expired.series?.points);
    expect(mocks.eventCollection.forEach).toHaveBeenCalledTimes(1);
  });

  it("sums team sites and forwards the effective filter to the team query", async () => {
    mocks.fetchTeamDashboard.mockResolvedValue({
      data: {
        sites: [{ overview: metrics(10) }, { overview: metrics(30) }],
        trend: [],
      },
    });
    const team = { type: "team" as const, teamId: "t1" };
    const result = renderHook(() =>
      useScalarSeries(binding(team), type("traffic.views"), options),
    );
    await flush();
    expect(result.current.series?.value).toBe(40);
    mocks.query.filters = {
      version: FILTER_DOCUMENT_VERSION,
      root: {
        kind: "condition",
        target: { kind: "field", field: "page.path" },
        operator: "eq",
        value: "/",
      },
    };
    mocks.fetchTeamDashboard.mockResolvedValue({
      data: { sites: [{ overview: metrics(3) }], trend: [] },
    });
    const filtered = renderHook(() =>
      useScalarSeries(binding(team), type("traffic.views"), options),
    );
    await flush();
    expect(mocks.fetchTeamDashboard).toHaveBeenLastCalledWith(
      "t1",
      expect.objectContaining({ from: 1000, to: 2000 }),
      expect.objectContaining({
        root: expect.objectContaining({ kind: "condition" }),
      }),
    );
    expect(filtered.current.series?.value).toBe(3);
  });

  it("merges explicit site sets and reports failures", async () => {
    mocks.fetchOverview
      .mockResolvedValueOnce(overview(10))
      .mockResolvedValueOnce(overview(30));
    const sites = { type: "sites" as const, siteIds: ["a", "b"] };
    const result = renderHook(() =>
      useScalarSeries(binding(sites), type("traffic.views"), options),
    );
    await flush();
    expect(result.current.series?.value).toBe(40);
    mocks.fetchOverview.mockRejectedValue(new Error("boom"));
    const failed = renderHook(() =>
      useScalarSeries(binding(site), type("traffic.sessions"), options),
    );
    await flush();
    expect(failed.current.status).toBe("error");
  });

  it("treats unknown data, missing bindings and invalid filters explicitly", () => {
    expect(
      renderHook(() =>
        useScalarSeries(binding(site), type("nope.metric"), options),
      ).current.status,
    ).toBe("unsupported");
    expect(
      renderHook(() => useScalarSeries(undefined, undefined, options)).current
        .status,
    ).toBe("unsupported");
    const invalid = binding(site, {
      context: {
        filterMode: "inherit",
        filterDsl: "((",
        scopePreference: "auto",
      },
    });
    expect(
      renderHook(() => useScalarSeries(invalid, type("traffic.views"), options))
        .current.status,
    ).toBe("error");
  });
});

describe("useCalculatedSeries", () => {
  const calc = (formula: string, operands: object) =>
    type("calculated", {
      operands,
      formula,
      format: { kind: "percent", decimals: 1 },
      polarity: "higher-better",
    });

  it("combines operands per value, reference and shared bucket", async () => {
    mocks.fetchOverview.mockImplementation(async (_site, _window, filters) =>
      overview(filters?.root ? 10 : 40),
    );
    const result = renderHook(() =>
      useCalculatedSeries(
        binding(site),
        calc("A / B", {
          A: { definitionId: "traffic.views", filterDsl: 'page.path eq "/"' },
          B: { definitionId: "traffic.views" },
        }),
        options,
      ),
    );
    await flush();
    expect(result.current.status).toBe("ready");
    expect(result.current.series?.value).toBe(0.25);
    expect(result.current.series?.reference).toBe(0.25);
    expect(result.current.series?.points).toEqual([
      { timestampMs: 5, value: 0.25 },
    ]);
  });

  it("combines the operands' comparison series under the header comparison", async () => {
    mocks.search = "compare=previous";
    mocks.fetchOverview.mockImplementation(async (_site, window, filters) =>
      overview((window.from === 1_000 ? 40 : 20) / (filters?.root ? 4 : 1)),
    );
    const result = renderHook(() =>
      useCalculatedSeries(
        binding(site),
        calc("A / B", {
          A: { definitionId: "traffic.views", filterDsl: 'page.path eq "/"' },
          B: { definitionId: "traffic.views" },
        }),
        options,
      ),
    );
    await flush();
    expect(result.current.series?.comparisonPoints).toEqual([
      { timestampMs: 5, value: 0.25 },
    ]);
  });

  it("combines only shared finite buckets and ignores undefined ratios", async () => {
    mocks.fetchOverview.mockImplementation(async (_site, _window, filters) => {
      const numerator = Boolean(filters?.root);
      const buckets: Array<[number, number]> = numerator
        ? [
            [5, 1],
            [6, 9],
            [8, 3],
            [9, 1e308],
          ]
        : [
            [5, 2],
            [7, 14],
            [8, 0],
            [9, 0.25],
          ];
      return {
        ...overview(numerator ? 1 : 2),
        detail: {
          interval: "day",
          data: buckets.map(([timestampMs, views], bucket) => ({
            bucket,
            timestampMs,
            ...metrics(views),
            source: "detail",
          })),
        },
      };
    });
    const result = renderHook(() =>
      useCalculatedSeries(
        binding(site),
        calc("A / B", {
          A: { definitionId: "traffic.views", filterDsl: 'page.path eq "/"' },
          B: { definitionId: "traffic.views" },
        }),
        options,
      ),
    );
    await flush();
    expect(result.current).toMatchObject({
      status: "ready",
      series: {
        value: 0.5,
        reference: 0.5,
        points: [{ timestampMs: 5, value: 0.5 }],
      },
    });
  });

  it("propagates an operand source failure instead of calculating an apparent zero", async () => {
    mocks.fetchOverview.mockImplementation(async (siteId) => {
      if (siteId === "fixed") throw new Error("unreadable operand");
      return overview(5);
    });
    const result = renderHook(() =>
      useCalculatedSeries(
        binding(site),
        calc("A - B", {
          A: { definitionId: "traffic.views" },
          B: {
            definitionId: "traffic.views",
            source: { type: "site", siteId: "fixed" },
          },
        }),
        options,
      ),
    );
    await flush();
    expect(result.current).toEqual({ status: "error", series: null });
  });

  it("layers operand filters on the binding filter and honours fixed sources", async () => {
    mocks.fetchOverview.mockResolvedValue(overview(20));
    const withFilter = binding(site, {
      context: {
        filterMode: "inherit",
        filterDsl: 'geo.country eq "cn"',
        scopePreference: "auto",
      },
    });
    renderHook(() =>
      useCalculatedSeries(
        withFilter,
        calc("A - B", {
          A: { definitionId: "traffic.views", filterDsl: 'page.path eq "/"' },
          B: {
            definitionId: "traffic.views",
            source: { type: "site", siteId: "fixed" },
          },
        }),
        { withSeries: false, withReference: false },
      ),
    );
    await flush();
    const sites = mocks.fetchOverview.mock.calls.map((call) => call[0]);
    expect(sites).toEqual(expect.arrayContaining(["s1", "fixed"]));
    const layered = mocks.fetchOverview.mock.calls.find(
      (call) => call[0] === "s1",
    )?.[2];
    expect(layered?.root?.kind).toBe("and");
  });

  it("propagates unsupported operands and invalid params", () => {
    const unsupported = renderHook(() =>
      useCalculatedSeries(
        binding(site),
        calc("A", { A: { definitionId: "nope.metric" } }),
        options,
      ),
    );
    expect(unsupported.current.status).toBe("unsupported");
    const invalid = renderHook(() =>
      useCalculatedSeries(
        binding(site),
        calc("A / B", { A: { definitionId: "traffic.views" } }),
        options,
      ),
    );
    expect(invalid.current.status).toBe("error");
  });

  it("parses params and formats every output kind", () => {
    expect(calculatedParams(type("calculated", {}))).toBeNull();
    const params = calculatedParams(
      calc("A", { A: { definitionId: "traffic.views" } }),
    );
    expect(params?.polarity).toBe("higher-better");
    expect(formatCalculated("en", params, 0.256)).toBe("25.6%");
    expect(formatCalculated("en", null, 1234.4)).toBe("1,234");
    expect(
      formatCalculated(
        "en",
        { ...params!, format: { kind: "decimal", decimals: 2 } },
        1.234,
      ),
    ).toBe("1.23");
    expect(
      formatCalculated(
        "en",
        { ...params!, format: { kind: "duration", decimals: 0 } },
        65_000,
      ),
    ).toMatch(/1/);
  });
});

describe("supporting hooks and helpers", () => {
  it("queries a dimension endpoint sorted by the measure", async () => {
    mocks.fetchPrivateJson.mockResolvedValue({ ok: true, data: { items: [] } });
    const options = siteCategoryQueryOptions(
      "s1",
      mocks.query.window as never,
      { version: FILTER_DOCUMENT_VERSION, root: null },
      "client.browser",
      "visitors",
      true,
    );
    await (options.queryFn as (context: object) => Promise<unknown>)({
      signal: new AbortController().signal,
    });
    expect(mocks.fetchPrivateJson).toHaveBeenCalledWith(
      "/api/private/overview-client-browser",
      expect.objectContaining({
        siteId: "s1",
        sort: "visitors",
        direction: "desc",
      }),
      expect.objectContaining({ batchOverview: true }),
    );
  });

  it("labels sources from the readable sites of each team", async () => {
    mocks.fetchAdminSites.mockResolvedValue([
      { id: "s1", name: "", domain: "a.test" },
      { id: "s2", name: "Shop", domain: "b.test" },
    ]);
    const result = renderHook(() =>
      useSourceCatalog("u", [{ id: "t1", name: "Team" }]),
    );
    await flush();
    const catalog = result.current;
    expect(catalog.sites.map((item) => item.name)).toEqual(["a.test", "Shop"]);
    expect(catalog.label({ type: "site", siteId: "s2" })).toBe("Shop");
    expect(catalog.label({ type: "site", siteId: "gone" })).toBe("gone");
    expect(catalog.label({ type: "team", teamId: "t1" })).toBe("Team");
    expect(catalog.label({ type: "team", teamId: "x" })).toBe("x");
    expect(catalog.label({ type: "sites", siteIds: ["s1", "s2"] })).toBe(
      "a.test + Shop",
    );
  });

  it("adds clicked categories to the URL filter only for mappable dimensions", () => {
    expect(
      renderHook(() => useCategoryFilterAction("event.name")).current,
    ).toBeNull();
    expect(
      renderHook(() => useCategoryFilterAction(undefined)).current,
    ).toBeNull();
    const action = renderHook(() =>
      useCategoryFilterAction("client.deviceType"),
    ).current as (key: string) => void;
    action("__other");
    action("");
    expect(mocks.replaceUrl).not.toHaveBeenCalled();
    action("mobile");
    expect(decodeURIComponent(mocks.replaceUrl.mock.calls[0]?.[0])).toContain(
      "filter[client.deviceType]=mobile",
    );
  });

  it("formats values by unit and falls back to ids for labels", () => {
    const definition = (unit: string) => ({ unit }) as never;
    expect(formatDefinitionValue("en", definition("ratio"), 0.5)).toBe("50.0%");
    expect(formatDefinitionValue("en", definition("decimal"), 1.239)).toBe(
      "1.24",
    );
    expect(
      formatDefinitionValue("en", definition("duration-ms"), 5_000),
    ).toMatch(/5/);
    expect(formatDefinitionValue("en", definition("latency-ms"), 241.4)).toBe(
      "241 ms",
    );
    expect(formatDefinitionValue("en", definition("latency-ms"), 2_604)).toBe(
      "2.60 s",
    );
    expect(formatDefinitionValue("en", undefined, 1_234.6)).toBe("1,235");
    expect(definitionLabel({ a: "A" }, "a")).toBe("A");
    expect(definitionLabel({}, "b")).toBe("b");
  });
});

describe("goal card titles", () => {
  it("names the goal a goal binding reads", async () => {
    mocks.fetchGoals.mockResolvedValue({
      ok: true,
      data: { items: [{ id: "g1", name: "Signup completed" }] },
    });
    const goal = binding(
      { type: "site", siteId: "s1" },
      { sourceParams: { goalId: "g1" } },
    );
    const named = renderHook(() => useGoalName(goal, "goal.converted"));
    const other = renderHook(() => useGoalName(goal, "traffic.views"));
    await flush();
    expect(named.current).toBe("Signup completed");
    expect(other.current).toBeUndefined();
    expect(mocks.fetchGoals).toHaveBeenCalledTimes(1);
    expect(withGoalName("Converted", named.current)).toBe(
      "Converted · Signup completed",
    );
    expect(withGoalName("Views", undefined)).toBe("Views");
  });
});

export type { ScalarResult };
