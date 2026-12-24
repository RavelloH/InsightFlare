import { describe, expect, it } from "vitest";

import { canvasCardSizes } from "@/lib/custom-dashboards/editor/canvas-draft";
import { solveLayout } from "@/lib/custom-dashboards/layout/solver";
import {
  DASHBOARD_PRESETS,
  type DashboardPreset,
  type DashboardPresetSources,
  instantiateDashboardPreset,
} from "@/lib/custom-dashboards/presets/dashboards";
import { DASHBOARD_TEMPLATES } from "@/lib/custom-dashboards/templates";

import { dashboardSources, SOURCES } from "./answers";

const NAMES = { cards: {}, titles: { mobileLcp: "Mobile LCP" } };
function build(preset: DashboardPreset, sources: DashboardPresetSources) {
  const result = instantiateDashboardPreset(preset, sources, NAMES);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.config;
}
const PRESETS = DASHBOARD_PRESETS.map((preset) => [preset.id, preset] as const);

describe("dashboard presets", () => {
  it("offers every earlier template under a later version", () => {
    for (const { id, version } of DASHBOARD_TEMPLATES)
      expect(
        DASHBOARD_PRESETS.find((preset) => preset.id === id)?.version,
        id,
      ).toBeGreaterThan(version);
  });

  it.each(PRESETS)("%s builds a whole dashboard of its own", (_, preset) => {
    for (const sources of dashboardSources(preset)) {
      const first = build(preset, sources);
      const second = build(preset, sources);
      expect(first.cards).toHaveLength(preset.cards.length);
      const ids = (config: typeof first) =>
        config.cards.flatMap(({ id, queries, transforms }) => [
          id,
          ...queries.map((query) => query.id),
          ...transforms.map((step) => step.id),
        ]);
      expect(new Set([...ids(first), ...ids(second)]).size).toBe(
        2 * ids(first).length,
      );
      for (const [index, card] of first.cards.entries())
        expect(
          canvasCardSizes(card),
          preset.cards[index]!.preset + " at its size",
        ).toContain(first.layout.items[index]!.size);
    }
  });

  it.each(PRESETS.slice(1))(
    "%s fills four or five rows in reading order",
    (_, preset) => {
      const config = build(preset, dashboardSources(preset)[0]!);
      const { placements, rows } = solveLayout(config.layout.items, 6);
      expect(
        placements.reduce((sum, card) => sum + card.columns * card.rows, 0),
      ).toBe(rows * 6);
      expect([4, 5]).toContain(rows);
      expect(
        [...placements]
          .sort((a, b) => a.y - b.y || a.x - b.x)
          .map(({ cardId }) => cardId),
      ).toEqual(config.cards.map(({ id }) => id));
      expect(
        config.layout.items.filter(({ size }) => size === "bigCube").length,
      ).toBeLessThanOrEqual(2);
    },
  );

  it("asks for each source, and for two different ones to compare", () => {
    const compare = DASHBOARD_PRESETS.find(
      ({ id }) => id === "site-comparison",
    )!;
    const issues = (sources: DashboardPresetSources) => {
      const result = instantiateDashboardPreset(compare, sources, NAMES);
      return result.ok ? [] : result.issues;
    };
    const { site, team } = SOURCES;
    expect(issues({ primary: site })).toEqual([
      { code: "required", slot: "secondary" },
    ]);
    expect(issues({ primary: site, secondary: site })).toEqual([
      { code: "invalid_value", slot: "secondary" },
    ]);
    expect(issues({ primary: team, secondary: site })).toEqual([
      { code: "unsupported_source", slot: "primary" },
    ]);
  });

  it("reports a card it cannot build instead of leaving it out", () => {
    const [, overview] = DASHBOARD_PRESETS;
    const result = instantiateDashboardPreset(
      {
        ...overview!,
        cards: [
          ...overview!.cards,
          { preset: "traffic-kpi", answers: { metric: "nothing" } },
          { preset: "gone" },
        ],
      },
      { primary: SOURCES.site },
      NAMES,
    );
    const at = overview!.cards.length;
    expect(result).toMatchObject({
      ok: false,
      issues: [
        { code: "invalid_value", param: "metric", card: at },
        { code: "invalid_card", card: at + 1, detail: "gone" },
      ],
    });
  });

  it("reads mobile vitals under their own filter and name", () => {
    const vitals = DASHBOARD_PRESETS.find(({ id }) => id === "web-vitals")!;
    const card = build(vitals, { primary: SOURCES.site }).cards.find(
      ({ title }) => title === "Mobile LCP",
    );
    expect(card?.queries.length).toBeGreaterThan(0);
    for (const { context } of card?.queries ?? [])
      expect(context).toMatchObject({
        filterMode: "independent",
        filterDsl: 'client.deviceType eq "mobile"',
      });
  });
});
