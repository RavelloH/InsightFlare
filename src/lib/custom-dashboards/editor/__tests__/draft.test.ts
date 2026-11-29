import { describe, expect, it } from "vitest";

import {
  type DashboardCard,
  dashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config";
import {
  addCard,
  dashboardCopySources,
  duplicateCard,
  freshDashboardCopy,
  moveCard,
  planDashboardCopy,
  removeCard,
  resetLayoutOverride,
  setCardSize,
  updateCard,
} from "@/lib/custom-dashboards/editor/draft";
import { effectiveLayoutItems } from "@/lib/custom-dashboards/layout/solver";

function metric(id: string): DashboardCard {
  return {
    id,
    title: "",
    description: "",
    visualization: { type: "metric", options: {} },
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

function base() {
  let config = dashboardConfigSchema.parse({
    defaults: {},
    cards: [],
    layout: { baseColumns: 6, items: [] },
  });
  for (const id of ["a", "b", "c"]) config = addCard(config, metric(id));
  return config;
}

const order = (config: ReturnType<typeof base>, columns: 2 | 4 | 6) =>
  effectiveLayoutItems(config.layout, columns).map(
    (item) => `${item.cardId}:${item.size}`,
  );

describe("dashboard copy mapping", () => {
  it("remaps inherited formula goals and rejects incompatible destination sets", () => {
    const original = base();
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
    expect(planDashboardCopy(original, {}, {}).resources).toHaveLength(0);
    const draft = planDashboardCopy(original, { "site:s": "new" }, {});
    expect(draft.complete).toBe(false);
    expect(draft.resources).toHaveLength(1);
    expect(draft.resources[0]).toMatchObject({
      kind: "goal",
      siteId: "new",
      previousId: "old-goal",
    });
    const mapped = planDashboardCopy(
      original,
      { "site:s": "new" },
      { [draft.resources[0]!.key]: "new-goal" },
    );
    expect(mapped.complete).toBe(true);
    expect(JSON.stringify(mapped.config.cards[0]!.slots)).toContain("new-goal");
    slot.bindings[0]!.source = { type: "sites", siteIds: ["s", "other"] };
    const incompatible = planDashboardCopy(original, { "site:s": "new" }, {});
    expect(incompatible.complete).toBe(false);
    expect(incompatible.resources[0]?.siteId).toBeNull();
  });
  it("maps site sets and fixed operands, requires new goal ids, and rewrites layout identities", () => {
    let original = setCardSize(base(), "b", "fat", 2);
    original = moveCard(original, "c", 0, 2);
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
    expect(
      dashboardCopySources(original).map((item) => [item.key, item.uses]),
    ).toEqual([
      ["site:s", 3],
      ["site:other", 1],
      ["site:fixed", 1],
    ]);
    const mappings = {
      "site:s": "new",
      "site:other": "second",
      "site:fixed": "new-fixed",
    };
    const draft = planDashboardCopy(original, mappings, {});
    expect(draft.complete).toBe(false);
    expect(draft.resources).toHaveLength(1);
    expect(draft.resources[0]).toMatchObject({
      kind: "goal",
      siteId: "new",
      previousId: "old-goal",
    });
    const planned = planDashboardCopy(original, mappings, {
      [draft.resources[0]!.key]: "new-goal",
    });
    expect(planned.complete).toBe(true);
    expect(
      planned.config.cards[0]!.slots.value!.bindings[0]!.sourceParams.goalId,
    ).toBe("new-goal");
    expect(planned.config.cards[1]!.slots.value!.bindings[0]!.source).toEqual({
      type: "sites",
      siteIds: ["new", "second"],
    });
    expect(JSON.stringify(planned.config.cards[2])).toContain("new-fixed");
    expect(a.bindings[0]!.sourceParams.goalId).toBe("old-goal");
    const copied = freshDashboardCopy(planned.config);
    expect(dashboardConfigSchema.safeParse(copied).success).toBe(true);
    expect(copied.cards.map((card) => card.id)).not.toEqual(
      original.cards.map((card) => card.id),
    );
    expect(
      effectiveLayoutItems(copied.layout, 2).map((item) => item.size),
    ).toEqual(
      effectiveLayoutItems(original.layout, 2).map((item) => item.size),
    );
    expect(
      planDashboardCopy(original, { "site:s": "other" }, {}).invalidSource,
    ).toBe(true);
  });
});

describe("dashboard draft edits", () => {
  it("adds cards with the visualization's default size and stays valid", () => {
    const config = base();
    expect(order(config, 6)).toEqual(["a:cube", "b:cube", "c:cube"]);
    expect(dashboardConfigSchema.safeParse(config).success).toBe(true);
  });

  it("edits the base layout at six columns and an override elsewhere", () => {
    let config = setCardSize(base(), "a", "bigCube", 6);
    config = setCardSize(config, "b", "fat", 2);
    config = moveCard(config, "c", 0, 2);
    expect(order(config, 6)).toEqual(["a:bigCube", "b:cube", "c:cube"]);
    expect(order(config, 2)).toEqual(["c:cube", "a:bigCube", "b:fat"]);
    expect(order(config, 4)).toEqual(order(config, 6));
    // Base order changes never rewrite a stored custom order.
    config = moveCard(config, "a", 2, 6);
    expect(order(config, 2)).toEqual(["c:cube", "a:bigCube", "b:fat"]);
    config = resetLayoutOverride(config, 2);
    expect(order(config, 2)).toEqual(order(config, 6));
  });

  it("ignores sizes the visualization does not support", () => {
    const config = base();
    expect(setCardSize(config, "a", "tall", 6)).toBe(config);
  });

  it("cleans every layout reference when removing a card", () => {
    let config = setCardSize(base(), "b", "fat", 2);
    config = moveCard(config, "b", 0, 2);
    config = removeCard(config, "b");
    expect(config.cards.map((card) => card.id)).toEqual(["a", "c"]);
    expect(config.layout.overrides["2"]).toEqual({
      order: ["a", "c"],
      sizes: {},
    });
    expect(dashboardConfigSchema.safeParse(config).success).toBe(true);
  });

  it("duplicates with fresh ids right after the original", () => {
    const config = duplicateCard(base(), "a");
    const ids = config.layout.items.map((item) => item.cardId);
    expect(ids).toHaveLength(4);
    expect(ids[0]).toBe("a");
    const copy = config.cards.find((card) => card.id === ids[1]);
    expect(copy?.slots.value?.bindings[0]?.id).not.toBe("a-b");
    expect(dashboardConfigSchema.safeParse(config).success).toBe(true);
  });

  it("resets sizes a new visualization cannot use", () => {
    let config = setCardSize(base(), "a", "bigCube", 6);
    config = setCardSize(config, "a", "fat", 2);
    const changed = updateCard(config, {
      ...metric("a"),
      visualization: { type: "funnel", options: {} },
    });
    expect(changed.layout.items[0]?.size).toBe("bigCube");
    expect(changed.layout.overrides["2"]?.sizes.a).toBe("fat");
    const ranking = updateCard(config, {
      ...metric("a"),
      visualization: { type: "retention", options: {} },
    });
    expect(ranking.layout.items[0]?.size).toBe("bigCube");
    expect(ranking.layout.overrides["2"]?.sizes.a).toBe("bigCube");
  });

  it("ignores edits to unknown cards and no-op moves", () => {
    const config = base();
    expect(updateCard(config, metric("ghost"))).toBe(config);
    expect(duplicateCard(config, "ghost")).toBe(config);
    expect(moveCard(config, "ghost", 0, 6)).toBe(config);
    expect(moveCard(config, "a", 0, 6)).toBe(config);
    expect(setCardSize(config, "ghost", "fat", 6)).toBe(config);
    // Moves clamp to the ends of the order.
    expect(order(moveCard(config, "a", 99, 4), 4)[2]).toBe("a:cube");
    const removed = removeCard(setCardSize(config, "a", "fat", 4), "b");
    expect(removed.layout.overrides["4"]).toEqual({ sizes: { a: "fat" } });
  });
});
