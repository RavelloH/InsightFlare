import { describe, expect, it } from "vitest";

import {
  type DashboardCard,
  dashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config";
import {
  addCard,
  duplicateCard,
  moveCard,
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
    layout: { baseColumns: 4, items: [] },
  });
  for (const id of ["a", "b", "c"]) config = addCard(config, metric(id));
  return config;
}

const order = (config: ReturnType<typeof base>, columns: 2 | 4 | 6) =>
  effectiveLayoutItems(config.layout, columns).map(
    (item) => `${item.cardId}:${item.size}`,
  );

describe("dashboard draft edits", () => {
  it("adds cards with the visualization's default size and stays valid", () => {
    const config = base();
    expect(order(config, 4)).toEqual(["a:cube", "b:cube", "c:cube"]);
    expect(dashboardConfigSchema.safeParse(config).success).toBe(true);
  });

  it("edits the base layout at four columns and an override elsewhere", () => {
    let config = setCardSize(base(), "a", "bigCube", 4);
    config = setCardSize(config, "b", "fat", 2);
    config = moveCard(config, "c", 0, 2);
    expect(order(config, 4)).toEqual(["a:bigCube", "b:cube", "c:cube"]);
    expect(order(config, 2)).toEqual(["c:cube", "a:bigCube", "b:fat"]);
    expect(order(config, 6)).toEqual(order(config, 4));
    // Base order changes never rewrite a stored custom order.
    config = moveCard(config, "a", 2, 4);
    expect(order(config, 2)).toEqual(["c:cube", "a:bigCube", "b:fat"]);
    config = resetLayoutOverride(config, 2);
    expect(order(config, 2)).toEqual(order(config, 4));
  });

  it("ignores sizes the visualization does not support", () => {
    const config = base();
    expect(setCardSize(config, "a", "tall", 4)).toBe(config);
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
    let config = setCardSize(base(), "a", "bigCube", 4);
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
    expect(moveCard(config, "ghost", 0, 4)).toBe(config);
    expect(moveCard(config, "a", 0, 4)).toBe(config);
    expect(setCardSize(config, "ghost", "fat", 4)).toBe(config);
    // Moves clamp to the ends of the order.
    expect(order(moveCard(config, "a", 99, 6), 6)[2]).toBe("a:cube");
    const removed = removeCard(setCardSize(config, "a", "fat", 6), "b");
    expect(removed.layout.overrides["6"]).toEqual({ sizes: { a: "fat" } });
  });
});
