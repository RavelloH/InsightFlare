import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type CanvasLayer,
  CanvasLayerChart,
} from "@insightflare/product-ui/canvas-charts";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { describe, expect, it, vi } from "vitest";

import { canvasBarsScene } from "@/components/dashboard/custom-dashboards/canvas-plot-bars";
import { CanvasCartesianPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-cartesian";
import { canvasDistributionScene } from "@/components/dashboard/custom-dashboards/canvas-plot-distribution";
import { canvasPresetPlane } from "@/components/dashboard/custom-dashboards/canvas-plot-layer";
import { canvasPairsScene } from "@/components/dashboard/custom-dashboards/canvas-plot-pairs";
import {
  canvasHierarchyScene,
  CanvasSpatialPlot,
} from "@/components/dashboard/custom-dashboards/canvas-plot-spatial";
import { canvasXyScene } from "@/components/dashboard/custom-dashboards/canvas-plot-xy";
import { CanvasRender } from "@/components/dashboard/custom-dashboards/canvas-render";
import {
  canvasCellText,
  canvasValueText,
} from "@/components/dashboard/custom-dashboards/category-labels";
import {
  type DatasetColumn,
  type DatasetTable,
  datasetValue as cell,
} from "@/lib/analytics/dataset";
import { presetVisualizationSchema } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  buildCanvasViewModel,
  formatCanvasFieldCell,
  formatDerivedHourInstant,
} from "@/lib/custom-dashboards/query/canvas-view-model";
import type { AppMessages } from "@/lib/i18n/messages";
import {
  getRuntimeMessages,
  loadRuntimeMessages,
} from "@/lib/i18n/runtime-messages";

const messages = {
  common: { noData: "Empty" },
  customDashboards: {
    card: { unsupported: "Unsupported" },
    canvas: { render: { perWidth: "{value} per unit width" } },
  },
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
  size: "fat" | "tall" | "bigCube" = "bigCube",
  focus = false,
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
  const model = buildCanvasViewModel(visual, [dataset], [], size);
  expect(model.issues).toEqual([]);
  return renderToStaticMarkup(
    <CanvasCartesianPlot
      model={model}
      size={size}
      focus={focus}
      locale="en"
      messages={messages}
    />,
  );
}

