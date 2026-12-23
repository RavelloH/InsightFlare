// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  dashboardCanvasV2Example,
  dashboardExample,
} from "@/lib/agent/help/dashboard-example";
import { agentSkills } from "@/lib/agent/skills/registry";
import { CANVAS_FORMULA_FUNCTIONS } from "@/lib/analytics/canvas-formula";
import { canvasTransformSchema } from "@/lib/analytics/canvas-transforms-schema";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { createCanvasDashboardInputSchema } from "@/lib/custom-dashboards/contract/resource-v2";
import {
  getCanvasPreset,
  P3_PRESETS,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  describeMcpDiscovery,
  describeMcpTool,
  schemas,
  validateQueryHelpParams,
} from "@/lib/mcp/analytics";

const principal = {
  kind: "oauth" as const,
  scopes: ["analytics:read", "analysis:read", "analysis:write"],
};

describe("Canvas V2 help without retiring V1 or asserting render acceptance", () => {
  it("validates the V2 fixed metric and real typed Visit statistic example", () => {
    expect(
      schemas.save_resource.safeParse(dashboardCanvasV2Example).success,
    ).toBe(true);
    const draft = createCanvasDashboardInputSchema.parse({
      ...dashboardCanvasV2Example.data,
      teamId: null,
    });
    const v2 = dashboardConfigV2Schema.parse(draft.config);
    expect(v2.layout.items.map((i) => i.size)).toEqual([
      getCanvasPreset("metric")?.defaultSize,
      getCanvasPreset("metric")?.defaultSize,
    ]);
    const metric = v2.cards[0]!.queries[0]!;
    const explore = v2.cards[1]!.queries[0]!;
    expect(metric).toMatchObject({
      kind: "fixed",
      definitionId: "traffic.views",
      shape: "scalar",
    });
    expect(explore).toMatchObject({
      kind: "explore",
      source: { type: "site" },
      definition: { source: "visit", statistics: [{ operation: "median" }] },
    });
    expect(
      explore.kind === "explore" &&
        validateQueryHelpParams("explore", explore.definition),
    ).toBe(true);
    expect(
      describeMcpTool(principal, {
        topic: "dashboard",
        item: "canvas_v2",
        detail: "full",
      }),
    ).toMatchObject({
      configVersion: 2,
      queryKinds: ["fixed", "explore", "realtime"],
      example: dashboardCanvasV2Example,
      related: expect.arrayContaining([
        expect.objectContaining({ topic: "query", item: "explore" }),
      ]),
    });
    expect(
      describeMcpTool(principal, {
        topic: "dashboard",
        item: "examples",
        detail: "full",
      }),
    ).toMatchObject({
      example: dashboardExample,
      canvasExample: dashboardCanvasV2Example,
    });
    expect(
      agentSkills.find((skill) => skill.id === "dashboard_creation")?.mcp
        ?.queries,
    ).toContain("explore");
  });

  it("distinguishes CAS from configVersion and leaves the older visualization catalog explicitly V1", () => {
    const help = describeMcpTool(principal, {
      topic: "get_resource",
      detail: "full",
    });
    expect(help).toMatchObject({
      parameters: { configVersion: expect.stringContaining("without saving") },
    });
    expect(
      describeMcpTool(principal, {
        topic: "dashboard",
        item: "editing",
        detail: "full",
      }),
    ).toMatchObject({
      notes: expect.arrayContaining([
        expect.stringContaining(
          "expectedVersion equal to the returned version",
        ),
      ]),
    });
    expect(
      describeMcpDiscovery("visualization", principal, {
        search: "metric",
        limit: 50,
      }),
    ).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          id: "metric",
          configVersion: 1,
          canvasHelp: { topic: "dashboard", item: "canvas_v2" },
        }),
      ]),
    });
  });
});

