import type { ReactNode } from "react";

import {
  CHART_TICK,
  ChartLegend,
  type ChartLegendItem,
  ChartTooltipBox,
  type ChartValueTone,
} from "./canvas-chart-chrome";
import { padded, type selectCategory } from "./canvas-plot-fields";
import { svgFit, svgNiceTicks, svgTextWidth } from "./canvas-plot-svg-kit";
import type { CanvasPlotProps } from "./canvas-render";
import { HoverHint } from "./hover-hint";

/**
 * Shared frame for the preset plots drawn with Recharts: axis names as 11px
 * muted text, the V1 legend and the "shown/total" note, so every migrated
 * preset reads like the time-series cards.
 */

export interface PlotTip {
  readonly title: string;
  readonly rows: readonly {
    readonly label: string;
    readonly value: string;
    readonly color: string;
    readonly tone?: ChartValueTone;
  }[];
}

/** Nice round ticks over a value domain, padded unless it starts at zero. */
export function plotValueAxis(
  domain: readonly [number, number],
  count: number,
  pad = true,
) {
  const nice = svgNiceTicks(pad ? padded(domain) : domain, count);
  return {
    domain: [nice.domain[0], nice.domain[1]] as [number, number],
    ticks: nice.values,
  };
}

/** Width for a value axis that fits its widest tick label. */
export function plotAxisWidth(labels: readonly string[], max = 80) {
  return Math.round(
    Math.min(
      max,
      Math.max(24, Math.max(0, ...labels.map((t) => svgTextWidth(t))) + 10),
    ),
  );
}

/**
 * Legend items for a card: narrow (compact) cards keep the first four and
 * count the rest as "+N", like the time charts.
 */
export function plotLegend(
  props: Pick<CanvasPlotProps, "density" | "focus">,
  items: readonly ChartLegendItem[],
) {
  const cap = props.density === "compact" && !props.focus ? 4 : 16;
  return {
    legend: items.slice(0, cap),
    more: items.length > cap ? items.length - cap : 0,
  };
}

/** The "no data" or "unsupported" line shown in place of a plot. */
export function PlotEmpty({ props }: { readonly props: CanvasPlotProps }) {
  return (
    <p className="px-4 text-sm text-muted-foreground">
      {props.model.datasets.some(({ rows }) => rows.length)
        ? props.messages.customDashboards.card.unsupported
        : props.messages.common.noData}
    </p>
  );
}

export function PlotFrame({
  xName,
  yName,
  legend = [],
  more = 0,
  shown,
  children,
}: {
  readonly xName?: string;
  readonly yName?: string;
  readonly legend?: readonly ChartLegendItem[];
  /** Legend items left out, shown as "+N". */
  readonly more?: number;
  readonly shown?: readonly [number, number];
  readonly children: ReactNode;
}) {
  // pb-3 keeps the legend 12px off the card edge, as on the time charts.
  return (
    <div className="flex min-h-0 flex-1 flex-col px-2 pb-3">
      {yName ? (
        <p className="truncate px-1 text-[11px] text-muted-foreground">
          {yName}
        </p>
      ) : null}
      {children}
      {xName ? (
        <p className="truncate text-center text-[11px] text-muted-foreground">
          {xName}
        </p>
      ) : null}
      <ChartLegend items={legend} more={more} />
      {shown && shown[0] !== shown[1] ? (
        <p className="text-right text-xs text-muted-foreground">
          {shown[0]}/{shown[1]}
        </p>
      ) : null}
    </div>
  );
}

export type PlotSelection = ReturnType<typeof selectCategory>;

/** Click handler that filters the dashboard by a mark's category. */
export function plotPick(
  props: CanvasPlotProps,
  select: PlotSelection,
): (() => void) | undefined {
  return select && props.onSelect
    ? () =>
        props.onSelect?.({
          kind: "category",
          field: select.field.ref,
          values: [select.value],
        })
    : undefined;
}

/** Tooltip box for a datum that carries its own tip. */
export function PlotTipBox({ tip }: { readonly tip: PlotTip | undefined }) {
  return tip ? (
    <ChartTooltipBox
      title={tip.title}
      rows={tip.rows.map((row, index) => ({ key: String(index), ...row }))}
    />
  ) : null;
}

interface TickProps {
  readonly x?: number;
  readonly y?: number;
  readonly payload?: { readonly value?: unknown };
}

/**
 * Category tick for a vertical category axis: cut to the axis width, with
 * the full label in the design-system tooltip when it was cut.
 */
export function plotCategoryTick(
  width: number,
  labelOf: (value: unknown) => string = (value) => String(value ?? ""),
) {
  return function PlotCategoryTick({ x = 0, y = 0, payload }: TickProps) {
    const text = labelOf(payload?.value);
    const shown = svgFit(text, Math.max(16, width - 8));
    return (
      <HoverHint content={shown !== text ? text : null}>
        <text
          x={x}
          y={y}
          dy={4}
          textAnchor="end"
          fill={CHART_TICK.fill}
          fontSize={CHART_TICK.fontSize}
          aria-label={shown !== text ? text : undefined}
        >
          {shown}
        </text>
      </HoverHint>
    );
  };
}
