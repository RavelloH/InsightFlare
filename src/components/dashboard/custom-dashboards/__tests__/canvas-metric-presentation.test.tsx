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
import {
  buildCanvasViewModel,
  type CanvasBoundField,
} from "@/components/dashboard/custom-dashboards/canvas-view-model";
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

describe("V1 metric presentation helpers", () => {
  it("humanises V1 definitions and canvas units, deferring to explicit settings", () => {
    const avg = field(column("ms", "traffic.avg-duration"));
    expect(canvasMetricText(cell(92990), "en", avg, visual(), true)).toBe(
      durationFormat("en", 92990),
    );
    const vps = field(column("decimal", "traffic.views-per-session"));
    const definition = dataDefinition("traffic.views-per-session");
    expect(definition).toBeDefined();
    expect(canvasMetricText(cell(1.668), "en", vps, visual(), true)).toBe(
      formatDefinitionValue("en", definition!, 1.668),
    );
    // Non-legacy units: long durations and plain decimals only.
    const ms = field(column("ms"));
    expect(canvasMetricText(cell(1500), "en", ms, visual(), false)).toBe(
      durationFormat("en", 1500),
    );
    expect(canvasMetricText(cell(500), "en", ms, visual(), false)).toBeNull();
    expect(
      canvasMetricText(
        cell(1.23456),
        "en",
        field(column("decimal")),
        visual(),
        false,
      ),
    ).toBe("1.23");
    expect(
      canvasMetricText(cell(12), "en", field(column("count")), visual(), false),
    ).toBeNull();
    // Not a number, a display unit or a non-legacy explicit format: canvas.
    expect(canvasMetricText(cell(null), "en", ms, visual(), false)).toBeNull();
    expect(
      canvasMetricText(
        cell(1500),
        "en",
        ms,
        visual({ displayUnit: "s" }),
        false,
      ),
    ).toBeNull();
    expect(
      canvasMetricText(cell(1500), "en", ms, visual({ format: "full" }), false),
    ).toBeNull();
    expect(
      canvasMetricText(cell(1500), "en", ms, visual({ decimals: 2 }), false),
    ).toBeNull();
    expect(
      canvasMetricText(cell(1500), "en", ms, visual({ format: "auto" }), false),
    ).toBe(durationFormat("en", 1500));
  });

  it("formats V1 calculated metrics with the V1 calculated formatter", () => {
    const calc = field(column("decimal", "calculated"));
    expect(
      canvasMetricText(
        cell(0.125),
        "en",
        calc,
        visual({ format: "percent" }),
        true,
      ),
    ).toBe("12.5%");
    expect(
      canvasMetricText(
        cell(0.125),
        "en",
        calc,
        visual({ format: "percent", decimals: 0 }),
        true,
      ),
    ).toBe("13%");
    expect(
      canvasMetricText(
        cell(65000),
        "en",
        calc,
        visual({ format: "duration" }),
        true,
      ),
    ).toBe(durationFormat("en", 65000));
    expect(
      canvasMetricText(
        cell(3.14159),
        "en",
        calc,
        visual({ format: "decimal", decimals: 2 }),
        true,
      ),
    ).toBe("3.14");
    expect(
      canvasMetricText(
        cell(12.6),
        "en",
        calc,
        visual({ format: "integer" }),
        true,
      ),
    ).toBe("13");
    expect(
      canvasMetricText(
        cell(12.6),
        "en",
        calc,
        visual({ format: "compact" }),
        true,
      ),
    ).toBeNull();
  });

  it("falls back to the canvas formatter for display text", () => {
    const count = field({ ...column("count"), type: "integer" });
    expect(canvasMetricDisplay(cell(1234), "en", count, visual(), false)).toBe(
      "1,234",
    );
  });

  it("maps overrides and V1 definition polarity", () => {
    const bounce = field(column("ratio", "traffic.bounce-rate"));
    expect(canvasMetricPolarity(bounce, visual(), true)).toBe("lower-better");
    expect(canvasMetricPolarity(bounce, visual(), false)).toBe("neutral");
    expect(
      canvasMetricPolarity(bounce, visual({ polarity: "positive-up" }), false),
    ).toBe("higher-better");
    expect(
      canvasMetricPolarity(bounce, visual({ polarity: "negative-up" }), false),
    ).toBe("lower-better");
    expect(
      canvasMetricPolarity(bounce, visual({ polarity: "neutral" }), true),
    ).toBe("neutral");
    expect(
      canvasMetricPolarity(field(column("count", "unknown")), visual(), true),
    ).toBe("neutral");
  });

  it("draws the V1 change badge and reference bars", () => {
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

describe("migrated V1 metric tiles", () => {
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
    const model = buildCanvasViewModel(
      tile,
      [current!],
      [reference!],
      "cube",
      true,
    );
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
    expect(html).toContain(
      messages.customDashboards.definitions["traffic.avg-duration"],
    );
  });

  it("rates migrated Web Vitals tiles like V1", () => {
    const tile = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "metric",
      presetVersion: 1,
      bindings: { value: [ref("stat")] },
    });
    const draw = (definitionId: string, value: number) => {
      const [current] = scalar("stat", definitionId, value);
      const model = buildCanvasViewModel(tile, [current!], [], "cube", true);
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
    const rated = draw("performance.lcp", 2592);
    expect(rated).toContain('role="img"');
    expect(rated).toContain("ml-auto self-center");
    expect(draw("traffic.views", 2592)).not.toContain("ml-auto self-center");
  });

  it("lists V1 metric rows with their source labels and small badges", () => {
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
      true,
    );
    expect(model.issues).toEqual([]);
    const html = renderToStaticMarkup(
      <CanvasBasicPlot
        model={model}
        size="tall"
        locale="en"
        messages={messages}
        legacySourceLabels={{ one: "Views", two: "Bounce" }}
      />,
    );
    expect(html).toContain("Views");
    expect(html).toContain("Bounce");
    expect(html).toContain("1,200");
    expect(html).toContain("40.0%");
    // Fewer bounces read as good news, like the V1 list.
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
