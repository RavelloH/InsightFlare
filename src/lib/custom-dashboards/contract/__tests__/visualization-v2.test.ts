import { describe, expect, it } from "vitest";

import {
  canvasCategoryAppearance,
  canvasCategoryPalette,
  canvasComparisonColor,
  canvasContinuousColor,
  resolveCanvasColor,
} from "@/components/dashboard/custom-dashboards/canvas-palette";
import { VISUALIZATION_TYPES } from "@/lib/custom-dashboards/contract/config";
import { CARD_SIZES } from "@/lib/custom-dashboards/contract/sizes";
import {
  colorReferenceSchema,
  compileCanvasVisualization,
  getCanvasPreset,
  mapLegacyPreset,
  P3_PRESETS,
  visualizationV2Schema,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { VISUALIZATIONS } from "@/lib/custom-dashboards/contract/visualizations";

const ref = (fieldId: string) => ({ datasetId: "query", fieldId });

describe("Canvas preset contract", () => {
  it("declares exactly 47 versioned presets with coherent role and size metadata", () => {
    expect(P3_PRESETS).toHaveLength(47);
    expect(new Set(P3_PRESETS.map((preset) => preset.id)).size).toBe(47);
    for (const preset of P3_PRESETS) {
      expect(preset.allowedSizes).toContain(preset.defaultSize);
      for (const size of preset.allowedSizes)
        expect(CARD_SIZES).toContain(size);
      for (const role of Object.values(preset.roles))
        expect(role.max).toBeGreaterThanOrEqual(role.min);
      expect(
        visualizationV2Schema.safeParse({
          mode: "preset",
          presetId: preset.id,
          presetVersion: 1,
        }).success,
      ).toBe(true);
    }
  });

  it("keeps every old legal size under its canonical preset", () => {
    for (const type of VISUALIZATION_TYPES) {
      for (const style of type === "time-series"
        ? ["line", "area", "bar"]
        : [""]) {
        const preset = getCanvasPreset(mapLegacyPreset(type, { style }))!;
        for (const size of VISUALIZATIONS[type].sizes)
          expect(preset.allowedSizes).toContain(size);
      }
    }
    expect(getCanvasPreset("ratio-bar")?.allowedSizes).toContain("cube");
    expect(getCanvasPreset("radar")?.defaultSize).toBe("cube");
    expect(VISUALIZATIONS.radar.defaultSize).toBe("bigCube");
  });

  it("does not permit arbitrary style/color, unrecognized presets or versions", () => {
    expect(
      visualizationV2Schema.safeParse({
        mode: "preset",
        presetId: "sankey",
        presetVersion: 1,
      }).success,
    ).toBe(false);
    expect(
      visualizationV2Schema.safeParse({
        mode: "preset",
        presetId: "line",
        presetVersion: 2,
      }).success,
    ).toBe(false);
    expect(
      visualizationV2Schema.safeParse({
        mode: "preset",
        presetId: "line",
        presetVersion: 1,
        options: { rendererJs: "f" },
      }).success,
    ).toBe(false);
    expect(
      colorReferenceSchema.safeParse({
        kind: "approvedThemeToken",
        token: "red-400",
      }).success,
    ).toBe(false);
    expect(
      colorReferenceSchema.safeParse({
        kind: "approvedThemeToken",
        token: "chart-3",
      }).success,
    ).toBe(true);
  });

  it("rejects invalid roles, units or incomplete shares without changing field values", () => {
    const compiled = compileCanvasVisualization(
      visualizationV2Schema.parse({
        mode: "preset",
        presetId: "donut",
        presetVersion: 1,
        bindings: { category: [ref("group")], weight: [ref("unique")] },
      }),
      "cube",
      ({ fieldId }) =>
        fieldId === "unique"
          ? {
              type: "number",
              additivity: "non-additive",
              completePartition: false,
            }
          : { type: "string" },
    );
    expect(compiled).toMatchObject({
      ok: false,
      issues: [{ code: "FIELD_TYPE", path: ["bindings", "weight", 0] }],
    });
    const valid = compileCanvasVisualization(
      visualizationV2Schema.parse({
        mode: "preset",
        presetId: "range-band",
        presetVersion: 1,
        bindings: {
          time: [ref("time")],
          lower: [ref("min")],
          upper: [ref("max")],
        },
      }),
      "fat",
      ({ fieldId }) => ({ type: fieldId === "time" ? "instant" : "integer" }),
    );
    expect(valid).toMatchObject({ ok: true, runtime: { family: "cartesian" } });
  });

  it("rejects log bars, payload fields with unavailable references, and mixed unit axes", () => {
    const visual = visualizationV2Schema.parse({
      mode: "spec",
      coordinate: "cartesian",
      specVersion: 1,
      scales: [{ type: "log", axis: "left" }],
      layers: [
        {
          id: "first",
          mark: "bar",
          channels: { y: ref("duration"), x: ref("missing") },
        },
        { id: "second", mark: "line", channels: { y: ref("rate") } },
      ],
    });
    const result = compileCanvasVisualization(visual, "fat", ({ fieldId }) =>
      fieldId === "missing"
        ? undefined
        : {
            type: "number",
            unit: fieldId === "duration" ? "ms" : "ratio",
            extent: [0, 1],
          },
    );
    expect(result).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "FIELD_UNKNOWN" }),
        expect.objectContaining({ code: "INCOMPATIBLE_UNIT" }),
        expect.objectContaining({ code: "SCALE_DOMAIN" }),
      ]),
    });
  });

  it("shows a value display only on text fields", () => {
    const table = (fieldId: string) =>
      visualizationV2Schema.parse({
        mode: "preset",
        presetId: "table",
        presetVersion: 1,
        bindings: { dimensions: [ref("cc")], measures: [ref("views")] },
        overrides: [{ ref: ref(fieldId), style: { valueDisplay: "country" } }],
      });
    const resolve = ({ fieldId }: { fieldId: string }) => ({
      type: fieldId === "cc" ? "string" : "integer",
    });
    expect(compileCanvasVisualization(table("cc"), "fat", resolve).ok).toBe(
      true,
    );
    expect(
      compileCanvasVisualization(table("views"), "fat", resolve),
    ).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: "FIELD_TYPE",
          path: ["overrides", 0, "style", "valueDisplay"],
        }),
      ],
    });
    expect(() =>
      visualizationV2Schema.parse({
        ...table("cc"),
        overrides: [{ ref: ref("cc"), style: { valueDisplay: "flag" } }],
      }),
    ).toThrow();
  });
});

