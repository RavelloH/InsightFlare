import { afterEach, describe, expect, it, vi } from "vitest";

import {
  fetchOverviewGeoDimensionTabPage,
  fetchOverviewGeoPoints,
} from "@/lib/dashboard/client/data/geo";
import {
  fetchOverviewClientDimensionTab,
  fetchOverviewPageCardTab,
  fetchOverviewSourceCardTab,
} from "@/lib/dashboard/client/data/tabs";
import {
  createDeferredPrivateReadTransport,
  fetchPrivateJson,
  fetchPrivateJsonMutate,
  privateReadIdentity,
  publicDashboardSiteId,
} from "@/lib/dashboard/client/request";
describe("dashboard client request helpers", () => {
  const realFetch = globalThis.fetch;
  const realDemoMode = process.env.VITE_DEMO_MODE;

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realDemoMode == null) {
      delete process.env.VITE_DEMO_MODE;
    } else {
      process.env.VITE_DEMO_MODE = realDemoMode;
    }
    vi.restoreAllMocks();
  });

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  it("dedupes concurrent GET requests by URL and clears the entry after settlement", async () => {
    delete process.env.VITE_DEMO_MODE;
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ ok: true, value: "shared" })),
      );
    globalThis.fetch = fetchMock;

    const [first, second] = await Promise.all([
      fetchPrivateJson<{ value: string }>("/api/private/example", {
        siteId: "site-1",
      }),
      fetchPrivateJson<{ value: string }>("/api/private/example", {
        siteId: "site-1",
      }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ ok: true, value: "shared" });
    expect(second).toEqual({ ok: true, value: "shared" });

    await fetchPrivateJson<{ value: string }>("/api/private/example", {
      siteId: "site-1",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("skips dedupe when disabled or when a signal is provided", async () => {
    delete process.env.VITE_DEMO_MODE;
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ ok: true, value: "fresh" })),
      );
    globalThis.fetch = fetchMock;
    const signal = new AbortController().signal;

    await Promise.all([
      fetchPrivateJson(
        "/api/private/no-dedupe",
        { siteId: "site-1" },
        {
          dedupe: false,
        },
      ),
      fetchPrivateJson(
        "/api/private/no-dedupe",
        { siteId: "site-1" },
        {
          dedupe: false,
        },
      ),
      fetchPrivateJson(
        "/api/private/with-signal",
        { siteId: "site-1" },
        {
          signal,
        },
      ),
      fetchPrivateJson(
        "/api/private/with-signal",
        { siteId: "site-1" },
        {
          signal,
        },
      ),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2][1]).toMatchObject({
      method: "GET",
      credentials: "include",
      signal,
    });
  });

  it("rewrites public dashboard GET requests and omits credentials", async () => {
    delete process.env.VITE_DEMO_MODE;
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ ok: true, value: "public" })),
      );
    globalThis.fetch = fetchMock;

    await expect(
      fetchPrivateJson("/api/private/overview", {
        siteId: publicDashboardSiteId("team site/one"),
        from: 1,
        to: 2,
      }),
    ).resolves.toEqual({ ok: true, value: "public" });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/public/share/team%20site%2Fone/overview?from=1&to=2",
      expect.objectContaining({
        method: "GET",
        credentials: "omit",
      }),
    );
    expect(String(fetchMock.mock.calls[0][0])).not.toContain("siteId=");
  });

  it("uses local Worker for public analytics but keeps non-fixture private reads on fetch", async () => {
    process.env.VITE_DEMO_MODE = "1";
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ value: "private" }));
    globalThis.fetch = fetchMock;
    const transport = await import("@/lib/demo/transport/client");
    const local = vi
      .spyOn(transport, "fetchDemoBrowserJson")
      .mockResolvedValue({ value: "public" });
    await expect(
      fetchPrivateJson("/api/private/overview", { siteId: "site-1" }),
    ).resolves.toEqual({ value: "private" });
    await expect(
      fetchPrivateJson("/api/private/overview", {
        siteId: publicDashboardSiteId("acme-corp-com"),
      }),
    ).resolves.toEqual({ value: "public" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(local).toHaveBeenCalledWith(
      "/api/public/share/acme-corp-com/overview",
      undefined,
    );
  });

  it("keeps public and private request dedupe keys separate", async () => {
    delete process.env.VITE_DEMO_MODE;
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ ok: true, value: "fresh" })),
      );
    globalThis.fetch = fetchMock;

    await Promise.all([
      fetchPrivateJson("/api/private/overview", { siteId: "site-1" }),
      fetchPrivateJson("/api/private/overview", {
        siteId: publicDashboardSiteId("site-1"),
      }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "/api/private/overview?siteId=site-1",
    );
    expect(fetchMock.mock.calls[1][0]).toBe(
      "/api/public/share/site-1/overview",
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      credentials: "include",
    });
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      credentials: "omit",
    });
  });

  it("throws AbortError before issuing a request when the signal is already aborted", async () => {
    delete process.env.VITE_DEMO_MODE;
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;
    const controller = new AbortController();
    controller.abort();

    await expect(
      fetchPrivateJson("/api/private/aborted", undefined, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      name: "AbortError",
      message: "Aborted",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("includes response text in GET and mutate errors", async () => {
    delete process.env.VITE_DEMO_MODE;
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("get failed", { status: 503 }))
      .mockResolvedValueOnce(new Response("mutate failed", { status: 400 }));

    await expect(fetchPrivateJson("/api/private/fail")).rejects.toThrow(
      "Request failed (503 /api/private/fail): get failed",
    );
    await expect(
      fetchPrivateJsonMutate("/api/private/fail-mutate", "DELETE"),
    ).rejects.toThrow(
      "Request failed (400 /api/private/fail-mutate): mutate failed",
    );
  });

  it("serializes mutation params and optional JSON bodies", async () => {
    delete process.env.VITE_DEMO_MODE;
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ ok: true, saved: true })),
      );
    globalThis.fetch = fetchMock;

    await expect(
      fetchPrivateJsonMutate(
        "/api/private/sites",
        "POST",
        { siteId: "site 1" },
        { name: "Docs" },
      ),
    ).resolves.toEqual({ ok: true, saved: true });
    await fetchPrivateJsonMutate("/api/private/sites", "DELETE", {
      siteId: "site-2",
    });

    expect(fetchMock.mock.calls[0][0]).toBe("/api/private/sites?siteId=site+1");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Docs" }),
    });
    expect(fetchMock.mock.calls[1][1]).toEqual({
      method: "DELETE",
      credentials: "include",
      cache: "no-store",
    });
  });

  it("uses fetch for mutations in demo mode", async () => {
    process.env.VITE_DEMO_MODE = "1";
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ ok: true, saved: true }));
    globalThis.fetch = fetchMock;

    await expect(
      fetchPrivateJsonMutate(
        "/api/private/sites",
        "POST",
        { siteId: "site-1" },
        {
          name: "Demo",
        },
      ),
    ).resolves.toEqual({ ok: true, saved: true });
    expect(fetchMock).toHaveBeenCalledWith("/api/private/sites?siteId=site-1", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Demo" }),
    });
  });
});

