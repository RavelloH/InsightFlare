// @vitest-environment node
import { describe, expect, it } from "vitest";

import { canvasSavedCardBatchRequest } from "@/lib/custom-dashboards/contract/canvas-http";
import { migrateDashboardConfigV1 } from "@/lib/custom-dashboards/contract/config-v2";
import { CANVAS_POOL_PROOF_DASHBOARD_ID } from "@/lib/custom-dashboards/demo/canvas-showcases";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";
import { readCanvasCardData } from "@/lib/custom-dashboards/server/card-data";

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