describe("Canvas plot rendered coordinates", () => {
  it("separates violin groups onto different shared-scale lanes with real group labels", () => {
    const data = source(
      "density",
      [
        col("model", "string"),
        col("latency", "number", "measure"),
        col("density", "number", "measure"),
      ],
      [
        { model: "Astra", latency: 20, density: 0.1 },
        { model: "Astra", latency: 40, density: 0.3 },
        { model: "Luna", latency: 20, density: 0.1 },
        { model: "Luna", latency: 40, density: 0.3 },
      ],
    );
    const html = renderPlot("violin", data, {
      group: ["model"],
      value: ["latency"],
      density: ["density"],
    });
    expect(html).toContain(">Astra</text>");
    expect(html).toContain(">Luna</text>");
    const paths = [
      ...html.matchAll(/d="(M[0-9\-,.]+L[0-9\-,.]+L[0-9\-,.]+L[0-9\-,.]+Z)"/g),
    ].map((match) => match[1]);
    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
  });

  it("colors treemap leaves from the mapped category rather than their hierarchy path", () => {
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "treemap",
      presetVersion: 1,
      bindings: Object.fromEntries(
        Object.entries({
          hierarchy: "name",
          weight: "weight",
          color: "status",
        }).map(([key, fieldId]) => [key, [{ datasetId: "tree", fieldId }]]),
      ),
    });
    const columns = [
      col("name", "string"),
      col("weight", "number", "measure"),
      col("status", "string"),
    ];
    const draw = (a: string, b: string) => {
      const dataset = source("tree", columns, [
        { name: "Group A", weight: 10, status: a },
        { name: "Group B", weight: 10, status: b },
      ]);
      const partition: DatasetTable = {
        ...dataset,
        metadata: { ...dataset.metadata, totalBasis: "independent-query" },
        totals: { weight: cell(20) },
      };
      const model = buildCanvasViewModel(visual, [partition], [], "bigCube");
      expect(model.issues).toEqual([]);
      const scene = canvasHierarchyScene({
        model,
        messages,
        locale: "en",
        size: "bigCube",
        focus: true,
      });
      expect(scene).not.toBeNull();
      return scene?.nodes ?? [];
    };
    const first = draw("red", "blue");
    const reorderedColor = draw("blue", "red");
    const fills = (nodes: ReturnType<typeof draw>) =>
      nodes.map((node) => node.color);
    expect(fills(first)).toHaveLength(2);
    expect(fills(first)[0]).not.toBe(fills(first)[1]);
    // Colors follow the mapped category, assigned by order within the card.
    expect(fills(first)).toEqual(fills(reorderedColor));
    expect(fills(first)).toEqual([
      "var(--color-chart-4)",
      "var(--color-chart-1)",
    ]);
    expect(first[0]?.tip.rows.map((row) => row.value)).toContain("status: red");
  });

  it("shares a cut treemap against its whole and filters a single level", () => {
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "treemap",
      presetVersion: 1,
      bindings: {
        hierarchy: [{ datasetId: "tree", fieldId: "name" }],
        weight: [{ datasetId: "tree", fieldId: "weight" }],
      },
    });
    const dataset = source(
      "tree",
      [col("name", "string"), col("weight", "number", "measure")],
      [
        { name: "A", weight: 30 },
        { name: "B", weight: 20 },
      ],
    );
    const cut: DatasetTable = {
      ...dataset,
      columns: dataset.columns.map((column) =>
        column.id === "name"
          ? { ...column, dimensionIdentity: '["event","key"]' }
          : column,
      ),
      metadata: {
        ...dataset.metadata,
        truncated: true,
        categoryShare: { basis: "site-total", denominator: 100 },
      },
    };
    for (const presetId of ["treemap", "sunburst", "icicle"] as const)
      expect(
        buildCanvasViewModel({ ...visual, presetId }, [cut], [], "bigCube")
          .issues,
      ).toEqual([]);
    const draw = (size: "cube" | "bigCube") =>
      canvasHierarchyScene({
        model: buildCanvasViewModel(visual, [cut], [], size),
        messages: {
          ...messages,
          customDashboards: {
            ...messages.customDashboards,
            other: "Other",
          },
        },
        locale: "en",
        size,
        onSelect: () => undefined,
      })!;
    const scene = draw("bigCube");

    expect(scene.nodes.map(({ name, size }) => [name, size])).toEqual([
      ["A", 30],
      ["B", 20],
      ["Other", 50],
    ]);
    expect(scene.nodes[0]?.tip.rows.map((row) => row.value)).toContain("30%");
    expect(scene.nodes.map((node) => node.select !== undefined)).toEqual([
      true,
      true,
      false,
    ]);
    expect(draw("cube").legend).toEqual([]);
  });

  it("names mosaic columns under the plot", () => {
    const data = source(
      "tree",
      [
        col("model", "string"),
        col("version", "string"),
        col("weight", "number", "measure"),
      ],
      [
        { model: "Astra", version: "6", weight: 30 },
        { model: "Luna", version: "5", weight: 20 },
      ],
    );
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "mosaic",
      presetVersion: 1,
      bindings: Object.fromEntries(
        Object.entries({
          categoryX: "model",
          categoryY: "version",
          weight: "weight",
        }).map(([key, fieldId]) => [key, [{ datasetId: "tree", fieldId }]]),
      ),
    });
    const complete: DatasetTable = {
      ...data,
      metadata: { ...data.metadata, totalBasis: "independent-query" },
      totals: { weight: cell(50) },
    };
    const model = buildCanvasViewModel(visual, [complete], [], "bigCube");
    expect(model.issues).toEqual([]);
    const html = renderToStaticMarkup(
      <CanvasSpatialPlot
        model={model}
        messages={messages}
        locale="en"
        size="bigCube"
      />,
    );

    expect(html).toContain(">Astra</text>");
    expect(html).toContain(">Luna</text>");
  });

  it("renders matrix color from the mapped field, including signed and missing marks", () => {
    const d = source(
      "matrix",
      [
        col("x", "string"),
        col("y", "string"),
        col("volume", "number", "measure"),
        col("heat", "number", "measure"),
      ],
      [
        { x: "A", y: "N", volume: 10, heat: -2 },
        { x: "B", y: "N", volume: 10, heat: 3 },
        { x: "C", y: "N", volume: 10 },
      ],
    );
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "bubble-matrix",
      presetVersion: 1,
      bindings: Object.fromEntries(
        Object.entries({ x: "x", y: "y", size: "volume", color: "heat" }).map(
          ([k, fieldId]) => [k, [{ datasetId: d.id, fieldId }]],
        ),
      ),
    });
    const model = buildCanvasViewModel(visual, [d], [], "bigCube");
    const html = renderToStaticMarkup(
      <CanvasSpatialPlot
        model={model}
        messages={messages}
        locale="en"
        size="bigCube"
        focus
      />,
    );
    expect(html).toContain('fill="var(--color-metric-negative)"');
    expect(html).toContain('fill="var(--color-metric-positive)"');
    expect(html).toContain('fill="var(--border)"');
    expect(html).toContain("heat: -2");
  });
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

  it("uses actual time-bar coordinates, counts nothing in a quiet hour and distinguishes repeated DST hours", () => {
    const first = Date.parse("2026-11-01T05:00:00Z");
    const second = Date.parse("2026-11-01T06:00:00Z");
    const gap = Date.parse("2026-11-01T07:00:00Z");
    const last = Date.parse("2026-11-01T08:00:00Z");
    const data = source(
      "private-hourly",
      [
        { ...col("at", "instant"), semanticType: "time-bucket-start" },
        col("views", "integer", "measure"),
      ],
      [
        { at: first, views: 1 },
        { at: second, views: 2 },
        { at: last, views: 1 },
      ],
    );
    const dataset: DatasetTable = {
      ...data,
      metadata: {
        ...data.metadata,
        factSource: "visit",
        grain: "hour",
        zeroFill: {
          kind: "stored-visit-absence",
          observedBuckets: 3,
          filledBuckets: 0,
        },
        window: {
          fromMs: first,
          toMs: last + 3_600_000,
          timeZone: "America/New_York",
        },
      },
    };
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "time-bar",
      presetVersion: 1,
      bindings: {
        time: [{ datasetId: dataset.id, fieldId: "at" }],
        value: [{ datasetId: dataset.id, fieldId: "views" }],
      },
    });
    const plot = (d: DatasetTable) =>
      canvasPresetPlane({
        model: buildCanvasViewModel(visual, [d], [], "fat"),
        size: "fat",
        locale: "en",
        messages,
      });
    const real = plot(dataset);
    expect(real).toMatchObject({ temporal: true, layers: [{ mark: "bar" }] });
    // Both hours of the repeated 01:00 have a place, and so has the quiet one.
    const hours = [first, second, gap, last];
    expect(real?.rows.map(({ x }) => x)).toEqual(hours);
    const [layer] = real!.layers;
    expect(real!.rows.map((row) => row[layer!.key])).toEqual([1, 2, 0, 1]);
    expect(
      plot({ ...dataset, rows: [dataset.rows[0]!] })?.rows.map(({ x }) => x),
    ).toEqual(hours);
    const field = real!.xField!;
    const firstLabel = formatDerivedHourInstant(field, "en", first);
    const secondLabel = formatDerivedHourInstant(field, "en", second);
    expect(firstLabel).toMatch(/01:00.*GMT-4/);
    expect(secondLabel).toMatch(/01:00.*GMT-5/);
    expect(formatCanvasFieldCell(cell(first), "en", field, visual)).toBe(
      firstLabel,
    );
    expect(formatCanvasFieldCell(cell(second), "en", field, visual)).toBe(
      secondLabel,
    );
    const legacy = {
      ...field,
      column: { ...field.column, semanticType: "time" },
    };
    expect(formatDerivedHourInstant(legacy, "en", first)).toBeUndefined();
    expect(
      formatCanvasFieldCell(cell(first), "en", legacy, visual),
    ).not.toContain("GMT");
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
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "histogram",
      presetVersion: 1,
      bindings: {
        bin: [{ datasetId: data.id, fieldId: "interval" }],
        frequency: [{ datasetId: data.id, fieldId: "frequency" }],
      },
    });
    const scene = canvasDistributionScene({
      model: buildCanvasViewModel(visual, [data], [], "bigCube"),
      size: "bigCube",
      locale: "en",
      messages,
    });
    const geometry = scene?.bins.map(({ first, last, height }) => [
      last - first,
      height,
    ]);
    expect(scene?.bins.map(({ first, last }) => [first, last])).toEqual([
      [0, 1],
      [1, 3],
    ]);
    expect(geometry![1]![0]).toBeCloseTo(geometry![0]![0]! * 2);
    expect(geometry![0]![0]! * geometry![0]![1]!).toBeCloseTo(
      geometry![1]![0]! * geometry![1]![1]! * 2,
    );
  });

  describe("auto bins that widen away from zero", () => {
    const edges = [0, 1_000, 60_000, 3_600_000];
    /** Two groups of counts over the edges, as a card's query returns them. */
    const bins = (
      counts: Readonly<Record<string, readonly number[]>>,
      spacing?: "widening",
    ): DatasetTable => {
      const totals = (values: readonly number[]) =>
        values.reduce((a, b) => a + b, 0);
      const data = source(
        "reads",
        [
          col("device", "string"),
          { ...col("d_bin", "interval"), unit: "ms" },
          { ...col("d_value", "number", "measure"), unit: "ms" },
          col("d_frequency", "integer", "measure"),
          { ...col("d_density", "number", "measure"), unit: null },
          { ...col("d_ratio", "number", "measure"), unit: "ratio" },
        ],
        Object.entries(counts).flatMap(([device, values]) =>
          values.map((count, i) => ({
            device,
            d_bin: {
              lower: edges[i]!,
              upper: edges[i + 1]!,
              upperInclusive: i === values.length - 1,
            },
            d_value: edges[i + 1]!,
            d_frequency: count,
            d_density: count / totals(values) / (edges[i + 1]! - edges[i]!),
            d_ratio: totals(values.slice(0, i + 1)) / totals(values),
          })),
        ),
      );
      const statistics = Object.keys(counts).map((key) => ({
        key,
        statistics: { d: { underflow: 0, overflow: 0, spacing } },
      }));
      return {
        ...data,
        metadata: { ...data.metadata, provider: { statistics } },
      };
    };
    const sceneOf = (
      presetId: string,
      fields: Readonly<Record<string, string>>,
      data: DatasetTable,
      reference: readonly DatasetTable[] = [],
    ) => {
      const visual = presetVisualizationSchema.parse({
        mode: "preset",
        presetId,
        presetVersion: 1,
        bindings: Object.fromEntries(
          Object.entries(fields).map(([key, fieldId]) => [
            key,
            [{ datasetId: data.id, fieldId }],
          ]),
        ),
      });
      const model = buildCanvasViewModel(visual, [data], reference, "bigCube");
      expect(model.issues).toEqual([]);
      return canvasDistributionScene({
        model,
        size: "bigCube",
        locale: "en",
        messages: getRuntimeMessages("en"),
      })!;
    };
    const histogram = { bin: "d_bin", frequency: "d_frequency" };

    it("draws a histogram as equally wide bins with their counts", () => {
      const scene = sceneOf(
        "histogram",
        histogram,
        bins({ all: [10, 80, 30] }, "widening"),
        [bins({ all: [5, 20, 0] })],
      );
      expect(
        scene.bins.map(({ first, last, height }) => [first, last, height]),
      ).toEqual([
        [0, 1, 10],
        [1, 2, 80],
        [2, 3, 30],
      ]);
      // Last period keeps to the same bins.
      expect(
        scene.reference?.bins.map(({ first, last, height }) => [
          first,
          last,
          height,
        ]),
      ).toEqual([
        [0, 1, 5],
        [1, 2, 20],
        [2, 3, 0],
      ]);
      // Each edge is a tick, named by the value it stands for.
      expect(scene.xAxis).toEqual({ domain: [0, 3], ticks: [0, 1, 2, 3] });
      expect(scene.xAxis.ticks.map(scene.xFormat)).toEqual([
        "0s",
        "1s",
        "1m",
        "1h",
      ]);
      expect(scene.rows.map(({ title }) => title)).toEqual([
        "[0s, 1s)",
        "[1s, 1m)",
        "[1m, 1h]",
      ]);
      expect(scene.yName).toBe("d_frequency");
    });

    it("keeps uneven bins of a request on their own even axis", () => {
      const scene = sceneOf(
        "histogram",
        histogram,
        bins({ all: [10, 80, 30] }),
      );
      expect(scene.bins.map(({ first, last }) => [first, last])).toEqual([
        [0, 1_000],
        [1_000, 60_000],
        [60_000, 3_600_000],
      ]);
    });

    it("rises to 100% in a CDF and draws a density as each bin's share", () => {
      const data = bins({ all: [10, 60, 30] }, "widening");
      const cdf = sceneOf(
        "cdf",
        { value: "d_value", cumulativeRatio: "d_ratio" },
        data,
      );
      expect(cdf.rows.map(({ x, values }) => [x, values.g0])).toEqual([
        [1, 0.1],
        [2, 0.7],
        [3, 1],
      ]);
      expect(cdf.groups[0]?.start).toBe(0);
      const density = sceneOf(
        "density",
        { value: "d_value", density: "d_density" },
        data,
      );
      [0.1, 0.6, 0.3].forEach((share, i) =>
        expect(density.bins[i]?.height).toBeCloseTo(share),
      );
      expect(density.rows.map(({ tip }) => tip[0]?.value)).toEqual([
        "10%",
        "60%",
        "30%",
      ]);
      expect(density.yFormat(0.5)).toBe("50%");
    });

    it("labels the edges under a violin", () => {
      const html = renderPlot(
        "violin",
        bins({ Desktop: [10, 60, 30], Phone: [40, 50, 10] }, "widening"),
        { group: ["device"], value: ["d_value"], density: ["d_density"] },
      );
      for (const edge of ["1s", "1m", "1h"])
        expect(html).toContain(">" + edge + "</text>");
      expect(html).toContain('aria-label="Phone · [1s, 1m) · 50%"');
    });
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
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "bubble",
      presetVersion: 1,
      bindings: Object.fromEntries(
        ["x", "y", "size"].map((key) => [
          key,
          [{ datasetId: data.id, fieldId: key }],
        ]),
      ),
    });
    const model = buildCanvasViewModel(visual, [data], [], "bigCube");
    expect(model.issues).toEqual([]);
    const scene = canvasXyScene({
      model,
      size: "bigCube",
      locale: "en",
      messages,
    });
    const areas = scene?.groups.flatMap(({ points }) =>
      points.map(({ area }) => area),
    );
    // Radius 5 and 10 px: area grows with the size measure.
    expect(areas).toHaveLength(2);
    expect(areas?.[0]).toBeCloseTo(Math.PI * 25);
    expect(areas?.[1]).toBeCloseTo(Math.PI * 100);
  });

  it("names every slope series in the legend at each size", () => {
    const labels = Array.from({ length: 7 }, (_, i) => "Category " + (i + 1));
    const data = source(
      "slope-data",
      [
        col("group", "string"),
        col("start", "number", "measure"),
        col("end", "number", "measure"),
      ],
      labels.map((group, i) => ({ group, start: i + 1, end: 7 - i })),
    );
    const roles = { category: ["group"], before: ["start"], after: ["end"] };
    for (const [size, focus] of [
      ["fat", false],
      ["fat", true],
      ["tall", false],
      ["bigCube", false],
    ] as const) {
      const html = renderPlot("slope", data, roles, {}, size, focus);
      const entries = html.split('data-chart-legend-entry=""').slice(1);
      expect(entries).toHaveLength(labels.length);
      for (const [index, label] of labels.entries())
        expect(entries[index]).toContain(label);
    }
  });

  it("draws a slope measured too short for its legend as the bare chart", () => {
    const data = source(
      "short-slope",
      [
        col("group", "string"),
        col("start", "number", "measure"),
        col("end", "number", "measure"),
      ],
      [
        { group: "astra", start: 1, end: 4 },
        { group: "luna", start: 3, end: 2 },
      ],
    );
    const keys = { category: "group", before: "start", after: "end" };
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "slope",
      presetVersion: 1,
      bindings: Object.fromEntries(
        Object.entries(keys).map(([key, fieldId]) => [
          key,
          [{ datasetId: data.id, fieldId }],
        ]),
      ),
    });
    const entries = (short: boolean, focus = false) =>
      renderToStaticMarkup(
        <CanvasCartesianPlot
          model={buildCanvasViewModel(visual, [data], [], "fat")}
          size="fat"
          locale="en"
          messages={messages}
          short={short}
          focus={focus}
        />,
      ).split('data-chart-legend-entry=""').length - 1;
    expect(entries(false)).toBe(2);
    expect(entries(true)).toBe(0);
    expect(entries(true, true)).toBe(2);
  });

  it("measures a card whose plot mounts after its loading state fades", async () => {
    const observed: Element[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(target: Element) {
          if (target.hasAttribute("data-canvas-plot")) observed.push(target);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const data = source(
      "measured",
      [col("group", "string"), col("runs", "number", "measure")],
      [{ group: "astra", runs: 1 }],
    );
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "category-bar",
      presetVersion: 1,
      bindings: {
        category: [{ datasetId: data.id, fieldId: "group" }],
        value: [{ datasetId: data.id, fieldId: "runs" }],
      },
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const render = (status: "loading" | "ready") =>
      act(async () => {
        root.render(
          <LayerManagerProvider>
            <TooltipProvider>
              <CanvasRender
                visual={visual}
                datasets={status === "ready" ? [data] : []}
                title="Measured"
                size="tall"
                locale="en"
                messages={getRuntimeMessages("en")}
                status={status}
              />
            </TooltipProvider>
          </LayerManagerProvider>,
        );
      });
    try {
      await render("loading");
      expect(observed).toHaveLength(0);
      await render("ready");
      await vi.waitFor(
        () =>
          expect(observed).toEqual([host.querySelector("[data-canvas-plot]")]),
        { timeout: 3000 },
      );
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("keeps dumbbell ends in order and refuses a range bar whose ends cross", () => {
    const data = source(
      "pairs",
      [
        col("page", "string"),
        col("lo", "number", "measure"),
        col("hi", "number", "measure"),
      ],
      [
        { page: "/a", lo: 2, hi: 8 },
        { page: "/b", lo: 9, hi: 4 },
      ],
    );
    const sceneOf = (presetId: string, keys: Record<string, string>) => {
      const visual = presetVisualizationSchema.parse({
        mode: "preset",
        presetId,
        presetVersion: 1,
        bindings: Object.fromEntries(
          Object.entries(keys).map(([key, field]) => [
            key,
            [{ datasetId: data.id, fieldId: field }],
          ]),
        ),
      });
      const model = buildCanvasViewModel(visual, [data], [], "bigCube");
      expect(model.issues).toEqual([]);
      return canvasPairsScene({
        model,
        size: "bigCube",
        locale: "en",
        messages,
      });
    };
    const dumbbell = sceneOf("dumbbell", {
      category: "page",
      before: "lo",
      after: "hi",
    });
    expect(dumbbell?.rows.map(({ a, b, range }) => [a, b, range])).toEqual([
      [2, 8, [2, 8]],
      [9, 4, [4, 9]],
    ]);
    // A row whose lower end is above its upper end has no range: left out.
    const bands = sceneOf("range-bar", {
      category: "page",
      lower: "lo",
      upper: "hi",
    });
    expect(bands?.rows.map(({ range }) => range)).toEqual([[2, 8]]);
    expect(bands?.shown).toEqual([1, 2]);
  });

  it("keeps a month of signed daily differences on the time axis", () => {
    const data = source(
      "daily",
      [col("time", "instant"), col("gap", "number", "measure")],
      Array.from({ length: 31 }, (_, i) => ({
        time: Date.UTC(2026, 0, i + 1),
        gap: i - 15,
      })),
    );
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "diverging-bar",
      presetVersion: 1,
      bindings: {
        category: [{ datasetId: data.id, fieldId: "time" }],
        signedValue: [{ datasetId: data.id, fieldId: "gap" }],
      },
    });
    const scene = canvasBarsScene({
      model: buildCanvasViewModel(visual, [data], [], "fat"),
      size: "fat",
      locale: "en",
      messages,
    });
    expect(scene).toMatchObject({ orientation: "vertical", shown: [31, 31] });
  });

  it("gives the records without an event property a bar of their own", async () => {
    await loadRuntimeMessages("en");
    const names = (identity: string[]) => {
      const data = source(
        "groups",
        [
          {
            ...col("cat", "string"),
            dimensionIdentity: JSON.stringify(identity),
          },
          col("value", "integer", "measure"),
        ],
        [
          { cat: "late", value: 3 },
          { cat: null, value: 2 },
          { cat: "", value: 1 },
        ],
      );
      const visual = presetVisualizationSchema.parse({
        mode: "preset",
        presetId: "category-bar",
        presetVersion: 1,
        bindings: {
          category: [{ datasetId: "groups", fieldId: "cat" }],
          value: [{ datasetId: "groups", fieldId: "value" }],
        },
      });
      const scene = canvasBarsScene({
        model: buildCanvasViewModel(visual, [data], [], "fat"),
        size: "fat",
        locale: "en",
        messages,
      });
      if (scene?.kind !== "rows") throw new Error("expected category rows");
      return scene.rows.map((row) => [row.label, ...Object.values(row.values)]);
    };
    expect(names(["property", "/reason", "string"])).toEqual([
      ["late", 3],
      ["Not set (null)", 2],
      ["Not set (empty text)", 1],
    ]);
    // What a visit lacks was not for the event to fill in.
    expect(names(["visit", "utmSource"])).toEqual([
      ["late", 3],
      ["", 1],
    ]);
  });

  it("does not call the smaller groups of a split records without a value", async () => {
    await loadRuntimeMessages("en");
    const draw = (
      values: Parameters<typeof source>[2],
      before: Parameters<typeof source>[2] = [],
    ) => {
      const [data, reference] = [values, before].map((rows) =>
        source(
          "groups",
          [
            {
              ...col("cat", "string"),
              dimensionIdentity: JSON.stringify([
                "property",
                "/reason",
                "string",
              ]),
            },
            col("canvas-other", "boolean"),
            col("value", "integer", "measure"),
          ],
          rows,
        ),
      );
      const ref = (fieldId: string) => ({ datasetId: "groups", fieldId });
      const model = buildCanvasViewModel(
        presetVisualizationSchema.parse({
          mode: "preset",
          presetId: "category-bar",
          presetVersion: 1,
          bindings: { category: [ref("cat")], value: [ref("value")] },
        }),
        [data!],
        before.length ? [reference!] : [],
        "fat",
      );
      const field = model.roles.category![0]!;
      const scene = canvasBarsScene({
        model,
        size: "fat",
        locale: "en",
        messages,
      });
      if (scene?.kind !== "rows") throw new Error("expected category rows");
      return {
        bars: scene.rows.map((row) => row.label),
        previous: scene.rows.map((row) => Object.values(row.previous ?? {})[0]),
        texts: field.dataset.rows.map((row) =>
          canvasValueText(field, row, "en", model.visual),
        ),
        alone: canvasCellText(field, { kind: "missing" }, "en", model.visual),
      };
    };
    const late = { cat: "late", "canvas-other": false, value: 3 };
    const none = { "canvas-other": false, value: 2 };
    const rest = { "canvas-other": true, value: 9 };
    expect(draw([late, none])).toMatchObject({
      bars: ["late", "Not set"],
      texts: ["late", "Not set"],
      // Without its row, what is missing cannot be told apart.
      alone: undefined,
    });
    expect(draw([late, rest])).toMatchObject({
      bars: ["late"],
      texts: ["late", undefined],
    });
    // Added up into one row, they are not only what was left out.
    expect(draw([late, none, rest])).toMatchObject({
      bars: ["late"],
      texts: ["late", undefined],
    });
    // Nor do they stand in for them in the previous period.
    const { previous } = draw([late, none], [late, rest]);
    expect(previous).toEqual([3, undefined]);
    expect(draw([late, none], [late, none]).previous).toEqual([3, 2]);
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
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "category-bar",
      presetVersion: 1,
      bindings: {
        category: [{ datasetId: "groups", fieldId: "cat" }],
        value: [{ datasetId: "groups", fieldId: "value" }],
        series: [{ datasetId: "groups", fieldId: "series" }],
      },
      options: { orientation: "horizontal" },
    });
    const scene = canvasBarsScene({
      model: buildCanvasViewModel(visual, [data], [], "bigCube"),
      size: "bigCube",
      locale: "en",
      messages,
    });
    if (scene?.kind !== "rows") throw new Error("expected category rows");
    expect(scene.parts.map((part) => part.name)).toEqual(["web", "mobile"]);
    expect(scene.rows.map((row) => Object.values(row.values))).toEqual([
      [5, 1],
      [4],
    ]);
    // Each series is named in the legend under the bars.
    expect(result).toContain(">mobile</span>");
  });

  it("draws the V1 legend under multi-series trend and vertical bar charts", () => {
    const trend = source(
      "trend",
      [
        col("at", "instant"),
        col("views", "integer", "measure"),
        col("visits", "integer", "measure"),
      ],
      [
        { at: 1000, views: 12, visits: 4 },
        { at: 2000, views: 17, visits: 6 },
      ],
    );
    const line = renderPlot("line", trend, {
      time: ["at"],
      value: ["views", "visits"],
    });
    const legend = line.slice(line.indexOf('role="list"'));
    expect(legend).toContain(
      "px-2 text-xs text-muted-foreground w-full shrink-0 pt-2",
    );
    expect(legend.match(/<button[^>]*aria-pressed="true"/g)).toHaveLength(2);
    expect(legend.match(/size-2/g)).toHaveLength(2);
    // V1 dashes only comparison series, never a second measure.
    expect(legend).not.toContain("dashed");

    const groups = source(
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
    const bars = renderPlot("category-bar", groups, {
      category: ["cat"],
      value: ["value"],
      series: ["series"],
    });
    const barLegend = bars.slice(bars.indexOf('role="list"'));
    expect(barLegend).toContain(">web</span>");
    expect(barLegend).toContain(">mobile</span>");
    // Hover hints use the app tooltip, never the browser's native title.
    expect(barLegend).not.toContain("title=");
  });

  it("names each comparison but leaves gradient ones to their series", () => {
    const series = (key: string, color: string): CanvasLayer => ({
      key,
      label: key,
      color,
      axis: "left",
      unit: null,
      mark: "line",
    });
    const comparison = (
      of: string,
      label: string,
      color: string,
      legend?: false,
    ): CanvasLayer => ({
      ...series(`ref-${of}`, color),
      label,
      overlay: true,
      comparisonOf: of,
      dash: "4 4",
      ...(legend === false ? { legend } : {}),
    });
    const chart = (layers: readonly CanvasLayer[]) => (
      <CanvasLayerChart
        plane={{
          layers,
          rows: [
            { x: 1, web: 3, app: 2, "ref-web": 1, "ref-app": 1 },
            { x: 2, web: 4, app: 3, "ref-web": 2, "ref-app": 2 },
          ],
          exact: new Map(),
          temporal: true,
        }}
        locale="en"
        formatX={String}
        showAxes
        preset
        legend
        tooltip={false}
        polarity="neutral"
        referenceLabels={{
          previous: "Previous",
          change: "Change",
          fresh: "New",
        }}
        unsupported="Unsupported"
        brushColor="gray"
      />
    );
    const items = (html: string) =>
      html
        .slice(html.indexOf('role="list"'))
        .match(/<button[^>]*>[\s\S]*?<\/button>/g)
        ?.map((button) => (button.match(/(?<=>)[^<]+/g) ?? []).join("")) ?? [];

    // One series: its comparison is a grey dashed "· Previous" entry.
    const lone = renderToStaticMarkup(
      chart([
        series("web", "green"),
        comparison("web", "web · Previous", "grey"),
      ]),
    );
    expect(items(lone)).toEqual(["web", "web · Previous"]);
    expect(lone).toContain("dashed grey");

    // In a gradient each comparison reads by its series colour and stays out.
    const several = renderToStaticMarkup(
      chart([
        series("web", "green"),
        series("app", "blue"),
        comparison("web", "web", "gold", false),
        comparison("app", "app", "amber", false),
      ]),
    );
    expect(items(several)).toEqual(["web", "app"]);
    expect(several).not.toContain("dashed gold");
  });
});
