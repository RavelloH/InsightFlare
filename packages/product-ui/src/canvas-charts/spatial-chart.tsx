import { useId } from "react";

import {
  SVG_AXIS_FILL,
  SVG_AXIS_FONT,
  SVG_LEGEND_CLASS,
  SvgFadeIn,
  svgFit,
  svgHeatColor,
  SvgLegend,
  type SvgLegendItem,
  svgTextWidth,
  type SvgTip,
  SvgTooltipLayer,
  useSvgBox,
  useSvgMotion,
} from "../charts/chart-svg-kit";
import { HoverHint } from "../charts/hover-hint";

/**
 * Matrix heatmap, bubble matrix, 2D histogram, waffle, calendar heatmap and
 * the icicle / mosaic plots, drawn as hand-laid SVG. The app resolves the data
 * and the layout (it knows labels, formats and colours) and hands over a
 * `layout(box)` function; this file measures the box, draws the marks and
 * shows the tooltip, legend and screen-reader table.
 *
 * Unstable: the canvas-charts entry point is not covered by semver yet.
 */

/** Real pixel size of the plot box (the design size before layout and in SSR). */
export interface CanvasSpatialBox {
  readonly width: number;
  readonly height: number;
}

const DESIGN: CanvasSpatialBox = { width: 480, height: 252 };

/** One row of the screen-reader table. */
export interface CanvasSpatialCell {
  readonly key: string;
  readonly label: string;
  readonly exact: string;
}

/** A filled cell; `tip` indexes the drawing's tips. */
export interface CanvasSpatialRect {
  readonly kind: "rect";
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly color: string;
  readonly text: string;
  readonly tip?: number;
  readonly hatch?: boolean;
  readonly opacity?: number;
  /** Dash pattern name of a category colour ("dash", "dot", "dash-dot"). */
  readonly pattern?: string;
  /** Visual gutter between neighbouring cells. */
  readonly gap?: number;
  /** A border marking the cell, such as a previous-period day. */
  readonly outline?: string;
}

/** A bubble over a muted cell. */
export interface CanvasSpatialBubble {
  readonly kind: "bubble";
  readonly key: string;
  readonly tip: number;
  readonly cell: Omit<CanvasSpatialRect, "kind" | "key" | "tip">;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly fill: string;
  readonly fillOpacity?: number;
  /** A missing colour value gets one thin solid ring. */
  readonly ring: boolean;
  /** The previous period's size, drawn as a dashed ring. */
  readonly prior?: { readonly r: number; readonly color: string };
}

/** Name and value printed inside a block when it has room. */
export interface CanvasSpatialLabel {
  readonly kind: "label";
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly name: string;
  readonly value: string;
  /** The signed change against the previous period, if compared. */
  readonly change?: string;
  /** The block's fill, which decides the ink on it. */
  readonly color?: string;
  readonly opacity?: number;
}

export type CanvasSpatialMark =
  CanvasSpatialRect | CanvasSpatialBubble | CanvasSpatialLabel;

export interface CanvasSpatialText {
  readonly key: string;
  readonly x?: number;
  readonly y?: number;
  readonly text: string;
  readonly anchor?: "middle" | "end";
  readonly transform?: string;
  /** Full text for the hover hint (null when nothing was cut); omit for no hint. */
  readonly hint?: string | null;
  readonly mono?: boolean;
}

export interface CanvasSpatialDrawing {
  readonly axes?: {
    /** Value of the data-canvas-spatial-axes attribute, if any. */
    readonly scope?: string;
    readonly fontSize: number;
    readonly texts: readonly CanvasSpatialText[];
  };
  readonly marks: readonly CanvasSpatialMark[];
  readonly tips: readonly SvgTip[];
}

export type CanvasSpatialLegend =
  | {
      readonly kind: "ramp";
      readonly label: string;
      /** Value of the data-canvas-spatial-legend attribute, if any. */
      readonly scope?: string;
      /** Names the previous period's marks. */
      readonly marker?: {
        readonly label: string;
        readonly color: string;
        readonly shape: "ring" | "outline";
      };
      /** Visually hidden, still readable. */
      readonly srOnly?: boolean;
      /** Calendar style: the label is not truncated or shrinkable. */
      readonly plain?: boolean;
      readonly ramp?: { readonly min: string; readonly max: string };
      readonly swatches?: readonly {
        readonly text: string;
        readonly color: string;
        readonly opacity: number;
      }[];
      readonly notes?: readonly string[];
    }
  | {
      readonly kind: "items";
      readonly items: readonly SvgLegendItem[];
      /** Items left out, shown as "+N". */
      readonly more?: number;
      readonly attributes?: Readonly<Record<string, string>>;
    };

export interface CanvasSpatialScene {
  readonly name: string;
  readonly cells: readonly CanvasSpatialCell[];
  readonly legend?: CanvasSpatialLegend;
  /** Lays the marks out for a measured plot box. */
  readonly layout: (box: CanvasSpatialBox) => CanvasSpatialDrawing;
}

