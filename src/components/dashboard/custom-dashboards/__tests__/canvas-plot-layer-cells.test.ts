import { describe, expect, it } from "vitest";

import { uniqueCategoryCells } from "@/components/dashboard/custom-dashboards/canvas-plot-layer";
import { boundCanvasField } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import {
  type DatasetTable,
  datasetValue as value,
} from "@/lib/analytics/dataset";

const table: DatasetTable = {
  kind: "table",
  id: "data",
  columns: [
    {
      id: "model",
      label: "Model",
      role: "dimension",
      type: "string",
      unit: null,
      nullable: false,
      aggregation: null,
      additivity: "unknown",
      semanticType: "category",
    },
  ],
  // Long rows from a stacked chart repeat each category once per series.
  rows: ["astra", "astra", "luna", "luna", "sol", "sol"].map((model) => ({
    key: [value(model)],
    values: { model: value(model) },
  })),
  totals: {},
  metadata: {
    factSource: "event",
    precision: "exact",
    provenance: "raw",
    completeness: "complete",
    totalBasis: "computed",
  },
};

describe("uniqueCategoryCells", () => {
  it("offers each category once, in first-seen order", () => {
    const field = boundCanvasField([table], {
      datasetId: "data",
      fieldId: "model",
    })!;
    expect(
      uniqueCategoryCells(field).map((cell) =>
        cell.kind === "value" ? cell.value : null,
      ),
    ).toEqual(["astra", "luna", "sol"]);
    expect(uniqueCategoryCells(field, 2)).toHaveLength(2);
  });
});