describe("batched overview reads", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const params = (limit: number, extra: Record<string, string> = {}) => ({
    siteId: "site-1",
    from: 1,
    to: 2,
    limit,
    scope: "session",
    "filter[country]": "US",
    ...extra,
  });
  const read = (
    path: string,
    limit: number,
    signal?: AbortSignal,
    extra?: Record<string, string>,
  ) =>
    fetchPrivateJson<unknown>("/api/private/" + path, params(limit, extra), {
      batchOverview: true,
      signal,
    });
  const respond = (body: unknown, status = 200) => {
    const fetchMock = vi.fn(async (url: string) =>
      url.startsWith("/api/private/query-batch")
        ? new Response(JSON.stringify(body), { status })
        : new Response(JSON.stringify({ single: true })),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  };
  const conversion = (path: string, id: string, signal?: AbortSignal) =>
    fetchPrivateJson(
      "/api/private/" + path,
      { siteId: "site-1", from: 1, to: 2, id },
      { dedupe: false, signal },
    );
  const pair = (limit: number) =>
    Promise.allSettled([
      read("page-query", limit),
      read("overview-geo-country", limit),
    ]);

  it.each(["funnels", "goal-summary"])(
    "batches only same-window private %s reads and preserves IDs",
    async (path) => {
      const fetchMock = respond({
        ok: true,
        items: [
          { status: 200, body: { id: "one" } },
          { status: 200, body: { id: "two" } },
        ],
      });
      const get = (id: string, to = 10, siteId = "site-1") =>
        fetchPrivateJson(
          "/api/private/" + path,
          {
            siteId,
            from: 1,
            to,
            id,
            ...(path === "goal-summary" ? { goalFingerprint: "fp-" + id } : {}),
          },
          { dedupe: false },
        );
      expect(
        await Promise.all([
          get("one"),
          get("two"),
          get("three", 20),
          get("four", 10, "public:example"),
        ]),
      ).toEqual([
        { id: "one" },
        { id: "two" },
        { single: true },
        { single: true },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      const batch = vi
        .mocked(globalThis.fetch)
        .mock.calls.find(([url]) => String(url).includes("query-batch"));
      const body = JSON.parse(String(batch?.[1]?.body)) as {
        items: { query: string }[];
      };
      expect(
        body.items.map((item) => new URLSearchParams(item.query).get("id")),
      ).toEqual(["one", "two"]);
    },
  );

  it.each(["funnels", "goal-summary"])(
    "batches private %s reads with the same filter and scope",
    async (path) => {
      const fetchMock = respond({
        ok: true,
        items: [
          { status: 200, body: "one" },
          { status: 200, body: "two" },
        ],
      });
      const get = (id: string, value: string, scope?: string) =>
        fetchPrivateJson(
          "/api/private/" + path,
          {
            siteId: "site-1",
            from: 1,
            to: 30,
            id,
            // A session fact, which the cards of the overview read alone.
            "filter[session.views][gte]": value,
            ...(scope ? { scope } : {}),
          },
          { dedupe: false },
        );
      expect(
        await Promise.all([
          get("one", "2"),
          get("two", "2"),
          get("three", "3"),
          get("four", "2", "visitor"),
        ]),
      ).toEqual(["one", "two", { single: true }, { single: true }]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it("sends full groups at once and maps each item to its caller", async () => {
    const fetchMock = respond({
      ok: true,
      items: [
        { status: 200, body: "a" },
        { status: 500, body: null },
        { status: 200, body: "c" },
        { status: 200, body: "d" },
      ],
    });
    const results = await Promise.allSettled(
      [
        "page-query",
        "overview-geo-country",
        "overview-geo-city",
        "overview-page-path",
      ].map((path) => read(path, 11)),
    );
    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends the first cards and the map of an unfiltered overview together", async () => {
    const paths = [
      "overview-page-path",
      "overview-source-domain",
      "overview-client-browser",
      "overview-geo-country",
      "overview-geo-points",
    ];
    const fetchMock = respond({
      ok: true,
      items: paths.map((path) => ({ status: 200, body: path })),
    });
    const window = {
      preset: "custom" as const,
      from: 1,
      to: 2,
      interval: "day" as const,
      timeZone: "UTC",
    };
    const none = { version: 1 as const, root: null };
    const options = {
      batchOverview: true,
      resolvedScope: "event" as const,
      sort: "views" as const,
      direction: "desc" as const,
      limit: 100,
    };
    // Only the request matters here, not how the cards read the answer.
    await Promise.allSettled([
      fetchOverviewPageCardTab("site-1", window, "path", none, options),
      fetchOverviewSourceCardTab("site-1", window, "domain", none, options),
      fetchOverviewClientDimensionTab(
        "site-1",
        window,
        "browser",
        none,
        options,
      ),
      fetchOverviewGeoDimensionTabPage(
        "site-1",
        window,
        "country",
        none,
        options,
      ),
      fetchOverviewGeoPoints("site-1", window, none, {
        batchOverview: true,
        resolvedScope: "event",
        limit: 5000,
      }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]! as unknown as [
      string,
      RequestInit,
    ];
    const { items } = JSON.parse(String(init.body)) as {
      items: { path: string }[];
    };
    expect(items.map((item) => item.path)).toEqual(paths);
    // A filter keeps the map and the source card out of the group.
    fetchMock.mockClear();
    expect(
      await Promise.all(
        ["overview-geo-points", "overview-source-domain"].map((path) =>
          read(path, 100),
        ),
      ),
    ).toEqual([{ single: true }, { single: true }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails every caller when the batch is not authorized", async () => {
    const fetchMock = respond({}, 403);
    const results = await pair(12);
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["is unavailable", 404, 13],
    ["does not accept these reads", 400, 14],
  ])("reads one by one when the batch %s", async (_label, status, limit) => {
    const fetchMock = respond({}, status);
    await expect(
      Promise.all([
        read("page-query", limit),
        read("overview-geo-country", limit),
      ]),
    ).resolves.toEqual([{ single: true }, { single: true }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["fails on the server", () => new Response("{}", { status: 500 })],
    ["answers with the wrong shape", () => Response.json({ ok: true })],
    ["loses its connection", () => Promise.reject(new TypeError("network"))],
  ])(
    "does not replay reads that may have run when the batch %s",
    async (label, answer) => {
      const fetchMock = vi.fn(async (_url: string) => answer());
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const overview = await pair(18);
      const conversions = await Promise.allSettled([
        conversion("funnels", "one-" + label),
        conversion("funnels", "two-" + label),
      ]);
      expect(
        [...overview, ...conversions].map((result) => result.status),
      ).toEqual(["rejected", "rejected", "rejected", "rejected"]);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        "/api/private/query-batch?siteId=site-1",
        "/api/private/query-batch?siteId=site-1",
      ]);
    },
  );

  it("reads a definition alone after its batch failed", async () => {
    const fetchMock = respond({
      ok: true,
      items: [
        { status: 500, body: null },
        { status: 200, body: { id: "f" } },
      ],
    });
    const both = () =>
      Promise.allSettled([
        conversion("goal-summary", "e"),
        conversion("goal-summary", "f"),
      ]);
    expect((await both()).map((result) => result.status)).toEqual([
      "rejected",
      "fulfilled",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await both()).map((result) => result.status)).toEqual([
      "fulfilled",
      "fulfilled",
    ]);
    expect(
      fetchMock.mock.calls.slice(1).every(([url]) => url.includes("id=")),
    ).toBe(true);
  });

  it.each([
    [
      "technology",
      [
        ["browser-trend", { interval: "day", limit: 5 }],
        ["browser-engine-trend", { interval: "day", limit: 5 }],
        ["browser-radar", {}],
        ["browser-version-breakdown", { browserLimit: 0, versionLimit: 5 }],
        [
          "browser-version-breakdown",
          { browserLimit: 0, versionLimit: 0, minorVersions: 1 },
        ],
        ["browser-cross-breakdown", { browserLimit: 8, osLimit: 6 }],
        ["client-dimension-trend", { dimension: "deviceType" }],
      ],
    ],
    [
      "UTM",
      [
        ["utm-dimension-trend", { dimension: "source", interval: "day" }],
        ["utm-dimension-trend", { dimension: "medium", interval: "day" }],
        ["utm-dimension-trend", { dimension: "campaign", interval: "day" }],
        ["utm-dimension-trend", { dimension: "term", interval: "day" }],
        ["utm-dimension-trend", { dimension: "content", interval: "day" }],
        ["utm-source", { limit: 100, sort: "views", direction: "desc" }],
        ["utm-term", { limit: 100, sort: "views", direction: "desc" }],
      ],
    ],
    [
      "sources",
      [
        ["referrer-summary", { topN: 5 }],
        ["referrer-channel-dimension-trend", { interval: "day", limit: 5 }],
        ["referrer-radar", { limit: 24 }],
        ["overview-source-domain", { limit: 100, sort: "views" }],
        ["overview-source-channel", { limit: 100, sort: "views" }],
      ],
    ],
    [
      "attribution",
      [
        ["attribution-report", { dimension: "channel", interval: "day" }],
        ["attribution-report", { dimension: "source" }],
        ["attribution-paths", { dimension: "channel", limit: 200 }],
      ],
    ],
  ] as const)(
    "sends the %s reports of one period and filter together",
    async (_, reports) => {
      const report = (
        [path, own]: readonly [string, Record<string, string | number>],
        shared: Record<string, string | number> = {},
      ) =>
        fetchPrivateJson("/api/private/" + path, {
          siteId: "site-1",
          from: 1,
          to: 2,
          "filter[country]": "US",
          ...own,
          ...shared,
        });
      const fetchMock = respond({
        ok: true,
        items: reports.map((_, id) => ({ status: 200, body: { id } })),
      });
      const together = Promise.all(reports.map((item) => report(item)));
      const other = report(reports[0], { "filter[country]": "DE" });
      expect(await together).toEqual(reports.map((_, id) => ({ id })));
      expect(await other).toEqual({ single: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Reports whose merged read failed are read alone from then on.
      const failing = respond({
        ok: true,
        items: reports.map(() => ({ status: 500, body: null })),
      });
      const again = () =>
        Promise.allSettled(reports.map((item) => report(item, { from: 0 })));
      expect(new Set((await again()).map((result) => result.status))).toEqual(
        new Set(["rejected"]),
      );
      expect(failing).toHaveBeenCalledTimes(1);
      expect(new Set((await again()).map((result) => result.status))).toEqual(
        new Set(["fulfilled"]),
      );
      expect(failing).toHaveBeenCalledTimes(1 + reports.length);
    },
  );

  it("sends at most two conversion requests at once and drops cancelled ones", async () => {
    const answers: (() => void)[] = [];
    const fetchMock = vi.fn(
      (url: string) =>
        new Promise<Response>((resolve) =>
          answers.push(() =>
            resolve(
              url.includes("query-batch")
                ? new Response("{}", { status: 404 })
                : Response.json({ url }),
            ),
          ),
        ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const cancelled = new AbortController();
    const reads = Promise.allSettled([
      conversion("goal-timeseries", "a"),
      conversion("funnels", "b"),
      conversion("funnels", "c"),
      conversion("goal-summary", "d", cancelled.signal),
      // Definition lists keep their own pace.
      fetchPrivateJson("/api/private/funnels", { siteId: "site-1" }),
    ]);
    const sent = () =>
      fetchMock.mock.calls.map(([url]) =>
        url.replace(/\?.*?(id=\w+)?$/, " $1"),
      );
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    cancelled.abort();
    expect(sent().sort()).toEqual([
      "/api/private/funnels ",
      "/api/private/goal-timeseries id=a",
      "/api/private/query-batch ",
    ]);
    // The unavailable batch frees its place before its reads are sent alone.
    for (let done = 0; done < 5; done++) {
      await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
      answers.shift()!();
    }
    expect((await reads).map((result) => result.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "rejected",
      "fulfilled",
    ]);
    expect(sent().sort()).toEqual([
      "/api/private/funnels ",
      "/api/private/funnels id=b",
      "/api/private/funnels id=c",
      "/api/private/goal-timeseries id=a",
      "/api/private/query-batch ",
    ]);
  });

  it("shares two places between scans and lets cheaper reads pass", async () => {
    const answers = new Map<string, () => void>();
    globalThis.fetch = vi.fn(
      (url: string) =>
        new Promise<Response>((resolve) =>
          answers.set(url.replace(/^.*\/|\?.*$/g, ""), () =>
            resolve(Response.json({})),
          ),
        ),
    ) as unknown as typeof fetch;
    const get = (path: string, extra = {}, signal?: AbortSignal) =>
      fetchPrivateJson(
        "/api/private/" + path,
        { siteId: "site-1", from: 1, to: 2, ...extra },
        { signal },
      );
    const cancelled = new AbortController();
    const reads = Promise.allSettled([
      get("retention"),
      conversion("goal-summary", "shared"),
      get("overview", { "filter[country]": "US" }),
      get("browser-trend", {}, cancelled.signal),
      get("performance"),
      get("overview-geo-country"),
    ]);
    const sent = () => [...answers.keys()].sort();
    await vi.waitFor(() => expect(answers.size).toBe(3));
    expect(sent()).toEqual(["overview", "overview-geo-country", "retention"]);
    // The goal read joins the queue after its short wait for a group.
    await new Promise((resolve) => setTimeout(resolve, 50));
    cancelled.abort();
    answers.get("retention")!();
    await vi.waitFor(() => expect(sent()).toContain("performance"));
    expect(sent()).not.toContain("goal-summary");
    answers.get("overview")!();
    await vi.waitFor(() => expect(sent()).toContain("goal-summary"));
    expect(sent()).not.toContain("browser-trend");
    for (const answer of answers.values()) answer();
    expect((await reads).map((result) => result.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
  });

  it("sends at most four cheaper reports at once and never holds up lists", async () => {
    const answers: (() => void)[] = [];
    const fetchMock = vi.fn(
      (_url: string) =>
        new Promise<Response>((resolve) =>
          answers.push(() => resolve(Response.json({}))),
        ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const reads = Promise.all([
      ...["path", "title", "hostname", "entry", "exit"].map((tab) =>
        fetchPrivateJson("/api/private/overview-page-" + tab, {
          siteId: "site-1",
          from: 1,
          to: 2,
        }),
      ),
      fetchPrivateJson("/api/private/goals", { siteId: "site-1" }),
    ]);
    await vi.waitFor(() => expect(answers).toHaveLength(5));
    expect(fetchMock.mock.calls.map(([url]) => url)).toContain(
      "/api/private/goals?siteId=site-1",
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(answers).toHaveLength(5);
    answers[0]!();
    await vi.waitFor(() => expect(answers).toHaveLength(6));
    for (const answer of answers) answer();
    await expect(reads).resolves.toHaveLength(6);
  });

  it("drops a read cancelled before the group is sent", async () => {
    const fetchMock = respond({ ok: true, items: [] });
    const controller = new AbortController();
    const cancelled = read("page-query", 15, controller.signal);
    const kept = read("overview-geo-country", 15);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await expect(kept).resolves.toEqual({ single: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts the batch once every caller has cancelled", async () => {
    let batchSignal: AbortSignal | undefined;
    globalThis.fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          batchSignal = init.signal!;
          batchSignal.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    ) as unknown as typeof fetch;
    const first = new AbortController();
    const second = new AbortController();
    const reads = Promise.allSettled([
      read("page-query", 16, first.signal),
      read("overview-geo-country", 16, second.signal),
    ]);
    await vi.waitFor(() => expect(batchSignal).toBeDefined());
    first.abort();
    expect(batchSignal!.aborted).toBe(false);
    second.abort();
    expect(batchSignal!.aborted).toBe(true);
    expect((await reads).every((r) => r.status === "rejected")).toBe(true);
  });

  it.each([
    ["an unknown scope", { scope: "other" }],
    ["an oversized query", { "filter[city]": "x".repeat(9000) }],
    ["an event scope with a malformed filter", { scope: "event" }],
  ])("reads directly for %s", async (_label, extra) => {
    const fetchMock = respond({});
    await read("page-query", 17, undefined, extra);
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain("query-batch");
  });
});

describe("deferred private reads", () => {
  it("rejects a cancelled reader before and during the wait", async () => {
    let finish = (_value: null) => {};
    const pending = new Promise<null>((resolve) => {
      finish = resolve;
    });
    const transport = createDeferredPrivateReadTransport({
      [privateReadIdentity("/api/private/x")]: pending,
    });
    const before = new AbortController();
    before.abort();
    await expect(
      transport("/api/private/x", undefined, { signal: before.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    const during = new AbortController();
    const reading = transport("/api/private/x", undefined, {
      signal: during.signal,
    });
    during.abort();
    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    finish(null);
  });
});
