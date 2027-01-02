import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  CanvasChangeBadge,
  canvasMetricDisplay,
  canvasMetricPolarity,
  canvasMetricText,
  CanvasReferenceBars,
  formatCanvasSignedChange,
} from "@/components/dashboard/custom-dashboards/canvas-metric-presentation";
import { CanvasBasicPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-basic";
import { formatDefinitionValue } from "@/components/dashboard/custom-dashboards/format";
import {
  type DatasetColumn,
  type DatasetValue,
  datasetValue,
  type TypedDataset,
} from "@/lib/analytics/dataset";
import { dataDefinition } from "@/lib/custom-dashboards/contract/definitions";
import {
  presetVisualizationSchema,
  type VisualizationV2,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { adaptFixedDataset } from "@/lib/custom-dashboards/query/canvas-fixed-dataset";
import {
  buildCanvasViewModel,
  type CanvasBoundField,
  formatCanvasFieldCell,
} from "@/lib/custom-dashboards/query/canvas-view-model";
import { durationFormat } from "@/lib/dashboard/format";
import { getMessages } from "@/lib/i18n/messages";

const messages = getMessages("en");

function column(unit: string | null, aggregation: string | null = null) {
  return {
    id: "v",
    label: "Value",
    role: "measure",
    type: "number",
    unit,
    nullable: true,
    aggregation,
    additivity: "unknown",
    semanticType: unit,
  } as DatasetColumn;
}

function field(col: DatasetColumn): CanvasBoundField {
  return {
    ref: { datasetId: "d", fieldId: "v" },
    column: col,
    dataset: {
      kind: "table",
      id: "d",
      columns: [col],
      rows: [],
      metadata: {
        factSource: "event",
        precision: "exact",
        completeness: "complete",
        provenance: "raw",
      },
    } as TypedDataset,
  };
}

function visual(style?: Record<string, unknown>): VisualizationV2 {
  return {
    overrides: style ? [{ ref: { datasetId: "d", fieldId: "v" }, style }] : [],
  } as unknown as VisualizationV2;
}

const cell = (value: Parameters<typeof datasetValue>[0]): DatasetValue =>
  datasetValue(value);

describe("metric presentation helpers", () => {
  it("humanises definitions and canvas units, deferring to explicit settings", () => {
    const avg = field(column("ms", "traffic.avg-duration"));
    expect(canvasMetricText(cell(92990), "en", avg, visual())).toBe(
      durationFormat("en", 92990),
    );
    const vps = field(column("decimal", "traffic.views-per-session"));
    const definition = dataDefinition("traffic.views-per-session");
    expect(definition).toBeDefined();
    expect(canvasMetricText(cell(1.668), "en", vps, visual())).toBe(
      formatDefinitionValue("en", definition!, 1.668),
    );
    // Without a definition: long durations and plain decimals only.
    const ms = field(column("ms"));
    expect(canvasMetricText(cell(1500), "en", ms, visual())).toBe(
      durationFormat("en", 1500),
    );
    expect(canvasMetricText(cell(500), "en", ms, visual())).toBeNull();
    expect(
      canvasMetricText(cell(1.23456), "en", field(column("decimal")), visual()),
    ).toBe("1.23");
    expect(
      canvasMetricText(cell(12), "en", field(column("count")), visual()),
    ).toBeNull();
    // Not a number, a display unit or an explicit format: canvas.
    expect(canvasMetricText(cell(null), "en", ms, visual())).toBeNull();
    expect(
      canvasMetricText(cell(1500), "en", ms, visual({ displayUnit: "s" })),
    ).toBeNull();
    expect(
      canvasMetricText(cell(1500), "en", ms, visual({ format: "full" })),
    ).toBeNull();
    expect(
      canvasMetricText(cell(1500), "en", ms, visual({ decimals: 2 })),
    ).toBeNull();
    expect(
      canvasMetricText(cell(1500), "en", ms, visual({ format: "auto" })),
    ).toBe(durationFormat("en", 1500));
  });

  it("leaves explicitly formatted calculated metrics to the canvas formatter", () => {
    const calc = field(column("decimal", "calculated"));
    for (const style of [
      { format: "percent" },
      { format: "percent", decimals: 0 },
      { format: "duration" },
      { format: "decimal", decimals: 2 },
      { format: "integer" },
      { format: "compact" },
    ])
      expect(
        canvasMetricText(cell(0.125), "en", calc, visual(style)),
      ).toBeNull();
  });

  it("writes long durations in hours, and decimals where they were asked for", () => {
    const calc = field(column(null, "calculated"));
    const style = { format: "duration" };
    const text = (value: number, more = {}) =>
      canvasMetricDisplay(
        cell(value),
        "en",
        calc,
        visual({ ...style, ...more }),
      );
    expect(text(1_124_884_000)).toBe("312h 28m");
    expect(text(-7_200_000)).toBe("-2h");
    expect(text(300_000)).toBe("5m");
    expect(text(1_500)).toBe("1.5 sec");
    expect(text(7_200_000, { decimals: 0 })).toBe("7,200 sec");
    // An axis or a bar has no other text than this one.
    expect(
      formatCanvasFieldCell(cell(7_200_000), "en", calc, visual(style)),
    ).toBe("2h");
  });

  it("falls back to the canvas formatter for display text", () => {
    const count = field({ ...column("count"), type: "integer" });
    expect(canvasMetricDisplay(cell(1234), "en", count, visual())).toBe(
      "1,234",
    );
  });

  it("maps overrides and definition polarity", () => {
    const bounce = field(column("ratio", "traffic.bounce-rate"));
    expect(canvasMetricPolarity(bounce, visual())).toBe("lower-better");
    expect(
      canvasMetricPolarity(bounce, visual({ polarity: "positive-up" })),
    ).toBe("higher-better");
    expect(
      canvasMetricPolarity(bounce, visual({ polarity: "negative-up" })),
    ).toBe("lower-better");
    expect(canvasMetricPolarity(bounce, visual({ polarity: "neutral" }))).toBe(
      "neutral",
    );
    expect(
      canvasMetricPolarity(field(column("count", "unknown")), visual()),
    ).toBe("neutral");
  });

  it("draws the change badge and reference bars", () => {
    expect(formatCanvasSignedChange(0.0321)).toBe("+3.2%");
    expect(formatCanvasSignedChange(-0.014)).toBe("-1.4%");
    expect(formatCanvasSignedChange(0)).toBe("0.0%");
    const up = renderToStaticMarkup(
      <CanvasChangeBadge change={0.1} polarity="higher-better" label="vs" />,
    );
    expect(up).toContain('data-canvas-change="positive"');
    expect(up).toContain("text-metric-positive");
    expect(up).toContain("size-3.5");
    expect(up).toContain("<svg");
    const down = renderToStaticMarkup(
      <CanvasChangeBadge change={0.1} polarity="lower-better" small />,
    );
    expect(down).toContain('data-canvas-change="negative"');
    expect(down).toContain("text-[11px]");
    const flat = renderToStaticMarkup(
      <CanvasChangeBadge change={0} polarity="higher-better" />,
    );
    expect(flat).toContain('data-canvas-change="neutral"');
    expect(flat).not.toContain("<svg");
    const bars = renderToStaticMarkup(
      <CanvasReferenceBars
        rows={[
          { key: "a", label: "Now", value: 10, text: "10", color: "red" },
          { key: "b", label: "Before", value: 0, text: "0", color: "blue" },
        ]}
      />,
    );
    expect(bars.match(/data-canvas-mark="reference-bar"/g)).toHaveLength(2);
    expect(bars).toContain("width:100%");
    expect(bars).toContain("width:2%");
  });
});

describe("metric tiles", () => {
  const ref = (datasetId: string) => ({ datasetId, fieldId: "value" });
  const scalar = (
    id: string,
    definitionId: string,
    value: number,
    referenceValue?: number,
  ) => [
    adaptFixedDataset(id, {
      definitionId,
      shape: "scalar",
      status: "ok",
      value,
    }),
    referenceValue === undefined
      ? undefined
      : adaptFixedDataset(
          id,
          { definitionId, shape: "scalar", status: "ok", referenceValue },
          true,
        ),
  ];

  it("shows the humanised value, polarity-coloured change and reference bars", () => {
    const [current, reference] = scalar(
      "stat",
      "traffic.avg-duration",
      92990,
      80000,
    );
    const tile = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "metric",
      presetVersion: 1,
      bindings: { value: [ref("stat")] },
    });
    const model = buildCanvasViewModel(tile, [current!], [reference!], "cube");
    expect(model.issues).toEqual([]);
    const html = renderToStaticMarkup(
      <CanvasBasicPlot
        model={model}
        size="cube"
        locale="en"
        messages={messages}
      />,
    );
    expect(html).toContain(durationFormat("en", 92990));
    expect(html).toContain('data-canvas-change="positive"');
    expect(html).toContain("+16.2%");
    expect(html.match(/data-canvas-mark="reference-bar"/g)).toHaveLength(2);
  });

  it("rates a tile against its threshold bands", () => {
    // The bands a converted Web Vitals tile carries for LCP.
    const role = (name: string) => ({ kind: "semanticRole", role: name });
    const rated = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "metric",
      presetVersion: 1,
      bindings: { value: [ref("stat")] },
      options: {
        threshold: [
          { value: 0, color: role("threshold-good") },
          { value: 2500, color: role("threshold-warn") },
          { value: 4000, color: role("threshold-bad") },
        ],
      },
    });
    const plain = { ...rated, options: {} };
    const draw = (tile: typeof rated, definitionId: string, value: number) => {
      const [current] = scalar("stat", definitionId, value);
      const model = buildCanvasViewModel(tile, [current!], [], "cube");
      expect(model.issues).toEqual([]);
      return renderToStaticMarkup(
        <CanvasBasicPlot
          model={model}
          size="cube"
          locale="en"
          messages={messages}
        />,
      );
    };
    const html = draw(rated, "performance.lcp", 2592);
    expect(html).toContain('role="img"');
    expect(html).toContain("ml-auto self-center");
    // Without bands, the same figure is not rated.
    expect(draw(plain, "performance.lcp", 2592)).not.toContain(
      "ml-auto self-center",
    );
  });

  it("lists metric rows with their series labels and small badges", () => {
    const [views, viewsBefore] = scalar("one", "traffic.views", 1200, 1000);
    const [bounce, bounceBefore] = scalar(
      "two",
      "traffic.bounce-rate",
      0.4,
      0.5,
    );
    const list = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "metric-list",
      presetVersion: 1,
      bindings: { values: [ref("one"), ref("two")] },
    });
    const model = buildCanvasViewModel(
      list,
      [views!, bounce!],
      [viewsBefore!, bounceBefore!],
      "tall",
    );
    expect(model.issues).toEqual([]);
    const html = renderToStaticMarkup(
      <CanvasBasicPlot
        model={model}
        size="tall"
        locale="en"
        messages={messages}
        seriesLabels={{ one: "Views", two: "Bounce" }}
      />,
    );
    expect(html).toContain("Views");
    expect(html).toContain("Bounce");
    expect(html).toContain("1,200");
    expect(html).toContain("40.0%");
    // Fewer bounces read as good news.
    expect(html.match(/data-canvas-change="positive"/g)).toHaveLength(2);
    expect(html).toContain("text-[11px]");
    expect(html).toContain("text-lg");
    const fat = renderToStaticMarkup(
      <CanvasBasicPlot
        model={model}
        size="fat"
        locale="en"
        messages={messages}
      />,
    );
    expect(fat).toContain("items-center justify-between");
    expect(fat).toContain("text-base");
  });
});
