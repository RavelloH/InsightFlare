import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  CHART_ANIMATION_MS,
  CHART_GRID,
  CHART_TICK,
  chartActiveDot,
  chartAnimation,
  chartDurationScale,
  chartFitDomain,
  chartGradientDefs,
  chartGradientId,
  chartGradientOpacity,
  ChartLegend,
  ChartLegendSwatch,
  chartReferenceRows,
  chartShowsAxes,
  ChartTooltipBox,
  chartValueUnit,
  chartZeroBaseline,
  formatChartTick,
  useChartAnimation,
} from "@/components/dashboard/custom-dashboards/canvas-chart-chrome";
import { durationFormat } from "@/lib/dashboard/format";

const reducedMotion = vi.hoisted(() => ({ value: null as boolean | null }));

vi.mock("motion/react", () => ({
  useReducedMotion: () => reducedMotion.value,
}));

const NBSP = "\u00a0";

describe("Canvas V1 chart chrome constants", () => {
  it("matches the V1 time-series card look", () => {
    expect(CHART_TICK).toEqual({
      fill: "var(--color-muted-foreground)",
      fontSize: 11,
    });
    expect(CHART_GRID).toEqual({
      vertical: false,
      strokeDasharray: "3 3",
      stroke: "var(--color-border)",
    });
    expect(chartActiveDot("red")).toEqual({ r: 2, stroke: "red", fill: "red" });
  });

  it("shows axes only on big cards or when expanded", () => {
    expect(chartShowsAxes("cube")).toBe(false);
    expect(chartShowsAxes("fat")).toBe(false);
    expect(chartShowsAxes("tall")).toBe(false);
    expect(chartShowsAxes("bigCube")).toBe(true);
    expect(chartShowsAxes("fat", true)).toBe(true);
  });

  it("animates for 280 ms unless reduced motion is requested", () => {
    expect(chartAnimation(false)).toEqual({
      isAnimationActive: true,
      animationDuration: CHART_ANIMATION_MS,
    });
    expect(chartAnimation(true).isAnimationActive).toBe(false);
    let seen: ReturnType<typeof useChartAnimation> | undefined;
    function Probe() {
      seen = useChartAnimation();
      return null;
    }
    renderToStaticMarkup(<Probe />);
    expect(seen).toEqual({ isAnimationActive: true, animationDuration: 280 });
  });

  it("turns animation off when the system prefers reduced motion", () => {
    reducedMotion.value = true;
    let seen: ReturnType<typeof useChartAnimation> | undefined;
    function Probe() {
      seen = useChartAnimation();
      return null;
    }
    try {
      renderToStaticMarkup(<Probe />);
      expect(seen?.isAnimationActive).toBe(false);
    } finally {
      reducedMotion.value = null;
    }
  });
});

describe("Canvas chart gradients", () => {
  it("uses the V1 single and multi-series stops, and denser stacked stops", () => {
    expect(chartGradientOpacity(1)).toEqual([0.36, 0.02]);
    expect(chartGradientOpacity(3)).toEqual([0.2, 0.02]);
    expect(chartGradientOpacity(3, true)).toEqual([0.72, 0.42]);
  });

  it("builds SVG-safe ids and vertical gradients", () => {
    expect(chartGradientId(":r1:", "series0-1")).toBe("r1-series0-1");
    const html = renderToStaticMarkup(
      <svg>{chartGradientDefs([{ id: "g-a", color: "red" }], 1)}</svg>,
    );
    expect(html).toContain(
      '<linearGradient id="g-a" x1="0" y1="0" x2="0" y2="1">',
    );
    expect(html).toContain('stop-color="red" stop-opacity="0.36"');
    expect(html).toContain('stop-opacity="0.02"');
  });
});

