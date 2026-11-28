import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  Binding,
  SlotType,
} from "@/lib/custom-dashboards/contract/config";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";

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
    enabled?: boolean;
  }) => ({
    queryKey: ["team", input.teamId],
    queryFn: () => mocks.fetchTeamDashboard(input.teamId),
    enabled: input.enabled,
  }),
}));
vi.mock("@/hooks/use-realtime-channel", () => ({
  useRealtimeChannelSelector: () => mocks.activeNow,
}));
vi.mock("@/lib/dashboard/client/history", () => ({
  replaceUrlWithoutNavigation: mocks.replaceUrl,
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
  siteCategoryQueryOptions,
  useGoalName,
  withGoalName,
} from "@/components/dashboard/custom-dashboards/card-data";
import { useCategoryFilterAction } from "@/components/dashboard/custom-dashboards/filter-action";
import {
  definitionLabel,
  formatDefinitionValue,
} from "@/components/dashboard/custom-dashboards/format";
import {
  type ScalarResult,
  useScalarSeries,
} from "@/components/dashboard/custom-dashboards/scalar-data";
import { useSourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";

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
  mocks.search = "";
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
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

  it("uses the realtime channel for active visitors", () => {
    mocks.activeNow = 7;
    const result = renderHook(() =>
      useScalarSeries(binding(site), type("realtime.active-visitors"), options),
    );
    expect(result.current).toMatchObject({
      status: "ready",
      series: { value: 7 },
    });
    mocks.activeNow = null;
    const pending = renderHook(() =>
      useScalarSeries(binding(site), type("realtime.active-visitors"), options),
    );
    expect(pending.current.status).toBe("loading");
  });

  it("sums team sites but refuses filters the team endpoint cannot apply", async () => {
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
    const filtered = renderHook(() =>
      useScalarSeries(binding(team), type("traffic.views"), options),
    );
    expect(filtered.current.status).toBe("filter-unsupported");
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
