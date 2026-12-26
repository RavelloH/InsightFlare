import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { migrateDashboardConfigV1 } from "@/lib/custom-dashboards/contract/config-v2";
import type { DashboardTransportDetail } from "@/lib/custom-dashboards/contract/resource-v2";
import {
  handleDemoCanvasCardData,
  handleDemoDashboards,
  restoreDemoDashboards,
  restoreDemoDashboardSession,
  snapshotDemoDashboards,
} from "@/lib/custom-dashboards/demo/store";
import { demoOverviewConfig } from "@/lib/custom-dashboards/presets/__tests__/answers";
import { snapshotDemoState } from "@/lib/demo/runtime/state";

import {
  DEMO_DASHBOARD_SESSION_KEY,
  loadDemoDashboardSession,
  rememberDemoDashboardSession,
} from "./dashboard-session";

const fixture = "00000000-0000-4000-8000-00000000c001";
const other = "00000000-0000-4000-8000-00000000c002";
const path = "/api/private/dashboards";
const base = snapshotDemoDashboards();

function call(method: string, id?: string, body?: unknown) {
  return handleDemoDashboards({
    method,
    dashboardId: id,
    teamId: null,
    configVersion: 2,
    body,
  });
}
function dashboard(result: ReturnType<typeof call>) {
  return (result.body as { dashboard: DashboardTransportDetail }).dashboard;
}
function ack(
  url: string,
  method: "POST" | "PATCH" | "DELETE",
  value: ReturnType<typeof call>,
) {
  rememberDemoDashboardSession(
    { id: 1, url, method },
    {
      status: value.status,
      payload: value.body,
    },
    snapshotDemoState(),
  );
}

