import { describe, expect, it, vi } from "vitest";

import {
  type DashboardConfig,
  dashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config";
import { planDashboardInitialReads } from "@/lib/custom-dashboards/query/initial-reads";
import {
  bindingWindow,
  dashboardInitialWindow,
} from "@/lib/custom-dashboards/query/initial-window";
import { privateReadIdentity } from "@/lib/dashboard/client/request";
import { DASHBOARD_QUERY_PREFERENCES_COOKIE } from "@/lib/dashboard/query-preferences";
import { resolveTimeWindow } from "@/lib/dashboard/query-state";

const ctx = { filterMode: "inherit", filterDsl: "", scopePreference: "auto" };
let bindingCount = 0;
const binding = (source: unknown, context: unknown = ctx) => ({
  id: `b${++bindingCount}`,
  source,
  sourceParams: {},
  context,
});
const site = (siteId: string) => ({ type: "site", siteId });
const card = (
  id: string,
  type: string,
  definitionId: string,
  shape: string,
  bindings: unknown[],
  semanticParams: Record<string, unknown> = {},
) => ({
  id,
  title: "",
  description: "",
  visualization: { type, options: {} },
  slots: {
    [type === "metric" ? "value" : type === "time-series" ? "series" : "items"]:
      { type: { definitionId, shape, semanticParams }, bindings },
  },
});

function config(cards: unknown[]): DashboardConfig {
  return dashboardConfigSchema.parse({
    defaults: {},
    cards,
    layout: {
      baseColumns: 6,
      items: (cards as { id: string }[]).map((c) => ({
        cardId: c.id,
        size: "fat",
      })),
    },
  });
}

const window = resolveTimeWindow("7d", Date.UTC(2026, 10, 20), {
  timeZone: "UTC",
});

describe("dashboard initial reads", () => {
  it("does not start unfiltered SSR reads when a saved default is invalid", () => {
    const invalid = config([
      card("a", "metric", "traffic.views", "scalar", [binding(site("s1"))]),
    ]);
    invalid.defaults.filterDsl = "((";
    const plan = planDashboardInitialReads(invalid, window);
    const transport = vi.fn();
    expect(plan.siteIds.size).toBe(0);
    expect(plan.start(transport)).toBe(0);
    expect(transport).not.toHaveBeenCalled();
  });
  it("plans traffic and category reads of site sources only", async () => {
    const plan = planDashboardInitialReads(
      config([
        card("m", "metric", "traffic.visitors", "scalar", [
          binding(site("s1")),
        ]),
        card("t", "time-series", "traffic.views", "time-series", [
          binding({ type: "sites", siteIds: ["s1", "s2"] }),
        ]),
        card(
          "r",
          "ranking",
          "traffic.views",
          "category-series",
          [binding(site("s3"))],
          { dimension: "client.browser" },
        ),
        card(
          "e",
          "ranking",
          "event.count",
          "category-series",
          [binding(site("s3"))],
          { dimension: "event.name" },
        ),
        // Not planned: team sources, events scalars, invalid binding filters.
        card("team", "metric", "traffic.visitors", "scalar", [
          binding({ type: "team", teamId: "t1" }),
        ]),
        card("ev", "metric", "event.count", "scalar", [binding(site("s1"))]),
        card("bad", "metric", "traffic.views", "scalar", [
          binding(site("s9"), { ...ctx, filterDsl: "((" }),
        ]),
        card(
          "tr",
          "ranking",
          "traffic.views",
          "category-series",
          [binding({ type: "team", teamId: "t1" })],
          { dimension: "client.browser" },
        ),
      ]),
      window,
    );
    expect([...plan.siteIds].sort()).toEqual(["s1", "s2", "s3"]);
    const seen: string[] = [];
    const count = plan.start((siteId) => async (path, params) => {
      seen.push(`${siteId} ${privateReadIdentity(path, params)}`);
      throw new Error("served later");
    });
    expect(count).toBe(4);
    await vi.waitFor(() => expect(seen).toHaveLength(4));
    expect(
      seen.some((s) => s.startsWith("s3 /api/private/events-compare-name?")),
    ).toBe(true);
    expect(seen.some((s) => s.includes("compare=previous"))).toBe(true);
    expect(seen.some((s) => s.startsWith("s2 /api/private/overview?"))).toBe(
      true,
    );
  });
});

describe("independent binding dates", () => {
  it("preserves fixed dates and rolls presets independently of the global range", () => {
    const now = Date.UTC(2026, 10, 28, 10);
    const fixed = {
      preset: "custom" as const,
      from: Date.UTC(2026, 9, 1),
      to: Date.UTC(2026, 9, 8),
    };
    const global = resolveTimeWindow("30d", now, { timeZone: "Asia/Tokyo" });
    expect(bindingWindow(global)).toBe(global);
    expect(bindingWindow(global, fixed, now)).toMatchObject({
      ...fixed,
      timeZone: "Asia/Tokyo",
    });
    expect(bindingWindow(global, { preset: "7d" }, now)).toEqual(
      resolveTimeWindow("7d", now, {
        timeZone: global.timeZone,
        interval: global.interval,
      }),
    );
  });
  it("keeps distinct fixed windows in the SSR request identity and skips rolling overrides", async () => {
    const plan = planDashboardInitialReads(
      config([
        card("a", "metric", "traffic.views", "scalar", [binding(site("s1"))]),
        card("b", "metric", "traffic.views", "scalar", [
          binding(site("s1"), {
            ...ctx,
            range: { preset: "custom", from: 1000, to: 2000 },
          }),
        ]),
        card("c", "metric", "traffic.views", "scalar", [
          binding(site("s1"), { ...ctx, range: { preset: "7d" } }),
        ]),
      ]),
      window,
    );
    const seen: string[] = [];
    expect(
      plan.start(() => async (path, params) => {
        seen.push(privateReadIdentity(path, params));
        throw new Error("test");
      }),
    ).toBe(2);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(
      seen.some(
        (value) => value.includes("from=1000") && value.includes("to=2000"),
      ),
    ).toBe(true);
  });
});

describe("dashboard SSR read budget", () => {
  it("limits distinct queries to the first two layout rows", () => {
    const plan = planDashboardInitialReads(
      config(
        Array.from({ length: 24 }, (_, index) =>
          card("c" + index, "metric", "traffic.views", "scalar", [
            binding(site("s" + index)),
          ]),
        ),
      ),
      window,
    );
    expect([...plan.siteIds]).toEqual(["s0", "s1", "s2", "s3", "s4", "s5"]);
  });
});

describe("dashboard initial window", () => {
  const now = Date.UTC(2026, 10, 20, 12);
  const cookie = (range: string) =>
    `${DASHBOARD_QUERY_PREFERENCES_COOKIE}=${encodeURIComponent(
      JSON.stringify({ range, interval: "hour" }),
    )}`;

  it("keeps the cookie selection when it already is the default", () => {
    const window = dashboardInitialWindow(cookie("7d"), "7d", now, "UTC");
    expect(window).toMatchObject({ preset: "7d", interval: "hour" });
  });

  it("applies the default range with its finest interval", () => {
    const window = dashboardInitialWindow(cookie("24h"), "30d", now, "UTC");
    expect(window).toEqual(
      resolveTimeWindow("30d", now, { interval: null, timeZone: "UTC" }),
    );
    expect(dashboardInitialWindow(null, "7d", now).preset).toBe("7d");
  });
});
