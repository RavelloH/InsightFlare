import type { ComponentType, ReactNode } from "react";
import { RiForbidLine, RiInbox2Line } from "@remixicon/react";

import {
  CHART_TICK,
  ChartLegend,
  type ChartLegendItem,
  ChartTooltipBox,
  type ChartValueTone,
} from "../charts/chart-chrome";
import { svgFit, svgNiceTicks, svgTextWidth } from "../charts/chart-svg-kit";
import { HoverHint } from "../charts/hover-hint";

/**
 * Shared frame for the Canvas card charts drawn with Recharts: axis names as
 * 11px muted text, the legend and the "shown/total" note. Props only: the
 * app resolves data, formats and copy before rendering.
 *
 * Unstable: the canvas-charts entry point is not covered by semver yet.
 */

/** A datum's tooltip: a title and coloured rows, already formatted. */
export interface CanvasChartTip {
  readonly title: string;
  readonly rows: readonly {
    readonly label: string;
    readonly value: string;
    readonly color: string;
    readonly tone?: ChartValueTone;
  }[];
}

/**
 * A mark the user can pick to filter by (an opaque token from the app);
 * undefined when the mark filters nothing.
 */
export type CanvasChartSelect = (token: unknown) => void;

/** Pads a value domain by 4% on each side. */
export function canvasPaddedDomain(
  domain: readonly [number, number],
): [number, number] {
  const pad = (domain[1] - domain[0]) * 0.04;
  return [domain[0] - pad, domain[1] + pad];
}

/** Nice round ticks over a value domain, padded unless it starts at zero. */
export function canvasValueAxis(
  domain: readonly [number, number],
  count: number,
  pad = true,
) {
  const nice = svgNiceTicks(pad ? canvasPaddedDomain(domain) : domain, count);
  return {
    domain: [nice.domain[0], nice.domain[1]] as [number, number],
    ticks: nice.values,
  };
}

/** Leave room for the axis title and legend, then one readable line per category. */
export function canvasCategoryRows(height: number) {
  return Math.max(3, Math.floor((height - 72) / 22));
}

/** Width for a value axis that fits its widest tick label. */
export function canvasAxisWidth(labels: readonly string[], max = 80) {
  return Math.round(
    Math.min(
      max,
      Math.max(24, Math.max(0, ...labels.map((t) => svgTextWidth(t))) + 10),
    ),
  );
}

/**
 * Legend items for a card: at most sixteen, with the rest counted as "+N".
 */
export function canvasLegend(items: readonly ChartLegendItem[]) {
  const cap = 16;
  return {
    legend: items.slice(0, cap),
    more: items.length > cap ? items.length - cap : 0,
  };
}

/**
 * A card's notice in place of its content: a muted icon over at most two
 * lines of muted text-xs, centred in the space it is given.
 */
export function CanvasChartNotice({
  icon: Icon,
  text,
}: {
  readonly icon: ComponentType<{ className?: string }>;
  readonly text: string;
}) {
  return (
    <div
      role="status"
      className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-4 text-center text-xs text-muted-foreground"
    >
      <span aria-hidden className="flex shrink-0">
        <Icon className="size-5 opacity-70" />
      </span>
      <span className="line-clamp-2">{text}</span>
    </div>
  );
}

/** The notice shown in place of a plot: no data, or not drawable. */
export function CanvasChartEmpty({
  text,
  unsupported = false,
}: {
  readonly text: string;
  readonly unsupported?: boolean;
}) {
  return (
    <CanvasChartNotice
      icon={unsupported ? RiForbidLine : RiInbox2Line}
      text={text}
    />
  );
}

export function CanvasChartFrame({
  xName,
  yName,
  legend = [],
  more = 0,
  shown,
  flush = false,
  children,
}: {
  readonly xName?: string;
  readonly yName?: string;
  readonly legend?: readonly ChartLegendItem[];
  /** Legend items left out, shown as "+N". */
  readonly more?: number;
  readonly shown?: readonly [number, number];
  /**
   * A plot without axes: it runs to the card's left, right and bottom edges,
   * the text around it keeping its inset.
   */
  readonly flush?: boolean;
  readonly children: ReactNode;
}) {
  const counted = shown && shown[0] !== shown[1];
  const footer = Boolean(xName) || legend.length > 0 || Boolean(counted);
  // pb-3 keeps the legend 12px off the card edge, as on the time charts.
  return (
    <div
      className={`flex min-h-0 flex-1 flex-col ${
        flush ? (footer ? "pb-3" : "") : "px-2 pb-3"
      }`}
    >
      {yName ? (
        <p
          className={`truncate text-[11px] text-muted-foreground ${
            flush ? "px-3" : "px-1"
          }`}
        >
          {yName}
        </p>
      ) : null}
      {children}
      {xName ? (
        <p
          className={`truncate text-center text-[11px] text-muted-foreground ${
            flush ? "px-2" : ""
          }`}
        >
          {xName}
        </p>
      ) : null}
      <ChartLegend
        items={legend}
        more={more}
        trailing={shown && counted ? `${shown[0]}/${shown[1]}` : undefined}
      />
    </div>
  );
}

/** Tooltip box for a datum that carries its own tip. */
export function CanvasChartTipBox({
  tip,
}: {
  readonly tip: CanvasChartTip | undefined;
}) {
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
  /** The axis' length and how many ticks share it (Recharts tick props). */
  readonly width?: number;
  readonly visibleTicksCount?: number;
}

/**
 * A category name under its column: every name shows, cut to its band with
 * the full name on hover, as a row name is cut to the axis width.
 */
export function canvasColumnTick(
  labelOf: (value: unknown) => string = (value) => String(value ?? ""),
) {
  return function CanvasColumnTick({
    x = 0,
    y = 0,
    payload,
    width = 0,
    visibleTicksCount = 1,
  }: TickProps) {
    const text = labelOf(payload?.value);
    const band = width / Math.max(1, visibleTicksCount);
    const shown = svgFit(text, Math.max(16, band - 6));
    return (
      <HoverHint content={shown !== text ? text : null}>
        <text
          x={x}
          y={y}
          dy="0.71em"
          textAnchor="middle"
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

/**
 * Category tick for a vertical category axis: cut to the axis width, with
 * the full label in the design-system tooltip when it was cut.
 */
export function canvasCategoryTick(
  width: number,
  labelOf: (value: unknown) => string = (value) => String(value ?? ""),
) {
  return function CanvasCategoryTick({ x = 0, y = 0, payload }: TickProps) {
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