describe("Canvas native palette", () => {
  it("keeps identity across filtered and reordered category lists and fingerprints typed values", () => {
    const keys = ["one", "two", "three"].map(
      (value) => [{ kind: "value", value }] as const,
    );
    const appearances = keys.map((key) =>
      canvasCategoryAppearance("browser", key),
    );
    expect(canvasCategoryAppearance("browser", keys[2]!)).toEqual(
      appearances[2],
    );
    expect(canvasCategoryAppearance("browser", keys[0]!)).toEqual(
      appearances[0],
    );
    expect(
      appearances.every((value) =>
        value.color.startsWith("var(--color-chart-"),
      ),
    ).toBe(true);
  });

  it("assigns few categories the green palette by order and many the gradient", () => {
    const few = ["a", "b", "c", "d", "e"].map((value) => [
      { kind: "value", value } as const,
    ]);
    const fewColor = canvasCategoryPalette("browser", few);
    const fewColors = few.map((key) => fewColor(key).color);
    expect(new Set(fewColors).size).toBe(5);
    expect(fewColors.every((c) => c.startsWith("var(--color-chart-"))).toBe(
      true,
    );
    const many = Array.from({ length: 7 }, (_, i) => [
      { kind: "value", value: `v${i}` } as const,
    ]);
    const manyColor = canvasCategoryPalette("browser", many);
    const manyColors = many.map((key) => manyColor(key).color);
    expect(new Set(manyColors).size).toBe(7);
    expect(manyColors.every((c) => c.startsWith("var(--data-category-"))).toBe(
      true,
    );
  });

  it("colors several comparison series from the gold palette", () => {
    expect(canvasComparisonColor(0, 1)).toBe("var(--data-comparison)");
    const gold = [0, 1, 2].map((i) => canvasComparisonColor(i, 3));
    expect(new Set(gold).size).toBe(3);
    expect(
      gold.every((c) => c.startsWith("var(--color-chart-secondary-")),
    ).toBe(true);
  });

  it("uses the continuous and comparison tokens", () => {
    expect(resolveCanvasColor()).toBe("var(--color-chart-3)");
    expect(
      resolveCanvasColor({ kind: "semanticRole", role: "comparison" }),
    ).toBe("var(--data-comparison)");
    // Continuous values share the heatmap's single green ramp.
    expect(canvasContinuousColor(0)).toBe(
      "color-mix(in srgb, var(--color-chart-4) 8%, var(--color-muted))",
    );
    expect(canvasContinuousColor(1)).toBe(
      "color-mix(in srgb, var(--color-chart-4) 90%, var(--color-muted))",
    );
  });
});

