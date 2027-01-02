import { afterEach, describe, expect, it, vi } from "vitest";

import {
  analyticsNavigationInput,
  readDashboardQueryPreferences,
  resolveDashboardInitialWindow,
} from "@/lib/dashboard/query-preferences";
import {
  buildSidebarSiteTrends,
  buildTeamAggregateTrend,
  buildTeamSiteTrends,
  fetchTeamDashboard,
  sameTeamDashboardWindow,
  takeSidebarTeamSnapshot,
  teamDashboardQueryKey,
  teamDashboardQueryOptions,
  trackSidebarTeamSnapshot,
} from "@/lib/dashboard/team-dashboard-query";
import {
  analyticsFilterRegistry,
  attachFilterScopePreference,
  parseFilterDsl,
} from "@/lib/filter-contract";

const window = {
  from: Date.UTC(2026, 0, 1),
  to: Date.UTC(2026, 0, 3),
  interval: "day" as const,
  timeZone: "UTC",
};

describe("team dashboard query helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("plans only entered navigations with matching time preferences and preserves comparison scope", () => {
    const cookie = encodeURIComponent(
      JSON.stringify({ range: "30d", interval: "day", customRange: null }),
    );
    vi.stubGlobal("document", {
      cookie: "insightflare-dashboard-query=" + cookie,
    });
    const input = {
      preload: false,
      cause: "enter",
      window: { ...window, preset: "30d" as const },
      accountTimeZone: "UTC",
      siteId: "site-a",
      search:
        "scope=session&filter[page.path]=/home&compare=previous&compareFilter[page.path]=/docs",
    };
    const plan = analyticsNavigationInput(input);
    expect(plan).not.toBeNull();
    expect(plan?.siteId).toBe("site-a");
    expect(plan?.window).toBe(input.window);
    expect(plan?.comparisonQuery?.mode).toBe("previous");
    expect(analyticsNavigationInput({ ...input, preload: true })).toBeNull();
    expect(analyticsNavigationInput({ ...input, cause: "stay" })).toBeNull();
    expect(
      analyticsNavigationInput({
        ...input,
        window: { ...input.window, preset: "7d" },
      }),
    ).toBeNull();
    expect(
      analyticsNavigationInput({
        ...input,
        window: { ...input.window, timeZone: "Asia/Tokyo" },
      }),
    ).toBeNull();
  });
  it("uses the full request window as the shared cache identity", () => {
    expect(teamDashboardQueryKey("team-1", window)).toEqual([
      "dashboard",
      "team-dashboard",
      "team-1",
      window.from,
      window.to,
      "day",
      "UTC",
    ]);
    expect(
      sameTeamDashboardWindow(window, { ...window, timeZone: "Asia/Tokyo" }),
    ).toBe(false);
  });

  it("only materializes buckets for visible compact charts with actual traffic", () => {
    const trend = [
      {
        bucket: 0,
        timestampMs: window.from,
        sites: [
          { siteId: "active", views: 10, visitors: 3 },
          { siteId: "empty", views: 0, visitors: 0 },
          { siteId: "unrelated", views: 50, visitors: 20 },
        ],
      },
      {
        bucket: 2,
        timestampMs: window.to,
        sites: [
          { siteId: "active", views: 5, visitors: 2 },
          { siteId: "empty", views: -1, visitors: Number.NaN },
        ],
      },
    ];
    const ids = ["active", "empty", "missing"];
    const pending = buildSidebarSiteTrends(ids, undefined, window, true);
    expect(pending).toEqual({});
    expect(buildSidebarSiteTrends(ids, trend, window, false)).toBe(pending);
    expect(buildSidebarSiteTrends(["empty"], trend, window, true)).toBe(
      pending,
    );
    expect(buildSidebarSiteTrends([], trend, window, true)).toBe(pending);
    expect(buildSidebarSiteTrends(ids, trend, window, true)).toEqual({
      active: buildTeamSiteTrends(ids, trend, window).active,
    });
  });

  it("fills missing buckets without clearing the previous snapshot data", () => {
    const threeDayWindow = {
      ...window,
      to: Date.UTC(2026, 0, 4),
    };
    const thirdDay = Date.UTC(2026, 0, 3);
    const trend = [
      {
        bucket: 0,
        timestampMs: threeDayWindow.from,
        sites: [{ siteId: "site-1", views: 12, visitors: 8 }],
      },
      {
        bucket: 2,
        timestampMs: thirdDay,
        sites: [{ siteId: "site-2", views: 4, visitors: 3 }],
      },
    ];

    expect(buildTeamAggregateTrend(trend, threeDayWindow)).toEqual([
      {
        timestampMs: threeDayWindow.from,
        sites: [{ siteId: "site-1", views: 12, visitors: 8 }],
      },
      { timestampMs: Date.UTC(2026, 0, 2), sites: [] },
      {
        timestampMs: thirdDay,
        sites: [{ siteId: "site-2", views: 4, visitors: 3 }],
      },
    ]);
    expect(
      buildTeamSiteTrends(["site-1", "site-2"], trend, threeDayWindow),
    ).toEqual({
      "site-1": [
        { timestampMs: threeDayWindow.from, views: 12, visitors: 8 },
        { timestampMs: Date.UTC(2026, 0, 2), views: 0, visitors: 0 },
        { timestampMs: thirdDay, views: 0, visitors: 0 },
      ],
      "site-2": [
        { timestampMs: threeDayWindow.from, views: 0, visitors: 0 },
        { timestampMs: Date.UTC(2026, 0, 2), views: 0, visitors: 0 },
        { timestampMs: thirdDay, views: 4, visitors: 3 },
      ],
    });
    expect(buildTeamAggregateTrend([], window)).toEqual([
      { timestampMs: Date.UTC(2026, 0, 1), sites: [] },
      { timestampMs: Date.UTC(2026, 0, 2), sites: [] },
    ]);
  });

  it("normalizes aggregate counts and ignores sites outside the requested set", () => {
    const trend = [
      {
        bucket: 0,
        timestampMs: window.from,
        sites: [
          { siteId: "site-1", views: 3, visitors: -4 },
          { siteId: "site-1", views: Number.NaN, visitors: 2 },
          { siteId: "other", views: 9, visitors: 8 },
        ],
      },
    ];

    expect(buildTeamAggregateTrend(trend, window)[0]).toEqual({
      timestampMs: window.from,
      sites: [
        { siteId: "site-1", views: 3, visitors: 2 },
        { siteId: "other", views: 9, visitors: 8 },
      ],
    });
    expect(
      buildTeamSiteTrends(["site-1"], trend, window)["site-1"]?.[0],
    ).toEqual({ timestampMs: window.from, views: 3, visitors: 2 });
  });

  it("preserves all 25 distinct hourly buckets without merging counts on 2026-11-01 in America/New_York", () => {
    const fallBackWindow = {
      from: Date.parse("2026-11-01T04:00:00.000Z"), // 00:00 EDT
      to: Date.parse("2026-11-02T05:00:00.000Z"), // 00:00 EST
      interval: "hour" as const,
      timeZone: "America/New_York",
    };
    const edtHour = Date.parse("2026-11-01T05:00:00.000Z"); // 01:00 EDT
    const estHour = Date.parse("2026-11-01T06:00:00.000Z"); // 01:00 EST
    const trend = [
      {
        bucket: 1,
        timestampMs: edtHour,
        sites: [{ siteId: "site-1", views: 10, visitors: 6 }],
      },
      {
        bucket: 2,
        timestampMs: estHour,
        sites: [{ siteId: "site-1", views: 15, visitors: 8 }],
      },
    ];

    const aggregate = buildTeamAggregateTrend(trend, fallBackWindow);
    expect(aggregate).toHaveLength(25);
    expect(aggregate.find((point) => point.timestampMs === edtHour)).toEqual({
      timestampMs: edtHour,
      sites: [{ siteId: "site-1", views: 10, visitors: 6 }],
    });
    expect(aggregate.find((point) => point.timestampMs === estHour)).toEqual({
      timestampMs: estHour,
      sites: [{ siteId: "site-1", views: 15, visitors: 8 }],
    });

    const siteTrends = buildTeamSiteTrends(["site-1"], trend, fallBackWindow);
    expect(siteTrends["site-1"]).toHaveLength(25);
    expect(
      siteTrends["site-1"]?.find((point) => point.timestampMs === edtHour),
    ).toEqual({ timestampMs: edtHour, views: 10, visitors: 6 });
    expect(
      siteTrends["site-1"]?.find((point) => point.timestampMs === estHour),
    ).toEqual({ timestampMs: estHour, views: 15, visitors: 8 });
  });

  it("uses the response contract and rejects unsuccessful team dashboard requests", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          data: { sites: [{ id: "site-1" }], trend: [{ bucket: 0 }] },
        }),
      ),
    );
    await expect(fetchTeamDashboard("team-1", window)).resolves.toEqual({
      sites: [{ id: "site-1" }],
      trend: [{ bucket: 0 }],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("teamId=team-1"),
      expect.objectContaining({ credentials: "include", method: "GET" }),
    );

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(fetchTeamDashboard("team-1", window)).rejects.toThrow(
      "fetch_team_dashboard_failed",
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, data: {} })),
    );
    await expect(fetchTeamDashboard("team-1", window)).rejects.toThrow(
      "fetch_team_dashboard_failed",
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, data: {} })),
    );
    await expect(fetchTeamDashboard("team-1", window)).resolves.toEqual({
      sites: [],
      trend: [],
    });
  });

  it("separates filtered team queries from unfiltered snapshots and transmits scope", async () => {
    const filters = attachFilterScopePreference(
      parseFilterDsl('page.path eq "/docs"', analyticsFilterRegistry),
      "session",
    );
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ ok: true, data: { sites: [], trend: [] } }),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    await fetchTeamDashboard("team-1", window, undefined, filters);
    const url = new URL(
      String(fetchMock.mock.calls[0]?.[0]),
      "https://app.test",
    );
    expect(url.searchParams.get("filter[page.path]")).toBe("/docs");
    expect(url.searchParams.get("scope")).toBe("session");
    expect(teamDashboardQueryKey("team-1", window, filters)).not.toEqual(
      teamDashboardQueryKey("team-1", window),
    );
    const snapshot = {
      data: { sites: [], trend: [] },
      window,
      range: "7d" as const,
      fetchedAt: 123,
    };
    const options = teamDashboardQueryOptions({
      teamId: "team-1",
      window,
      filters,
      snapshot,
    });
    expect(options.initialData).toBeUndefined();
    expect(options.placeholderData).toBeUndefined();
  });

  it("uses only a matching snapshot as initial query data", () => {
    const snapshot = {
      data: { sites: [], trend: [] },
      window,
      range: "7d" as const,
      fetchedAt: 123,
    };
    const withSnapshot = teamDashboardQueryOptions({
      teamId: "team-1",
      window,
      range: "custom",
      snapshot,
    });
    expect(withSnapshot.initialData).toBe(snapshot);
    expect(withSnapshot.initialDataUpdatedAt).toBe(123);
    expect(withSnapshot.enabled).toBe(true);

    const withoutSnapshot = teamDashboardQueryOptions({
      teamId: "",
      window,
      snapshot: { ...snapshot, window: { ...window, to: window.to + 1 } },
      enabled: false,
    });
    expect(withoutSnapshot.initialData).toBeUndefined();
    expect(withoutSnapshot.initialDataUpdatedAt).toBeUndefined();
    expect(withoutSnapshot.enabled).toBe(false);

    const defaulted = teamDashboardQueryOptions({
      teamId: "team-1",
      window,
    });
    expect(defaulted.enabled).toBe(true);
    expect(defaulted.initialData).toBeUndefined();
    expect(defaulted.initialDataUpdatedAt).toBeUndefined();

    const trend = buildTeamAggregateTrend(
      [
        {
          bucket: 0,
          timestampMs: window.to + 24 * 60 * 60_000,
          sites: [{ siteId: "site-1", views: 1, visitors: 1 }],
        },
      ],
      window,
    );
    expect(trend.at(-1)).toEqual({
      timestampMs: window.to + 24 * 60 * 60_000,
      sites: [{ siteId: "site-1", views: 1, visitors: 1 }],
    });

    const siteTrend = buildTeamSiteTrends(
      ["site-1"],
      [
        {
          bucket: 0,
          timestampMs: window.to + 24 * 60 * 60_000,
          sites: [{ siteId: "site-1", views: 1, visitors: 1 }],
        },
      ],
      window,
    );
    expect(siteTrend["site-1"]?.at(-1)).toEqual({
      timestampMs: window.to + 24 * 60 * 60_000,
      views: 1,
      visitors: 1,
    });
  });

  it("consumes only tracked, exact team/window sidebar handoffs once", async () => {
    const snapshot = {
      data: { sites: [], trend: [] },
      window,
      range: "7d" as const,
      fetchedAt: Date.now() - 60_000,
    };
    const deferred = {
      teamId: "team-1",
      window,
      promise: Promise.resolve(snapshot),
    };
    trackSidebarTeamSnapshot(undefined);
    expect(
      takeSidebarTeamSnapshot(undefined, "team-1", window),
    ).toBeUndefined();
    expect(takeSidebarTeamSnapshot(deferred, "team-1", window)).toBeUndefined();
    trackSidebarTeamSnapshot(deferred);
    expect(takeSidebarTeamSnapshot(deferred, "team-2", window)).toBeUndefined();
    expect(
      takeSidebarTeamSnapshot(deferred, "team-1", {
        ...window,
        to: window.to + 1,
      }),
    ).toBeUndefined();
    await expect(
      takeSidebarTeamSnapshot(deferred, "team-1", window),
    ).resolves.toBe(snapshot);
    expect(takeSidebarTeamSnapshot(deferred, "team-1", window)).toBeUndefined();
  });

  it("expires unused received handoffs without renewing them on rerender", async () => {
    vi.useFakeTimers();
    const deferred = {
      teamId: "team-1",
      window,
      promise: Promise.resolve({
        data: { sites: [], trend: [] },
        window,
        range: "7d" as const,
        fetchedAt: Date.now(),
      }),
    };
    trackSidebarTeamSnapshot(deferred);
    await deferred.promise;
    vi.advanceTimersByTime(16_000);
    trackSidebarTeamSnapshot(deferred);
    expect(takeSidebarTeamSnapshot(deferred, "team-1", window)).toBeUndefined();
  });

  it("does not expire pending handoffs and preserves a null or rejected result", async () => {
    vi.useFakeTimers();
    let finish!: (value: null) => void;
    const deferred = {
      teamId: "team-1",
      window,
      promise: new Promise<null>((resolve) => {
        finish = resolve;
      }),
    };
    trackSidebarTeamSnapshot(deferred);
    vi.advanceTimersByTime(30_000);
    const result = takeSidebarTeamSnapshot(deferred, "team-1", window);
    expect(result).toBe(deferred.promise);
    finish(null);
    await expect(result).resolves.toBeNull();
    const rejected = {
      ...deferred,
      promise: Promise.reject(new Error("stream")),
    };
    trackSidebarTeamSnapshot(rejected);
    await expect(
      takeSidebarTeamSnapshot(rejected, "team-1", window),
    ).rejects.toThrow("stream");
  });

  it("joins a matching streamed snapshot without duplicating the private API request", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const snapshot = {
      data: { sites: [], trend: [] },
      window,
      range: "7d" as const,
      fetchedAt: 123,
    };
    let resolve!: (value: typeof snapshot) => void;
    const stream = new Promise<typeof snapshot>((finish) => {
      resolve = finish;
    });
    const options = teamDashboardQueryOptions({
      teamId: "team-1",
      window,
      readDeferredSnapshot: () => stream,
    });
    const result = options.queryFn!({
      signal: new AbortController().signal,
    } as never);
    expect(fetchMock).not.toHaveBeenCalled();
    resolve(snapshot);
    await expect(result).resolves.toBe(snapshot);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps route prefetch alive through temporary observer detach", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ ok: true, data: { sites: [], trend: [] } }),
          ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;
    const readSignal = vi.fn(() => signal);
    const context = {
      get signal() {
        return readSignal();
      },
    };
    const options = teamDashboardQueryOptions({
      teamId: "team-1",
      window,
      retainInFlight: true,
    });
    await options.queryFn!(context as never);
    expect(readSignal).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeUndefined();
    const normal = teamDashboardQueryOptions({ teamId: "team-1", window });
    await normal.queryFn!(context as never);
    expect(readSignal).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[1]?.[1]?.signal).toBe(signal);
  });

  it("falls back to the authenticated API when streamed data is missing, rejected or mismatched", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ ok: true, data: { sites: [], trend: [] } }),
          ),
      );
    vi.stubGlobal("fetch", fetchMock);
    for (const readDeferredSnapshot of [
      () => Promise.resolve(null),
      () => Promise.reject(new Error("stream failed")),
      () =>
        Promise.resolve({
          data: { sites: [], trend: [] },
          window: { ...window, timeZone: "Asia/Tokyo" },
          range: "7d" as const,
          fetchedAt: 123,
        }),
    ]) {
      const options = teamDashboardQueryOptions({
        teamId: "team-1",
        window,
        readDeferredSnapshot,
      });
      await expect(
        options.queryFn!({ signal: new AbortController().signal } as never),
      ).resolves.toMatchObject({ window });
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("adds default and requested ranges when executing a dashboard query", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ ok: true, data: { sites: [], trend: [] } }),
          ),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const defaulted = teamDashboardQueryOptions({ teamId: "team-1", window });
    await expect(
      defaulted.queryFn!({ signal: new AbortController().signal } as never),
    ).resolves.toMatchObject({ range: "30d" });

    const requested = teamDashboardQueryOptions({
      teamId: "team-1",
      window,
      range: "7d",
    });
    await expect(
      requested.queryFn!({ signal: new AbortController().signal } as never),
    ).resolves.toMatchObject({ range: "7d" });
  });
});

