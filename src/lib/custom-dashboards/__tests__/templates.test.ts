import { describe, expect, it } from "vitest";

import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import {
  incompleteCardIds,
  unsupportedSizeCardIds,
} from "@/lib/custom-dashboards/contract/visualizations";
import {
  DASHBOARD_TEMPLATES,
  findTemplate,
  instantiateTemplate,
} from "@/lib/custom-dashboards/templates";

const site = (siteId: string) => ({ type: "site" as const, siteId });

describe("dashboard templates", () => {
  it("refuses to instantiate until every source placeholder is mapped", () => {
    const comparison = findTemplate("site-comparison");
    expect(comparison).toBeDefined();
    if (!comparison) return;
    expect(instantiateTemplate(comparison, { primary: site("a") })).toBeNull();
    const config = instantiateTemplate(comparison, {
      primary: site("a"),
      secondary: site("b"),
    });
    expect(
      config?.cards[0]?.slots.series?.bindings.map((binding) => binding.source),
    ).toEqual([site("a"), site("b")]);
  });

  it("produces complete, valid configs with fresh ids every time", () => {
    for (const template of DASHBOARD_TEMPLATES) {
      const sources = Object.fromEntries(
        template.sourceSlots.map((slot) => [slot, site(`site-${slot}`)]),
      );
      const first = instantiateTemplate(template, sources);
      const second = instantiateTemplate(template, sources);
      expect(first).not.toBeNull();
      if (!first || !second) continue;
      expect(dashboardConfigSchema.safeParse(first).success).toBe(true);
      expect(incompleteCardIds(first)).toEqual([]);
      expect(unsupportedSizeCardIds(first)).toEqual([]);
      const ids = (config: typeof first) =>
        config.cards.flatMap((card) => [
          card.id,
          ...Object.values(card.slots).flatMap((slot) =>
            slot.bindings.map((binding) => binding.id),
          ),
        ]);
      for (const id of ids(first)) expect(ids(second)).not.toContain(id);
    }
  });
});
