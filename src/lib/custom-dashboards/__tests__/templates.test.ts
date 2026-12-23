import { describe, expect, it } from "vitest";

import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import {
  incompleteCardIds,
  unsupportedSizeCardIds,
} from "@/lib/custom-dashboards/contract/visualizations";
import { solveLayout } from "@/lib/custom-dashboards/layout/solver";
import {
  DASHBOARD_TEMPLATES,
  findTemplate,
  instantiateTemplate,
  templateSourceKind,
} from "@/lib/custom-dashboards/templates";

const site = (siteId: string) => ({ type: "site" as const, siteId });
const sourcesFor = (slots: readonly string[]) =>
  Object.fromEntries(
    slots.map((slot) => [
      slot,
      templateSourceKind(slot) === "team"
        ? { type: "team" as const, teamId: "team-1" }
        : site(`site-${slot}`),
    ]),
  );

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
    expect(config?.defaults.range.preset).toBe("30d");
  });

  it("produces complete, valid configs with fresh ids every time", () => {
    for (const template of DASHBOARD_TEMPLATES) {
      const sources = sourcesFor(template.sourceSlots);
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

  it("fills the six-column desktop grid without holes", () => {
    for (const template of DASHBOARD_TEMPLATES) {
      if (template.cards.length === 0) continue;
      const solved = solveLayout(
        template.cards.map((card, index) => ({
          cardId: String(index),
          size: card.size,
        })),
        6,
      );
      const used = solved.placements.reduce(
        (sum, placement) => sum + placement.columns * placement.rows,
        0,
      );
      // The reading order is the authored order: no card jumps upward.
      const order = [...solved.placements]
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .map((placement) => placement.cardId);
      expect({ id: template.id, cells: used }).toEqual({
        id: template.id,
        cells: solved.rows * 6,
      });
      expect(order).toEqual(order.slice().sort((a, b) => +a - +b));
    }
  });

  it("localizes card titles and carries binding parameters", () => {
    const acquisition = findTemplate("acquisition");
    if (!acquisition) throw new Error("missing template");
    const config = instantiateTemplate(acquisition, sourcesFor(["primary"]), {
      viewsPerVisitor: "Views per visitor",
    });
    expect(config?.cards.map((card) => card.title)).toContain(
      "Views per visitor",
    );
    const team = findTemplate("team-overview");
    if (!team) throw new Error("missing template");
    expect(templateSourceKind("team")).toBe("team");
    expect(
      instantiateTemplate(team, sourcesFor(["team"]))?.cards.find(
        (card) => card.visualization.type === "time-series",
      )?.slots.series?.bindings[0]?.source,
    ).toEqual({ type: "team", teamId: "team-1" });
  });
});
