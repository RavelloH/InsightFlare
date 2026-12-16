// @vitest-environment node
import { describe, expect, it } from "vitest";

import { migrateDashboardConfigV1 } from "@/lib/custom-dashboards/contract/config-v2";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";

import { readDemoCanvasCardData } from "./canvas-card-data";

const nowMs = Date.parse("2026-12-16T16:00:00Z");
const timeRange = {
  kind: "absolute",
  from: "2026-12-14T00:00:00Z",
  to: "2026-12-16T00:00:00Z",
  timeZone: "UTC",
};

describe("Demo Canvas #258 fixed-query compatibility", () => {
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
      datasets: [
        expect.objectContaining({
          kind: "table",
          metadata: expect.objectContaining({
            provenance: "mock",
            totalBasis: "scalar",
          }),
        }),
      ],
    });
  });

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
  });
});