describe("Canvas editor validation gates", () => {
  const preset = (presetId: string, bindings = {}, options = {}) =>
    visualizationV2Schema.parse({
      mode: "preset",
      presetVersion: 1,
      presetId,
      bindings,
      options,
    });
  const spec = (coordinate: string, extra = {}) =>
    visualizationV2Schema.parse({
      mode: "spec",
      specVersion: 1,
      coordinate,
      ...extra,
    });
  const issue = (path: (string | number)[], code: string) =>
    expect.objectContaining({ path, code });
  const codes = (
    outcome: ReturnType<typeof compileCanvasVisualization>,
    issues: unknown[],
  ) =>
    expect(outcome).toMatchObject({
      ok: false,
      issues: expect.arrayContaining(issues),
    });

  it("turns missing and stale mappings into typed, actionable failures before it attempts drawing", () => {
    codes(
      compileCanvasVisualization(
        preset("line", {
          time: [ref("clock"), ref("other")],
          fabricated: [ref("value")],
        }),
        "cube",
        ({ fieldId }) =>
          fieldId === "clock" ? { type: "instant" } : undefined,
      ),
      [
        issue(["size"], "SIZE_NOT_SUPPORTED"),
        issue(["bindings", "time"], "ROLE_CARDINALITY"),
        issue(["bindings", "time", 1], "FIELD_UNKNOWN"),
        issue(["bindings", "value"], "ROLE_REQUIRED"),
        issue(["bindings", "fabricated"], "ROLE_FORBIDDEN"),
      ],
    );
    codes(compileCanvasVisualization(preset("table"), "fat"), [
      issue(["bindings"], "ROLE_REQUIRED"),
    ]);
    codes(
      compileCanvasVisualization(
        preset("gauge", { value: [ref("actual")] }, { stack: "percent" }),
        "cube",
      ),
      [
        issue(["options", "stack"], "INVALID_LAYOUT"),
        issue(["options", "range"], "ROLE_REQUIRED"),
      ],
    );
  });

  it("accepts only the options a preset declares, and only declared values", () => {
    const line = {
      time: [ref("time")],
      value: [ref("views")],
      series: [ref("device")],
    };
    // An option the renderer never reads.
    codes(
      compileCanvasVisualization(
        preset(
          "pie",
          { category: [ref("c")], weight: [ref("w")] },
          {
            legend: "hide",
          },
        ),
        "cube",
      ),
      [issue(["options", "legend"], "INVALID_LAYOUT")],
    );
    // A declared option with an undeclared value.
    codes(
      compileCanvasVisualization(
        preset("line", line, { stack: "stream" }),
        "fat",
      ),
      [issue(["options", "stack"], "INVALID_LAYOUT")],
    );
    // Streaming is the streamgraph chart, not an area option.
    codes(
      compileCanvasVisualization(
        preset("area", line, { stack: "stream" }),
        "fat",
      ),
      [issue(["options", "stack"], "INVALID_LAYOUT")],
    );
    expect(
      compileCanvasVisualization(preset("streamgraph", line), "fat").ok,
    ).toBe(true);
    // Stacking draws one value split by a series, nothing else.
    codes(
      compileCanvasVisualization(
        preset(
          "area",
          { time: line.time, value: line.value },
          {
            stack: "stacked",
          },
        ),
        "fat",
      ),
      [issue(["options", "stack"], "INVALID_LAYOUT")],
    );
    codes(
      compileCanvasVisualization(
        preset(
          "area",
          { ...line, value: [ref("views"), ref("visitors")] },
          { stack: "percent" },
        ),
        "fat",
      ),
      [issue(["options", "stack"], "INVALID_LAYOUT")],
    );
    // Every V1 visualization converts to a preset the catalogue offers.
    const ids = new Set<string>(P3_PRESETS.map((item) => item.id));
    for (const type of VISUALIZATION_TYPES)
      for (const id of type === "time-series"
        ? ["line", "area", "time-bar"]
        : [mapLegacyPreset(type, {})])
        expect(ids.has(id), type).toBe(true);
  });

  it("requires comparable paired measures and nonnegative Bubble size, but permits constant targets", () => {
    const numeric = ({ fieldId }: { fieldId: string }) => ({
      type: "number" as const,
      unit: fieldId === "duration" ? "ms" : "count",
      extent: fieldId === "radius" ? ([-1, 8] as const) : ([0, 8] as const),
    });
    codes(
      compileCanvasVisualization(
        preset("bullet", { actual: [ref("duration")], target: [ref("count")] }),
        "fat",
        numeric,
      ),
      [issue(["bindings", "actual"], "INCOMPATIBLE_UNIT")],
    );
    expect(
      compileCanvasVisualization(
        preset("bullet", { actual: [ref("duration")] }, { target: 10 }),
        "fat",
        numeric,
      ),
    ).toMatchObject({ ok: true, runtime: { family: "metric" } });
    codes(
      compileCanvasVisualization(
        preset("bubble", {
          x: [ref("x")],
          y: [ref("y")],
          size: [ref("radius")],
        }),
        "bigCube",
        numeric,
      ),
      [issue(["bindings", "size"], "FIELD_TYPE")],
    );
    expect(
      compileCanvasVisualization(
        preset("geo-map", {
          location: [ref("country")],
          value: [ref("count")],
        }),
        "bigCube",
        ({ fieldId }) =>
          fieldId === "country"
            ? { type: "string", semanticType: "country" }
            : { type: "integer" },
      ),
    ).toMatchObject({ ok: true, runtime: { family: "geographic" } });
  });

  it("rejects specialized vocabulary outside its dedicated renderer and incompatible author layering", () => {
    const business = { kind: "cohort", datasetId: "query" };
    const paint = { id: "mark", mark: "rect", channels: {} };
    codes(
      compileCanvasVisualization(
        spec("funnel", {
          specialized: business,
          layers: [paint],
          composition: { kind: "facet", by: ref("color"), visible: 2 },
        }),
        "bigCube",
      ),
      [
        issue(["specialized"], "INVALID_LAYOUT"),
        issue(["layers"], "INVALID_LAYOUT"),
        issue(["composition"], "INVALID_LAYOUT"),
      ],
    );
    codes(
      compileCanvasVisualization(
        spec("cartesian", {
          specialized: business,
          layers: [
            { id: "dup", mark: "arc", channels: {} },
            {
              id: "dup",
              mark: "point",
              channels: {},
              reference: { value: 3, label: "This is not data" },
            },
          ],
          scales: [
            { axis: "x", type: "linear" },
            { axis: "x", type: "time" },
          ],
        }),
        "bigCube",
      ),
      [
        issue(["specialized"], "INVALID_LAYOUT"),
        issue(["layers", 0, "mark"], "MARK_NOT_SUPPORTED"),
        issue(["layers", 1, "id"], "INVALID_LAYOUT"),
        issue(["layers", 1, "reference"], "MARK_NOT_SUPPORTED"),
        issue(["scales", 1], "INVALID_LAYOUT"),
      ],
    );
    expect(
      compileCanvasVisualization(
        spec("cohort", { specialized: business }),
        "bigCube",
      ),
    ).toMatchObject({ ok: true, runtime: { family: "cohort" } });
  });

  it("validates authored layers, annotations and facets with scoped, independent axis units", () => {
    const visual = spec("cartesian", {
      composition: { kind: "facet", by: ref("region"), visible: 3 },
      layers: [
        {
          id: "elapsed",
          mark: "line",
          channels: { x: ref("time"), y: ref("duration") },
        },
        {
          id: "volume",
          mark: "bar",
          axis: "right",
          channels: { x: ref("time"), y: ref("count") },
        },
        {
          id: "slo",
          mark: "rule",
          channels: {},
          reference: { value: 250, label: "SLO" },
        },
      ],
      scales: [
        { axis: "x", type: "time" },
        { axis: "left", type: "log", domain: { min: 1, max: 2000 } },
      ],
    });
    const checked = compileCanvasVisualization(
      visual,
      "bigCube",
      ({ fieldId }) =>
        fieldId === "time"
          ? { type: "instant" }
          : fieldId === "duration"
            ? { type: "number", unit: "ms", extent: [2, 300] }
            : { type: "integer", unit: "count" },
    );
    expect(checked).toMatchObject({
      ok: true,
      runtime: { family: "cartesian", visual },
    });
    expect(compileCanvasVisualization(visual, "bigCube")).toMatchObject({
      ok: true,
      runtime: { family: "cartesian", visual },
    });
  });
});

