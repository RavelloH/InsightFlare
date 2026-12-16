import { describe, expect, it } from "vitest";

import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import {
  dashboardConfigV2Schema,
  migrateDashboardConfigV1,
} from "@/lib/custom-dashboards/contract/config-v2";
import { specVisualizationSchema } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  canvasCardSizes,
  dashboardCanvasCopySources,
  duplicateCanvasCard,
  freshCanvasCopy,
  moveCanvasCard,
  planCanvasCopy,
  projectLegacyCanvasCard,
  putCanvasCard,
  removeCanvasCard,
  resetCanvasLayout,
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

describe("Canvas editor draft and safe relocation", () => {
  function sourceFixture() {
    const source = { type: "site", siteId: "source" };
    const fixed = (
      id: string,
      datasetSource: object,
      definitionId = "traffic.views",
      sourceParams = {},
      shape = "scalar",
    ) => ({
      id,
      kind: "fixed",
      definitionId,
      shape,
      source: datasetSource,
      sourceParams,
      context: { filterMode: "inherit" },
    });
    return dashboardConfigV2Schema.parse({
      version: 2,
      defaults: {},
      layout: {
        baseColumns: 6,
        items: [{ cardId: "native", size: "fat" }],
        overrides: { "2": { order: ["native"], sizes: { native: "cube" } } },
      },
      cards: [
        {
          id: "native",
          title: "Native report",
          queries: [
            fixed("selected-goal", source, "goal.converted", {
              goalId: "goal-from",
            }),
            fixed(
              "selected-funnel",
              source,
              "funnel.steps",
              { funnelId: "funnel-from" },
              "ordered-steps",
            ),
            fixed("untouched", { type: "site", siteId: "untouched" }),
            fixed("aggregate", { type: "sites", siteIds: ["source", "other"] }),
            fixed("team", { type: "team", teamId: "original-team" }),
          ],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "metric",
            presetVersion: 1,
            bindings: {
              value: [{ datasetId: "selected-goal", fieldId: "value" }],
            },
          },
        },
      ],
    });
  }

  it("reconciles selected and base profiles without removing independent layout edits", () => {
    const original = sourceFixture();
    const legacy = scenario().cards[0]!;
    const withSecond = putCanvasCard(original, legacy, "cube", 2);
    const shrunk = resizeCanvasCard(withSecond, "native", "cube", 6);
    expect(shrunk.layout.items).toEqual([
      { cardId: "native", size: "cube" },
      { cardId: "legacy", size: "cube" },
    ]);
    const normal = resizeCanvasCard(shrunk, "native", "fat", 4);
    expect(normal.layout.overrides["2"]?.sizes.native).toBe("cube");
    expect(normal.layout.overrides["4"]?.sizes.native).toBe("fat");
    const refresh = resetCanvasLayout(normal, 2);
    expect(refresh.layout.overrides["2"]).toBeUndefined();
    expect(refresh.layout.overrides["4"]?.sizes.native).toBe("fat");
    const cleared = removeCanvasCard(normal, "native");
    expect(cleared.cards).toEqual([legacy]);
    expect(cleared.layout.items).toEqual([{ cardId: "legacy", size: "cube" }]);
    expect(cleared.layout.overrides["2"]).toEqual({ order: [], sizes: {} });
    expect(cleared.layout.overrides["4"]?.sizes).toEqual({});
    expect(original.layout.items[0]?.size).toBe("fat");
    expect(duplicateCanvasCard(original, "absent")).toBe(original);
    expect(resizeCanvasCard(original, "absent", "cube", 4)).toBe(original);
  });

  it("copying changed projects requires real goal and funnel replacements; never save with stale IDs", () => {
    const original = sourceFixture();
    expect(
      dashboardCanvasCopySources(original).map(({ key, uses }) => [key, uses]),
    ).toEqual([
      ["site:source", 3],
      ["site:untouched", 1],
      ["site:other", 1],
      ["team:original-team", 1],
    ]);
    const movedTo = {
      "site:source": "destination",
      "team:original-team": "new-team",
    };
    const drafted = planCanvasCopy(original, movedTo, {});
    expect(drafted).toMatchObject({ complete: false, invalidSource: false });
    expect(drafted.resources).toEqual([
      expect.objectContaining({
        kind: "goal",
        previousId: "goal-from",
        siteId: "destination",
        selectedId: "",
      }),
      expect.objectContaining({
        kind: "funnel",
        previousId: "funnel-from",
        siteId: "destination",
        selectedId: "",
      }),
    ]);
    expect(drafted.config.cards[0]?.queries[0]).toMatchObject({
      sourceParams: { goalId: "" },
    });
    expect(drafted.config.cards[0]?.queries[1]).toMatchObject({
      sourceParams: { funnelId: "" },
    });
    expect(drafted.config.cards[0]?.queries[2]).toBe(
      original.cards[0]?.queries[2],
    );
    expect(drafted.config.cards[0]?.queries[3]?.source).toEqual({
      type: "sites",
      siteIds: ["destination", "other"],
    });
    expect(drafted.config.cards[0]?.queries[4]?.source).toEqual({
      type: "team",
      teamId: "new-team",
    });
    const supplied = Object.fromEntries(
      drafted.resources.map(({ key, kind }) => [key, kind + "-new"]),
    );
    const ready = planCanvasCopy(original, movedTo, supplied);
    expect(ready.complete).toBe(true);
    expect(ready.config.cards[0]?.queries.slice(0, 2)).toMatchObject([
      { sourceParams: { goalId: "goal-new" } },
      { sourceParams: { funnelId: "funnel-new" } },
    ]);
    expect(dashboardConfigV2Schema.safeParse(ready.config).success).toBe(true);
    expect(original.cards[0]?.queries[0]).toMatchObject({
      sourceParams: { goalId: "goal-from" },
    });
    expect(
      planCanvasCopy(original, { "site:source": "other" }, supplied),
    ).toMatchObject({ complete: false, invalidSource: true });
  });

  it("preserves canonical V1 compatibility only when round-trippable, including mixed copies", () => {
    const old = scenario();
    const card = old.cards[0]!;
    expect(dashboardCanvasCopySources(old)).toEqual([]);
    expect(planCanvasCopy(old, {}, {}).config).toEqual(old);
    const onlyV1 = freshCanvasCopy(old);
    expect(onlyV1.cards[0]?.id).not.toBe(card.id);
    expect(projectLegacyCanvasCard(onlyV1.cards[0]!)?.visualization.type).toBe(
      "ratio-bar",
    );
    const mixed = putCanvasCard(sourceFixture(), card, "cube", 6);
    const cloned = freshCanvasCopy(mixed);
    expect(dashboardConfigV2Schema.safeParse(cloned).success).toBe(true);
    expect(cloned.layout.overrides["2"]).toEqual({
      order: [cloned.cards[0]?.id],
      sizes: { [cloned.cards[0]!.id]: "cube" },
    });
    expect(cloned.cards[0]?.queries).toEqual(mixed.cards[0]?.queries);
    expect(cloned.cards[0]?.queries).not.toBe(mixed.cards[0]?.queries);
    expect(planCanvasCopy(mixed, {}, {}).config.cards[1]).toEqual(card);
    const transientSpec = {
      ...mixed.cards[0]!,
      visualization: specVisualizationSchema.parse({
        mode: "spec",
        specVersion: 1,
        coordinate: "cartesian",
      }),
    };
    expect(canvasCardSizes(transientSpec)).toEqual([
      "cube",
      "fat",
      "tall",
      "bigCube",
    ]);
    expect(projectLegacyCanvasCard(transientSpec)).toBeUndefined();
  });
});
