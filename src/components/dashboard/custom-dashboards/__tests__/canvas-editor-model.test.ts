import { describe, expect, it } from "vitest";

import {
  applyCanvasRecipe,
  autoBindVisual,
  type BindableField,
  blankCanvasCard,
  changeCanvasPreset,
  hasCanvasRecipe,
  isEligible,
  makeCanvasQuery,
  missingRoles,
  newVisual,
} from "@/components/dashboard/custom-dashboards/canvas-editor-model";
import { dashboardCardV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import {
  getCanvasPreset,
  P3_PRESET_IDS,
} from "@/lib/custom-dashboards/contract/visualization-v2";

const field = (
  id: string,
  type: BindableField["column"]["type"],
  role: BindableField["column"]["role"],
  semanticType: string | null = null,
  datasetId = "q",
): BindableField => ({
  datasetId,
  column: { id, label: id, type, role, semanticType },
});
const time = field("time", "instant", "dimension");
const page = field("page", "string", "dimension");
const country = field("country", "string", "dimension", "country");
const views = field("views", "integer", "measure");
const visitors = field("visitors", "decimal", "measure");

describe("canvas editor model", () => {
  it("makes queries of every kind for a site", () => {
    expect(makeCanvasQuery("s", "fixed", "a")).toMatchObject({
      kind: "fixed",
      definitionId: "traffic.views",
    });
    expect(makeCanvasQuery("s", "realtime", "b")).toMatchObject({
      kind: "realtime",
    });
    expect(makeCanvasQuery("s", "explore", "c")).toMatchObject({
      definition: { source: "visit", measures: [{ metric: "views" }] },
    });
    expect(makeCanvasQuery("s", "explore", "d", "event")).toMatchObject({
      definition: { source: "event", measures: [{ entity: "event" }] },
    });
    expect(blankCanvasCard()).toMatchObject({
      queries: [],
      visualization: { presetId: "metric" },
    });
  });

  it("matches fields to each kind of chart place", () => {
    const role = (kind: Parameters<typeof isEligible>[0]["kind"]) => ({
      min: 1,
      max: 1,
      kind,
    });
    expect(isEligible(role("numeric"), views.column)).toBe(true);
    expect(isEligible(role("numeric"), page.column)).toBe(false);
    expect(isEligible(role("instant"), time.column)).toBe(true);
    expect(
      isEligible(role("interval"), field("b", "interval", "dimension").column),
    ).toBe(true);
    expect(isEligible(role("geo"), country.column)).toBe(true);
    expect(isEligible(role("geo"), page.column)).toBe(false);
    expect(isEligible(role("dimension"), page.column)).toBe(true);
    expect(isEligible(role("any"), views.column)).toBe(true);
  });

  it("fills required places, then multi-field places only when asked", () => {
    const line = newVisual("line");
    const required = autoBindVisual(line, [time, views, visitors], "required");
    expect(required.bindings).toEqual({
      time: [{ datasetId: "q", fieldId: "time" }],
      value: [{ datasetId: "q", fieldId: "views" }],
    });
    // Nothing left to fill: the same object comes back.
    expect(autoBindVisual(required, [time, views], "required")).toBe(required);
    const all = autoBindVisual(line, [time, views, visitors], "all");
    expect(all.bindings.value).toHaveLength(2);
    // The series place is optional and stays empty.
    expect(all.bindings.series).toBeUndefined();
  });

  it("drops fields a fresh read no longer has, and keeps unread ones", () => {
    const visual = {
      ...newVisual("line"),
      bindings: {
        time: [{ datasetId: "q", fieldId: "time" }],
        value: [
          { datasetId: "q", fieldId: "gone" },
          { datasetId: "other", fieldId: "kept" },
        ],
      },
    };
    const next = autoBindVisual(visual, [time, views], "required", ["q"]);
    expect(next.bindings.value).toEqual([
      { datasetId: "other", fieldId: "kept" },
    ]);
    const unknown = { ...newVisual("line"), presetId: "nope" } as never;
    expect(autoBindVisual(unknown, [time], "all")).toBe(unknown);
  });

  it("names the places current data cannot fill", () => {
    const geo = getCanvasPreset("geo-map")!;
    expect(missingRoles(geo, [page, views])).toEqual(["location"]);
    expect(missingRoles(geo, [country, views])).toEqual([]);
  });

  it("keeps compatible bindings when the chart changes", () => {
    const line = autoBindVisual(newVisual("line"), [time, views], "all");
    expect(changeCanvasPreset(line, "area").bindings).toEqual(line.bindings);
    expect(changeCanvasPreset(line, "donut").bindings).toEqual({});
    const spec = { mode: "spec" } as never;
    expect(changeCanvasPreset(spec, "line")).toEqual(newVisual("line"));
  });

  it("gives charts that visits can describe a working example", () => {
    const card = blankCanvasCard();
    let covered = 0;
    for (const id of P3_PRESET_IDS) {
      const next = applyCanvasRecipe(card, "site", id);
      expect(Boolean(next)).toBe(hasCanvasRecipe(id));
      if (!next) continue;
      covered += 1;
      expect(dashboardCardV2Schema.safeParse(next).success, id).toBe(true);
      const preset = getCanvasPreset(id)!;
      for (const [role, rule] of Object.entries(preset.roles))
        if (rule.min)
          expect(
            next.visualization.mode === "preset" &&
              next.visualization.bindings[role]?.length,
            `${id} ${role}`,
          ).toBeGreaterThanOrEqual(rule.min);
    }
    expect(covered).toBeGreaterThan(20);
    // The same examples exist for custom events, with the same bindings.
    for (const id of P3_PRESET_IDS) {
      const visits = applyCanvasRecipe(card, "site", id, "visit");
      const events = applyCanvasRecipe(card, "site", id, "event");
      expect(Boolean(events), id).toBe(Boolean(visits));
      if (!events) continue;
      expect(dashboardCardV2Schema.safeParse(events).success, id).toBe(true);
      expect(events.queries[0]).toMatchObject({
        kind: "explore",
        definition: { source: "event" },
      });
      expect(
        events.visualization.mode === "preset" &&
          Object.keys(events.visualization.bindings).sort(),
      ).toEqual(
        visits?.visualization.mode === "preset" &&
          Object.keys(visits.visualization.bindings).sort(),
      );
    }
    expect(
      applyCanvasRecipe(card, "site", "line", "event")?.queries[0],
    ).toMatchObject({
      definition: {
        measures: [{ operation: "count", entity: "event" }],
        dimensions: [{ field: { kind: "event", field: "occurredAt" } }],
        interval: "day",
      },
    });
    // A share chart starts on a count that adds up, not on visitors.
    expect(applyCanvasRecipe(card, "site", "donut")?.queries[0]).toMatchObject({
      definition: { measures: [{ metric: "views" }] },
    });
    expect(applyCanvasRecipe(card, "site", "funnel")).toBeNull();
    // A ranked list is sorted by its first metric.
    expect(
      applyCanvasRecipe(card, "site", "ranking")?.queries[0],
    ).toMatchObject({
      definition: { sort: { id: "views", direction: "desc" } },
    });
    // Re-applying keeps the chart and its options.
    const styled = {
      ...card,
      visualization: { ...newVisual("line"), options: { legend: "hide" } },
    } as typeof card;
    expect(
      applyCanvasRecipe(styled, "site", "line")?.visualization,
    ).toMatchObject({ options: { legend: "hide" } });
  });
});