const TEXT_ON_MARK = "white";

/** White on a dark block, near black on a pale one. */
export function inkOn(color: string, opacity = 1) {
  // A faded block shows the card through it.
  return opacity < 0.6
    ? "var(--foreground)"
    : `oklch(from ${color} clamp(0.25, (0.72 - l) * 1000, 1) 0 0)`;
}

function strokeDash(pattern: string | undefined) {
  return pattern === "dash"
    ? "5 2"
    : pattern === "dot"
      ? "1 2"
      : pattern === "dash-dot"
        ? "5 2 1 2"
        : undefined;
}

function LayoutRect({
  x,
  y,
  width,
  height,
  color,
  text,
  tip,
  hatch,
  opacity,
  pattern: dash,
  gap = 1,
}: Omit<CanvasSpatialRect, "kind" | "key">) {
  const pattern = useId();
  const inset = Math.min(gap / 2, width / 4, height / 4);
  if (!(width > 0 && height > 0)) return null;
  return (
    <g data-canvas-tip={tip}>
      {hatch && (
        <defs>
          <pattern
            id={pattern}
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
          >
            <path d="M0 5L5 0" stroke="var(--color-border)" />
          </pattern>
        </defs>
      )}
      <rect
        role="img"
        aria-label={text}
        x={x + inset}
        y={y + inset}
        width={Math.max(0.5, width - inset * 2)}
        height={Math.max(0.5, height - inset * 2)}
        fill={hatch ? `url(#${pattern})` : color}
        fillOpacity={opacity}
        strokeDasharray={strokeDash(dash)}
        stroke={dash || hatch ? "var(--color-border)" : undefined}
        strokeWidth={dash || hatch ? 0.8 : undefined}
        className="transition-[opacity] hover:opacity-80"
      />
    </g>
  );
}

function BlockLabel({
  x,
  y,
  width,
  height,
  name,
  value,
  change,
  color,
  opacity,
}: Omit<CanvasSpatialLabel, "kind" | "key">) {
  if (width < 36 || height < 18) return null;
  const budget = width - 10;
  return (
    <text
      aria-hidden="true"
      x={x + 5}
      y={y + 14}
      fill={TEXT_ON_MARK}
      style={color ? { fill: inkOn(color, opacity) } : undefined}
      fontSize={SVG_AXIS_FONT}
      pointerEvents="none"
    >
      <tspan fontWeight={500}>{svgFit(name, budget)}</tspan>
      {height >= 34 ? (
        <tspan x={x + 5} dy={14} fillOpacity={0.85} className="font-mono">
          {svgFit(value, budget)}
        </tspan>
      ) : null}
      {change && height >= 50 && svgTextWidth(change) <= budget ? (
        <tspan
          data-canvas-reference
          x={x + 5}
          dy={14}
          fillOpacity={0.85}
          className="font-mono"
        >
          {change}
        </tspan>
      ) : null}
    </text>
  );
}

function Ramp({ min, max }: { readonly min: string; readonly max: string }) {
  return (
    <>
      <span className="shrink-0 font-mono tabular-nums">{min}</span>
      {Array.from({ length: 5 }, (_, i) => (
        <span
          key={i}
          aria-hidden="true"
          className="inline-block size-2 shrink-0"
          style={{ background: svgHeatColor(i / 4) }}
        />
      ))}
      <span className="shrink-0 font-mono tabular-nums">{max}</span>
    </>
  );
}

export function SpatialLegend({
  legend,
}: {
  readonly legend: CanvasSpatialLegend;
}) {
  if (legend.kind === "items")
    return (
      <SvgLegend
        items={legend.items}
        more={legend.more}
        attributes={legend.attributes}
      />
    );
  return (
    <div
      data-canvas-spatial-legend={legend.scope}
      aria-label={legend.label}
      className={SVG_LEGEND_CLASS + (legend.srOnly ? " sr-only" : "")}
    >
      <span
        className={
          legend.plain
            ? "inline-flex items-center gap-1.5"
            : "inline-flex min-w-0 items-center gap-1.5"
        }
      >
        {legend.plain || !legend.label ? (
          <span>{legend.label}</span>
        ) : (
          <span className="truncate">{legend.label}</span>
        )}
        {legend.ramp ? (
          <Ramp min={legend.ramp.min} max={legend.ramp.max} />
        ) : null}
      </span>
      {legend.swatches?.map((swatch) => (
        <span
          key={swatch.text}
          className="inline-flex min-w-0 items-center gap-1.5"
        >
          <span
            aria-hidden="true"
            className="inline-block size-2 shrink-0"
            style={{ background: swatch.color, opacity: swatch.opacity }}
          />
          <span className="truncate">{swatch.text}</span>
        </span>
      ))}
      {legend.marker ? (
        <span
          data-canvas-reference
          className="inline-flex shrink-0 items-center gap-1.5"
        >
          <span
            aria-hidden="true"
            className={
              "inline-block size-2 border" +
              (legend.marker.shape === "ring"
                ? " rounded-full border-dashed"
                : "")
            }
            style={{ borderColor: legend.marker.color }}
          />
          {legend.marker.label}
        </span>
      ) : null}
      {legend.notes?.map((note) => (
        <span key={note}>{note}</span>
      ))}
    </div>
  );
}