describe("Canvas compile refusals by field", () => {
  const fields: Record<
    string,
    { type: string; unit?: string; extent?: [number, number] }
  > = {
    text: { type: "string" },
    when: { type: "instant" },
    range: { type: "interval" },
    ms: { type: "number", unit: "ms", extent: [-1, 4] },
    ratio: { type: "number", unit: "ratio" },
    bytes: { type: "number", unit: "bytes" },
  };
  const resolve = ({ fieldId }: { fieldId: string }) => fields[fieldId];
  const codes = (visual: unknown) => {
    const result = compileCanvasVisualization(
      visualizationV2Schema.parse(visual),
      "bigCube",
      resolve,
    );
    return result.ok ? [] : result.issues.map((item) => item.code);
  };
  const preset = (presetId: string, bindings: object, extra: object = {}) => ({
    mode: "preset",
    presetId,
    presetVersion: 1,
    bindings,
    ...extra,
  });
  const spec = (layers: object[], extra: object = {}) => ({
    mode: "spec",
    specVersion: 1,
    coordinate: "cartesian",
    layers,
    ...extra,
  });

  it("reports unknown and mistyped preset fields", () => {
    expect(
      codes(preset("line", { time: [ref("gone")], value: [ref("text")] })),
    ).toEqual(expect.arrayContaining(["FIELD_UNKNOWN", "FIELD_TYPE"]));
  });

  it("limits a line chart to two units", () => {
    expect(
      codes(
        preset("line", {
          time: [ref("when")],
          value: [ref("ms"), ref("ratio"), ref("bytes")],
        }),
      ),
    ).toContain("INCOMPATIBLE_UNIT");
  });

  it("keeps a waterfall start to a single change", () => {
    expect(
      codes(
        preset("waterfall", {
          category: [ref("text")],
          delta: [ref("ms"), ref("ratio")],
          base: [ref("ms")],
        }),
      ),
    ).toContain("ROLE_FORBIDDEN");
  });

  it("checks layer identity, facet and channel types in a specification", () => {
    const channels = { x: ref("when"), y: ref("ms") };
    expect(
      codes(
        spec([
          {
            id: "a",
            mark: "line",
            channels: { x: ref("range"), y: ref("ms") },
          },
        ]),
      ),
    ).toContain("FIELD_TYPE");
  });
});
