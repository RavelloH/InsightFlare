import { useMemo, useState } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import {
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceArea,
  XAxis,
  YAxis,
} from "recharts";

import {
  CHART_COMPARISON_DASH,
  CHART_GRID,
  CHART_MIN_TICK_GAP,
  CHART_STROKE_WIDTH,
  CHART_TICK,
  chartActiveDot,
  type ChartLegendItem,
  chartPlotMargin,
  ChartTooltipBox,
  type ChartTooltipRow,
  useChartAnimation,
} from "../charts/chart-chrome";
import { SVG_MARK_GAP } from "../charts/chart-svg-kit";
import { canvasAxisWidth, CanvasChartFrame } from "./plot-kit";

/**
 * Histogram, CDF and density charts of the Canvas, props only: the app reads
 * the bins, formats the tooltips and resolves colours.
 *
 * Unstable: part of the canvas-charts entry point, not covered by semver.
 */

interface Axis {
  readonly domain: [number, number];
  readonly ticks: number[];
}

export interface CanvasDistributionBin {
  readonly group: string;
  readonly first: number;
  readonly last: number;
  readonly height: number;
}

/** One hover stop: a bin's middle or a sample point, across every group. */
export interface CanvasDistributionRow {
  readonly x: number;
  readonly title: string;
  /** Plotted height per group key. */
  readonly values: Readonly<Record<string, number>>;
  /**
   * The tooltip rows, already formatted: for each group present at this
   * stop its value, then its previous-period rows under the comparison.
   */
  readonly tip: readonly ChartTooltipRow[];
}

export interface CanvasDistributionScene {
  readonly mode: "histogram" | "cdf" | "density";
  /** Bins are drawn as areas, steps and lines as one line per group. */
  readonly shape: "bins" | "step" | "line";
  /** The colour a group falls back to when it has none. */
  readonly primary: string;
  readonly groups: readonly {
    readonly key: string;
    readonly name: string;
    readonly color: string;
    /** The group's previous-period colour (the comparison gold). */
    readonly reference: string;
    /** Where a step curve leaves zero. */
    readonly start?: number;
  }[];
  readonly bins: readonly CanvasDistributionBin[];
  readonly rows: readonly CanvasDistributionRow[];
  /**
   * The header's previous period, matched to the current groups: bins drawn
   * as gold dashed outlines, lines and steps as gold dashed lines. Null when
   * nothing is compared.
   */
  readonly reference: {
    readonly bins: readonly CanvasDistributionBin[];
    readonly rows: readonly {
      readonly x: number;
      readonly values: Readonly<Record<string, number>>;
    }[];
  } | null;
  readonly xAxis: Axis;
  readonly yAxis: Axis;
  readonly xFormat: (value: number) => string;
  readonly yFormat: (value: number) => string;
  readonly xName?: string;
  readonly yName?: string;
  /** Groups left out, shown as "+N" after the legend. */
  readonly more?: number;
  /** Already formatted, such as how many samples fall outside the bins. */
  readonly note?: string;
}

export interface CanvasDistributionChartProps {
  readonly scene: CanvasDistributionScene;
  /** Both axes are values, so both show only on big cards. */
  readonly showAxes: boolean;
  readonly legend: readonly ChartLegendItem[];
}