/** The same rows as a screen-reader table; the visible "View data" lives in Focus. */
export function CanvasAccessibleTable({
  title,
  rows,
  limit,
}: {
  readonly title: string;
  readonly rows: readonly CanvasSpatialCell[];
  readonly limit: number;
}) {
  return (
    <table className="sr-only">
      <caption>
        {title} ({Math.min(limit, rows.length)}/{rows.length})
      </caption>
      <tbody>
        {rows.slice(0, limit).map((row) => (
          <tr key={row.key}>
            <th scope="row">{row.label}</th>
            <td>{row.exact}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * The spatial plot host: measured SVG box, tooltip layer, legend and the
 * screen-reader table. `tableLimit` caps the table rows.
 */
export function CanvasSpatialChart({
  scene,
  tableLimit,
}: {
  readonly scene: CanvasSpatialScene;
  readonly tableLimit: number;
}) {
  const { ref, box } = useSvgBox(DESIGN);
  const motion = useSvgMotion();
  const drawing = scene.layout(box);
  const axes = drawing.axes;
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col px-2 pb-2">
      <SvgTooltipLayer tips={drawing.tips} className="min-h-0 flex-1">
        <div ref={ref} className="absolute inset-0">
          <svg
            role="img"
            aria-label={scene.name}
            viewBox={`0 0 ${box.width} ${box.height}`}
            width="100%"
            height="100%"
            className="block"
          >
            <g>
              <SvgFadeIn active={motion} />
              {axes ? (
                <g
                  data-canvas-spatial-axes={axes.scope}
                  fill={SVG_AXIS_FILL}
                  fontSize={axes.fontSize}
                >
                  {axes.texts.map((item) => {
                    const text = (
                      <text
                        key={item.key}
                        x={item.x}
                        y={item.y}
                        transform={item.transform}
                        textAnchor={item.anchor}
                        aria-label={item.hint ?? undefined}
                        className={item.mono ? "font-mono" : undefined}
                      >
                        {item.text}
                      </text>
                    );
                    return item.hint === undefined ? (
                      text
                    ) : (
                      <HoverHint key={item.key} content={item.hint}>
                        {text}
                      </HoverHint>
                    );
                  })}
                </g>
              ) : null}
              {drawing.marks.map((mark) => {
                if (mark.kind === "rect") {
                  const { kind: _kind, key, outline, ...rect } = mark;
                  if (!outline) return <LayoutRect key={key} {...rect} />;
                  const inset = (rect.gap ?? 0) / 2 + 0.5;
                  return (
                    <g key={key} data-canvas-tip={rect.tip}>
                      <LayoutRect {...rect} />
                      <rect
                        data-canvas-reference
                        x={rect.x + inset}
                        y={rect.y + inset}
                        width={Math.max(0, rect.width - inset * 2)}
                        height={Math.max(0, rect.height - inset * 2)}
                        fill="none"
                        stroke={outline}
                      />
                    </g>
                  );
                }
                if (mark.kind === "label")
                  return (
                    <BlockLabel
                      key={`label:${mark.key}`}
                      x={mark.x}
                      y={mark.y}
                      width={mark.width}
                      height={mark.height}
                      name={mark.name}
                      change={mark.change}
                      color={mark.color}
                      opacity={mark.opacity}
                      value={mark.value}
                    />
                  );
                return (
                  <g key={mark.key} data-canvas-tip={mark.tip}>
                    <LayoutRect {...mark.cell} />
                    <circle
                      cx={mark.cx}
                      cy={mark.cy}
                      r={Math.max(0, mark.r)}
                      fill={mark.fill}
                      fillOpacity={mark.fillOpacity}
                      // A dash pattern on a small filled circle reads as a
                      // jagged edge; a missing colour value gets one thin
                      // solid ring.
                      stroke={mark.ring ? "var(--muted-foreground)" : undefined}
                      strokeWidth={mark.ring ? 1 : undefined}
                    />
                    {mark.prior ? (
                      <circle
                        data-canvas-reference
                        cx={mark.cx}
                        cy={mark.cy}
                        r={mark.prior.r}
                        fill="none"
                        stroke={mark.prior.color}
                        strokeWidth={1.5}
                        strokeDasharray="3 2"
                      />
                    ) : null}
                  </g>
                );
              })}
            </g>
          </svg>
        </div>
      </SvgTooltipLayer>
      {scene.legend ? <SpatialLegend legend={scene.legend} /> : null}
      <CanvasAccessibleTable
        title={scene.name}
        rows={scene.cells}
        limit={tableLimit}
      />
    </div>
  );
}
