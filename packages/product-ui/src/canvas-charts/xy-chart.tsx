import { useState } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import {
  CartesianGrid,
  ReferenceLine,
  Scatter,
  ScatterChart,
  XAxis,
  YAxis,
  ZAxis,
} from "recharts";

import {
  CHART_COMPARISON_DASH,
  CHART_GRID,
  CHART_MIN_TICK_GAP,
  CHART_TICK,
  type ChartLegendItem,
  chartPlotMargin,
  ChartTooltipBox,
  type ChartTooltipRow,
  useChartAnimation,
} from "../charts/chart-chrome";
import { canvasAxisWidth, CanvasChartFrame } from "./plot-kit";

/**
 * Scatter and bubble charts of the Canvas, props only: the app groups the
 * points, formats the tooltips and resolves colours.
 *
 * Unstable: part of the canvas-charts entry point, not covered by semver.
 */

/** Largest bubble: radius 10px, as on the hand-drawn plots before. */
export const CANVAS_XY_MAX_AREA = Math.PI * 100;
/** A plain scatter point: radius 3px. */
export const CANVAS_XY_POINT_AREA = Math.PI * 9;

export type CanvasXyShape = "circle" | "square" | "triangle" | "diamond";

/** Beyond this many, previous positions show for the hovered point only. */
const MAX_GHOSTS = 30;

export interface CanvasXyRow {
  readonly label: string;
  readonly value: string;
  /** The same measure in the header's previous period, then its change. */
  readonly reference?: readonly ChartTooltipRow[];
}

export interface CanvasXyPoint {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  /** Mark area in px², proportional to the size measure. */
  readonly area: number;
  readonly title: string;
  readonly rows: readonly CanvasXyRow[];
  /** Where the point sat in the previous period. */
  readonly prior?: {
    readonly x: number;
    readonly y: number;
    readonly area: number;
  };
}

export interface CanvasXyGroup {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly shape: CanvasXyShape;
  readonly points: readonly CanvasXyPoint[];
}

export interface CanvasXyScene {
  /** The colour of points that carry no group colour. */
  readonly primary: string;
  readonly groups: readonly CanvasXyGroup[];
  readonly x: { domain: [number, number]; ticks: number[] };
  readonly y: { domain: [number, number]; ticks: number[] };
  readonly formatX: (value: number) => string;
  readonly formatY: (value: number) => string;
  readonly xName?: string;
  readonly yName?: string;
  readonly shown: readonly [number, number];
  readonly legend: readonly ChartLegendItem[];
  /** Legend groups left out, shown as "+N". */
  readonly more?: number;
  /** The colour of the previous period's marks. */
  readonly referenceColor?: string;
}

export interface CanvasXyChartProps {
  readonly scene: CanvasXyScene;
  /** Bubbles are drawn a little translucent; scatter points are solid. */
  readonly bubble: boolean;
  /** Both axes are values, so both show only on big cards. */
  readonly showAxes: boolean;
}

/** Scatter and bubble presets on the shared Recharts chart chrome. */
export function CanvasXyChart({ scene, bubble, showAxes }: CanvasXyChartProps) {
  const animation = useChartAnimation();
  const width = canvasAxisWidth(scene.y.ticks.map(scene.formatY));
  const [hovered, setHovered] = useState<string | null>(null);
  const compared = scene.groups.flatMap((group) =>
    group.points.flatMap((point) =>
      point.prior ? [{ point, prior: point.prior, shape: group.shape }] : [],
    ),
  );
  const ghosts =
    compared.length > MAX_GHOSTS
      ? compared.filter(({ point }) => point.key === hovered)
      : compared;
  const gold = scene.referenceColor ?? scene.primary;
  return (
    <CanvasChartFrame
      xName={scene.xName}
      yName={scene.yName}
      legend={scene.legend}
      more={scene.more}
      shown={scene.shown}
      flush={!showAxes}
    >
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
            domain={[0, CANVAS_XY_MAX_AREA]}
            range={[0, CANVAS_XY_MAX_AREA]}
          />
          <ChartTooltip
            cursor={false}
            content={({ active, payload }) => {
              // A previous-period mark reads as the point it came from.
              const item = payload?.[0]?.payload as
                (CanvasXyPoint & { of?: CanvasXyPoint }) | undefined;
              const point = item?.of ?? item;
              const group = scene.groups.find(({ points }) =>
                point ? points.includes(point) : false,
              );
              return active && point ? (
                <ChartTooltipBox
                  title={point.title}
                  rows={point.rows.flatMap((row, index) => [
                    {
                      key: String(index),
                      label: row.label,
                      value: row.value,
                      color: group?.color ?? scene.primary,
                    },
                    ...(row.reference ?? []),
                  ])}
                />
              ) : null;
            }}
          />
          {ghosts.map(({ point, prior }) => (
            <ReferenceLine
              key={`line:${point.key}`}
              data-canvas-reference
              segment={[
                { x: prior.x, y: prior.y },
                { x: point.x, y: point.y },
              ]}
              stroke={gold}
              strokeDasharray={CHART_COMPARISON_DASH}
              strokeOpacity={0.55}
            />
          ))}
          {ghosts.map(({ point, prior, shape }) => (
            <Scatter
              key={`prior:${point.key}`}
              data={[{ ...prior, of: point }]}
              shape={shape}
              fill="transparent"
              stroke={gold}
              strokeWidth={1.5}
              legendType="none"
              isAnimationActive={false}
              onMouseEnter={() => setHovered(point.key)}
              onMouseLeave={() => setHovered(null)}
            />
          ))}
          {scene.groups.map((group) => (
            <Scatter
              key={group.key}
              onMouseEnter={(item: { payload?: CanvasXyPoint }) =>
                setHovered(item.payload?.key ?? null)
              }
              onMouseLeave={() => setHovered(null)}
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
    </CanvasChartFrame>
  );
}