function DistributionPlot({
  scene,
  showAxes,
}: {
  readonly scene: CanvasDistributionScene;
  readonly showAxes: boolean;
}) {
  const animation = useChartAnimation();
  const [active, setActive] = useState<number | null>(null);
  const lines = scene.shape !== "bins" && scene.reference;
  const data = useMemo(() => {
    const byPoint = new Map<number, Record<string, number>>(
      scene.rows.map((row) => [row.x, { x: row.x, ...row.values }]),
    );
    // Lines and steps carry last period as extra keys on the same x axis.
    if (scene.shape !== "bins")
      for (const row of scene.reference?.rows ?? []) {
        const point = byPoint.get(row.x) ?? { x: row.x };
        for (const [key, value] of Object.entries(row.values))
          point[`${key}Reference`] = value;
        byPoint.set(row.x, point);
      }
    if (scene.shape === "step")
      for (const { key, start } of scene.groups) {
        if (start === undefined) continue;
        byPoint.set(start, { x: start, ...byPoint.get(start), [key]: 0 });
      }
    return [...byPoint.values()].sort((a, b) => (a.x ?? 0) - (b.x ?? 0));
  }, [scene]);
  const byX = useMemo(
    () => new Map(scene.rows.map((row) => [row.x, row])),
    [scene],
  );
  const colors = useMemo(
    () => new Map(scene.groups.map((group) => [group.key, group.color])),
    [scene],
  );
  const gold = useMemo(
    () => new Map(scene.groups.map((group) => [group.key, group.reference])),
    [scene],
  );
  const activeX = active == null ? undefined : data[active]?.x;
  const activeRow = activeX === undefined ? undefined : byX.get(activeX);
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart
        data={data}
        // Room for half of the top tick, so the even thinning below never
        // has to drop it and skip most of the axis.
        // The right side holds half of the last x tick's label.
        margin={{
          ...chartPlotMargin(showAxes, 12),
          ...(showAxes ? { right: 24 } : {}),
        }}
        onMouseMove={(state) =>
          setActive(
            typeof state?.activeTooltipIndex === "number"
              ? state.activeTooltipIndex
              : null,
          )
        }
        onMouseLeave={() => setActive(null)}
      >
        {showAxes ? <CartesianGrid {...CHART_GRID} /> : null}
        <XAxis
          type="number"
          dataKey="x"
          hide={!showAxes}
          domain={scene.xAxis.domain}
          ticks={scene.xAxis.ticks}
          tickFormatter={scene.xFormat}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
          interval="equidistantPreserveStart"
          minTickGap={CHART_MIN_TICK_GAP}
        />
        <YAxis
          type="number"
          hide={!showAxes}
          domain={scene.yAxis.domain}
          ticks={scene.yAxis.ticks}
          tickFormatter={scene.yFormat}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
          width={canvasAxisWidth(scene.yAxis.ticks.map(scene.yFormat))}
          // Thin a short axis in even steps that keep the zero line labelled.
          interval="equidistantPreserveStart"
          minTickGap={4}
        />
        <ChartTooltip
          cursor={false}
          content={({ active: shown, label: x }) => {
            const row = byX.get(Number(x));
            return shown && row ? (
              <ChartTooltipBox title={row.title} rows={[...row.tip]} />
            ) : null;
          }}
        />
        {scene.shape === "bins"
          ? scene.bins.map((bin) => {
              const outlined = bin.group !== scene.groups[0]?.key;
              const lit = activeRow
                ? bin.group in activeRow.values &&
                  activeRow.x === (bin.first + bin.last) / 2
                : false;
              return (
                <ReferenceArea
                  key={`${bin.group}:${bin.first}:${bin.last}`}
                  x1={bin.first}
                  x2={bin.last}
                  y1={0}
                  y2={bin.height}
                  fill={colors.get(bin.group) ?? scene.primary}
                  // Solid bins; the hovered one stays solid while the rest dim.
                  // Overlapping groups: only the first is filled, the others
                  // are outlines, so close colours never blend into one.
                  fillOpacity={
                    outlined ? (lit ? 0.3 : 0) : activeRow && !lit ? 0.6 : 1
                  }
                  // A filled group keeps a thin card-coloured seam between bins.
                  stroke={
                    outlined
                      ? (colors.get(bin.group) ?? scene.primary)
                      : SVG_MARK_GAP
                  }
                  strokeWidth={outlined ? CHART_STROKE_WIDTH : 1}
                  ifOverflow="visible"
                />
              );
            })
          : null}
        {scene.shape === "bins"
          ? scene.reference?.bins.map((bin) => (
              <ReferenceArea
                key={`reference:${bin.group}:${bin.first}:${bin.last}`}
                data-canvas-reference
                x1={bin.first}
                x2={bin.last}
                y1={0}
                y2={bin.height}
                fill="none"
                stroke={gold.get(bin.group) ?? scene.primary}
                strokeWidth={CHART_STROKE_WIDTH}
                strokeDasharray={CHART_COMPARISON_DASH}
                ifOverflow="visible"
              />
            ))
          : null}
        {lines
          ? scene.groups.map((group) => (
              <Line
                key={`${group.key}Reference`}
                dataKey={`${group.key}Reference`}
                type={scene.shape === "step" ? "stepAfter" : "linear"}
                stroke={gold.get(group.key)}
                strokeWidth={CHART_STROKE_WIDTH}
                strokeDasharray={CHART_COMPARISON_DASH}
                connectNulls
                dot={false}
                activeDot={false}
                legendType="none"
                {...animation}
              />
            ))
          : null}
        {scene.groups.map((group) =>
          scene.shape === "bins" ? (
            // Invisible series so the tooltip follows the bins.
            <Line
              key={group.key}
              dataKey={group.key}
              stroke="none"
              dot={false}
              activeDot={false}
              legendType="none"
              isAnimationActive={false}
            />
          ) : (
            <Line
              key={group.key}
              dataKey={group.key}
              name={group.name}
              type={scene.shape === "step" ? "stepAfter" : "linear"}
              stroke={group.color}
              strokeWidth={CHART_STROKE_WIDTH}
              connectNulls
              dot={
                scene.shape === "step"
                  ? ({ key, cx, cy, payload }) =>
                      // The zero the curve rises from is not a reading, and a
                      // dot there would be cut by the card's edge.
                      payload.x === group.start ||
                      typeof cx !== "number" ||
                      typeof cy !== "number" ? (
                        <g key={key} />
                      ) : (
                        <circle
                          key={key}
                          cx={cx}
                          cy={cy}
                          r={2}
                          fill={group.color}
                          stroke={group.color}
                        />
                      )
                  : false
              }
              activeDot={chartActiveDot(group.color)}
              {...animation}
            />
          ),
        )}
      </ComposedChart>
    </ChartContainer>
  );
}

/** Histograms, CDFs and densities on the shared Recharts chrome. */
export function CanvasDistributionChart({
  scene,
  showAxes,
  legend,
}: CanvasDistributionChartProps) {
  return (
    <CanvasChartFrame
      // A flush plot has no ticks for a title to explain.
      xName={showAxes ? scene.xName : undefined}
      yName={scene.yName}
      legend={legend}
      more={scene.more}
      flush={!showAxes}
    >
      <DistributionPlot scene={scene} showAxes={showAxes} />
      {scene.note ? (
        <p className="truncate px-2 text-right text-[11px] text-muted-foreground">
          {scene.note}
        </p>
      ) : null}
    </CanvasChartFrame>
  );
}
