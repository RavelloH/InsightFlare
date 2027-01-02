import {
  act,
  cloneElement,
  type ComponentProps,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type * as ChartModule from "@insightflare/ui/chart";
import { describe, expect, it, vi } from "vitest";

// Static rendering cannot measure a chart; a test that reads its marks sets this.
const chartBox = vi.hoisted(() => ({ fixed: false }));
vi.mock("@insightflare/ui/chart", async (importOriginal) => {
  const actual = await importOriginal<typeof ChartModule>();
  type ContainerProps = ComponentProps<typeof actual.ChartContainer>;
  return {
    ...actual,
    ChartContainer: (props: { children: ReactNode }) =>
      chartBox.fixed && isValidElement(props.children) ? (
        cloneElement(
          props.children as ReactElement<{ width: number; height: number }>,
          { width: 320, height: 24 },
        )
      ) : (
        <actual.ChartContainer {...(props as ContainerProps)} />
      ),
  };
});

import {
  CanvasBasicPlot,
  CanvasDataTable,
} from "@/components/dashboard/custom-dashboards/canvas-plot-basic";
import { label } from "@/components/dashboard/custom-dashboards/canvas-plot-fields";
import { CanvasSpatialPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-spatial";
import {
  type DatasetColumn,
  type DatasetTable,
  datasetValue as value,
} from "@/lib/analytics/dataset";
import { presetVisualizationSchema } from "@/lib/custom-dashboards/contract/visualization-v2";
import { buildCanvasViewModel } from "@/lib/custom-dashboards/query/canvas-view-model";
import { type AppMessages, getMessages } from "@/lib/i18n/messages";
import { loadRuntimeMessages } from "@/lib/i18n/runtime-messages";

/** Radix tabs switch on mouse down, not on click. */
/** A tab change swaps its rows in after the old ones fade out. */
const cells = (el: Element) =>
  Array.from(el.querySelectorAll("td"), (td) => td.textContent);

const pressTab = (tab?: Element) =>
  tab?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));

