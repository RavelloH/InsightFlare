import { describe, expect, it } from "vitest";

import {
  autoBindVisual,
  type BindableField,
  blankCanvasCard,
  changeCanvasPreset,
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
});

describe("changing what a chart is bound to", () => {
  it("drops field styles the new chart does not draw", () => {
    const line = autoBindVisual(newVisual("line"), [time, views], "all");
    const [first, at] = Object.values(line.bindings).flat();
    const styled = {
      ...line,
      overrides: [
        { ref: at, style: { label: "Named", color: "red" } },
        { ref: first!, style: { lineStyle: "dashed" } },
      ],
    } as unknown as typeof line;
    expect(changeCanvasPreset(styled, "donut").overrides).toEqual(
      changeCanvasPreset(styled, "donut").overrides.filter(
        ({ style }) => !("lineStyle" in style),
      ),
    );
    expect(changeCanvasPreset(styled, "table").overrides).toEqual([
      { ref: at, style: { label: "Named" } },
    ]);
  });

  it("keeps a filled chart to one query", () => {
    const other = field("other", "integer", "measure", null, "p");
    const visual = {
      ...newVisual("donut"),
      bindings: {
        category: [{ datasetId: "q", fieldId: "page" }],
        weight: [{ datasetId: "p", fieldId: "other" }],
      },
    };
    const next = autoBindVisual(visual, [page, views, other], "all");
    expect(next.bindings.weight).toEqual([
      { datasetId: "q", fieldId: "views" },
    ]);
  });
});
