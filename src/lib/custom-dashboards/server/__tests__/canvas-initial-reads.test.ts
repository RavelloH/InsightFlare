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
import { getDashboardProfile } from "@/lib/dashboard/server";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";

vi.mock("@/lib/dashboard/server", () => ({ getDashboardProfile: vi.fn() }));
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

function dashboard() {
  const cards = Array.from({ length: 14 }, (_, ix) => scalar("card-" + ix));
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
    vi.mocked(getDashboardProfile).mockResolvedValue({
      user: { timeZone: zone },
    } as never);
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

  it("caps SSR at six native scalar reads in first two authored rows", () => {
    const config = dashboard();
    config.cards[1]!.queries[0]!.context.comparison = "previous";
    config.cards[2]!.queries[0]!.context.range = { preset: "today" };
    expect(canvasInitialCards(config).map(({ id }) => id)).toEqual([
      "card-0",
      "card-3",
      "card-4",
      "card-5",
      "card-6",
      "card-7",
    ]);
    // A saved comparison default no longer turns comparison on: only the
    // header Compare button does, so SSR warm-up still runs.
    config.defaults.comparison = { mode: "previous" };
    expect(canvasInitialCards(config).map(({ id }) => id)).toEqual([
      "card-0",
      "card-3",
      "card-4",
      "card-5",
      "card-6",
      "card-7",
    ]);
  });

  it("warms migrated scalar-only cards but not supplemental history or realtime", () => {
    const config = dashboard();
    const existing = config.cards[0]!;
    const migrated = (
      base: typeof existing,
      trend: "off" | "area",
      kind: "fixed" | "realtime" = "fixed",
    ) =>
      dashboardCardV2Schema.parse({
        ...base,
        legacy: { type: "metric", slots: {} },
        queries: [
          {
            id: "q",
            kind,
            shape: "scalar",
            source: { type: "site", siteId: "site-a" },
            context: { filterMode: "inherit" },
            definitionId:
              kind === "fixed" ? "traffic.views" : "realtime.active-visitors",
          },
        ],
        visualization: { ...base.visualization, options: { trend } },
      });
    config.cards[0] = migrated(existing, "off");
    config.cards[1] = migrated(config.cards[1]!, "area");
    config.cards[2] = migrated(config.cards[2]!, "off", "realtime");
    expect(canvasInitialCards(config).map(({ id }) => id)).toEqual([
      "card-0",
      "card-3",
      "card-4",
      "card-5",
      "card-6",
      "card-7",
    ]);
  });

  it("streams the exact browser saved-card request while retaining the authorized session and request scope", async () => {
    const request = new Request("https://app.test/app/dashboards/d1");
    const runtime = { request, env: { DB: {} } as Env };
    const config = dashboard();
    const before = JSON.stringify(config);
    const reads = await startCanvasDashboardReads(config, runtime, {
      dashboardId: "d1",
      dashboardTeamId: "team-a",
      session: viewer,
    });
    expect(Object.keys(reads)).toHaveLength(6);
    const window = dashboardInitialWindow(null, "7d", now, zone);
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
    expect(reads[key]).toBeDefined();
    const transport = createDeferredPrivateReadTransport(reads);
    expect(await transport(client.path, client.params)).toMatchObject({
      data: { cardId: "card-0", status: "ok" },
    });
    const calls = vi.mocked(readPrivateCanvasCardData).mock.calls;
    expect(calls).toHaveLength(6);
    for (const [boundRequest, env, input] of calls) {
      expect(boundRequest).toBe(request);
      expect(env).toBe(runtime.env);
      expect(input).toMatchObject({
        session: viewer,
        dashboardTeamId: "team-a",
        nowMs: now,
        interval: window.interval,
      });
      expect(input.scheduler).toBe(calls[0]![2].scheduler);
    }
    expect(JSON.stringify(config)).toBe(before);
  });

  it("does not issue prefetch for an invalid or cancelled effective request", async () => {
    const config = dashboard();
    config.defaults.filterDsl = "invalid DSL ]";
    const runtime = {
      request: new Request("https://app.test/app/dashboards/d1"),
      env: { DB: {} } as Env,
    };
    const input = { dashboardId: "d1", dashboardTeamId: null, session: viewer };
    expect(await startCanvasDashboardReads(config, runtime, input)).toEqual({});
    const abort = new AbortController();
    abort.abort();
    config.defaults.filterDsl = "";
    expect(
      await startCanvasDashboardReads(
        config,
        {
          ...runtime,
          request: new Request(runtime.request, { signal: abort.signal }),
        },
        input,
      ),
    ).toEqual({});
    expect(readPrivateCanvasCardData).not.toHaveBeenCalled();
  });
});
