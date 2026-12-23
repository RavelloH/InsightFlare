import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { fittedFunnelSteps } from "@insightflare/product-ui/funnel";
import { describe, expect, it } from "vitest";

import { canvasBarsScene } from "@/components/dashboard/custom-dashboards/canvas-plot-bars";
import { CanvasCartesianPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-cartesian";
import { CanvasSpatialPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-spatial";
import {
  svgFit,
  svgHeatColor,
  SvgLegend,
  svgNiceTicks,
  svgTextWidth,
  svgThin,
  svgTipFromText,
  SvgTooltipLayer,
} from "@/components/dashboard/custom-dashboards/canvas-plot-svg-kit";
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
  customDashboards: {
    card: { unsupported: "Unsupported" },
    fullCategoryOther: "Unlisted",
    canvas: { editor: { netChange: "Net change" } },
  },
} as AppMessages;

const col = (
  id: string,
  type: DatasetColumn["type"],
  role: DatasetColumn["role"] = "dimension",
  semanticType: string | null = null,
): DatasetColumn => ({
  id,
  label: id,
  type,
  role,
  unit: role === "measure" ? "count" : null,
  nullable: true,
  aggregation: role === "measure" ? "count" : null,
  additivity: role === "measure" ? "additive" : "unknown",
  semanticType,
});

function source(
  id: string,
  columns: readonly DatasetColumn[],
  values: readonly Record<string, Parameters<typeof cell>[0]>[],
  totals?: Record<string, number>,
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
      ...(totals ? { totalBasis: "independent-query" as const } : {}),
    },
    ...(totals
      ? {
          totals: Object.fromEntries(
            Object.entries(totals).map(([key, value]) => [key, cell(value)]),
          ),
        }
      : {}),
  };
}

function model(
  presetId: string,
  dataset: DatasetTable,
  fields: Readonly<Record<string, string[]>>,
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
  });
  return buildCanvasViewModel(visual, [dataset], [], "bigCube");
}

const spatial = (...args: Parameters<typeof model>) =>
  renderToStaticMarkup(
    <CanvasSpatialPlot
      model={model(...args)}
      messages={messages}
      locale="en"
      size="bigCube"
    />,
  );

const cartesian = (...args: Parameters<typeof model>) =>
  renderToStaticMarkup(
    <CanvasCartesianPlot
      model={model(...args)}
      size="bigCube"
      locale="en"
      messages={messages}
    />,
  );

const bars = (...args: Parameters<typeof model>) =>
  canvasBarsScene({
    model: model(...args),
    size: "bigCube",
    locale: "en",
    messages,
  });

