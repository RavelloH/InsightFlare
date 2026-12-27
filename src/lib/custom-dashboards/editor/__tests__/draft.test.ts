import { describe, expect, it } from "vitest";

import {
  type DashboardCard,
  dashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config";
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
  putCanvasCard,
  removeCanvasCard,
  resetCanvasLayout,
  resizeCanvasCard,
} from "@/lib/custom-dashboards/editor/canvas-draft";
import { effectiveLayoutItems } from "@/lib/custom-dashboards/layout/solver";

function metric(id: string): DashboardCard {
  return {
    id,
    title: "",
    description: "",
    visualization: { type: "metric", options: { trend: "off" } },
    slots: {
      value: {
        type: {
          definitionId: "traffic.views",
          shape: "scalar",
          semanticParams: {},
        },
        bindings: [
          {
            id: `${id}-b`,
            source: { type: "site", siteId: "s" },
            sourceParams: {},
            context: {
              filterMode: "inherit",
              filterDsl: "",
              scopePreference: "auto",
            },
          },
        ],
      },
    },
  };
}

function legacy() {
  const cards = ["a", "b", "c"].map(metric);
  return dashboardConfigSchema.parse({
    defaults: {},
    cards,
    layout: {
      baseColumns: 6,
      items: cards.map(({ id }) => ({ cardId: id, size: "cube" })),
    },
  });
}

function base() {
  return migrateDashboardConfigV1(legacy());
}

const order = (config: ReturnType<typeof base>, columns: 2 | 4 | 6) =>
  effectiveLayoutItems(config.layout, columns).map(
    (item) => `${item.cardId}:${item.size}`,
  );

describe("dashboard copy mapping", () => {
  it("remaps inherited formula goals and rejects incompatible destination sets", () => {
    const original = legacy();
    const slot = original.cards[0]!.slots.value!;
    slot.type = {
      definitionId: "calculated",
      shape: "scalar",
      semanticParams: {
        formula: "A",
        operands: {
          A: {
            definitionId: "goal.converted",
            source: "inherit",
            goalId: "old-goal",
          },
        },
      },
    };
    expect(
      planCanvasCopy(migrateDashboardConfigV1(original), {}, {}).resources,
    ).toHaveLength(0);
    const draft = planCanvasCopy(
      migrateDashboardConfigV1(original),
      { "site:s": "new" },
      {},
    );
    expect(draft.complete).toBe(false);
    expect(draft.resources).toHaveLength(1);
    expect(draft.resources[0]).toMatchObject({
      kind: "goal",
      siteId: "new",
      previousId: "old-goal",
    });
    const mapped = planCanvasCopy(
      migrateDashboardConfigV1(original),
      { "site:s": "new" },
      { [draft.resources[0]!.key]: "new-goal" },
    );
    expect(mapped.complete).toBe(true);
    expect(JSON.stringify(mapped.config.cards[0]!.queries)).toContain(
      "new-goal",
    );
    slot.bindings[0]!.source = { type: "sites", siteIds: ["s", "other"] };
    const incompatible = planCanvasCopy(
      migrateDashboardConfigV1(original),
      { "site:s": "new" },
      {},
    );
    expect(incompatible.complete).toBe(false);
    expect(incompatible.resources[0]?.siteId).toBeNull();
  });
  it("maps site sets and fixed operands, requires new goal ids, and rewrites layout identities", () => {
    const original = legacy();
    const a = original.cards[0]!.slots.value!;
    a.type = {
      definitionId: "goal.converted",
      shape: "scalar",
      semanticParams: {},
    };
    a.bindings[0]!.sourceParams.goalId = "old-goal";
    const b = original.cards[1]!.slots.value!;
    b.bindings[0]!.source = { type: "sites", siteIds: ["s", "other"] };
    const c = original.cards[2]!.slots.value!;
    c.type = {
      definitionId: "calculated",
      shape: "scalar",
      semanticParams: {
        formula: "A",
        operands: {
          A: {
            definitionId: "traffic.views",
            source: { type: "site", siteId: "fixed" },
          },
        },
      },
    };
    const config = moveCanvasCard(
      resizeCanvasCard(migrateDashboardConfigV1(original), "b", "fat", 2),
      "c",
      0,
      2,
    );
    expect(
      dashboardCanvasCopySources(config).map((item) => [item.key, item.uses]),
    ).toEqual([
      ["site:s", 2],
      ["site:other", 1],
      ["site:fixed", 1],
    ]);
    const mappings = {
      "site:s": "new",
      "site:other": "second",
      "site:fixed": "new-fixed",
    };
    const draft = planCanvasCopy(config, mappings, {});
    expect(draft.complete).toBe(false);
    expect(draft.resources).toHaveLength(1);
    expect(draft.resources[0]).toMatchObject({
      kind: "goal",
      siteId: "new",
      previousId: "old-goal",
    });
    const planned = planCanvasCopy(config, mappings, {
      [draft.resources[0]!.key]: "new-goal",
    });
    expect(planned.complete).toBe(true);
    expect(JSON.stringify(planned.config.cards[0]!.queries)).toContain(
      "new-goal",
    );
    expect(planned.config.cards[1]!.queries[0]!.source).toEqual({
      type: "sites",
      siteIds: ["new", "second"],
    });
    expect(JSON.stringify(planned.config.cards[2])).toContain("new-fixed");
    expect(a.bindings[0]!.sourceParams.goalId).toBe("old-goal");
    const copied = freshCanvasCopy(planned.config);
    expect(dashboardConfigV2Schema.safeParse(copied).success).toBe(true);
    expect(copied.cards.map((card) => card.id)).not.toEqual(
      original.cards.map((card) => card.id),
    );
    expect(
      effectiveLayoutItems(copied.layout, 2).map((item) => item.size),
    ).toEqual(effectiveLayoutItems(config.layout, 2).map((item) => item.size));
    expect(
      planCanvasCopy(config, { "site:s": "other" }, {}).invalidSource,
    ).toBe(true);
  });
});