describe("tab-only Demo dashboard resume", () => {
  const contents = new Map<string, string>();
  const memory = {
    getItem: vi.fn((key: string) => contents.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      contents.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      contents.delete(key);
    }),
  };

  beforeEach(() => {
    restoreDemoDashboards(base);
    contents.clear();
    vi.clearAllMocks();
    vi.stubGlobal("window", { sessionStorage: memory });
  });
  afterEach(() => {
    restoreDemoDashboards(base);
    vi.unstubAllGlobals();
  });

  it("overlays acknowledged saves on a fresh store without persisting unrelated state", () => {
    const old = dashboard(call("GET", fixture));
    const newName = "Tab-only example";
    const saved = call("PATCH", fixture, {
      expectedRevision: old.revision,
      name: newName,
    });
    expect(saved.status).toBe(200);
    ack(path + "/" + fixture + "?configVersion=2", "PATCH", saved);
    const value = contents.get(DEMO_DASHBOARD_SESSION_KEY);
    expect(value).toContain(newName);
    expect(value).not.toMatch(/"goals"|"savedFilters"|"funnels"|"ownerUserId"/);

    restoreDemoDashboards(base);
    restoreDemoDashboardSession(loadDemoDashboardSession());
    expect(dashboard(call("GET", fixture))).toMatchObject({
      name: newName,
      revision: old.revision + 1,
    });
    expect(call("GET", other).status).toBe(200);
  });

  it("records the returned ID for a creation, preserves it across Patch, and honors Delete", () => {
    const config = dashboard(call("GET", fixture)).config;
    const created = call("POST", undefined, {
      teamId: null,
      name: "Created",
      config,
    });
    expect(created.status).toBe(201);
    const id = dashboard(created).id;
    ack(path + "?configVersion=2", "POST", created);
    const saved = call("PATCH", id, {
      expectedRevision: 1,
      name: "Updated creation",
    });
    expect(saved.status).toBe(200);
    ack(path + "/" + id, "PATCH", saved);
    restoreDemoDashboards(base);
    restoreDemoDashboardSession(loadDemoDashboardSession());
    expect(dashboard(call("GET", id)).name).toBe("Updated creation");

    const deleted = call("DELETE", id);
    expect(deleted.status).toBe(200);
    ack(path + "/" + id, "DELETE", deleted);
    const deletedFixture = call("DELETE", fixture);
    expect(deletedFixture.status).toBe(200);
    ack(path + "/" + fixture, "DELETE", deletedFixture);
    restoreDemoDashboards(base);
    restoreDemoDashboardSession(loadDemoDashboardSession());
    expect(call("GET", id).status).toBe(404);
    expect(call("GET", fixture).status).toBe(404);
    expect(call("GET", other).status).toBe(200);
  });

  it("doesn't checkpoint previews, non-dashboard writes, or rejected writes", () => {
    const previous = dashboard(call("GET", fixture));
    const pretend = { status: 200, body: { dashboard: previous } };
    ack(path + "/" + fixture + "?view=data", "POST", pretend);
    ack("/api/private/goals", "PATCH", pretend);
    ack(path + "/" + fixture, "PATCH", {
      status: 409,
      body: { dashboard: previous },
    });
    expect(memory.setItem).not.toHaveBeenCalled();
  });

  it("imports a saved V1 tab once and refuses to downgrade later V2 edits", () => {
    const seed = base.find((item) => item.canEdit && item.teamId === null)!;
    const legacy = {
      ...seed,
      configVersion: 1,
      config: demoOverviewConfig(),
      revision: seed.revision + 1,
    };
    restoreDemoDashboardSession([
      { kind: "saved", id: legacy.id, created: false, detail: legacy },
    ]);
    const projected = dashboard(call("GET", legacy.id));
    expect(projected).toMatchObject({
      configVersion: 2,
      storedConfigVersion: 2,
      config: migrateDashboardConfigV1(legacy.config),
    });
    const renamed = call("PATCH", legacy.id, {
      expectedRevision: legacy.revision,
      name: "Legacy renamed",
    });
    expect(renamed.status).toBe(200);
    ack(path + "/" + legacy.id, "PATCH", renamed);
    restoreDemoDashboards(base);
    restoreDemoDashboardSession(loadDemoDashboardSession());
    const restored = dashboard(call("GET", legacy.id));
    expect(restored).toMatchObject({
      name: "Legacy renamed",
      revision: legacy.revision + 1,
      configVersion: 2,
      storedConfigVersion: 2,
    });
    expect(restored.config).toEqual(projected.config);
    const raw = snapshotDemoDashboards().find((item) => item.id === legacy.id)!;
    expect(raw.config).toEqual(projected.config);
    expect(raw.configVersion).toBe(2);

    const updated = call("PATCH", legacy.id, {
      expectedRevision: restored.revision,
      config: restored.config,
    });
    expect(dashboard(updated)).toMatchObject({
      configVersion: 2,
      storedConfigVersion: 2,
      revision: legacy.revision + 2,
    });
    ack(path + "/" + legacy.id, "PATCH", updated);
    restoreDemoDashboards(base);
    restoreDemoDashboardSession(loadDemoDashboardSession());
    const promoted = dashboard(call("GET", legacy.id));
    expect(promoted).toEqual(dashboard(updated));
    const downgrade = call("PATCH", legacy.id, {
      expectedRevision: promoted.revision,
      config: legacy.config,
    });
    expect(downgrade).toMatchObject({
      status: 409,
      body: { error: { code: "dashboard_revision_conflict" } },
    });
    restoreDemoDashboardSession([
      {
        kind: "saved",
        id: legacy.id,
        created: false,
        detail: {
          ...legacy,
          name: "Old tab",
          revision: promoted.revision + 1,
        },
      },
    ]);
    expect(dashboard(call("GET", legacy.id))).toEqual(promoted);
  });

  it("rejects an unsupported breakpoint footprint on save and restore without replacing the last good layout", () => {
    const config = migrateDashboardConfigV1(demoOverviewConfig());
    const makeLayout = (size: "fat" | "tall") => ({
      ...config,
      layout: {
        ...config.layout,
        overrides: { "2": { sizes: { views: size } } },
      },
    });
    const created = call("POST", undefined, {
      teamId: null,
      name: "Responsive views",
      config: makeLayout("fat"),
    });
    expect(created.status).toBe(201);
    const valid = dashboard(created);
    expect(valid.config.layout.overrides?.["2"]?.sizes?.views).toBe("fat");
    const bad = makeLayout("tall");
    const rejected = call("PATCH", valid.id, {
      expectedRevision: valid.revision,
      config: bad,
    });
    expect(rejected).toMatchObject({
      status: 400,
      body: { error: { code: "dashboard_incomplete_card" } },
    });
    restoreDemoDashboardSession([
      {
        kind: "saved",
        id: valid.id,
        created: false,
        detail: { ...valid, config: bad, revision: valid.revision + 1 },
      },
    ]);
    expect(dashboard(call("GET", valid.id))).toEqual(valid);
  });

  it("previews an unsaved card only in its supplied config and rejects invalid time without updating the dashboard", async () => {
    const previous = dashboard(call("GET", fixture));
    const config = migrateDashboardConfigV1(demoOverviewConfig());
    const source = config.cards.find((card) => card.id === "views")!;
    const draftId = "views-preview-only";
    const draft = {
      ...config,
      cards: [{ ...source, id: draftId }],
      layout: {
        baseColumns: 6,
        items: [{ cardId: draftId, size: "cube" }],
        overrides: {},
      },
    };
    const params = new URLSearchParams({ view: "data", cardId: draftId });
    const timeRange = {
      kind: "absolute",
      from: "2026-12-10T00:00:00Z",
      to: "2026-12-11T00:00:00Z",
      timeZone: "UTC",
    };
    const preview = (range: typeof timeRange) =>
      handleDemoCanvasCardData({
        method: "POST",
        dashboardId: fixture,
        params,
        body: { config: draft, timeRange: range, comparison: "off" },
      });
    expect(await preview(timeRange)).toMatchObject({
      status: 200,
      body: { data: { status: "ok" } },
    });
    const invalid = await preview({
      ...timeRange,
      from: "2024-01-01T00:00:00Z",
    });
    expect(invalid).toMatchObject({
      status: 400,
      body: { error: { code: "invalid_range" } },
    });
    expect(
      await handleDemoCanvasCardData({
        method: "GET",
        dashboardId: fixture,
        params,
        body: undefined,
      }),
    ).toMatchObject({
      status: 404,
      body: { error: { code: "dashboard_not_found" } },
    });
    expect(dashboard(call("GET", fixture))).toEqual(previous);
  });

  it("ignores malformed, wrong-version and oversized data or unavailable storage", () => {
    for (const raw of [
      "{",
      '{"version":2,"entries":[]}',
      "x".repeat(2 * 1024 * 1024 + 1),
    ]) {
      contents.set(DEMO_DASHBOARD_SESSION_KEY, raw);
      expect(loadDemoDashboardSession()).toEqual([]);
    }
    restoreDemoDashboardSession([
      { kind: "saved", id: fixture, created: false, detail: { config: {} } },
    ]);
    expect(call("GET", fixture).status).toBe(200);
    memory.setItem.mockImplementationOnce(() => {
      throw Error("storage quota");
    });
    const previous = dashboard(call("GET", fixture));
    const saved = call("PATCH", fixture, {
      expectedRevision: previous.revision,
      name: "Still saved in memory",
    });
    expect(() => ack(path + "/" + fixture, "PATCH", saved)).not.toThrow();
    expect(dashboard(call("GET", fixture)).name).toBe("Still saved in memory");
    expect(contents.has(DEMO_DASHBOARD_SESSION_KEY)).toBe(false);
  });
});
