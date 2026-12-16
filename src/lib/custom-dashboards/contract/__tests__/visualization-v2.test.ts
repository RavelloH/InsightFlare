import { describe, expect, it } from "vitest";

import {
  canvasCategoryAppearance,
  canvasContinuousColor,
  canvasLegacySeriesColor,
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
  it("declares exactly 48 versioned presets with coherent role and size metadata", () => {
    expect(P3_PRESETS).toHaveLength(48);
    expect(new Set(P3_PRESETS.map((preset) => preset.id)).size).toBe(48);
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
      new Set([
        canvasCategoryAppearance("browser", [{ kind: "value", value: "1" }])
          .slot,
        canvasCategoryAppearance("browser", [{ kind: "value", value: 1 }]).slot,
        canvasCategoryAppearance("browser", [{ kind: "null" }]).slot,
        canvasCategoryAppearance("browser", [{ kind: "missing" }]).slot,
      ]).size,
    ).toBeGreaterThan(1);
    expect(
      appearances.every((value) =>
        value.color.startsWith("var(--data-category-"),
      ),
    ).toBe(true);
  });

  it("uses original continuous, comparison, and legacy tokens", () => {
    expect(resolveCanvasColor()).toBe("var(--color-chart-3)");
    expect(
      resolveCanvasColor({ kind: "semanticRole", role: "comparison" }),
    ).toBe("var(--data-comparison)");
    expect(canvasContinuousColor(0)).toBe("var(--color-chart-1)");
    expect(canvasContinuousColor(1)).toBe("var(--color-chart-5)");
    expect(canvasLegacySeriesColor(0, 2, true, false)).toBe(
      "var(--color-chart-1)",
    );
    expect(canvasLegacySeriesColor(0, 2, false, false)).toBe(
      "var(--color-chart-4)",
    );
    expect(canvasLegacySeriesColor(0, 2, false, true)).toBe(
      "var(--muted-foreground)",
    );
  });
});
