import { useMemo } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import {
  CartesianGrid,
  Scatter,
  ScatterChart,
  XAxis,
  YAxis,
  ZAxis,
} from "recharts";

import { createDatasetKey } from "@/lib/analytics/dataset";

import {
  CHART_GRID,
  CHART_MIN_TICK_GAP,
  CHART_TICK,
  ChartLegend,
  type ChartLegendItem,
  chartPlotMargin,
  chartShowsAxes,
  ChartTooltipBox,
  type ChartTooltipRow,
  useChartAnimation,
} from "./canvas-chart-chrome";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryPalette,
  canvasComparisonColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  dataCap,
  label,
  number,
  padded,
  range,
  referenceByRow,
  referenceTipRows,
  role,
  tickText,
  unit,
} from "./canvas-plot-fields";
import { svgNiceTicks, svgTextWidth } from "./canvas-plot-svg-kit";
import type { CanvasPlotProps } from "./canvas-render";
import { canvasFieldValue, sameCanvasDataset } from "./canvas-view-model";

const PRIMARY = resolveCanvasColor();
/** Largest bubble: radius 10px, as on the hand-drawn plots before. */
const MAX_AREA = Math.PI * 100;
/** A plain scatter point: radius 3px. */
const POINT_AREA = Math.PI * 9;
const MAX_LEGEND = 8;

type PointShape = "circle" | "square" | "triangle" | "diamond";

export interface CanvasXyPoint {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  /** Mark area in px², proportional to the size measure. */
  readonly area: number;
  readonly title: string;
  readonly rows: readonly { label: string; value: string }[];
  /** The header's previous period for the y measure, then its change. */
  readonly reference: readonly ChartTooltipRow[];
}

export interface CanvasXyGroup {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly shape: PointShape;
  readonly points: readonly CanvasXyPoint[];
}

export interface CanvasXyScene {
  readonly groups: readonly CanvasXyGroup[];
  readonly x: { domain: [number, number]; ticks: number[] };
  readonly y: { domain: [number, number]; ticks: number[] };
  readonly formatX: (value: number) => string;
  readonly formatY: (value: number) => string;
  readonly xName?: string;
  readonly yName?: string;
  readonly shown: readonly [number, number];
  readonly legend: readonly ChartLegendItem[];
}

function axis(domain: readonly [number, number], count: number) {
  const nice = svgNiceTicks(padded(domain), count);
  return {
    domain: [nice.domain[0], nice.domain[1]] as [number, number],
    ticks: nice.values,
  };
}

/** The scatter and bubble points, grouped by colour so each group is a series. */
export function canvasXyScene(props: CanvasPlotProps): CanvasXyScene | null {
  const xf = role(props, "x"),
    yf = role(props, "y"),
    sf = role(props, "size"),
    cf = role(props, "color"),
    lf = role(props, "label");
  const dataset = sameCanvasDataset([xf, yf, sf, cf, lf]);
  if (!dataset || !xf || !yf) return null;
  const all = dataset.rows.flatMap((row) => {
    const x = number(xf, row),
      y = number(yf, row),
      size = number(sf, row);
    return x == null || y == null || (sf && (size == null || size < 0))
      ? []
      : [{ row, x, y, size }];
  });
  if (!all.length) return null;
  const visible = all.slice(0, dataCap(props, 1000));
  let max = 0;
  for (const each of all) max = Math.max(max, each.size ?? 0);
  const colorOf = cf
    ? canvasCategoryPalette(
        cf.column.dimensionIdentity ?? cf.column.id,
        visible.map(({ row }) => [canvasFieldValue(cf, row)]),
      )
    : null;
  const previous = referenceByRow(props, yf);
  const polarity = canvasMetricPolarity(
    yf,
    props.model.visual,
    props.model.legacy,
  );
  const groups = new Map<string, CanvasXyGroup & { points: CanvasXyPoint[] }>();
  for (const { row, x, y, size } of visible) {
    const area = sf
      ? max && size != null
        ? (size / max) * MAX_AREA
        : 0
      : POINT_AREA;
    // A zero-size bubble is a true zero, not an invented minimum disk.
    if (area === 0) continue;
    const name = cf ? label(props, cf, row) : "";
    const appearance = cf ? colorOf?.([canvasFieldValue(cf, row)]) : null;
    let group = groups.get(name);
    if (!group) {
      group = {
        key: `g${groups.size}`,
        label: name,
        color: appearance?.color ?? PRIMARY,
        shape: appearance?.pointShape ?? "circle",
        points: [],
      };
      groups.set(name, group);
    }
    group.points.push({
      key: createDatasetKey(row.key),
      x,
      y,
      area,
      title: label(props, lf, row) || name,
      rows: [xf, yf, sf, lf ? cf : undefined].flatMap((field) =>
        field
          ? [{ label: field.column.label, value: label(props, field, row) }]
          : [],
      ),
      reference: previous
        ? referenceTipRows(
            props,
            "y",
            y,
            previous.get(createDatasetKey(row.key)),
            canvasComparisonColor(0, 1),
            polarity,
          )
        : [],
    });
  }
  const list = [...groups.values()];
  return {
    groups: list,
    x: axis(range(all.map(({ x }) => x)), 5),
    y: axis(range(all.map(({ y }) => y)), 4),
    formatX: (value) => tickText(props, xf, value),
    formatY: (value) => tickText(props, yf, value),
    xName: unit(xf),
    yName: unit(yf),
    shown: [visible.length, all.length],
    legend:
      cf && list.length > 1
        ? list.slice(0, MAX_LEGEND).map(({ key, label, color }) => ({
            key,
            label,
            color,
          }))
        : [],
  };
}

