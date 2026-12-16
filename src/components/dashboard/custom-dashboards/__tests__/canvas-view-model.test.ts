import { describe, expect, it } from "vitest";

import {
  boundCanvasField,
  buildCanvasViewModel,
  canvasNumber,
  canvasScalar,
  formatCanvasCell,
  formatCanvasFieldCell,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "@/components/dashboard/custom-dashboards/canvas-view-model";
import {
  createDatasetKey,
  type DatasetColumn,
  type DatasetTable,
  datasetValue as cell,
} from "@/lib/analytics/dataset";
import {
  presetVisualizationSchema,
  specVisualizationSchema,
  type VisualizationV2,
} from "@/lib/custom-dashboards/contract/visualization-v2";

const category: DatasetColumn = {
  id: "category",
  label: "Category",
  role: "dimension",
  type: "string",
  unit: null,
  nullable: false,
  aggregation: null,
  additivity: "unknown",
  semanticType: "category",
  dimensionIdentity: "event.property:model",
};
const weight: DatasetColumn = {
  id: "weight",
  label: "Count",
  role: "measure",
  type: "integer",
  unit: "count",
  nullable: true,
  aggregation: "count",
  additivity: "additive",
  semanticType: "count",
};
const dataset: DatasetTable = {
  id: "items",
  kind: "table",
  columns: [category, weight],
  rows: [
    { key: [cell("a")], values: { category: cell("a"), weight: cell(0) } },
    { key: [cell("b")], values: { category: cell("b"), weight: cell(12) } },
  ],
  totals: { weight: cell(12) },
  metadata: {
    factSource: "event",
    precision: "exact",
    completeness: "complete",
    provenance: "raw",
    totalBasis: "independent-query",
  },
};
const config: VisualizationV2 = presetVisualizationSchema.parse({
  mode: "preset",
  presetId: "donut",
  presetVersion: 1,
  bindings: {
    category: [{ datasetId: "items", fieldId: "category" }],
    weight: [{ datasetId: "items", fieldId: "weight" }],
  },
});
const ref = { datasetId: dataset.id, fieldId: weight.id };

describe("Canvas display projection", () => {
  it("never aliases missing, null, number or exact strings", () => {
    const value = cell("9007199254740993");
    expect(
      new Set(
        [cell(undefined), cell(null), cell(0), cell("0")].map((c) =>
          createDatasetKey([c]),
        ),
      ).size,
    ).toBe(4);
    expect(canvasNumber(value, weight)).toEqual({
      value: 9007199254740992,
      approximated: true,
    });
    expect(formatCanvasCell(value, "en", weight)).toBe("9007199254740993");
    expect(
      canvasNumber(cell("1e-9999"), { ...weight, type: "decimal" }),
    ).toBeNull();
    expect(canvasNumber(cell(null), weight)).toBeNull();
  });

  it("uses independent totals and rejects partial, duplicate, mismatched and non-additive partitions", () => {
    const field = boundCanvasField([dataset], ref)!;
    expect(canvasScalar(field)).toEqual(cell(12));
    expect(hasCanvasCompletePartition(field)).toBe(true);
    for (const rejected of [
      {
        ...dataset,
        metadata: { ...dataset.metadata, completeness: "partial" as const },
      },
      {
        ...dataset,
        metadata: { ...dataset.metadata, totalBasis: "computed" as const },
      },
      { ...dataset, metadata: { ...dataset.metadata, truncated: true } },
      {
        ...dataset,
        metadata: { ...dataset.metadata, precision: "unknown" as const },
      },
      { ...dataset, totals: { weight: cell(11) } },
      { ...dataset, rows: [...dataset.rows, dataset.rows[0]!] },
      {
        ...dataset,
        columns: [category, { ...weight, additivity: "non-additive" as const }],
      },
    ])
      expect(
        hasCanvasCompletePartition(boundCanvasField([rejected], ref)!),
      ).toBe(false);
  });

  it("accepts verified computed partitions with an exact integer-string sum", () => {
    const computed: DatasetTable = {
      ...dataset,
      metadata: {
        ...dataset.metadata,
        totalBasis: "computed",
        additivePartitionFields: ["weight"],
      },
      totals: { weight: cell("9007199254740993") },
      rows: [
        dataset.rows[0]!,
        {
          ...dataset.rows[1]!,
          values: { category: cell("b"), weight: cell("9007199254740992") },
        },
        { key: [cell("c")], values: { category: cell("c"), weight: cell(1) } },
      ],
    };
    expect(hasCanvasCompletePartition(boundCanvasField([computed], ref)!)).toBe(
      true,
    );
    const different = {
      ...computed,
      totals: { weight: cell("9007199254740992") },
    };
    expect(
      hasCanvasCompletePartition(boundCanvasField([different], ref)!),
    ).toBe(false);
    const clipped = {
      ...computed,
      metadata: { ...computed.metadata, cursor: "next" },
    };
    expect(hasCanvasCompletePartition(boundCanvasField([clipped], ref)!)).toBe(
      false,
    );
  });

  it("surfaces honest precision and supported sizes before rendering", () => {
    expect(buildCanvasViewModel(config, [dataset], [], "cube").issues).toEqual(
      [],
    );
    const partial = {
      ...dataset,
      metadata: { ...dataset.metadata, completeness: "partial" as const },
    };
    const preview = buildCanvasViewModel(config, [partial], [], "cube");
    expect(preview.partial).toBe(true);
    expect(preview.issues.map(({ code }) => code)).toContain("FIELD_TYPE");
    const approx = {
      ...dataset,
      metadata: { ...dataset.metadata, precision: "approximate" as const },
    };
    expect(buildCanvasViewModel(config, [approx], [], "cube").approximate).toBe(
      true,
    );
    const definition = buildCanvasViewModel(config, [dataset], [], "cube");
    expect(definition.roles.weight?.[0]?.dataset).toBe(dataset);
    expect(
      sameCanvasDataset([
        definition.roles.weight?.[0],
        definition.roles.category?.[0],
      ]),
    ).toBe(dataset);
  });

  it("projects an applicable typed freeform mark without trusting its preset hint", () => {
    const axis = { datasetId: "items", fieldId: "category" } as const;
    const spec = specVisualizationSchema.parse({
      mode: "spec",
      specVersion: 1,
      coordinate: "matrix",
      presetHint: "waffle",
      layers: [
        {
          id: "realRect",
          mark: "rect",
          channels: { x: axis, y: axis, color: ref },
        },
      ],
    });
    const model = buildCanvasViewModel(spec, [dataset], [], "bigCube");
    expect(model.issues).toEqual([]);
    expect(model.presetId).toBe("heatmap");
    expect(model.roles.value?.[0]?.column.id).toBe("weight");
    const miss = specVisualizationSchema.parse({
      ...spec,
      layers: [{ id: "bogus", mark: "point", channels: { x: axis, y: axis } }],
    });
    expect(
      buildCanvasViewModel(miss, [dataset], [], "bigCube").issues.map(
        ({ code }) => code,
      ),
    ).toContain("MARK_NOT_SUPPORTED");
  });

  it("changes display preference without changing saved values or precision", () => {
    const percent = presetVisualizationSchema.parse({
      ...config,
      overrides: [{ ref, style: { format: "percent" } }],
    });
    const field = boundCanvasField([dataset], ref)!;
    expect(formatCanvasFieldCell(cell(0.125), "en", field, percent)).toBe(
      "12.5%",
    );
    expect(
      formatCanvasFieldCell(cell("9007199254740993"), "en", field, percent),
    ).toBe("9007199254740993");
    expect(field.column.unit).toBe("count");
  });
});
