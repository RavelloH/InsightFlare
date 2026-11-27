import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDashboard,
  dashboardDetailQueryOptions,
  dashboardKeys,
  dashboardListQueryOptions,
  DashboardRequestError,
  deleteDashboard,
  getDashboard,
  listDashboards,
  updateDashboard,
} from "@/lib/custom-dashboards/client/api";
import {
  demoOverviewConfig,
  handleDemoDashboards,
} from "@/lib/custom-dashboards/demo/store";

afterEach(() => vi.unstubAllGlobals());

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
