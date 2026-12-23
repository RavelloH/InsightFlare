// @vitest-environment node
import { describe, expect, it } from "vitest";

import { exploreStatisticValueSchema } from "@/lib/analytics/explore-statistic-contract";
import {
  describeMcpDiscovery,
  describeMcpTool,
  validateQueryHelpParams,
} from "@/lib/mcp/analytics";
import { describeExplore } from "@/lib/mcp/explore-help";

describe("P3 statistics via #258 Help and capability discovery", () => {
  const principal = {
    kind: "oauth" as const,
    scopes: ["analytics:read", "event_schema:read", "analytics_detail:read"],
  };

  it("uses one catalog for Help and discovery with real, valid examples and complete operator roles", () => {
    const capabilities = describeExplore(principal);
    expect(capabilities.sources.visit.statisticGrains).toEqual(["visit"]);
    expect(capabilities.sources.event.statisticGrains).toEqual(["event"]);
    const operations = exploreStatisticValueSchema.options.flatMap((schema) => {
      const operation = schema.shape.operation;
      return "options" in operation ? operation.options : [operation.value];
    });
    expect(Object.keys(capabilities.statistics.operations).sort()).toEqual(
      operations.sort(),
    );
    expect(capabilities.statistics.limits).toEqual({
      measuresPlusStatistics: 5,
      distributionsPerQuery: 1,
      maxEdges1D: 33,
      maxEdgesPerAxis2D: 21,
      maxGroupBinCellsPerPeriod: 1000,
    });
    expect(capabilities.statistics.pairedDensity).toContain("both widths");
    expect(capabilities.statistics.operations).toMatchObject({
      density: expect.stringContaining("not KDE"),
      histogram_2d: expect.stringContaining("same fact"),
    });
    expect(capabilities.examples).toHaveProperty("visitDurationMedian");
    expect(capabilities.examples).toHaveProperty("pairedEventDistribution");
    for (const example of Object.values(capabilities.examples))
      expect(validateQueryHelpParams("explore", example)).toBe(true);
    expect(
      describeMcpTool(principal, {
        topic: "query",
        item: "explore",
        detail: "full",
      }),
    ).toMatchObject({
      capabilities,
      parameters: {
        statistics: expect.stringContaining("authorized numeric payload"),
      },
      resultFields: {
        "data.rows[].statistics": expect.stringContaining("Scalar"),
      },
    });
    expect(
      describeMcpDiscovery("capability", principal, {
        subject: { type: "site", id: "s" },
        queryType: "explore",
        limit: 100,
      }),
    ).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: "explore", capabilities }),
      ]),
    });
  });

  it("does not suggest restricted payload examples on partial OAuth grants", () => {
    for (const scope of [
      undefined,
      "event_schema:read",
      "analytics_detail:read",
    ]) {
      const capabilities = describeExplore({
        kind: "oauth",
        scopes: scope ? ["analytics:read", scope] : ["analytics:read"],
      });
      expect(capabilities.sources.event.statisticGrains).toEqual([]);
      expect(capabilities.examples).not.toHaveProperty(
        "pairedEventDistribution",
      );
      expect(capabilities.sources.visit.statisticGrains).toEqual(["visit"]);
      expect(capabilities.examples).toHaveProperty("visitDurationMedian");
    }
  });
});

describe("Session and Visitor discovery", () => {
  const principal = { kind: "oauth" as const, scopes: ["analytics:read"] };

  it("lists their metrics and fields with a usable example", () => {
    const { sources, examples } = describeExplore(principal);
    expect(sources.session).toMatchObject({
      grains: ["session"],
      numericFields: ["views", "events", "durationMs"],
      dimensions: expect.arrayContaining(["entryPage", "exitPage"]),
    });
    expect(sources.visitor.numericFields).toContain("activeSpanMs");
    expect(
      validateQueryHelpParams("explore", examples.sessionDepthByEntryPage),
    ).toBe(true);
    for (const source of ["session", "visitor"] as const) {
      const discover = (type: "metric" | "dimension") =>
        describeMcpDiscovery(type, principal, {
          queryType: "explore",
          source,
          limit: 100,
        }) as {
          items: { id: string; valueType: string; uses: unknown[] }[];
          measureOperations?: string[];
        };
      const metrics = discover("metric");
      expect(metrics.items.map(({ id }) => id).sort()).toEqual(
        [...sources[source].metrics].sort(),
      );
      expect(metrics.measureOperations).not.toContain("count_distinct");
      const dimensions = discover("dimension");
      expect(dimensions.items.map(({ id }) => id).sort()).toEqual(
        [...sources[source].dimensions].sort(),
      );
      expect(
        dimensions.items.find(({ id }) =>
          ["startedAt", "firstSeenAt"].includes(id),
        ),
      ).toMatchObject({
        valueType: "integer",
        uses: [{ source, fieldKind: source, nullable: false }],
      });
    }
  });
});
