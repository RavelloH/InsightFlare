import { describe, expect, it } from "vitest";

import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";
import { solveLayout } from "@/lib/custom-dashboards/layout/solver";
import { getCardPreset } from "@/lib/custom-dashboards/presets/cards";
import { DASHBOARD_PRESETS } from "@/lib/custom-dashboards/presets/dashboards";

describe("Demo dashboards", () => {
  it("keeps stable card and query references across seeds", () => {
    const dashboards = demoShowcaseDashboards();
    expect(demoShowcaseDashboards()).toEqual(dashboards);
    expect(new Set(dashboards.map((d) => d.id)).size).toBe(dashboards.length);
    for (const { name, config } of dashboards) {
      expect(dashboardConfigV2Schema.safeParse(config).success, name).toBe(
        true,
      );
      for (const columns of [2, 4, 6] as const) {
        const { rows, placements } = solveLayout(config.layout.items, columns);
        expect(rows * columns, name).toBe(24);
        expect(
          placements.reduce((total, p) => total + p.columns * p.rows, 0),
          name,
        ).toBe(24);
      }
    }
  });
  it("localizes the trend cards without changing their identities or source windows", () => {
    const getTrend = (locale: "en" | "zh" | "zh-tw" | "ja") =>
      demoShowcaseDashboards(locale).find((d) => d.id.endsWith("d012"))!.config;
    const english = getTrend("en");
    const titles = new Set<string>();
    for (const locale of ["en", "zh", "zh-tw", "ja"] as const) {
      const config = getTrend(locale);
      expect(config.layout).toEqual(english.layout);
      expect(config.defaults.range.preset).toBe("90d");
      const hours = config.cards.find((c) => c.id.startsWith("active-hours-"))!;
      expect(hours.queries[0]?.context.range).toEqual({ preset: "7d" });
      titles.add(hours.title);
      expect(
        config.cards.find((c) => c.id.startsWith("activity-calendar-"))
          ?.queries[0]?.context.range,
      ).toBeUndefined();
    }
    expect(titles.size).toBe(4);
  });
  it("includes every non-empty preset at its designed sizes and range", () => {
    const dashboards = demoShowcaseDashboards();
    for (const preset of DASHBOARD_PRESETS.filter((p) => p.cards.length)) {
      const dashboard = dashboards.find(
        ({ config }) =>
          config.cards.length === preset.cards.length &&
          config.cards.every(
            (card, i) => card.id === preset.cards[i]?.preset + "-" + (i + 1),
          ),
      );
      expect(dashboard, preset.id).toBeDefined();
      expect(dashboard?.config.defaults.range.preset).toBe(preset.range);
      expect(dashboard?.config.layout.items.map((i) => i.size)).toEqual(
        preset.cards.map((c) => c.size ?? getCardPreset(c.preset)?.size),
      );
    }
  });
});
