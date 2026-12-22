import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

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
  buildCanvasViewModel,
  formatCanvasFieldCell,
  formatPrivateHourlyVisitInstant,
  PRIVATE_HOURLY_VISIT_INSTANT,
} from "@/components/dashboard/custom-dashboards/canvas-view-model";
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

  it("uses actual time-bar coordinates, leaves an unobserved hour blank and distinguishes the private DST labels", () => {
    const first = Date.parse("2026-11-01T05:00:00Z");
    const second = Date.parse("2026-11-01T06:00:00Z");
    const gap = Date.parse("2026-11-01T07:00:00Z");
    const last = Date.parse("2026-11-01T08:00:00Z");
    const data = source(
      "private-hourly",
      [
        { ...col("at", "instant"), semanticType: PRIVATE_HOURLY_VISIT_INSTANT },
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
    expect(real?.rows.map(({ x }) => x)).toEqual([first, second, last]);
    expect(real?.rows.some(({ x }) => x === gap)).toBe(false);
    expect(plot({ ...dataset, rows: [dataset.rows[0]!] })?.rows).toHaveLength(
      1,
    );
    const field = real!.xField!;
    const firstLabel = formatPrivateHourlyVisitInstant(field, "en", first);
    const secondLabel = formatPrivateHourlyVisitInstant(field, "en", second);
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
    expect(
      formatPrivateHourlyVisitInstant(legacy, "en", first),
    ).toBeUndefined();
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

  it("keeps all slope series accessible without a wrapping legend consuming a short card's plot", () => {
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
    for (const [size, focus, short] of [
      ["fat", false, true],
      ["fat", true, false],
      ["tall", false, false],
      ["bigCube", false, false],
    ] as const) {
      const html = renderPlot("slope", data, roles, {}, size, focus);
      const legend = html.match(/<ul[^>]*>[\s\S]*?<\/ul>/)?.[0];
      expect(legend).toBeDefined();
      for (const label of labels) expect(legend).toContain(label);
      if (short) expect(legend).toContain("overflow-x-auto");
      else expect(legend).toContain("flex-wrap");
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
    expect(
      sceneOf("range-bar", { category: "page", lower: "lo", upper: "hi" }),
    ).toBeNull();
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
    const legend = line.slice(line.indexOf("<ul"));
    expect(legend).toContain(
      "flex shrink-0 flex-wrap justify-center gap-x-4 gap-y-1 px-2 pt-2 text-xs text-muted-foreground",
    );
    expect(legend.match(/<button[^>]*aria-pressed="true"/g)).toHaveLength(2);
    expect(legend.match(/width:8px;height:8px/g)).toHaveLength(2);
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
    const barLegend = bars.slice(bars.indexOf("<ul"));
    expect(barLegend).toContain(">web</span>");
    expect(barLegend).toContain(">mobile</span>");
    // Hover hints use the app tooltip, never the browser's native title.
    expect(barLegend).not.toContain("title=");
  });
});
