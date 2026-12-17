import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  CanvasBasicPlot,
  CanvasDataTable,
} from "@/components/dashboard/custom-dashboards/canvas-plot-basic";
import { buildCanvasViewModel } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import {
  type DatasetColumn,
  type DatasetTable,
  datasetValue as value,
} from "@/lib/analytics/dataset";
import { presetVisualizationSchema } from "@/lib/custom-dashboards/contract/visualization-v2";
import type { AppMessages } from "@/lib/i18n/messages";

const messages = {
  common: { noData: "Empty" },
  customDashboards: { card: { unsupported: "Unsupported" } },
} as AppMessages;
const measure: DatasetColumn = {
  id: "v",
  label: "Count",
  role: "measure",
  type: "integer",
  unit: "count",
  nullable: false,
  aggregation: "count",
  additivity: "additive",
  semanticType: "count",
};
const dimension = (id: string): DatasetColumn => ({
  id,
  label: id,
  role: "dimension",
  type: "string",
  unit: null,
  nullable: false,
  aggregation: null,
  additivity: "unknown",
  semanticType: "category",
});

describe("Canvas Focus details and pivot totals", () => {
  it("lets the viewer open exact source and comparison values without joining rows", () => {
    const meta = {
      factSource: "fixed",
      precision: "exact",
      completeness: "complete",
      provenance: "fixed",
      totalBasis: "scalar",
    } as const;
    const scalar = (id: string, count: number): DatasetTable => ({
      kind: "table",
      id,
      columns: [measure],
      rows: [{ key: [], values: { v: value(count) } }],
      totals: { v: value(count) },
      metadata: meta,
    });
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "metric-list",
      presetVersion: 1,
      bindings: {
        values: [
          { datasetId: "one", fieldId: "v" },
          { datasetId: "two", fieldId: "v" },
        ],
      },
    });
    const model = buildCanvasViewModel(
      visual,
      [scalar("one", 12), scalar("two", 17)],
      [scalar("one", 29)],
      "fat",
    );
    expect(model.issues).toEqual([]);
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    try {
      act(() =>
        root.render(
          <CanvasDataTable
            model={model}
            locale="en"
            messages={messages}
            focus
          />,
        ),
      );
      expect(el.querySelector("td")?.textContent).toBe("12");
      const next = Array.from(el.querySelectorAll("button")).find(
        (button) => button.textContent === "Current 2",
      );
      expect(next).toBeDefined();
      act(() => next?.click());
      expect(el.querySelector("td")?.textContent).toBe("17");
      const previous = Array.from(el.querySelectorAll("button")).find(
        (button) => button.textContent === "Comparison 3",
      );
      expect(previous).toBeDefined();
      act(() => previous?.click());
      expect(el.querySelector("td")?.textContent).toBe("29");
    } finally {
      act(() => root.unmount());
      el.remove();
    }
  });

  it("renders real metric history at its timestamps without connecting null gaps", () => {
    const time: DatasetColumn = {
      ...dimension("time"),
      type: "instant",
      unit: "epoch-ms",
    };
    const meta = {
      factSource: "event",
      precision: "exact",
      completeness: "complete",
      provenance: "raw",
    } as const;
    const metric: DatasetTable = {
      id: "stat",
      kind: "table",
      columns: [measure],
      rows: [{ key: [], values: { v: value(22) } }],
      totals: { v: value(22) },
      metadata: meta,
    };
    const history: DatasetTable = {
      id: "history",
      kind: "table",
      columns: [time, measure],
      rows: [
        { key: [value(1000)], values: { time: value(1000), v: value(9) } },
        { key: [value(2000)], values: { time: value(2000), v: value(null) } },
        { key: [value(6000)], values: { time: value(6000), v: value(11) } },
        { key: [value(7000)], values: { time: value(7000), v: value(12) } },
      ],
      metadata: meta,
    };
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "metric",
      presetVersion: 1,
      bindings: {
        value: [{ datasetId: "stat", fieldId: "v" }],
        trend: [{ datasetId: "history", fieldId: "v" }],
      },
      options: { trend: "sparkline" },
    });
    const model = buildCanvasViewModel(visual, [metric, history], [], "cube");
    expect(model.issues).toEqual([]);
    const markup = renderToStaticMarkup(
      <CanvasBasicPlot
        model={model}
        size="cube"
        locale="en"
        messages={messages}
      />,
    );
    expect(markup.match(/data-canvas-mark="history-segment"/g)).toHaveLength(2);
    expect(markup.match(/<polyline/g)).toHaveLength(1);
    expect(markup).toMatch(/<circle cx="0"/);
  });

  it("keeps grand totals authoritative and only computes provably complete additive subtotals", () => {
    const ref = (fieldId: string) => ({ datasetId: "pivot", fieldId });
    const make = (completeness: "complete" | "partial"): DatasetTable => ({
      kind: "table",
      id: "pivot",
      columns: [dimension("r"), dimension("c"), measure],
      rows: [
        {
          key: [value("A"), value("X")],
          values: {
            r: value("A"),
            c: value("X"),
            v: value("9007199254740992"),
          },
        },
        {
          key: [value("A"), value("Y")],
          values: { r: value("A"), c: value("Y"), v: value(1) },
        },
        {
          key: [value("B"), value("Y")],
          values: { r: value("B"), c: value("Y"), v: value(2) },
        },
      ],
      totals: { v: value("9007199254740995") },
      metadata: {
        factSource: "event",
        precision: "exact",
        provenance: "raw",
        completeness,
        totalBasis: "computed",
        additivePartitionFields: ["v"],
      },
    });
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "pivot-table",
      presetVersion: 1,
      bindings: { rows: [ref("r")], columns: [ref("c")], values: [ref("v")] },
    });
    const draw = (completeness: "complete" | "partial") =>
      renderToStaticMarkup(
        <CanvasBasicPlot
          model={buildCanvasViewModel(
            visual,
            [make(completeness)],
            [],
            "bigCube",
          )}
          locale="en"
          messages={messages}
          size="bigCube"
        />,
      );
    const complete = draw("complete");
    expect(complete).toContain("9,007,199,254,740,993");
    expect(complete).toContain("9,007,199,254,740,995");
    const partial = draw("partial");
    expect(partial).toContain("9,007,199,254,740,992");
    expect(partial).not.toContain("9,007,199,254,740,993");
    expect(partial).not.toContain("9,007,199,254,740,995");
  });
});
