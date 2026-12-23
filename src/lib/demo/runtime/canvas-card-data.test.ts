// @vitest-environment node
import { describe, expect, it } from "vitest";

import { canvasSavedCardBatchRequest } from "@/lib/custom-dashboards/contract/canvas-http";
import {
  type DashboardCardV2,
  migrateDashboardConfigV1,
} from "@/lib/custom-dashboards/contract/config-v2";
import { DATA_DEFINITIONS } from "@/lib/custom-dashboards/contract/definitions";
import { CANVAS_POOL_PROOF_DASHBOARD_ID } from "@/lib/custom-dashboards/demo/canvas-showcases";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";
import { readCanvasCardData } from "@/lib/custom-dashboards/server/card-data";
import { generateDemoRetention } from "@/lib/demo/analytics/retention";
import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";

import { executeDemoBrowserQuery } from "./browser-query";
import { readDemoCanvasCardData } from "./canvas-card-data";

const nowMs = Date.parse("2026-12-16T16:00:00Z");
const timeRange = {
  kind: "absolute",
  from: "2026-12-14T00:00:00Z",
  to: "2026-12-16T00:00:00Z",
  timeZone: "UTC",
};

describe("Demo Canvas #258 fixed-query compatibility", () => {
  it("uses a single real fixture query for the saved line and independently transformed area", async () => {
    const result = await executeDemoBrowserQuery(
      canvasSavedCardBatchRequest(
        CANVAS_POOL_PROOF_DASHBOARD_ID,
        ["line", "area", "missing"],
        { interval: "day", timeRange: { ...timeRange, kind: "absolute" } },
      ),
    );
    expect(result.status).toBe(200);
    expect(result.payload).toMatchObject({
      cards: [
        {
          cardId: "line",
          data: {
            status: "ok",
            datasets: [
              { id: "q", rows: expect.arrayContaining([expect.any(Object)]) },
            ],
          },
        },
        {
          cardId: "area",
          data: {
            status: "ok",
            datasets: [{ id: "only-this-card" }, { id: "sorted-local" }],
          },
        },
        {
          cardId: "missing",
          error: { status: 404, code: "dashboard_not_found" },
        },
      ],
      diagnostics: { providerExecutions: 1 },
    });
  });
  it("runs migrated Website Overview cards from actual fixtures with separate prior window data", async () => {
    const showcase = demoShowcaseDashboards().find(
      ({ name }) => name === "Website overview",
    );
    expect(showcase).toBeDefined();
    const config = migrateDashboardConfigV1(showcase!.config);
    const card = config.cards.find((item) =>
      item.queries.some(
        (query) => query.kind === "fixed" && query.shape === "scalar",
      ),
    );
    expect(card).toBeDefined();
    const result = await readDemoCanvasCardData({
      config,
      card: card!,
      timeRange,
      nowMs,
    });
    expect(result).toMatchObject({
      cardId: card!.id,
      status: "ok",
      // The figure, then its history from the tile's own trend query.
      datasets: expect.arrayContaining([
        expect.objectContaining({
          kind: "table",
          metadata: expect.objectContaining({
            provenance: "mock",
            totalBasis: "scalar",
          }),
        }),
      ]),
    });
  });

  it.each(["Website overview", "Web Vitals"])(
    "keeps selected private buckets for migrated %s",
    async (name) => {
      const showcase = demoShowcaseDashboards().find(
        (fixture) => fixture.name === name,
      )!;
      const config = migrateDashboardConfigV1(showcase.config);
      // A trend card, whose every query reads buckets.
      const card = config.cards.find(
        (candidate) =>
          candidate.queries.length > 0 &&
          candidate.queries.every(
            (query) => query.kind === "fixed" && query.shape === "time-series",
          ),
      )!;
      const recentRange = {
        ...timeRange,
        from: "2026-12-15T15:00:00Z",
        to: "2026-12-15T15:30:00Z",
      };
      const run = (interval: "minute" | "hour") =>
        readDemoCanvasCardData({
          config,
          card,
          timeRange: recentRange,
          nowMs,
          interval,
        });
      const detailed = await run("minute");
      const grouped = await run("hour");
      expect(detailed.status).toBe("ok");
      expect(grouped.status).toBe("ok");
      expect(detailed.datasets[0]?.metadata.grain).toBe("minute");
      expect(grouped.datasets[0]?.metadata.grain).toBe("hour");
      expect(detailed.datasets[0]?.rows.length).toBeGreaterThan(
        grouped.datasets[0]?.rows.length ?? Infinity,
      );
      const publicResult = await readCanvasCardData(config, card, {
        timeRange: recentRange,
        nowMs,
        interval: "hour",
        authorize: async () => {
          throw new Error("legacy API minute must stop before provider");
        },
        executeFixed: async () => {
          throw new Error("unexpected API call");
        },
      });
      expect(publicResult.queriesExecuted).toBe(0);
      expect(publicResult.queries[0]).toMatchObject({
        status: "error",
        code: "minute_interval_not_supported",
      });
    },
  );

  it("returns real legacy funnel progression instead of inferring from generic group totals", async () => {
    const showcase = demoShowcaseDashboards().find(
      ({ name }) => name === "Conversions",
    );
    expect(showcase).toBeDefined();
    const config = migrateDashboardConfigV1(showcase!.config);
    const card = config.cards.find((item) =>
      item.queries.some(
        (query) =>
          query.kind === "fixed" && query.definitionId === "funnel.steps",
      ),
    );
    expect(card).toBeDefined();
    const result = await readDemoCanvasCardData({
      config,
      card: card!,
      timeRange,
      nowMs,
    });
    expect(result).toMatchObject({
      cardId: card!.id,
      status: "ok",
      datasets: [
        expect.objectContaining({
          kind: "funnel",
          business: expect.objectContaining({
            progressionScope: expect.any(String),
            steps: expect.any(Array),
            summary: expect.any(Object),
          }),
          metadata: expect.objectContaining({ provenance: "mock" }),
        }),
      ],
    });
    // The demo funnels leave their steps unnamed, like most real funnels, so
    // every step must carry its matching rule for the card to name it.
    const dataset = result.status === "ok" ? result.datasets[0] : undefined;
    const steps =
      dataset?.kind === "funnel" ? dataset.business.steps : undefined;
    expect(steps?.length).toBeGreaterThan(1);
    for (const step of steps ?? []) expect(step.filterDsl).toMatch(/\S/);
  });
});