describe("SVG chart kit", () => {
  it("rounds value axes to 1/2/5 steps and leaves flat domains alone", () => {
    expect(svgNiceTicks([0, 93], 5)).toEqual({
      domain: [0, 100],
      values: [0, 20, 40, 60, 80, 100],
    });
    expect(svgNiceTicks([-0.3, 0.3], 3).values).toContain(0);
    expect(svgNiceTicks([1, 1], 4)).toEqual({ domain: [1, 1], values: [1, 1] });
    expect(svgNiceTicks([0, Number.NaN], 4).values).toHaveLength(2);
  });

  it("measures, shortens and thins tick text", () => {
    expect(svgTextWidth("模型")).toBeGreaterThan(svgTextWidth("ab"));
    expect(svgFit("short", 200)).toBe("short");
    const fitted = svgFit("a much longer category label", 40);
    expect(fitted.endsWith("\u2026")).toBe(true);
    expect(svgTextWidth(fitted)).toBeLessThanOrEqual(40);
    expect(svgFit("wide", 1)).toBe("w\u2026");
    const ticks = Array.from({ length: 30 }, (_, i) => ({ text: `${i}` }));
    expect(svgThin(ticks, 100, true).length).toBeLessThan(30);
    expect(svgThin(ticks, 100, false).length).toBeLessThan(30);
    expect(svgThin(ticks.slice(0, 2), 1, true)).toHaveLength(2);
    expect(svgThin(ticks.slice(0, 4), 1000, true)).toHaveLength(4);
  });

  it("maps the V1 heat ramp and splits accessible text into tooltip rows", () => {
    expect(svgHeatColor(0)).toContain(" 8%");
    expect(svgHeatColor(5)).toContain(" 90%");
    expect(svgHeatColor(Number.NaN)).toContain(" 8%");
    expect(svgTipFromText("Astra · runs: 4 · fast", "red")).toEqual({
      title: "Astra",
      rows: [
        { label: "runs", value: "4", color: "red" },
        { label: "", value: "fast", color: "red" },
      ],
    });
  });

  it("draws the V1 legend with squares and a dashed comparison rule", () => {
    const html = renderToStaticMarkup(
      <SvgLegend
        attributes={{ "data-test-legend": "x" }}
        items={[
          { key: "a", label: "Value", color: "red" },
          { key: "b", label: "Previous", color: "blue", dashed: true },
        ]}
        more={3}
      />,
    );
    expect(html).toContain('data-test-legend="x"');
    expect(html).toContain('role="list"');
    expect(html).toContain("background:red");
    expect(html).toContain("border-top:2px dashed blue");
    expect(html).toContain(">+3</div>");
  });

  it("shows the hovered mark's tooltip in the V1 box and hides it on leave", async () => {
    const node = document.createElement("div");
    document.body.appendChild(node);
    const root = createRoot(node);
    try {
      await act(async () =>
        root.render(
          <SvgTooltipLayer
            tips={[
              {
                title: "Astra",
                rows: [{ label: "runs", value: "4", color: "red" }],
              },
            ]}
          >
            <svg>
              <rect data-canvas-tip="0" />
              <rect data-canvas-tip="nope" />
            </svg>
          </SvgTooltipLayer>,
        ),
      );
      const rects = node.querySelectorAll("rect");
      const hit = rects[0];
      const miss = rects[1];
      const layer = node.firstElementChild!;
      await act(async () => {
        hit!.dispatchEvent(
          new MouseEvent("pointermove", {
            bubbles: true,
            clientX: 10,
            clientY: 10,
          }),
        );
      });
      expect(node.textContent).toContain("Astra");
      expect(node.textContent).toContain("runs");
      expect(node.querySelector(".font-mono")?.textContent).toBe("4");
      await act(async () => {
        miss!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
      });
      expect(node.textContent).not.toContain("Astra");
      await act(async () => {
        hit!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
      });
      expect(node.textContent).toContain("Astra");
      await act(async () => {
        layer.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
        layer.dispatchEvent(new MouseEvent("pointerleave", { bubbles: false }));
      });
    } finally {
      await act(async () => root.unmount());
      node.remove();
    }
  });
});