/** Scatter and bubble presets on the shared Recharts chart chrome. */
export function CanvasXyPlot(props: CanvasPlotProps) {
  const scene = useMemo(() => canvasXyScene(props), [props]);
  const animation = useChartAnimation();
  if (!scene || !scene.groups.length)
    return (
      <p className="px-4 text-sm text-muted-foreground">
        {props.model.datasets.some(({ rows }) => rows.length)
          ? props.messages.customDashboards.card.unsupported
          : props.messages.common.noData}
      </p>
    );
  const width = Math.round(
    Math.min(
      80,
      Math.max(
        24,
        Math.max(...scene.y.ticks.map((v) => svgTextWidth(scene.formatY(v)))) +
          10,
      ),
    ),
  );
  const bubble = props.model.presetId === "bubble";
  // Both axes are values, so both show only on big cards.
  const showAxes = chartShowsAxes(props.size, props.focus);
  return (
    <div className="flex min-h-0 flex-1 flex-col px-2 pb-3">
      {scene.yName ? (
        <p className="truncate px-1 text-[11px] text-muted-foreground">
          {scene.yName}
        </p>
      ) : null}
      <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
        <ScatterChart margin={chartPlotMargin(showAxes, 8)}>
          {showAxes ? <CartesianGrid {...CHART_GRID} /> : null}
          <XAxis
            type="number"
            dataKey="x"
            hide={!showAxes}
            domain={scene.x.domain}
            ticks={scene.x.ticks}
            tickFormatter={scene.formatX}
            tick={CHART_TICK}
            tickLine={false}
            axisLine={false}
            // Thin from the start so the kept ticks stay evenly spaced.
            interval="preserveStart"
            minTickGap={CHART_MIN_TICK_GAP}
          />
          <YAxis
            type="number"
            dataKey="y"
            hide={!showAxes}
            domain={scene.y.domain}
            ticks={scene.y.ticks}
            tickFormatter={scene.formatY}
            tick={CHART_TICK}
            tickLine={false}
            axisLine={false}
            width={width}
          />
          {/* Areas are already in px², so the z scale is the identity. */}
          <ZAxis
            type="number"
            dataKey="area"
            domain={[0, MAX_AREA]}
            range={[0, MAX_AREA]}
          />
          <ChartTooltip
            cursor={false}
            content={({ active, payload }) => {
              const point = payload?.[0]?.payload as CanvasXyPoint | undefined;
              const group = scene.groups.find(({ points }) =>
                point ? points.includes(point) : false,
              );
              return active && point ? (
                <ChartTooltipBox
                  title={point.title}
                  rows={[
                    ...point.rows.map((row, index) => ({
                      key: String(index),
                      label: row.label,
                      value: row.value,
                      color: group?.color ?? PRIMARY,
                    })),
                    ...point.reference,
                  ]}
                />
              ) : null;
            }}
          />
          {scene.groups.map((group) => (
            <Scatter
              key={group.key}
              name={group.label}
              data={group.points as CanvasXyPoint[]}
              fill={group.color}
              fillOpacity={bubble ? 0.72 : 1}
              shape={group.shape}
              {...animation}
            />
          ))}
        </ScatterChart>
      </ChartContainer>
      {scene.xName ? (
        <p className="truncate text-center text-[11px] text-muted-foreground">
          {scene.xName}
        </p>
      ) : null}
      <ChartLegend items={scene.legend} />
      {scene.shown[0] !== scene.shown[1] ? (
        <p className="text-right text-xs text-muted-foreground">
          {scene.shown[0]}/{scene.shown[1]}
        </p>
      ) : null}
    </div>
  );
}