describe("Demo Canvas fixed reads across every definition", () => {
  const site = DEMO_SITE_PROFILES[0]!;
  const sources = [
    { type: "site", siteId: site.id },
    { type: "team", teamId: site.teamId },
  ] as const;
  const read = (query: Record<string, unknown>) =>
    readDemoCanvasCardData({
      config: migrateDashboardConfigV1({
        defaults: {},
        cards: [],
        layout: { baseColumns: 6, items: [], overrides: {} },
      } as never),
      card: {
        id: "probe",
        title: "",
        description: "",
        queries: [query],
        transforms: [],
        visualization: { mode: "preset", overrides: [] },
      } as unknown as DashboardCardV2,
      timeRange,
      nowMs,
    });

  it.each([
    ["unfiltered", { filterMode: "inherit", filterDsl: "" }],
    [
      "filtered",
      { filterMode: "independent", filterDsl: 'geo.country eq "US"' },
    ],
  ])(
    "answers each %s site and team query with data or a coded error",
    async (_label, context) => {
      let answered = 0;
      for (const definition of Object.values(DATA_DEFINITIONS))
        for (const source of sources) {
          if (!definition.sources.includes(source.type)) continue;
          for (const shape of source.type === "team"
            ? (definition.teamShapes ?? definition.shapes)
            : definition.shapes) {
            const result = await read({
              id: "q",
              kind:
                definition.id === "realtime.active-visitors"
                  ? "realtime"
                  : "fixed",
              definitionId: definition.id,
              shape,
              source,
              context: { ...context, scopePreference: "auto" },
              sourceParams: {},
              semanticParams: {},
            });
            for (const query of result.queries) {
              if (query.status === "error")
                expect(query.code).toMatch(/^[a-z_]+$/);
              else answered += 1;
            }
          }
        }
      expect(answered).toBeGreaterThan(20);
    },
    120_000,
  );

  it("rejects a source outside the Demo fixtures", async () => {
    const result = await read({
      id: "q",
      kind: "fixed",
      definitionId: "traffic.views",
      shape: "scalar",
      source: { type: "team", teamId: "missing" },
      context: {
        filterMode: "inherit",
        filterDsl: "",
        scopePreference: "auto",
      },
      sourceParams: {},
      semanticParams: {},
    });
    expect(result.queries[0]).toMatchObject({ status: "error" });
  });
});

describe("Demo retention cohorts", () => {
  it("orders cohorts and their periods by time", () => {
    const result = generateDemoRetention("demo-site-001", {
      from: nowMs - 5 * 86400000,
      to: nowMs,
      granularity: "day",
      timeZone: "UTC",
    }) as unknown as {
      cohorts: { bucket: number; periods: { index: number }[] }[];
    };
    const buckets = result.cohorts.map((cohort) => cohort.bucket);
    expect(buckets.length).toBeGreaterThan(1);
    expect(buckets).toEqual([...buckets].sort((a, b) => a - b));
    for (const { periods } of result.cohorts) {
      const indexes = periods.map((period) => period.index);
      expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    }
  });
});

describe("Demo browser query refusals", () => {
  it.each([
    ["https://elsewhere.invalid/api/private/overview", "GET", 404],
    ["/api/private/explore?siteId=missing", "POST", 404],
    ["/api/private/overview", "GET", 400],
    ["/api/private/overview?siteId=missing", "GET", 404],
  ] as const)("answers %s with %s %i", async (path, method, status) => {
    await expect(executeDemoBrowserQuery(path, method)).resolves.toMatchObject({
      status,
    });
  });
});
