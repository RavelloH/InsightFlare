import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CanvasDashboardDetail } from "@/lib/custom-dashboards/contract/resource-v2";
import { demoOverviewConfig } from "@/lib/custom-dashboards/presets/__tests__/answers";
import { executeDemoBrowserQuery } from "@/lib/demo/runtime/browser-query";
import { restoreDemoState, snapshotDemoState } from "@/lib/demo/runtime/state";
import type { DemoMutationMethod } from "@/lib/demo/transport/protocol";

const siteId = "demo-site-001";
const from = Date.UTC(2026, 11, 1);
const to = Date.UTC(2026, 11, 6);
const initialState = snapshotDemoState();

function call(
  path: string,
  method: DemoMutationMethod | "GET" = "GET",
  body?: unknown,
  params: Record<string, string> = {},
) {
  const url = new URL("/api/private/" + path, "https://demo.invalid");
  url.search = new URLSearchParams({ siteId, ...params }).toString();
  return executeDemoBrowserQuery(url.pathname + url.search, method, body);
}

describe("local Demo mutable state", () => {
  beforeEach(() => restoreDemoState(initialState));
  afterEach(() => restoreDemoState(initialState));

  it("keeps goal CRUD, summary and timeseries on one state domain", async () => {
    const created = await call("goals", "POST", {
      name: "Local goal",
      filterDsl: 'event.name eq "signup_completed"',
    });
    expect(created.status).toBe(201);
    const goal = (created.payload as any).data.goal;
    expect(
      (await call("goals", "GET", undefined, { id: goal.id })).payload,
    ).toMatchObject({ data: { goal: { id: goal.id, name: "Local goal" } } });
    const range = {
      id: goal.id,
      from: String(from),
      to: String(to),
      interval: "day",
    };
    for (const path of ["goal-summary", "goal-timeseries"]) {
      expect((await call(path, "GET", undefined, range)).status).toBe(200);
    }
    expect(
      (await call("goals", "PATCH", { name: "Edited goal" }, { id: goal.id }))
        .status,
    ).toBe(200);
    const checkpoint = snapshotDemoState();
    restoreDemoState(initialState);
    expect(
      (await call("goals", "GET", undefined, { id: goal.id })).status,
    ).toBe(404);
    restoreDemoState(checkpoint);
    expect(
      (await call("goals", "GET", undefined, { id: goal.id })).payload,
    ).toMatchObject({ data: { goal: { name: "Edited goal" } } });
    expect(
      (await call("goals", "DELETE", undefined, { id: goal.id })).status,
    ).toBe(200);
    expect(
      (await call("goals", "GET", undefined, { id: goal.id })).status,
    ).toBe(404);
  });

  it("keeps funnel CRUD and analysis together", async () => {
    const created = await call("funnels", "POST", {
      name: "Local funnel",
      progressionScope: "session",
      conversionWindowMs: null,
      steps: [
        { id: "a", filterDsl: 'page.path eq "/pricing"' },
        { id: "b", filterDsl: 'event.name eq "signup_completed"' },
      ],
    });
    expect(created.status).toBe(201);
    const funnel = (created.payload as any).data.funnel;
    const range = { id: funnel.id, from: String(from), to: String(to) };
    expect((await call("funnels", "GET", undefined, range)).status).toBe(200);
    expect(
      (
        await call(
          "funnels",
          "PATCH",
          { name: "Edited funnel" },
          { id: funnel.id },
        )
      ).status,
    ).toBe(200);
    expect(
      (await call("funnels", "GET", undefined, range)).payload,
    ).toMatchObject({ data: { funnel: { name: "Edited funnel" } } });
    expect(
      (await call("funnels", "DELETE", undefined, { id: funnel.id })).status,
    ).toBe(200);
    expect((await call("funnels", "GET", undefined, range)).status).toBe(404);
  });

  it("keeps saved filter create, list, edit and delete together", async () => {
    const input = {
      name: "Local filter",
      description: "",
      visibility: "private",
      scopePreference: "auto",
      filterDsl: 'page.path eq "/test-local"',
      filterDslVersion: 1,
    };
    const created = await call("saved-filters", "POST", input);
    expect(created.status).toBe(201);
    const filter = (created.payload as any).filter;
    expect((await call("saved-filters")).payload).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: filter.id }),
      ]),
    });
    expect(
      (
        await call("saved-filters/" + filter.id, "PUT", {
          ...input,
          name: "Edited filter",
        })
      ).status,
    ).toBe(200);
    expect((await call("saved-filters/" + filter.id)).payload).toMatchObject({
      filter: { name: "Edited filter" },
    });
    expect((await call("saved-filters/" + filter.id, "DELETE")).status).toBe(
      200,
    );
    expect((await call("saved-filters/" + filter.id)).status).toBe(404);
  });

  it("checkpoints a dashboard together with the local goal it references", async () => {
    const goalResult = await call("goals", "POST", {
      name: "Dashboard goal",
      filterDsl: 'event.name eq "signup_completed"',
    });
    expect(goalResult.status).toBe(201);
    const goal = (goalResult.payload as any).data.goal;
    const config = demoOverviewConfig();
    const card = config.cards[0]!;
    const binding = card.slots.value!.bindings[0]!;
    const boundConfig = {
      ...config,
      cards: [
        {
          ...card,
          slots: {
            ...card.slots,
            value: {
              ...card.slots.value!,
              type: {
                definitionId: "goal.conversion-rate",
                shape: "scalar",
                semanticParams: {},
              },
              bindings: [{ ...binding, sourceParams: { goalId: goal.id } }],
            },
          },
        },
        ...config.cards.slice(1),
      ],
    };
    const created = await call("dashboards", "POST", {
      teamId: null,
      name: "Local dashboard",
      config: boundConfig,
    });
    expect(created.status).toBe(201);
    const { dashboard } = created.payload as {
      dashboard: CanvasDashboardDetail;
    };
    const path = "dashboards/" + dashboard.id;
    expect((await call("dashboards")).payload).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: dashboard.id }),
      ]),
    });
    expect(
      (
        await call(path, "PATCH", {
          expectedRevision: 1,
          name: "Edited dashboard",
        })
      ).status,
    ).toBe(200);
    expect(
      await call(path, "PATCH", { expectedRevision: 1, name: "Stale edit" }),
    ).toMatchObject({
      status: 409,
      payload: {
        error: { code: "dashboard_revision_conflict", currentRevision: 2 },
      },
    });
    const checkpoint = snapshotDemoState();
    restoreDemoState(initialState);
    expect((await call(path)).status).toBe(404);
    expect(
      (await call("goals", "GET", undefined, { id: goal.id })).status,
    ).toBe(404);
    restoreDemoState(checkpoint);
    const restored = (await call(path)).payload as {
      dashboard: CanvasDashboardDetail;
    };
    expect(restored.dashboard.name).toBe("Edited dashboard");
    expect(restored.dashboard.configVersion).toBe(2);
    expect(restored.dashboard.config.cards[0]?.queries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "fixed",
          definitionId: "goal.conversion-rate",
          sourceParams: { goalId: goal.id },
        }),
      ]),
    );
    expect(
      (
        await call("goal-summary", "GET", undefined, {
          id: goal.id,
          from: String(from),
          to: String(to),
        })
      ).status,
    ).toBe(200);
    expect(
      (await call("goals", "GET", undefined, { id: goal.id })).status,
    ).toBe(200);
    expect((await call(path, "DELETE")).status).toBe(200);
    expect((await call(path)).status).toBe(404);
  });

  it("rejects non-fixture mutations and unsupported write paths", async () => {
    expect(
      (await call("goals", "POST", {}, { siteId: "real-site" })).status,
    ).toBe(404);
    expect((await call("overview", "POST", {})).status).toBe(404);
    expect((await call("goals", "PUT", {})).status).toBe(404);
  });
});