describe("dashboard query preferences", () => {
  it("reads a range preference and reporting timezone from cookies", () => {
    const cookie = [
      "insightflare-dashboard-query=%7B%22range%22%3A%227d%22%2C%22interval%22%3A%22day%22%2C%22customRange%22%3Anull%7D",
      "insightflare-reporting-time-zone=Asia%2FTokyo",
    ].join("; ");

    expect(readDashboardQueryPreferences(cookie)).toEqual({
      range: "7d",
      interval: "day",
      customRange: null,
    });
    expect(
      resolveDashboardInitialWindow(cookie, Date.UTC(2026, 0, 10)),
    ).toMatchObject({
      preset: "7d",
      interval: "day",
      timeZone: "Asia/Tokyo",
    });
  });

  it("falls back safely for absent, malformed, and invalid preference cookies", () => {
    expect(readDashboardQueryPreferences(null)).toEqual({
      range: "30d",
      customRange: null,
    });
    expect(readDashboardQueryPreferences("other=value")).toEqual({
      range: "30d",
      customRange: null,
    });
    expect(
      readDashboardQueryPreferences(
        "insightflare-dashboard-query=%7Binvalid-json",
      ),
    ).toEqual({ range: "30d", customRange: null });
    expect(
      readDashboardQueryPreferences(
        "insightflare-dashboard-query=%7B%22interval%22%3A%22invalid%22%2C%22customRange%22%3A%7B%22from%22%3A10%2C%22to%22%3A5%7D%7D",
      ),
    ).toEqual({ range: "30d", interval: undefined, customRange: null });
    expect(
      readDashboardQueryPreferences(
        "insightflare-dashboard-query=%7B%22customRange%22%3A%7B%22from%22%3A10%2C%22to%22%3A20%7D%7D",
      ),
    ).toEqual({
      range: "30d",
      interval: undefined,
      customRange: { from: 10, to: 20 },
    });
    expect(
      readDashboardQueryPreferences(
        "insightflare-dashboard-query=%7B%22customRange%22%3A%7B%22from%22%3A%22bad%22%2C%22to%22%3A20%7D%7D",
      ),
    ).toEqual({ range: "30d", interval: undefined, customRange: null });
    expect(
      readDashboardQueryPreferences("insightflare-dashboard-query"),
    ).toEqual({ range: "30d", customRange: null });
    expect(
      readDashboardQueryPreferences("insightflare-dashboard-query=%ZZ"),
    ).toEqual({ range: "30d", customRange: null });
  });
  it("prefers an explicitly configured reporting timezone over a missing or stale cookie", () => {
    const now = Date.UTC(2026, 0, 10);
    expect(
      resolveDashboardInitialWindow(null, now, "Asia/Tokyo").timeZone,
    ).toBe("Asia/Tokyo");
    expect(
      resolveDashboardInitialWindow(
        "insightflare-reporting-time-zone=UTC",
        now,
        "Asia/Tokyo",
      ).timeZone,
    ).toBe("Asia/Tokyo");
    expect(
      resolveDashboardInitialWindow(
        "insightflare-reporting-time-zone=Asia%2FShanghai",
        now,
      ).timeZone,
    ).toBe("Asia/Shanghai");
  });
});
