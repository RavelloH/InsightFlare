import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CanvasCartesianPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-cartesian";
import { CanvasRender } from "@/components/dashboard/custom-dashboards/canvas-render";
import { buildCanvasViewModel } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import {
  type DatasetColumn,
  type DatasetTable,
  datasetValue as cell,
} from "@/lib/analytics/dataset";
import { presetVisualizationSchema } from "@/lib/custom-dashboards/contract/visualization-v2";
import type { AppMessages } from "@/lib/i18n/messages";

const messages = {
  common: { noData: "Empty" },
  customDashboards: { card: { unsupported: "Unsupported" } },
} as AppMessages;

const col = (
  id: string,
  type: DatasetColumn["type"],
  role: DatasetColumn["role"] = "dimension",
): DatasetColumn => ({
  id,
  label: id,
  type,
  role,
  unit: role === "measure" ? "count" : null,
  nullable: true,
  aggregation: role === "measure" ? "count" : null,
  additivity: role === "measure" ? "additive" : "unknown",
  semanticType: null,
});

function source(
  id: string,
  columns: readonly DatasetColumn[],
  values: readonly Record<string, Parameters<typeof cell>[0]>[],
): DatasetTable {
  return {
    id,
    kind: "table",
    columns,
    rows: values.map((record, index) => ({
      key: [cell(index)],
      values: Object.fromEntries(
        Object.entries(record).map(([key, value]) => [key, cell(value)]),
      ),
    })),
    metadata: {
      factSource: "event",
      precision: "exact",
      completeness: "complete",
      provenance: "raw",
    },
  };
}

function renderPlot(
  presetId: string,
  dataset: DatasetTable,
  fields: Readonly<Record<string, string[]>>,
  options: object = {},
) {
  const visual = presetVisualizationSchema.parse({
    mode: "preset",
    presetId,
    presetVersion: 1,
    bindings: Object.fromEntries(
      Object.entries(fields).map(([key, keys]) => [
        key,
        keys.map((fieldId) => ({ datasetId: dataset.id, fieldId })),
      ]),
    ),
    options,
  });
  const model = buildCanvasViewModel(visual, [dataset], [], "bigCube");
  expect(model.issues).toEqual([]);
  return renderToStaticMarkup(
    <CanvasCartesianPlot
      model={model}
      size="bigCube"
      locale="en"
      messages={messages}
    />,
  );
}

describe("Canvas plot rendered coordinates", () => {
  it("reserves a definite-height chart slot before lazy responsive render", () => {
    const data = source(
      "trend",
      [col("at", "instant"), col("count", "integer", "measure")],
      [
        { at: 1000, count: 12 },
        { at: 2000, count: 17 },
      ],
    );
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "line",
      presetVersion: 1,
      bindings: {
        time: [{ datasetId: "trend", fieldId: "at" }],
        value: [{ datasetId: "trend", fieldId: "count" }],
      },
    });
    const html = renderToStaticMarkup(
      <CanvasRender
        visual={visual}
        datasets={[data]}
        title="Trend"
        size="fat"
        locale="en"
        messages={messages}
      />,
    );
    expect(html).toMatch(
      /class="[^"]*\bh-full\b[^"]*"[^>]*data-canvas-preset="line"/,
    );
  });

  it("uses actual uneven interval boundaries and correct visible histogram area", () => {
    const data = source(
      "hist",
      [col("interval", "interval"), col("frequency", "integer", "measure")],
      [
        {
          interval: { lower: 0, upper: 1, upperInclusive: false },
          frequency: 4,
        },
        {
          interval: { lower: 1, upper: 3, upperInclusive: true },
          frequency: 2,
        },
      ],
    );
    const result = renderPlot("histogram", data, {
      bin: ["interval"],
      frequency: ["frequency"],
    });
    const geometry = Array.from(
      result.matchAll(/<rect[^>]+width="([0-9.]+)" height="([0-9.]+)"[^>]*>/g),
      ([, width, height]) => [Number(width), Number(height)],
    );
    expect(geometry).toHaveLength(2);
    expect(geometry[1]![0]).toBeCloseTo(geometry[0]![0]! * 2);
    expect(geometry[0]![0]! * geometry[0]![1]!).toBeCloseTo(
      geometry[1]![0]! * geometry[1]![1]! * 2,
    );
  });

  it("draws no zero-area scatter bubble and represents positive sizes by area", () => {
    const data = source(
      "xy",
      [
        col("x", "number"),
        col("y", "number", "measure"),
        col("size", "number", "measure"),
      ],
      [
        { x: 1, y: 1, size: 0 },
        { x: 2, y: 2, size: 1 },
        { x: 3, y: 3, size: 4 },
      ],
    );
    const result = renderPlot("bubble", data, {
      x: ["x"],
      y: ["y"],
      size: ["size"],
    });
    expect(result.match(/data-canvas-mark="point"/g)).toHaveLength(2);
    expect(result).toContain('r="5"');
    expect(result).toContain('r="10"');
  });

  it("preserves all typed horizontal chart groups instead of picking the first measure", () => {
    const data = source(
      "groups",
      [
        col("cat", "string"),
        col("series", "string"),
        col("value", "integer", "measure"),
      ],
      [
        { cat: "first", series: "web", value: 5 },
        { cat: "first", series: "mobile", value: 1 },
        { cat: "second", series: "web", value: 4 },
      ],
    );
    const result = renderPlot(
      "category-bar",
      data,
      { category: ["cat"], value: ["value"], series: ["series"] },
      { orientation: "horizontal" },
    );
    expect(result.match(/data-canvas-mark="rect"/g)).toHaveLength(3);
    expect(result).toContain("mobile");
  });
});