const messages = {
  common: { noData: "Empty", change: "Change" },
  dashboardHeader: { previousPeriod: "Previous" },
  customDashboards: {
    card: { unsupported: "Unsupported", newInPeriod: "New" },
  },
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
  it("lets the viewer open exact source and comparison values without joining rows", async () => {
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
      // The header comparison adds a change column beside the value.
      expect(
        Array.from(el.querySelectorAll("th")).map((th) => th.textContent),
      ).toContain("Change");
      const next = Array.from(el.querySelectorAll("button")).find(
        (button) => button.textContent === "Current 2",
      );
      expect(next).toBeDefined();
      act(() => pressTab(next));
      await vi.waitFor(() => expect(cells(el)).toContain("17"));
      const previous = Array.from(el.querySelectorAll("button")).find(
        (button) => button.textContent === "Comparison 3",
      );
      expect(previous).toBeDefined();
      act(() => pressTab(previous));
      await vi.waitFor(() => expect(cells(el)).toContain("29"));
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

describe("event records that leave a property out", () => {
  it("are named in a table, whatever the display", async () => {
    await loadRuntimeMessages("en");
    const site = {
      ...dimension("c"),
      nullable: true,
      dimensionIdentity: JSON.stringify(["property", "/site", "string"]),
    };
    const rows = [
      { kind: "missing" } as const,
      { kind: "null" } as const,
      value(""),
      value("example.com"),
    ].map((cell, index) => ({
      key: [cell],
      values: { c: cell, v: value(4 - index) },
    }));
    const draw = (presetId: string, bindings: object) => {
      const model = buildCanvasViewModel(
        presetVisualizationSchema.parse({
          mode: "preset",
          presetId,
          presetVersion: 1,
          bindings,
          overrides: [
            {
              ref: { datasetId: "sites", fieldId: "c" },
              style: { valueDisplay: "domain" },
            },
          ],
        }),
        [
          {
            kind: "table",
            id: "sites",
            columns: [site, measure],
            rows,
            totals: { v: value(10) },
            metadata: {
              factSource: "event",
              precision: "exact",
              provenance: "raw",
              completeness: "complete",
              totalBasis: "computed",
              additivePartitionFields: ["v"],
            },
          },
        ],
        [],
        "fat",
      );
      expect(model.issues).toEqual([]);
      return renderToStaticMarkup(
        <CanvasBasicPlot
          model={model}
          size="fat"
          locale="en"
          messages={getMessages("en")}
        />,
      );
    };
    const field = (fieldId: string) => ({ datasetId: "sites", fieldId });
    const html = draw("table", {
      dimensions: [field("c")],
      measures: [field("v")],
    });
    expect(html).toContain("Not set<");
    expect(html).toContain("Not set (null)<");
    expect(html).toContain("Not set (empty text)<");
    expect(html).toContain("example.com");
    expect(html).not.toContain("Direct");
  });
});

describe("Canvas presets in the V1 anatomy", () => {
  const ref = (fieldId: string) => ({ datasetId: "share", fieldId });
  const share: DatasetTable = {
    kind: "table",
    id: "share",
    columns: [dimension("c"), dimension("s"), { ...measure, id: "v" }],
    rows: [
      ["A", "x", 3],
      ["B", "x", 1],
      ["C", "x", 4],
      ["A", "y", 2],
      ["B", "y", 2],
      ["C", "y", 1],
    ].map(([c, s, v]) => ({
      key: [value(c), value(s)],
      values: { c: value(c), s: value(s), v: value(v) },
    })),
    totals: { v: value(13) },
    metadata: {
      factSource: "event",
      precision: "exact",
      provenance: "raw",
      completeness: "complete",
      totalBasis: "computed",
      additivePartitionFields: ["v"],
    },
  };
  // One series: a complete partition of 8 over the category alone.
  const three = share.rows.slice(0, 3).map((row) => ({
    ...row,
    key: row.key.slice(0, 1),
  }));
  const draw = (
    presetId: string,
    bindings: Record<string, readonly { datasetId: string; fieldId: string }[]>,
    size: "cube" | "fat" | "tall" | "bigCube",
    rows = share.rows,
    plotSize = size,
    options: Record<string, unknown> = {},
  ) => {
    const model = buildCanvasViewModel(
      presetVisualizationSchema.parse({
        mode: "preset",
        presetId,
        presetVersion: 1,
        bindings,
        options,
      }),
      [
        {
          ...share,
          rows,
          totals: { v: value(rows === share.rows ? 13 : 8) },
        },
      ],
      [],
      size,
    );
    expect(model.issues).toEqual([]);
    return renderToStaticMarkup(
      <CanvasBasicPlot
        model={model}
        size={plotSize}
        locale="en"
        messages={messages}
      />,
    );
  };

  it("draws pie and donut as a ring with the full share list, bare on a small tile", () => {
    const rows = three;
    const bindings = { category: [ref("c")], weight: [ref("v")] };
    const fat = draw("donut", bindings, "fat", rows);
    expect(fat).toContain("37.5%");
    expect(fat).toContain("50.0%");
    expect(fat.match(/<li/g)).toHaveLength(3);
    // A narrow tall frame stacks the legend under the ring.
    expect(draw("pie", bindings, "bigCube", rows, "tall")).toContain(
      "pb-4 flex-col",
    );
    // A small tile is read by hovering; a donut names one slice in its centre.
    expect(draw("pie", bindings, "cube", rows)).not.toContain("<li");
    const cube = draw("donut", bindings, "cube", rows);
    expect(cube).not.toContain("<li");
    expect(cube).toContain("%</span>");
    // Nothing folds into "+N": a long list scrolls in its masked frame.
    expect(fat).toContain("os-scrollbar-viewport");
    expect(fat).not.toMatch(/>\+\d/);
  });

  it("colors the gauge value and stacks threshold bands in bullet and progress meters", () => {
    const scalar: DatasetTable = {
      ...share,
      columns: [measure],
      rows: [{ key: [], values: { v: value(600) } }],
      totals: { v: value(600) },
    };
    const band = (at: number) => ({
      value: at,
      color: { kind: "semanticRole", role: "threshold-warn" },
    });
    const markup = (presetId: string) => {
      const size = presetId === "gauge" ? "cube" : "fat";
      const model = buildCanvasViewModel(
        presetVisualizationSchema.parse({
          mode: "preset",
          presetId,
          presetVersion: 1,
          bindings:
            presetId === "gauge"
              ? { value: [ref("v")] }
              : { actual: [ref("v")], target: [ref("v")] },
          options: {
            range: { min: 0, max: 1500 },
            threshold: [band(500), band(1000), band(2000)],
          },
        }),
        [scalar],
        [],
        size,
      );
      expect(model.issues).toEqual([]);
      return renderToStaticMarkup(
        <CanvasBasicPlot
          model={model}
          size={size}
          locale="en"
          messages={messages}
        />,
      );
    };
    expect(markup("gauge")).toContain("color:var(--color-warning-indicator)");
    chartBox.fixed = true;
    const tint =
      "color-mix(in srgb, var(--color-warning-indicator) 24%, var(--muted))";
    const bullet = markup("bullet");
    expect(bullet).not.toContain("data-canvas-threshold");
    expect(bullet).toContain(tint);
    // Progress is one fill toward its target, with no graded track.
    const progress = markup("progress");
    expect(progress).not.toContain("data-canvas-threshold");
    expect(progress).not.toContain(tint);
    expect(progress).toContain("var(--color-warning-indicator)");
    chartBox.fixed = false;
  });

  it("highlights a share slice while its legend row is hovered", () => {
    const model = buildCanvasViewModel(
      presetVisualizationSchema.parse({
        mode: "preset",
        presetId: "donut",
        presetVersion: 1,
        bindings: { category: [ref("c")], weight: [ref("v")] },
      }),
      [{ ...share, rows: three, totals: { v: value(8) } }],
      [],
      "fat",
    );
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    try {
      act(() =>
        root.render(
          <CanvasBasicPlot
            model={model}
            size="fat"
            locale="en"
            messages={messages}
          />,
        ),
      );
      const items = el.querySelectorAll("li");
      act(() => {
        items[0]?.dispatchEvent(
          new MouseEvent("mouseover", {
            bubbles: true,
            relatedTarget: document.body,
          }),
        );
      });
      expect(items[1]?.className).toContain("opacity-50");
      expect(items[0]?.className).not.toContain("opacity-50");
      vi.useFakeTimers();
      act(() => {
        items[0]?.dispatchEvent(
          new MouseEvent("mouseout", {
            bubbles: true,
            relatedTarget: document.body,
          }),
        );
      });
      // Held a moment, so a gap between two parts does not flash.
      expect(items[1]?.className).toContain("opacity-50");
      act(() => void vi.advanceTimersByTime(120));
      expect(items[1]?.className).not.toContain("opacity-50");
    } finally {
      vi.useRealTimers();
      act(() => root.unmount());
      el.remove();
    }
  });

  it("fills a waffle without a part-filled row and filters by a square", () => {
    const column = { ...dimension("c"), dimensionIdentity: "model" };
    const model = buildCanvasViewModel(
      presetVisualizationSchema.parse({
        mode: "preset",
        presetId: "waffle",
        presetVersion: 1,
        options: { waffleCells: 50 },
        bindings: { category: [ref("c")], weight: [ref("v")] },
      }),
      [
        {
          ...share,
          columns: [column, share.columns[1]!, share.columns[2]!],
          rows: three,
          totals: { v: value(8) },
        },
      ],
      [],
      "bigCube",
    );
    const onSelect = vi.fn();
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    try {
      act(() =>
        root.render(
          <CanvasSpatialPlot
            model={model}
            size="bigCube"
            locale="en"
            messages={messages}
            onSelect={onSelect}
          />,
        ),
      );
      const squares = el.querySelectorAll<HTMLElement>("[data-canvas-tip]");
      expect(squares).toHaveLength(50);
      expect(squares[0]?.parentElement?.style.gridTemplateColumns).toContain(
        "repeat(10,",
      );
      act(() => squares[0]?.click());
      expect(onSelect).toHaveBeenCalledWith({
        kind: "category",
        field: ref("c"),
        values: [value("A")],
      });
    } finally {
      act(() => root.unmount());
      el.remove();
    }
  });

  it("names each radar series in a legend only when there are several", () => {
    const several = draw(
      "radar",
      { dimension: [ref("c")], value: [ref("v")], series: [ref("s")] },
      "bigCube",
    );
    expect(several).toContain(">x</span>");
    expect(several).toContain(">y</span>");
    const single = draw(
      "radar",
      { dimension: [ref("c")], value: [ref("v")] },
      "bigCube",
      three,
    );
    expect(single).not.toContain(">x</span>");
  });

  it("keeps the query's row order in a table, shaded by share", () => {
    const bindings = { dimensions: [ref("c")], measures: [ref("v")] };
    const table = draw("table", bindings, "cube", three);
    // A 3, B 1, C 4 of 8, as the query returned them.
    expect(table).toContain("background-size:50.00% 100%");
    expect(table).toContain("background-size:37.50% 100%");
    expect(table).toContain("background-size:12.50% 100%");
    expect(table.indexOf(">A<")).toBeLessThan(table.indexOf(">B<"));
    expect(table.indexOf(">B<")).toBeLessThan(table.indexOf(">C<"));
    expect(table).toContain("text-right font-mono");
    // The fixed card layout: no column sized to its content.
    expect(table).not.toContain("w-px");
    // Beside one figure a narrow card's labels give way, so the figure shows.
    const least = (html: string) =>
      Number(/--canvas-table-min:([\d.]+)rem/.exec(html)?.[1]);
    expect(least(table)).toBeLessThanOrEqual(11);
    expect(least(draw("table", bindings, "bigCube", three))).toBeGreaterThan(
      least(table),
    );
    // A long figure gets the room it needs, and still fits a narrow card.
    const long = three.map((row) => ({
      ...row,
      values: {
        ...row.values,
        v: { kind: "value" as const, value: 1_234_567 },
      },
    }));
    const wide = least(draw("table", bindings, "cube", long));
    expect(wide).toBeGreaterThan(least(table));
    expect(wide).toBeLessThanOrEqual(11);
    const plain = draw("table", bindings, "cube", three, "cube", {
      shading: "hide",
    });
    expect(plain).not.toContain("background-size:");
    // The display limit keeps the top rows of that order.
    const top = draw("table", bindings, "cube", three, "cube", {
      displayLimit: 2,
    });
    expect(top).toContain(">B<");
    expect(top).toContain(">A<");
    expect(top).not.toContain(">C<");
  });

  it("reads table categories as the analysis pages do", () => {
    const country = {
      ...dimension("c"),
      dimensionIdentity: JSON.stringify(["visit", "country"]),
    };
    const rows = ["JP", "FR"].map((code, i) => ({
      key: [value(code)],
      values: { c: value(code), v: value(2 - i) },
    }));
    const model = buildCanvasViewModel(
      presetVisualizationSchema.parse({
        mode: "preset",
        presetId: "table",
        presetVersion: 1,
        bindings: { dimensions: [ref("c")], measures: [ref("v")] },
      }),
      [{ ...share, columns: [country, { ...measure, id: "v" }], rows }],
      [],
      "fat",
    );
    const html = renderToStaticMarkup(
      <CanvasBasicPlot
        model={model}
        size="fat"
        locale="en"
        messages={messages}
      />,
    );
    expect(html).toContain(">Japan<");
    expect(html).toContain(">France<");
    expect(html).not.toContain(">JP<");
  });

  it("gives a longer second text the room a short name leaves", () => {
    const draw = (name: string, to: string, size: "bigCube" | "cube") => {
      const rows = [
        {
          key: [value(name), value(to)],
          values: { c: value(name), d: value(to), v: value(1) },
        },
      ];
      return renderToStaticMarkup(
        <CanvasBasicPlot
          model={buildCanvasViewModel(
            presetVisualizationSchema.parse({
              mode: "preset",
              presetId: "table",
              presetVersion: 1,
              bindings: {
                dimensions: [ref("c"), ref("d")],
                measures: [ref("v")],
              },
            }),
            [
              {
                ...share,
                columns: [
                  dimension("c"),
                  dimension("d"),
                  { ...measure, id: "v" },
                ],
                rows,
              },
            ],
            [],
            size,
          )}
          size={size}
          locale="en"
          messages={messages}
        />,
      );
    };
    const long = "https://docs.example.net/getting-started";
    const short = "thead_th:first-child]:w-";
    expect(draw("docs", long, "bigCube")).toContain(`${short}24`);
    // The header's own narrow width is not left on the longer one.
    expect(draw("docs", long, "bigCube")).toMatch(/<th[^>]* w-auto/);
    expect(draw("docs-home", long, "bigCube")).toContain(`${short}24`);
    expect(draw("docs-and-home", long, "bigCube")).toContain(`${short}36`);
    // Two long ones share the room, and so do two short ones.
    expect(draw(long, `${long}/more`, "bigCube")).not.toContain(short);
    expect(draw("docs", "en", "bigCube")).not.toContain(short);
    expect(draw("docs", "en", "bigCube")).not.toMatch(/<th[^>]* w-auto/);
    expect(draw("docs", long, "cube")).not.toContain(short);
  });

  it("shows a property's values the way the card chooses", () => {
    const property = {
      ...dimension("c"),
      dimensionIdentity: JSON.stringify(["property", "cc", "string"]),
    };
    const rows = ["JP"].map((code) => ({
      key: [value(code)],
      values: { c: value(code), v: value(1) },
    }));
    const draw = (valueDisplay?: string) =>
      renderToStaticMarkup(
        <CanvasBasicPlot
          model={buildCanvasViewModel(
            presetVisualizationSchema.parse({
              mode: "preset",
              presetId: "table",
              presetVersion: 1,
              bindings: { dimensions: [ref("c")], measures: [ref("v")] },
              overrides: valueDisplay
                ? [{ ref: ref("c"), style: { valueDisplay } }]
                : [],
            }),
            [{ ...share, columns: [property, { ...measure, id: "v" }], rows }],
            [],
            "fat",
          )}
          size="fat"
          locale="en"
          messages={messages}
        />,
      );
    expect(draw()).toContain(">JP<");
    expect(draw("country")).toContain(">Japan<");
  });

  it("reads chart categories as the analysis pages do", () => {
    const country = { ...dimension("c"), dimensionIdentity: "geo.country" };
    const rows = ["JP", "FR"].map((code, i) => ({
      key: [value(code)],
      values: { c: value(code), v: value(2 - i) },
    }));
    const datasets = [
      {
        ...share,
        columns: [country, { ...measure, id: "v" }],
        rows,
        totals: { v: value(3) },
      },
    ];
    const draw = (presetId: string, bindings: object) =>
      renderToStaticMarkup(
        <CanvasBasicPlot
          model={buildCanvasViewModel(
            presetVisualizationSchema.parse({
              mode: "preset",
              presetId,
              presetVersion: 1,
              bindings,
            }),
            datasets,
            [],
            "fat",
          )}
          size="fat"
          locale="en"
          messages={messages}
        />,
      );
    const donut = draw("donut", {
      category: [ref("c")],
      weight: [ref("v")],
    });
    expect(donut).toContain(">Japan<");
    expect(donut).not.toContain(">JP<");
    // Axes, tooltips and other legends read the same text.
    const model = buildCanvasViewModel(
      presetVisualizationSchema.parse({
        mode: "preset",
        presetId: "category-bar",
        presetVersion: 1,
        bindings: { category: [ref("c")], value: [ref("v")] },
      }),
      datasets,
      [],
      "fat",
    );
    const [field] = model.roles.category ?? [];
    expect(label({ model, locale: "en" }, field, rows[0]!)).toBe("Japan");
  });

  it("names a report's keys by its display labels, as V1 did", () => {
    const site = { ...dimension("c"), dimensionIdentity: "site" };
    const label = { ...dimension("label"), semanticType: "display-label" };
    const rows = [
      ["demo-site-001", "Corporate Website"],
      ["demo-site-002", "Store"],
    ].map(([id, name], i) => ({
      key: [value(id)],
      values: { c: value(id), label: value(name), v: value(2 - i) },
    }));
    const draw = (columns: readonly DatasetColumn[]) =>
      renderToStaticMarkup(
        <CanvasBasicPlot
          model={buildCanvasViewModel(
            presetVisualizationSchema.parse({
              mode: "preset",
              presetId: "table",
              presetVersion: 1,
              bindings: { dimensions: [ref("c")], measures: [ref("v")] },
            }),
            [{ ...share, columns, rows }],
            [],
            "fat",
          )}
          size="fat"
          locale="en"
          messages={messages}
        />,
      );
    const named = draw([site, label, { ...measure, id: "v" }]);
    expect(named).toContain(">Corporate Website<");
    expect(named).not.toContain(">demo-site-001<");
    // A second dimension makes the label no longer name the row's key.
    const crossed = draw([
      site,
      label,
      dimension("s"),
      { ...measure, id: "v" },
    ]);
    expect(crossed).toContain(">demo-site-001<");
  });
});
