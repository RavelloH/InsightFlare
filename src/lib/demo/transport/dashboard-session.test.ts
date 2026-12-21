import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DashboardTransportDetail } from "@/lib/custom-dashboards/contract/resource-v2";
import {
  handleDemoDashboards,
  restoreDemoDashboards,
  restoreDemoDashboardSession,
  snapshotDemoDashboards,
} from "@/lib/custom-dashboards/demo/store";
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
