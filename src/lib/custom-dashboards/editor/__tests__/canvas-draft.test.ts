import { describe, expect, it } from "vitest";

import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import {
  dashboardConfigV2Schema,
  migrateDashboardConfigV1,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  dashboardCanvasCopySources,
  duplicateCanvasCard,
  freshCanvasCopy,
  moveCanvasCard,
  planCanvasCopy,
  projectLegacyCanvasCard,
  putCanvasCard,
  resizeCanvasCard,
} from "@/lib/custom-dashboards/editor/canvas-draft";

function scenario() {
  return migrateDashboardConfigV1(
    dashboardConfigSchema.parse({
      defaults: {},
      cards: [
        {
          id: "legacy",
          title: "Original",
          visualization: { type: "ratio-bar" },
          slots: {},
        },
      ],
      layout: {
        baseColumns: 6,
        items: [{ cardId: "legacy", size: "cube" }],
        overrides: { "2": { order: ["legacy"], sizes: { legacy: "fat" } } },
      },
    }),
  );
}

describe("Canvas host draft operations", () => {
  it("projects an untouched V1 card without treating property ordering as an edit", () => {
    const config = scenario();
    const card = config.cards[0]!;
    expect(projectLegacyCanvasCard(card)?.visualization.type).toBe("ratio-bar");
    expect(config.layout.items[0]?.size).toBe("cube");
    expect(config.layout.overrides["2"]?.sizes.legacy).toBe("fat");
  });

  it("retains old legal footprints, preserving others when a chart changes", () => {
    const original = scenario();
    const next = putCanvasCard(
      original,
      {
        ...original.cards[0]!,
        visualization: {
          mode: "preset",
          presetId: "line",
          presetVersion: 1,
          overrides: [],
          bindings: {},
          options: {},
        },
      },
      "bigCube",
      2,
    );
    expect(next.layout.items[0]?.size).toBe("bigCube");
    expect(next.layout.overrides["2"]?.sizes.legacy).toBe("bigCube");
    expect(original.layout.items[0]?.size).toBe("cube");
    expect(resizeCanvasCard(next, "legacy", "cube", 2)).toBe(next);
  });

  it("copies and reorders stable layout refs without editing originals", () => {
    const original = scenario();
    const duplicate = duplicateCanvasCard(original, "legacy");
    expect(duplicate.cards).toHaveLength(2);
    expect(duplicate.cards[1]?.id).not.toBe("legacy");
    const reordered = moveCanvasCard(duplicate, duplicate.cards[1]!.id, 0, 2);
    expect(reordered.layout.overrides["2"]?.order?.[0]).toBe(
      duplicate.cards[1]?.id,
    );
    const fresh = freshCanvasCopy(reordered);
    expect(fresh.cards.flatMap((card) => card.id)).not.toContain("legacy");
    expect(dashboardConfigV2Schema.safeParse(fresh).success).toBe(true);
  });

  it("copies V2 queries with canonical source replacement without rewriting bindings", () => {
    const original = scenario();
    const definition = dashboardConfigV2Schema.parse({
      ...original,
      cards: [
        {
          id: "legacy",
          title: "Visits",
          queries: [
            {
              id: "q",
              kind: "explore",
              source: { type: "site", siteId: "old" },
              context: { filterMode: "inherit" },
              definition: {
                source: "visit",
                grain: "visit",
                measures: [{ id: "v", metric: "views", operation: "metric" }],
              },
            },
          ],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "metric",
            presetVersion: 1,
            bindings: { value: [{ datasetId: "q", fieldId: "v" }] },
          },
        },
      ],
    });
    expect(dashboardCanvasCopySources(definition)[0]?.source).toEqual({
      type: "site",
      siteId: "old",
    });
    const planned = planCanvasCopy(definition, { "site:old": "new" }, {});
    expect(planned.complete).toBe(true);
    expect(planned.config.cards[0]?.queries[0]?.source).toEqual({
      type: "site",
      siteId: "new",
    });
    expect(planned.config.cards[0]?.visualization).toEqual(
      definition.cards[0]?.visualization,
    );
  });
});