describe("SVG scenes in the V1 chart language", () => {
  it("draws a migrated active-hours heatmap with hours across and weekdays down", () => {
    const data = source(
      "hours",
      [
        col("x", "integer", "dimension", "day-of-week"),
        col("y", "integer", "dimension", "hour-of-day"),
        col("value", "integer", "measure"),
      ],
      [
        { x: 0, y: 0, value: 1 },
        { x: 0, y: 6, value: 5 },
        { x: 1, y: 0, value: 3 },
        { x: 1, y: 6, value: 9 },
      ],
    );
    const html = spatial("heatmap", data, {
      x: ["x"],
      y: ["y"],
      value: ["value"],
    });
    expect(html).toContain('data-canvas-spatial-axes="heatmap"');
    expect(html).toContain("Mon");
    expect(html).toContain("Tue");
    expect(html).toContain("color-mix(in srgb, var(--color-chart-4) 90%");
    expect(html).toMatch(/data-canvas-spatial-legend="heatmap"[^>]*>|sr-only/);
    expect(html).not.toContain("<details");
  });

  it("names a category heatmap by its ticks alone", () => {
    const data = source(
      "plain",
      [
        col("site", "string"),
        col("day", "string"),
        col("n", "integer", "measure"),
      ],
      [
        { site: "a", day: "d1", n: 1 },
        { site: "b", day: "d1", n: 2 },
      ],
    );
    const html = spatial("heatmap", data, {
      x: ["site"],
      y: ["day"],
      value: ["n"],
    });
    expect(html).toContain(">a</text>");
    expect(html).not.toContain(">site</text>");
    expect(html).not.toContain(">day</text>");
  });

  it("folds funnel steps around the ends and the largest losses", () => {
    const drops = [0, 0.1, 0.6, 0.1, 0.1, 0.4, 0.1, 0.2];
    expect(fittedFunnelSteps(drops, 8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // Both large losses stay; a lone step is listed rather than folded.
    expect(fittedFunnelSteps(drops, 7)).toEqual([
      0,
      1,
      2,
      { hidden: 2 },
      5,
      6,
      7,
    ]);
    expect(fittedFunnelSteps(drops, 2)).toEqual([0, 7]);
  });

  it("lays out a calendar with weekday rows and a ramp legend", () => {
    const day = Date.UTC(2026, 11, 7);
    const data = source(
      "calendar",
      [col("date", "instant"), col("views", "integer", "measure")],
      Array.from({ length: 10 }, (_, i) => ({
        date: day + i * 86_400_000,
        views: i + 1,
      })),
    );
    const windowed: DatasetTable = {
      ...data,
      metadata: {
        ...data.metadata,
        window: {
          fromMs: day,
          toMs: day + 10 * 86_400_000,
          timeZone: "UTC",
        },
      },
    };
    const html = spatial("calendar-heatmap", windowed, {
      date: ["date"],
      value: ["views"],
    });
    expect(html.match(/data-canvas-tip="/g)?.length).toBeGreaterThanOrEqual(10);
    expect(html).toContain("Dec");
  });

  it("adds category legends to waffle and nested hierarchy scenes", () => {
    const flat = source(
      "parts",
      [col("model", "string"), col("runs", "integer", "measure")],
      [
        { model: "astra", runs: 3 },
        { model: "luna", runs: 1 },
      ],
      { runs: 4 },
    );
    const waffle = spatial("waffle", flat, {
      category: ["model"],
      weight: ["runs"],
    });
    expect(waffle).toContain(">astra</span>");
    expect(waffle).toContain(">luna</span>");

    const flatTree = spatial("treemap", flat, {
      hierarchy: ["model"],
      weight: ["runs"],
    });
    expect(flatTree).not.toContain("data-canvas-hierarchy-legend");

    const nested = source(
      "nested",
      [
        col("model", "string"),
        col("version", "string"),
        col("runs", "integer", "measure"),
      ],
      [
        { model: "astra", version: "1", runs: 3 },
        { model: "astra", version: "2", runs: 2 },
        { model: "luna", version: "1", runs: 4 },
      ],
      { runs: 9 },
    );
    for (const presetId of ["sunburst", "treemap", "icicle"])
      expect(
        spatial(presetId, nested, {
          hierarchy: ["model", "version"],
          weight: ["runs"],
        }),
      ).toContain(`data-canvas-hierarchy-legend="${presetId}"`);
  });

  it("names histogram density without an invented unit and shows day ticks as dates", () => {
    const hist = source(
      "hist",
      [col("bin", "interval"), col("frequency", "integer", "measure")],
      [
        { bin: { lower: 0, upper: 1, upperInclusive: false }, frequency: 2 },
        { bin: { lower: 1, upper: 2, upperInclusive: true }, frequency: 3 },
      ],
    );
    const histogram = cartesian("histogram", hist, {
      bin: ["bin"],
      frequency: ["frequency"],
    });
    expect(histogram).toContain(">frequency</p>");
    expect(histogram).not.toContain("\u0394");

    const start = Date.UTC(2026, 11, 10);
    const steps = source(
      "steps",
      [col("day", "instant"), col("delta", "integer", "measure")],
      [
        { day: start, delta: 5 },
        { day: start + 86_400_000, delta: -2 },
      ],
    );
    const waterfall = bars("waterfall", steps, {
      order: ["day"],
      delta: ["delta"],
    });
    if (waterfall?.kind !== "columns") throw new Error("expected columns");
    expect(waterfall.columns.map((column) => column.label)).toEqual([
      "Dec 10",
      "Dec 11",
    ]);
    // The second step floats from the first one's end.
    expect(waterfall.columns.map(({ from, to }) => [from, to])).toEqual([
      [0, 5],
      [5, 3],
    ]);
  });

  it("labels the pareto cumulative share in the legend", () => {
    const data = source(
      "pareto",
      [col("model", "string"), col("runs", "integer", "measure")],
      [
        { model: "astra", runs: 5 },
        { model: "luna", runs: 3 },
      ],
      { runs: 8 },
    );
    const html = cartesian("pareto", data, {
      category: ["model"],
      weight: ["runs"],
    });
    expect(html).toContain("\u03a3 %");
    const scene = bars("pareto", data, {
      category: ["model"],
      weight: ["runs"],
    });
    if (scene?.kind !== "columns") throw new Error("expected columns");
    expect(scene.columns.map((column) => column.share)).toEqual([5 / 8, 1]);
  });

  it("accumulates a ranked breakdown towards its whole, without a rest column", () => {
    const rows = [
      { model: "astra", runs: 5 },
      { model: "luna", runs: 3 },
    ];
    const listed = source(
      "pareto",
      [col("model", "string"), col("runs", "integer", "measure")],
      rows,
    );
    const data: DatasetTable = {
      ...listed,
      metadata: {
        ...listed.metadata,
        completeness: "partial",
        categoryShare: { basis: "all-views", denominator: 16 },
      },
    };
    const scene = bars("pareto", data, {
      category: ["model"],
      weight: ["runs"],
    });
    if (scene?.kind !== "columns") throw new Error("expected columns");
    expect(scene.columns.map((column) => column.share)).toEqual([
      5 / 16,
      8 / 16,
    ]);
    expect(scene.legend.at(-1)?.label).toBe("Σ % · Unlisted 50%");
  });

  it("compares ratio shares, keeping what the previous bar no longer names", () => {
    const table = (values: Record<string, number>): DatasetTable => {
      const total = Object.values(values).reduce((a, b) => a + b, 0);
      const data = source(
        "ratio",
        [col("model", "string"), col("runs", "integer", "measure")],
        Object.entries(values).map(([name, runs]) => ({ model: name, runs })),
        { runs: total },
      );
      return {
        ...data,
        rows: data.rows.map((row) => ({ ...row, key: [row.values.model!] })),
      };
    };
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "ratio-bar",
      presetVersion: 1,
      bindings: {
        category: [{ datasetId: "ratio", fieldId: "model" }],
        weight: [{ datasetId: "ratio", fieldId: "runs" }],
      },
    });
    const scene = canvasBarsScene({
      model: buildCanvasViewModel(
        visual,
        [table({ astra: 6, luna: 2 })],
        [table({ astra: 5, gone: 5 })],
        "cube",
      ),
      size: "cube",
      locale: "en",
      messages,
    });
    if (scene?.kind !== "ratio") throw new Error("expected a ratio bar");
    expect(scene.detail).toBe("bar");
    expect(
      scene.segments.map(({ key, share, previousShare }) => [
        key,
        share,
        previousShare,
      ]),
    ).toEqual([
      ["s0", 0.75, 0.5],
      ["s1", 0.25, 0],
      ["rest", 0, 0.5],
    ]);
    expect(scene.segments[0]?.tip.rows.at(-1)?.value).toBe("+25.0%");
  });

  it("draws the previous pareto share over the current column order", () => {
    const table = (values: Record<string, number>): DatasetTable => {
      const total = Object.values(values).reduce((a, b) => a + b, 0);
      const data = source(
        "pareto",
        [col("model", "string"), col("runs", "integer", "measure")],
        Object.entries(values).map(([name, runs]) => ({ model: name, runs })),
        { runs: total },
      );
      return {
        ...data,
        rows: data.rows.map((row) => ({
          ...row,
          key: [row.values.model!],
        })),
      };
    };
    const current = table({ astra: 5, luna: 3 });
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "pareto",
      presetVersion: 1,
      bindings: {
        category: [{ datasetId: "pareto", fieldId: "model" }],
        weight: [{ datasetId: "pareto", fieldId: "runs" }],
      },
    });
    const scene = canvasBarsScene({
      model: buildCanvasViewModel(
        visual,
        [current],
        [table({ luna: 6, gone: 2 })],
        "bigCube",
      ),
      size: "bigCube",
      locale: "en",
      messages,
    });
    if (scene?.kind !== "columns") throw new Error("expected columns");
    // astra is new, so the line starts at nothing; gone is not drawn.
    expect(scene.columns.map((column) => column.referenceShare)).toEqual([
      0,
      6 / 8,
    ]);
    expect(scene.legend.map(({ key }) => key)).toEqual([
      "value",
      "previous",
      "share",
      "previous-share",
    ]);
  });
});