describe("Canvas chart tooltip and legend", () => {
  it("renders the design-system tooltip box with swatches and mono values", () => {
    const html = renderToStaticMarkup(
      <ChartTooltipBox
        title="Dec 14"
        rows={[{ key: "a", label: "Visitors", color: "blue", value: "1,234" }]}
      />,
    );
    // Same frame as the UI kit's ChartTooltipContent, so Recharts and SVG
    // cards show one tooltip.
    expect(html).toContain(
      "grid min-w-32 items-start gap-1.5 rounded-none border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl",
    );
    expect(html).toContain(
      'class="inline-block size-[0.833em] shrink-0 rounded-none" style="background:blue"',
    );
    expect(html).toContain(
      '<span class="font-mono font-medium text-foreground tabular-nums">1,234</span>',
    );
    expect(html).toContain(">Dec 14<");
  });

  it("draws squares for series and a dashed line for comparison", () => {
    const square = renderToStaticMarkup(
      <ChartLegendSwatch color="red" opacity={0.5} />,
    );
    expect(square).toContain("size-2");
    expect(square).toContain("background:red;opacity:0.5");
    expect(
      renderToStaticMarkup(<ChartLegendSwatch color="red" dashed />),
    ).toContain("border-top:2px dashed red");
    expect(
      renderToStaticMarkup(<ChartLegendSwatch color="red" line />),
    ).toContain("border-top:2px solid red");
  });

  it("renders a static legend, an overflow count, and nothing when empty", () => {
    expect(renderToStaticMarkup(<ChartLegend items={[]} />)).toBe("");
    const html = renderToStaticMarkup(
      <ChartLegend
        items={[{ key: "a", label: "Alpha", color: "red" }]}
        more={2}
        attributes={{ "data-test-legend": "x" }}
      />,
    );
    expect(html).toContain('role="list"');
    expect(html).toContain('data-test-legend="x"');
    expect(html).toContain(
      "px-2 text-xs text-muted-foreground w-full shrink-0 pt-2",
    );
    // Before measuring, entries sit at their natural width in a centred wrap.
    expect(html).toContain("flex w-full flex-wrap justify-center gap-x-4");
    expect(html).toContain("flex justify-center flex-none");
    expect(html).not.toContain("<button");
    expect(html).toContain(">+2</div>");
  });

  it("packs measured entries, icons included, into balanced rows", () => {
    // Each entry measures its label length times 10px, plus 40px for content.
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const width =
          (this.textContent?.length ?? 0) * 10 +
          (this.querySelector("[data-icon]") ? 40 : 0);
        return { width } as DOMRect;
      });
    let resize = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    let listWidth = 296;
    const client = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute("role") === "list" ? listWidth : 0;
      });
    const host = document.createElement("div");
    const root = createRoot(host);
    const items = ["aaaa", "bbbb", "cccc", "dddd", "eeee"].map((label) => ({
      key: label,
      label,
      color: "red",
      content:
        label === "eeee" ? (
          <span>
            <i data-icon />
            {label}
          </span>
        ) : undefined,
    }));
    act(() => root.render(<ChartLegend items={items} />));
    const rows = () =>
      Array.from(
        host.querySelectorAll('[role="presentation"]'),
        (row) => row.children.length,
      );
    // Five 40px entries and 16px gaps take 264px of the 280px inside; the
    // icon makes the last 80px, so they balance over two rows.
    expect(rows()).toEqual([3, 2]);
    const first = host.querySelector<HTMLElement>("[data-chart-legend-entry]");
    expect(first?.style.flex).toBe("1 1 40px");
    expect(first?.className).toContain("min-w-0");
    // A wider list only re-packs the widths it already measured.
    listWidth = 416;
    rect.mockClear();
    act(() => resize());
    expect(rect).not.toHaveBeenCalled();
    expect(rows()).toEqual([5]);
    act(() => root.unmount());
    rect.mockRestore();
    client.mockRestore();
    vi.unstubAllGlobals();
  });

  it("toggles series through pressed legend buttons", () => {
    const onToggle = vi.fn();
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() =>
      root.render(
        <ChartLegend
          items={[
            { key: "a", label: "Alpha", color: "red" },
            { key: "b", label: "Beta", color: "blue", pressed: false },
          ]}
          onToggle={onToggle}
        />,
      ),
    );
    const buttons = host.querySelectorAll("button");
    expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(buttons[0]?.className).not.toContain("opacity-50");
    expect(buttons[1]?.getAttribute("aria-pressed")).toBe("false");
    expect(buttons[1]?.className).toContain("opacity-50");
    act(() => buttons[1]?.click());
    expect(onToggle).toHaveBeenCalledWith("b");
    act(() => root.unmount());
  });
});