describe("dashboard draft edits", () => {
  it("adds cards with the visualization's default size and stays valid", () => {
    const config = base();
    expect(order(config, 6)).toEqual(["a:cube", "b:cube", "c:cube"]);
    expect(dashboardConfigV2Schema.safeParse(config).success).toBe(true);
  });

  it("edits the base layout at six columns and an override elsewhere", () => {
    let config = resizeCanvasCard(base(), "a", "bigCube", 6);
    config = resizeCanvasCard(config, "b", "fat", 2);
    config = moveCanvasCard(config, "c", 0, 2);
    expect(order(config, 6)).toEqual(["a:bigCube", "b:cube", "c:cube"]);
    expect(order(config, 2)).toEqual(["c:cube", "a:bigCube", "b:fat"]);
    expect(order(config, 4)).toEqual(order(config, 6));
    // Base order changes never rewrite a stored custom order.
    config = moveCanvasCard(config, "a", 2, 6);
    expect(order(config, 2)).toEqual(["c:cube", "a:bigCube", "b:fat"]);
    config = resetCanvasLayout(config, 2);
    expect(order(config, 2)).toEqual(order(config, 6));
  });

  it("keeps a valid size for new and edited Canvas cards", () => {
    const original = base();
    const added = putCanvasCard(
      original,
      { ...original.cards[0]!, id: "new" },
      "fat",
      6,
    );
    expect(added.cards).toHaveLength(4);
    expect(order(added, 6)).toContain("new:fat");
    expect(
      order(putCanvasCard(added, added.cards[3]!, "cube", 2), 2),
    ).toContain("new:cube");
  });
  it("cleans every layout reference when removing a card", () => {
    let config = resizeCanvasCard(base(), "b", "fat", 2);
    config = moveCanvasCard(config, "b", 0, 2);
    config = removeCanvasCard(config, "b");
    expect(config.cards.map((card) => card.id)).toEqual(["a", "c"]);
    expect(config.layout.overrides["2"]).toEqual({
      order: ["a", "c"],
      sizes: {},
    });
    expect(dashboardConfigV2Schema.safeParse(config).success).toBe(true);
  });

  it("duplicates with fresh ids right after the original", () => {
    const config = duplicateCanvasCard(base(), "a");
    const ids = config.layout.items.map((item) => item.cardId);
    expect(ids).toHaveLength(4);
    expect(ids[0]).toBe("a");
    const copy = config.cards.find((card) => card.id === ids[1]);
    expect(copy?.id).not.toBe("a");
    expect(copy?.queries).toEqual(config.cards[0]?.queries);
    expect(copy?.queries).not.toBe(config.cards[0]?.queries);
    expect(dashboardConfigV2Schema.safeParse(config).success).toBe(true);
  });

  it("ignores edits to unknown cards and no-op moves", () => {
    const config = base();

    expect(duplicateCanvasCard(config, "ghost")).toBe(config);
    expect(moveCanvasCard(config, "ghost", 0, 6)).toBe(config);
    expect(moveCanvasCard(config, "a", 0, 6)).toBe(config);
    expect(resizeCanvasCard(config, "ghost", "fat", 6)).toBe(config);
    // Moves clamp to the ends of the order.
    expect(order(moveCanvasCard(config, "a", 99, 4), 4)[2]).toBe("a:cube");
    const removed = removeCanvasCard(
      resizeCanvasCard(config, "a", "fat", 4),
      "b",
    );
    expect(removed.layout.overrides["4"]).toEqual({ sizes: { a: "fat" } });
  });
});
