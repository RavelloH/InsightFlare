import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDashboard,
  dashboardDetailQueryOptions,
  dashboardKeys,
  dashboardListQueryOptions,
  DashboardRequestError,
  deleteDashboard,
  getDashboard,
  getPrivateScopedCanvasDashboard,
  listDashboards,
  readPrivateScopedCanvasCard,
  readPrivateScopedCanvasCardBatch,
  updateDashboard,
} from "@/lib/custom-dashboards/client/api";
import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import {
  incompleteCardIds,
  unsupportedSizeCardIds,
  VISUALIZATIONS,
} from "@/lib/custom-dashboards/contract/visualizations";
import {
  DEMO_TEAM_ID,
  demoShowcaseDashboards,
} from "@/lib/custom-dashboards/demo/showcase";
import {
  demoOverviewConfig,
  handleDemoDashboards,
} from "@/lib/custom-dashboards/demo/store";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function stubFetch(status: number, body: unknown, text = false) {
  const fetchMock = vi
    .fn()
    .mockImplementation(
      async () =>
        new Response(text ? String(body) : JSON.stringify(body), { status }),
    );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("dashboard client API", () => {
  it("calls the resource routes with JSON bodies", async () => {
    const fetchMock = stubFetch(200, { items: [] });
    await listDashboards(null);
    await listDashboards("team 1");
    await getDashboard("d/1");
    await createDashboard({
      teamId: null,
      name: "A",
      config: demoOverviewConfig(),
    });
    await updateDashboard("d1", { expectedRevision: 2, name: "B" });
    await deleteDashboard("d1");
    const calls = fetchMock.mock.calls.map(([url, init]) => [
      url,
      init?.method ?? "GET",
      init?.headers?.["content-type"] ?? null,
    ]);
    expect(calls).toEqual([
      ["/api/private/dashboards", "GET", null],
      ["/api/private/dashboards?teamId=team%201", "GET", null],
      ["/api/private/dashboards/d%2F1", "GET", null],
      ["/api/private/dashboards", "POST", "application/json"],
      ["/api/private/dashboards/d1", "PATCH", "application/json"],
      ["/api/private/dashboards/d1", "DELETE", null],
    ]);
  });

  it("does not normalize V2 into scoped storage, retry as V2, or expose a denied response", async () => {
    const portable = stubFetch(200, {
      dashboard: { id: "old", configVersion: 2, config: { version: 2 } },
    });
    await expect(getPrivateScopedCanvasDashboard("old")).rejects.toMatchObject({
      status: 502,
      code: "request_failed",
    });
    expect(portable.mock.calls.map(([url]) => url)).toEqual([
      "/api/private/dashboards/old?configVersion=3",
    ]);
    const denied = stubFetch(404, { error: { code: "dashboard_not_found" } });
    await expect(
      getPrivateScopedCanvasDashboard("private"),
    ).rejects.toMatchObject({
      status: 404,
      code: "dashboard_not_found",
    });
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it("rejects a different card or a batch in a different order", async () => {
    const single = stubFetch(200, { data: { cardId: "other" } });
    await expect(
      readPrivateScopedCanvasCard("owned", "requested", {}),
    ).rejects.toMatchObject({ status: 502, code: "request_failed" });
    expect(single.mock.calls.map(([url]) => url)).toEqual([
      "/api/private/dashboards/owned?configVersion=3&view=data&cardId=requested",
    ]);
    const mismatch = stubFetch(200, {
      cards: [
        {
          cardId: "second",
          error: { status: 404, code: "dashboard_not_found" },
        },
        { cardId: "first", data: { cardId: "first" } },
      ],
    });
    await expect(
      readPrivateScopedCanvasCardBatch("owned", ["first", "second"], {}),
    ).rejects.toMatchObject({ status: 502, code: "request_failed" });
    expect(mismatch.mock.calls.map(([url]) => url)).toEqual([
      "/api/private/dashboards/owned?configVersion=3&view=data-batch&cardId=first&cardId=second",
    ]);
  });

  it("surfaces typed error codes and revision conflicts", async () => {
    stubFetch(409, {
      error: { code: "dashboard_revision_conflict", currentRevision: 7 },
    });
    const conflict = await getDashboard("d1").catch((error) => error);
    expect(conflict).toBeInstanceOf(DashboardRequestError);
    expect(conflict).toMatchObject({
      status: 409,
      code: "dashboard_revision_conflict",
      currentRevision: 7,
    });
    stubFetch(502, "<html>", true);
    const generic = await getDashboard("d1").catch((error) => error);
    expect(generic).toMatchObject({ status: 502, code: "request_failed" });
  });

  it("uses the local Demo transport and preserves typed revision conflicts", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    vi.stubGlobal("window", {});
    const fetchMock = stubFetch(500, {});
    const transport = await import("@/lib/demo/transport/client");
    const local = vi
      .spyOn(transport, "fetchDemoBrowserJson")
      .mockResolvedValueOnce({ items: [] })
      .mockRejectedValueOnce(
        new transport.DemoQueryError(409, {
          error: { code: "dashboard_revision_conflict", currentRevision: 7 },
        }),
      );
    await expect(listDashboards(null)).resolves.toEqual({ items: [] });
    await expect(
      updateDashboard("d1", { expectedRevision: 2, name: "B" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "dashboard_revision_conflict",
      currentRevision: 7,
    });
    expect(local).toHaveBeenNthCalledWith(
      1,
      "/api/private/dashboards",
      undefined,
    );
    expect(local).toHaveBeenNthCalledWith(
      2,
      "/api/private/dashboards/d1",
      undefined,
      { method: "PATCH", body: { expectedRevision: 2, name: "B" } },
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches lists and details through query options", async () => {
    stubFetch(200, { items: [], dashboard: { id: "d" } });
    const signal = new AbortController().signal;
    const run = (options: { queryFn?: unknown }) =>
      (
        options.queryFn as (context: {
          signal: AbortSignal;
        }) => Promise<unknown>
      )({ signal });
    await expect(
      run(dashboardListQueryOptions("u", null)),
    ).resolves.toMatchObject({ items: [] });
    await expect(
      run(dashboardDetailQueryOptions("u", "d")),
    ).resolves.toMatchObject({ dashboard: { id: "d" } });
  });

  it("scopes query keys by user and only retries transient failures", () => {
    expect(dashboardKeys.list("u", null)).toEqual([
      "custom-dashboards",
      "u",
      "list",
      "personal",
    ]);
    expect(dashboardListQueryOptions("u", "t").queryKey).toEqual(
      dashboardKeys.list("u", "t"),
    );
    const retry = dashboardDetailQueryOptions("u", "d").retry as (
      count: number,
      error: unknown,
    ) => boolean;
    expect(
      retry(0, new DashboardRequestError(404, "dashboard_not_found")),
    ).toBe(false);
    expect(retry(0, new DashboardRequestError(503, "request_failed"))).toBe(
      true,
    );
    expect(retry(2, new Error("network"))).toBe(false);
  });
});

describe("demo dashboard store", () => {
  it("serves seeded dashboards per scope and supports CRUD with revisions", () => {
    const personal = handleDemoDashboards({
      method: "GET",
      teamId: null,
      body: undefined,
    });
    expect(personal.status).toBe(200);
    expect(
      (personal.body as { items: unknown[] }).items.length,
    ).toBeGreaterThan(0);

    const created = handleDemoDashboards({
      method: "POST",
      teamId: null,
      body: { teamId: null, name: "Mine", config: demoOverviewConfig() },
    });
    expect(created.status).toBe(201);
    const listed = handleDemoDashboards({
      method: "GET",
      teamId: null,
      body: undefined,
    }).body as { items: { name: string }[] };
    expect(listed.items.length).toBeGreaterThan(1);
    expect(listed.items[0]?.name).toBe("Mine");
    const id = (created.body as { dashboard: { id: string } }).dashboard.id;

    const stale = handleDemoDashboards({
      method: "PATCH",
      dashboardId: id,
      teamId: null,
      body: { expectedRevision: 9, name: "x" },
    });
    expect(stale.status).toBe(409);
    const renamed = handleDemoDashboards({
      method: "PATCH",
      dashboardId: id,
      teamId: null,
      body: { expectedRevision: 1, name: "Renamed" },
    });
    expect(renamed.body).toMatchObject({
      dashboard: { name: "Renamed", revision: 2 },
    });
    expect(
      handleDemoDashboards({
        method: "GET",
        dashboardId: id,
        teamId: null,
        body: undefined,
      }).status,
    ).toBe(200);
    expect(
      handleDemoDashboards({
        method: "DELETE",
        dashboardId: id,
        teamId: null,
        body: undefined,
      }).status,
    ).toBe(200);
    expect(
      handleDemoDashboards({
        method: "GET",
        dashboardId: id,
        teamId: null,
        body: undefined,
      }).status,
    ).toBe(404);
  });

  it("rejects invalid and incomplete input like the real API", () => {
    const post = (body: unknown) =>
      handleDemoDashboards({ method: "POST", teamId: null, body });
    expect(post({ teamId: null }).status).toBe(400);
    const config = demoOverviewConfig();
    const incomplete = {
      ...config,
      cards: config.cards.map((card, index) =>
        index === 0
          ? { ...card, slots: { value: { type: null, bindings: [] } } }
          : card,
      ),
    };
    expect(
      (
        post({ teamId: null, name: "x", config: incomplete }).body as {
          error: { code: string };
        }
      ).error.code,
    ).toBe("dashboard_incomplete_card");
    const tall = {
      ...config,
      layout: {
        ...config.layout,
        items: config.layout.items.map((item, index) =>
          index === 0 ? { ...item, size: "tall" } : item,
        ),
      },
    };
    expect(post({ teamId: null, name: "x", config: tall }).status).toBe(400);
    expect(
      handleDemoDashboards({ method: "PUT", teamId: null, body: undefined })
        .status,
    ).toBe(405);
    const seeded = (
      handleDemoDashboards({ method: "GET", teamId: null, body: undefined })
        .body as {
        items: { id: string }[];
      }
    ).items[0]?.id as string;
    expect(
      handleDemoDashboards({
        method: "PUT",
        dashboardId: seeded,
        teamId: null,
        body: undefined,
      }).status,
    ).toBe(405);
    expect(
      handleDemoDashboards({
        method: "PATCH",
        dashboardId: seeded,
        teamId: null,
        body: { expectedRevision: "x" },
      }).status,
    ).toBe(400);
  });
});

describe("demo showcase", () => {
  it("seeds complete dashboards: eight personal and three for the team", () => {
    const dashboards = demoShowcaseDashboards();
    expect(dashboards.filter((d) => d.teamId === null)).toHaveLength(8);
    expect(dashboards.filter((d) => d.teamId === DEMO_TEAM_ID)).toHaveLength(3);
    for (const dashboard of dashboards) {
      expect(dashboardConfigSchema.safeParse(dashboard.config).success).toBe(
        true,
      );
      expect(incompleteCardIds(dashboard.config)).toEqual([]);
      expect(unsupportedSizeCardIds(dashboard.config)).toEqual([]);
    }
    const types = new Set(
      dashboards.flatMap((d) =>
        d.config.cards.map((card) => card.visualization.type),
      ),
    );
    // Every visualization but metric-list and radar appears in these
    // dashboards; those two are shown by the "All card types" showcase.
    expect([...types].sort()).toEqual(
      Object.keys(VISUALIZATIONS)
        .filter((type) => type !== "metric-list" && type !== "radar")
        .sort(),
    );
  });

  it("lets the demo user view and delete, but not edit, a shared dashboard", () => {
    const list = handleDemoDashboards({
      method: "GET",
      teamId: DEMO_TEAM_ID,
      body: undefined,
    }).body as { items: { id: string; isOwner: boolean; canEdit: boolean }[] };
    const shared = list.items.find((item) => !item.isOwner);
    expect(shared?.canEdit).toBe(false);
    const id = shared?.id as string;
    expect(
      handleDemoDashboards({
        method: "PATCH",
        dashboardId: id,
        teamId: DEMO_TEAM_ID,
        body: { expectedRevision: 1, name: "Mine now" },
      }).status,
    ).toBe(403);
    const own = list.items.find((item) => item.isOwner)?.id as string;
    expect(
      handleDemoDashboards({
        method: "PATCH",
        dashboardId: own,
        teamId: DEMO_TEAM_ID,
        body: { expectedRevision: 1 },
      }).status,
    ).toBe(400);
    expect(
      handleDemoDashboards({
        method: "DELETE",
        dashboardId: id,
        teamId: DEMO_TEAM_ID,
        body: undefined,
      }).status,
    ).toBe(200);
  });
});