describe("Canvas chart unit-aware ticks", () => {
  it("derives the tick unit from the column unit and legacy definition", () => {
    expect(chartValueUnit({ unit: "count" })).toBe("count");
    expect(chartValueUnit({ unit: "ratio" })).toBe("ratio");
    expect(chartValueUnit({ unit: "fraction" })).toBe("ratio");
    expect(chartValueUnit({ unit: "percent" })).toBe("percent");
    expect(chartValueUnit({ unit: "%" })).toBe("percent");
    expect(chartValueUnit({ unit: "decimal" })).toBe("decimal");
    expect(
      chartValueUnit({ unit: "ms", aggregation: "traffic.avg-duration" }),
    ).toBe("duration");
    expect(chartValueUnit({ unit: "ms", aggregation: null })).toBe("latency");
    expect(chartValueUnit({ unit: "s" })).toBe("latency");
    expect(chartValueUnit({ unit: "USD" })).toBe("number");
    expect(chartValueUnit({ unit: null })).toBe("number");
    expect(chartDurationScale("s")).toBe(1000);
    expect(chartDurationScale("ms")).toBe(1);
    expect(chartDurationScale("count")).toBe(1);
    expect(chartDurationScale(null)).toBe(1);
  });

  it("formats values like the V1 cards, keeping units on one line", () => {
    expect(formatChartTick("en", "count", 1234.4)).toBe("1,234");
    expect(formatChartTick("en", "count", 120_000)).toBe("120,000");
    expect(formatChartTick("en", "count", 12_345_678)).toBe("12.3M");
    expect(formatChartTick("en", "ratio", 0.472)).toBe("47.2%");
    expect(formatChartTick("en", "percent", 47.2)).toBe("47.2%");
    expect(formatChartTick("en", "decimal", 1.668097824798)).toBe("1.67");
    expect(formatChartTick("en", "number", 0.125)).toBe("0.13");
    expect(formatChartTick("en", "latency", 120.4)).toBe(`120${NBSP}ms`);
    expect(formatChartTick("en", "latency", 2800)).toBe(`2.80${NBSP}s`);
    expect(formatChartTick("zh", "duration", 93_000)).toBe(
      durationFormat("zh", 93_000).replace(/ /g, NBSP),
    );
    expect(formatChartTick("en", "count", Number.NaN)).toBe("NaN");
  });

  it("starts counts at zero and fits other units around their range", () => {
    expect(chartFitDomain([], "ratio")).toEqual([0, "auto"]);
    expect(chartFitDomain([10, 20], "count")).toEqual([0, "auto"]);
    expect(chartFitDomain([-5, 3], "count")).toEqual(["dataMin", "auto"]);
    const [low, high] = chartFitDomain([0.4, 0.5, Number.NaN], "ratio");
    expect(low).toBeCloseTo(0.3625);
    expect(high).toBeCloseTo(0.525);
    const [negLow, negHigh] = chartFitDomain([-10, -5], "number");
    expect(negLow).toBeCloseTo(-11);
    expect(negHigh).toBeCloseTo(-4.5);
    const [flatLow, flatHigh] = chartFitDomain([0, 0], "latency");
    expect(flatLow).toBe(0);
    expect(flatHigh).toBeCloseTo(0.6);
  });

  it("widens a fitted domain to include zero when the axis must start there", () => {
    expect(chartZeroBaseline([0.3625, 0.525])).toEqual([0, 0.525]);
    expect(chartZeroBaseline([-11, -4.5])).toEqual([-11, 0]);
    expect(chartZeroBaseline([-5, 8])).toEqual([-5, 8]);
    expect(chartZeroBaseline(["dataMin", "auto"])).toEqual(["dataMin", "auto"]);
  });

  it("adds the previous value and its change under a compared mark", () => {
    const labels = { previous: "Previous", change: "Change", fresh: "New" };
    const format = (value: number) => String(value);
    expect(
      chartReferenceRows(
        "a",
        120,
        100,
        format,
        labels,
        "gold",
        "higher-better",
      ),
    ).toEqual([
      { key: "a:reference", label: "Previous", color: "gold", value: "100" },
      {
        key: "a:change",
        label: "Change",
        color: "transparent",
        value: "+20.0%",
        tone: "positive",
      },
    ]);
    expect(
      chartReferenceRows("a", 80, 100, format, labels, "gold")[1],
    ).toMatchObject({ value: "-20.0%", tone: "neutral" });
    expect(
      chartReferenceRows("a", 5, undefined, format, labels, "gold"),
    ).toEqual([
      {
        key: "a:change",
        label: "Change",
        color: "transparent",
        value: "New",
        tone: "neutral",
      },
    ]);
    expect(
      chartReferenceRows("a", 0, undefined, format, labels, "gold"),
    ).toEqual([]);
  });
});
