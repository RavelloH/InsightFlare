import { beforeEach, describe, expect, it, vi } from "vitest";

import { canvasSavedCardRequest } from "@/lib/custom-dashboards/contract/canvas-http";
import {
  dashboardCardV2Schema,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { dashboardInitialWindow } from "@/lib/custom-dashboards/query/initial-window";
import {
  canvasInitialCards,
  startCanvasDashboardReads,
} from "@/lib/custom-dashboards/server/canvas-initial-reads";
import { readPrivateCanvasCardData } from "@/lib/custom-dashboards/server/canvas-private";
import {
  createDeferredPrivateReadTransport,
  privateReadIdentity,
} from "@/lib/dashboard/client/request";
import { REPORTING_TIME_ZONE_COOKIE } from "@/lib/dashboard/time-zone";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";

vi.mock("@/lib/edge/runtime/e2e-clock", () => ({ appNow: vi.fn() }));
vi.mock("../canvas-private", () => ({ readPrivateCanvasCardData: vi.fn() }));

function scalar(id: string) {
  return {
    id,
    queries: [
      {
        kind: "explore",
        id: "q",
        source: { type: "site", siteId: "site-a" },
        context: { filterMode: "inherit" },
        definition: {
          source: "visit",
          grain: "visit",
          measures: [{ id: "views", operation: "metric", metric: "views" }],
        },
      },
    ],
    transforms: [],
    visualization: {
      mode: "preset",
      presetId: "metric",
      presetVersion: 1,
      bindings: { value: [{ datasetId: "q", fieldId: "views" }] },
    },
  };
}

function dashboard(count = 14) {
  const cards = Array.from({ length: count }, (_, ix) => scalar("card-" + ix));
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: { range: { preset: "7d" } },
    cards,
    layout: {
      baseColumns: 6,
      items: cards.map((card) => ({ cardId: card.id, size: "cube" })),
    },
  });
}

const viewer: EdgeSessionClaims = {
  userId: "viewer",
  username: "viewer",
  displayName: "Viewer",
  systemRole: "user",
  exp: 9_999_999_999,
};
const now = Date.UTC(2026, 11, 17, 2, 45);
const zone = "Asia/Shanghai";