describe("bounded Canvas preset catalog derived from the runtime registry", () => {
  const read = (
    options: { limit?: number; cursor?: string; search?: string } = {},
  ) =>
    describeMcpTool(principal, {
      topic: "dashboard",
      item: "canvas_v2",
      detail: "full",
      ...options,
    });

  it("paginates all distinct canonical presets without making rendering claims", () => {
    type Page = {
      items: (typeof P3_PRESETS)[number][];
      cursor: string | null;
      hasMore: boolean;
    };
    // The frozen Canvas base (db60b2cc) already represented Ranking through
    // the Table preset. Keep the complete canonical catalog in its original order.
    const canvasBaseline = [
      "metric",
      "metric-list",
      "gauge",
      "bullet",
      "progress",
      "line",
      "step",
      "area",
      "streamgraph",
      "time-bar",
      "combo",
      "range-band",
      "bump",
      "category-bar",
      "dumbbell",
      "slope",
      "lollipop",
      "diverging-bar",
      "range-bar",
      "waterfall",
      "pareto",
      "radar",
      "pie",
      "donut",
      "ratio-bar",
      "waffle",
      "treemap",
      "sunburst",
      "icicle",
      "mosaic",
      "histogram",
      "box-plot",
      "cdf",
      "density",
      "violin",
      "histogram-2d",
      "scatter",
      "bubble",
      "heatmap",
      "bubble-matrix",
      "calendar-heatmap",
      "geo-map",
      "funnel",
      "retention",
      "table",
      "pivot-table",
      "text",
    ];
    const collected: Page["items"] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 3; i++) {
      const guide = read({ limit: 50, cursor }) as unknown as {
        presets: Page;
        presetCatalogMeaning: string;
      };
      expect(guide.presetCatalogMeaning).toContain(
        "no browser acceptance claim",
      );
      expect(guide.presets.items.length).toBeLessThanOrEqual(20);
      collected.push(...guide.presets.items);
      cursor = guide.presets.cursor ?? undefined;
      expect(guide.presets.hasMore).toBe(i < 2);
    }
    const ids = collected.map(({ id }) => id);
    expect(ids).toEqual(canvasBaseline);
    expect(new Set(ids).size).toBe(ids.length);
    expect(cursor).toBeUndefined();
    expect(collected).toEqual(P3_PRESETS);
    expect(read({ search: "histogram-2d" })).toMatchObject({
      presets: {
        items: [getCanvasPreset("histogram-2d")],
        hasMore: false,
        cursor: null,
      },
    });
    expect(() => read({ cursor: "not-in-registry" })).toThrow("invalid_cursor");
  });

  it("publishes one append-only Union with two inputs and explains how overlaps are counted", () => {
    type Branch = { properties?: { kind?: { const?: string } } };
    const help = describeMcpTool(principal, {
      topic: "save_resource",
      item: "dashboard_schema_transform",
      detail: "schema",
    }) as unknown as { schema: { oneOf?: Branch[]; anyOf?: Branch[] } };
    const variants = (help.schema.oneOf ?? help.schema.anyOf ?? []).filter(
      (v) => v.properties?.kind?.const === "union",
    );
    expect(variants).toHaveLength(1);
    expect(variants[0]).toMatchObject({
      additionalProperties: false,
      properties: {
        inputs: { minItems: 2, maxItems: 2 },
        params: {
          additionalProperties: false,
          required: ["mode"],
          properties: { mode: { const: "append" } },
        },
      },
    });
    expect(read({ limit: 1 })).toMatchObject({
      computation: {
        appendRows: expect.stringContaining("overlaps appear twice"),
      },
    });
  });

  it("publishes the exact portable cast modes and unary input in the MCP write contract", () => {
    type Branch = { properties?: { kind?: { const?: string } } };
    type Contract = { oneOf?: Branch[]; anyOf?: Branch[] };
    const help = describeMcpTool(principal, {
      topic: "save_resource",
      item: "dashboard_schema_transform",
      detail: "schema",
    }) as unknown as { schema: Contract };
    const variants = help.schema.oneOf ?? help.schema.anyOf ?? [];
    const cast = variants.filter(
      (variant) => variant.properties?.kind?.const === "cast",
    );
    expect(cast).toHaveLength(1);
    expect(cast[0]).toMatchObject({
      additionalProperties: false,
      properties: {
        inputs: { minItems: 1, maxItems: 1 },
        params: {
          additionalProperties: false,
          required: expect.arrayContaining(["fieldId", "as", "mode"]),
          properties: {
            fieldId: { type: "string" },
            as: { type: "string" },
            mode: {
              enum: [
                "integer-to-text",
                "text-to-integer",
                "epoch-ms-to-utc",
                "utc-to-epoch-ms",
              ],
            },
          },
        },
      },
    });
  });

  it("documents the optional bounded sort on the existing persisted sort, without offering a second native top operator", () => {
    type Branch = {
      properties?: {
        kind?: { const?: string };
        params?: { required?: string[] };
      };
    };
    type Contract = { oneOf?: Branch[]; anyOf?: Branch[] };
    const help = describeMcpTool(principal, {
      topic: "save_resource",
      item: "dashboard_schema_transform",
      detail: "schema",
    }) as unknown as { schema: Contract };
    const variants = help.schema.oneOf ?? help.schema.anyOf ?? [];
    const sort = variants.find((v) => v.properties?.kind?.const === "sort");
    expect(sort).toMatchObject({
      properties: {
        params: {
          properties: { limit: { type: "integer", minimum: 1, maximum: 50 } },
          required: ["order"],
        },
      },
    });
    expect(variants.some((v) => v.properties?.kind?.const === "top")).toBe(
      false,
    );
    expect(read({ limit: 1 })).toMatchObject({
      computation: {
        sortLimit: expect.stringContaining("duplicate keys are rejected"),
      },
    });
  });

  it("uses actual persisted option and executable computation definitions", () => {
    expect(
      describeMcpTool(principal, {
        topic: "dashboard",
        item: "canvas_v2",
        detail: "schema",
      }),
    ).toMatchObject({
      preset: {
        properties: {
          presetVersion: { const: 1 },
          options: {
            additionalProperties: false,
            properties: {
              stack: expect.any(Object),
              interpolation: expect.any(Object),
            },
          },
        },
      },
    });
    const guide = read({ limit: 1 });
    expect(guide).toMatchObject({
      computation: {
        // A dashboard card rejects these four, so help does not offer them.
        transformKinds: canvasTransformSchema.options
          .map((option): string => option.shape.kind.value)
          .filter(
            (kind) =>
              ![
                "fillTimeGaps",
                "resampleTime",
                "runningHourlyMean",
                "compareStoredPeriods",
              ].includes(kind),
          ),
        formula: { functions: CANVAS_FORMULA_FUNCTIONS },
        unitExamples: expect.arrayContaining([
          {
            id: "percent",
            dimension: "dimensionless",
            numerator: "1",
            denominator: "100",
          },
          {
            id: "s",
            dimension: "duration",
            numerator: "1000",
            denominator: "1",
          },
        ]),
      },
    });
    expect(() => JSON.stringify(guide)).not.toThrow();
  });
});