describe("authorized initial V2 Canvas reads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(appNow).mockReturnValue(now);
    vi.mocked(readPrivateCanvasCardData).mockImplementation(
      async (_request, _env, input) => ({
        cardId: input.card.id,
        status: "ok",
        queryLimit: 8,
        queriesExecuted: 1,
        queries: [],
        datasets: [],
        referenceDatasets: [],
        transformIssues: [],
      }),
    );
  });

  const ids = (config: ReturnType<typeof dashboard>, columns?: 2 | 4 | 6) =>
    canvasInitialCards(config, columns).map(({ id }) => id);
  const numbered = (indexes: readonly number[]) =>
    indexes.map((index) => "card-" + index);
  const upTo = (count: number) => numbered([...Array(count).keys()]);

  it("reads the first rows of the grid that the viewer sees, bounded", () => {
    const config = dashboard(40);
    expect(ids(config)).toEqual(upTo(16));
    expect(ids(config, 2)).toEqual(upTo(10));
    // Cards of two by two: three, two or one of them next to each other.
    const large = dashboardConfigV2Schema.parse({
      ...config,
      layout: {
        ...config.layout,
        items: config.layout.items.map(({ cardId }) => ({
          cardId,
          size: "bigCube",
        })),
      },
    });
    expect(ids(large)).toEqual(upTo(9));
    expect(ids(large, 4)).toEqual(upTo(6));
    expect(ids(large, 2)).toEqual(upTo(3));
  });

  it("reads every kind of card except what the browser would not ask for", () => {
    const config = dashboard(4);
    const query = (kind: "fixed" | "realtime", shape = "scalar", id = "q") => ({
      id,
      kind,
      shape,
      source: { type: "site", siteId: "site-a" },
      context: { filterMode: "inherit" },
      definitionId:
        kind === "fixed" ? "traffic.views" : "realtime.active-visitors",
    });
    const replace = (index: number, queries: object[]) => {
      config.cards[index] = dashboardCardV2Schema.parse({
        ...config.cards[index]!,
        queries,
      });
    };
    config.cards[0]!.queries[0]!.context.comparison = "previous";
    config.cards[1]!.queries[0]!.context.range = { preset: "today" };
    // A figure with its history.
    replace(2, [query("fixed"), query("fixed", "time-series", "q-trend")]);
    replace(3, [query("realtime")]);
    expect(ids(config)).toEqual(upTo(4));
    // Realtime counters have no filter, and the card then says so.
    config.defaults.filterDsl = 'geo.country eq "CN"';
    expect(ids(config)).toEqual(upTo(3));
    // Text asks for nothing.
    config.cards[0]!.queries = [];
    expect(ids(config)).toEqual(numbered([1, 2]));
  });

  const start = (
    config: ReturnType<typeof dashboard>,
    options: { cookie?: string; timeZone?: string; env?: Env } = {},
  ) => {
    // Not a Request of the test DOM: it would drop the cookie.
    const request = {
      headers: new Headers(options.cookie ? { cookie: options.cookie } : {}),
      signal: new AbortController().signal,
    } as Request;
    const env = options.env ?? ({ DB: {} } as Env);
    return {
      request,
      env,
      started: startCanvasDashboardReads(
        config,
        { request, env },
        {
          dashboardId: "d1",
          dashboardTeamId: "team-a",
          session: viewer,
          timeZone: options.timeZone,
        },
      ),
    };
  };

  it("streams the exact browser saved-card request while retaining the authorized session and request scope", async () => {
    const config = dashboard();
    const before = JSON.stringify(config);
    const { request, env, started } = start(config, { timeZone: zone });
    const window = dashboardInitialWindow(null, "7d", now, zone);
    expect(started!.window).toEqual(window);
    expect(Object.keys(started!.reads)).toHaveLength(14);
    const client = canvasSavedCardRequest("d1", "card-0", {
      timeRange: {
        kind: "absolute",
        from: new Date(window.from).toISOString(),
        to: new Date(window.to).toISOString(),
        timeZone: window.timeZone,
      },
      interval: window.interval,
      filterDsl: "",
      scopePreference: "auto",
      comparison: "off",
    });
    const key = privateReadIdentity(client.path, client.params);
    expect(started!.reads[key]).toBeDefined();
    const transport = createDeferredPrivateReadTransport(started!.reads);
    expect(await transport(client.path, client.params)).toMatchObject({
      data: { cardId: "card-0", status: "ok" },
    });
    const calls = vi.mocked(readPrivateCanvasCardData).mock.calls;
    expect(calls).toHaveLength(14);
    for (const [boundRequest, boundEnv, input] of calls) {
      expect(boundRequest).toBe(request);
      expect(boundEnv).toBe(env);
      expect(input).toMatchObject({
        session: viewer,
        dashboardTeamId: "team-a",
        nowMs: now,
        interval: window.interval,
        visibleOnly: true,
      });
      expect(input.scheduler).toBe(calls[0]![2].scheduler);
    }
    expect(JSON.stringify(config)).toBe(before);
  });

  it("asks for the saved filter and scope in the zone of the browser", () => {
    const config = dashboard();
    config.defaults.scopePreference = "visitor";
    const cookie = `${REPORTING_TIME_ZONE_COOKIE}=America%2FNew_York`;
    const query = () => {
      const [key] = Object.keys(start(config, { cookie }).started!.reads);
      return new URL(key!, "https://app.test").searchParams;
    };
    // Without a filter there is nothing to scope.
    expect(query().get("scopePreference") ?? "auto").toBe("auto");
    config.defaults.filterDsl = 'geo.country in ["US", "CN"]';
    const filtered = query();
    expect(filtered.get("scopePreference")).toBe("visitor");
    expect(filtered.toString()).toContain("America%2FNew_York");
    // As the page writes it, not as it was typed.
    expect(filtered.get("filterDsl")).toBe('geo.country in ["cn", "us"]');
  });

  it("gives up one card that fails and keeps the others", async () => {
    const read = vi.mocked(readPrivateCanvasCardData);
    const succeed = read.getMockImplementation()!;
    read.mockImplementation(async (...input) => {
      if (input[2].card.id === "card-1") throw new Error("D1_ERROR");
      return succeed(...input);
    });
    const results = await Promise.all(
      Object.values(start(dashboard()).started!.reads),
    );
    expect(results.filter((result) => result === null)).toHaveLength(1);
    expect(results).toHaveLength(14);
  });

  it("does not issue prefetch for an invalid or cancelled effective request", () => {
    const config = dashboard();
    config.defaults.filterDsl = "invalid DSL ]";
    const runtime = {
      request: new Request("https://app.test/app/dashboards/d1"),
      env: { DB: {} } as Env,
    };
    const input = { dashboardId: "d1", dashboardTeamId: null, session: viewer };
    expect(startCanvasDashboardReads(config, runtime, input)).toBeNull();
    const abort = new AbortController();
    abort.abort();
    config.defaults.filterDsl = "";
    expect(
      startCanvasDashboardReads(
        config,
        {
          ...runtime,
          request: new Request(runtime.request, { signal: abort.signal }),
        },
        input,
      ),
    ).toBeNull();
    expect(readPrivateCanvasCardData).not.toHaveBeenCalled();
  });
});
