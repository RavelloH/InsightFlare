import { useMemo } from "react";

import {
  CHART_COMPARISON_DASH,
  CHART_STROKE_WIDTH,
} from "../charts/chart-chrome";
import {
  SVG_AXIS_FILL,
  SVG_AXIS_FONT,
  SVG_GRID_DASH,
  SVG_GRID_STROKE,
  SVG_MARK_GAP,
  SvgFadeIn,
  svgFit,
  SvgLegend,
  type SvgLegendItem,
  svgTextWidth,
  svgThin,
  type SvgTip,
  svgTipFromText,
  SvgTooltipLayer,
  useSvgBox,
  useSvgMotion,
} from "../charts/chart-svg-kit";
import { HoverHint } from "../charts/hover-hint";
import type { CanvasChartSelect } from "./plot-kit";

/**
 * Box plot and violin charts of the Canvas, drawn as one named SVG: the app
 * builds the marks for a measured frame, this draws them. Props only.
 *
 * Unstable: part of the canvas-charts entry point, not covered by semver.
 */

const LABEL = SVG_AXIS_FILL;

export type CanvasNamedGlyph =
  | {
      type: "line";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      dashed?: boolean;
    }
  | {
      type: "rect";
      x: number;
      y: number;
      width: number;
      height: number;
      /** Invisible hover target laid over a shape drawn by another item. */
      hit?: boolean;
    }
  | { type: "point"; x: number; y: number; r: number; shape?: string }
  /** outline: the header's previous period, gold and dashed, no fill. */
  | { type: "path"; path: string; outline?: boolean };

export type CanvasNamedItem = CanvasNamedGlyph & {
  readonly key: string;
  readonly color: string;
  readonly text: string;
  readonly tip?: SvgTip;
  /** Picking the mark filters by this opaque token; undefined filters nothing. */
  readonly select?: unknown;
};

export interface CanvasNamedScene {
  readonly items: readonly CanvasNamedItem[];
  readonly x: readonly { point: number; text: string }[];
  readonly y: readonly { point: number; text: string }[];
  /** The y ticks name categories: keep them all while each has a line. */
  readonly allY?: boolean;
  /** Secondary value axis on the right, such as Pareto's cumulative share. */
  readonly yRight?: readonly { point: number; text: string }[];
  readonly xName?: string;
  readonly yName?: string;
  readonly shown?: readonly [number, number];
  /** The numeric value axis that carries the dashed V1 grid. */
  readonly grid?: "x" | "y";
  readonly legend?: readonly SvgLegendItem[];
}

/** Plot box in real pixels, so 11px ticks render at 11px in every card size. */
export interface CanvasNamedFrame {
  readonly W: number;
  readonly H: number;
  readonly L: number;
  readonly T: number;
  readonly R: number;
  readonly B: number;
}

/** Builds the marks for a measured frame; null when nothing can be drawn. */
export type CanvasNamedBuild = (
  frame: CanvasNamedFrame,
) => CanvasNamedScene | null;

export const CANVAS_NAMED_DESIGN = { width: 500, height: 230 };

export function canvasNamedFrame(
  width: number,
  height: number,
  left: number,
  named: { readonly x?: boolean; readonly y?: boolean } = {},
  right = 12,
): CanvasNamedFrame {
  const T = named.y ? 22 : 8;
  const B = height - (named.x ? 34 : 20);
  return { W: width, H: height, L: left, T, R: width - right, B };
}

function GlyphShape({ glyph }: { readonly glyph: CanvasNamedItem }) {
  switch (glyph.type) {
    case "line":
      return (
        <line
          x1={glyph.x1}
          x2={glyph.x2}
          y1={glyph.y1}
          y2={glyph.y2}
          stroke={glyph.color}
          strokeWidth={1.5}
          strokeDasharray={glyph.dashed ? SVG_GRID_DASH : undefined}
          vectorEffect="non-scaling-stroke"
        />
      );
    case "rect":
      if (glyph.hit)
        return (
          <rect
            x={glyph.x}
            y={glyph.y}
            width={glyph.width}
            height={glyph.height}
            fill="transparent"
          />
        );
      return (
        <rect
          x={glyph.x}
          y={glyph.y}
          width={glyph.width}
          height={glyph.height}
          fill={glyph.color}
          stroke={SVG_MARK_GAP}
          strokeWidth={glyph.width > 3 && glyph.height > 3 ? 1 : 0}
        />
      );
    case "path":
      return glyph.outline ? (
        <path
          data-canvas-reference
          d={glyph.path}
          fill="none"
          stroke={glyph.color}
          strokeWidth={CHART_STROKE_WIDTH}
          strokeDasharray={CHART_COMPARISON_DASH}
          vectorEffect="non-scaling-stroke"
        />
      ) : (
        <path
          d={glyph.path}
          fill={glyph.color}
          fillOpacity={0.72}
          stroke={glyph.color}
        />
      );
    case "point": {
      const { x, y, r, color } = glyph;
      // Equal area across shape variants; radius always calibrated from one shared area scale.
      if (glyph.shape === "square") {
        const a = Math.sqrt(Math.PI) * r;
        return (
          <rect x={x - a / 2} y={y - a / 2} width={a} height={a} fill={color} />
        );
      }
      if (glyph.shape === "diamond") {
        const a = Math.sqrt(Math.PI / 2) * r;
        return (
          <path
            d={`M${x},${y - a}L${x + a},${y}L${x},${y + a}L${x - a},${y}Z`}
            fill={color}
          />
        );
      }
      if (glyph.shape === "triangle") {
        const a = Math.sqrt(Math.PI / 2) * r;
        return (
          <path
            d={`M${x},${y - (4 * a) / 3}L${x + a},${y + (2 * a) / 3}L${x - a},${y + (2 * a) / 3}Z`}
            fill={color}
          />
        );
      }
      return (
        <circle
          cx={x}
          cy={y}
          r={r}
          fill={color}
          fillOpacity={r > 4 ? 0.82 : 1}
        />
      );
    }
  }
}

/** Builds once at the design size, then re-lays out to fit its tick labels. */
function layout(build: CanvasNamedBuild, width: number, height: number) {
  const probe = build(canvasNamedFrame(width, height, 40));
  if (!probe) return null;
  const named = { x: !!probe.xName, y: !!probe.yName };
  const widest = Math.max(0, ...probe.y.map(({ text }) => svgTextWidth(text)));
  const left = Math.round(
    Math.min(Math.max(24, widest + 10), Math.max(36, width * 0.34)),
  );
  const right = probe.yRight
    ? Math.round(
        Math.max(
          12,
          Math.max(0, ...probe.yRight.map(({ text }) => svgTextWidth(text))) +
            10,
        ),
      )
    : 12;
  const f = canvasNamedFrame(width, height, left, named, right);
  const scene = build(f);
  return scene ? { scene, f } : null;
}

export interface CanvasNamedSvgChartProps {
  readonly build: CanvasNamedBuild;
  /** The preset's name, the start of the plot's accessible name. */
  readonly heading: string;
  readonly onSelect?: CanvasChartSelect;
}

/** Box plot and violin: marks built for the measured frame, one named SVG. */
export function CanvasNamedSvgChart({
  build,
  heading,
  onSelect,
}: CanvasNamedSvgChartProps) {
  const { ref, box } = useSvgBox(CANVAS_NAMED_DESIGN);
  const motion = useSvgMotion();
  const laid = useMemo(
    () => layout(build, box.width, box.height),
    [build, box.width, box.height],
  );
  if (!laid) return null;
  const { scene, f } = laid;
  const left = f.L;
  const ticksX = svgThin(scene.x, f.R - left, true);
  const ticksY =
    scene.allY && (f.B - f.T) / scene.y.length >= SVG_AXIS_FONT
      ? scene.y
      : svgThin(scene.y, f.B - f.T, false);
  const ticksRight = scene.yRight
    ? svgThin(scene.yRight, f.B - f.T, false)
    : [];
  const labelBudget = Math.max(16, left - 8);
  const name = `${heading}${scene.xName ? " · " + scene.xName : ""}${scene.yName ? " · " + scene.yName : ""}`;
  const tips = scene.items.map(
    (item) => item.tip ?? svgTipFromText(item.text, item.color),
  );
  const xSlot =
    ticksX.length > 1
      ? Math.abs((ticksX[1]?.point ?? 0) - (ticksX[0]?.point ?? 0))
      : box.width - left;
  return (
    <div className="flex min-h-0 flex-1 flex-col px-2 pb-2">
      <SvgTooltipLayer tips={tips} className="min-h-0 flex-1">
        <div ref={ref} className="absolute inset-0">
          <svg
            viewBox={`0 0 ${box.width} ${box.height}`}
            width="100%"
            height="100%"
            aria-label={name}
            className="block overflow-visible"
          >
            {ticksY.map(({ point, text }, i) => {
              const shown = svgFit(text, labelBudget);
              return (
                <g key={i}>
                  {scene.grid === "y" ? (
                    <line
                      x1={left}
                      x2={f.R}
                      y1={point}
                      y2={point}
                      stroke={SVG_GRID_STROKE}
                      strokeDasharray={SVG_GRID_DASH}
                    />
                  ) : null}
                  <HoverHint content={shown !== text ? text : null}>
                    <text
                      x={left - 6}
                      y={point + 4}
                      textAnchor="end"
                      fill={LABEL}
                      fontSize={SVG_AXIS_FONT}
                      aria-label={shown !== text ? text : undefined}
                    >
                      {shown}
                    </text>
                  </HoverHint>
                </g>
              );
            })}
            {ticksRight.map(({ point, text }, i) => (
              <text
                key={`right${i}`}
                x={f.R + 6}
                y={point + 4}
                fill={LABEL}
                fontSize={SVG_AXIS_FONT}
              >
                {svgFit(text, Math.max(16, box.width - f.R - 8))}
              </text>
            ))}
            {ticksX.map(({ point, text }, i) => {
              const shown = svgFit(text, Math.max(24, xSlot - 6));
              return (
                <g key={i}>
                  {scene.grid === "x" ? (
                    <line
                      x1={point}
                      x2={point}
                      y1={f.T}
                      y2={f.B}
                      stroke={SVG_GRID_STROKE}
                      strokeDasharray={SVG_GRID_DASH}
                    />
                  ) : null}
                  <HoverHint content={shown !== text ? text : null}>
                    <text
                      x={point}
                      y={f.B + 15}
                      textAnchor="middle"
                      fill={LABEL}
                      fontSize={SVG_AXIS_FONT}
                      aria-label={shown !== text ? text : undefined}
                    >
                      {shown}
                    </text>
                  </HoverHint>
                </g>
              );
            })}
            {scene.xName ? (
              <text
                x={(left + f.R) / 2}
                y={box.height - 4}
                textAnchor="middle"
                fill={LABEL}
                fontSize={SVG_AXIS_FONT}
              >
                {svgFit(scene.xName, box.width - 16)}
              </text>
            ) : null}
            {scene.yName ? (
              <text x={4} y={12} fill={LABEL} fontSize={SVG_AXIS_FONT}>
                {svgFit(scene.yName, box.width - 16)}
              </text>
            ) : null}
            <g>
              <SvgFadeIn active={motion} />
              {scene.items.map((item, index) => {
                const sel = item.select;
                const click =
                  sel !== undefined && onSelect
                    ? () => onSelect(sel)
                    : undefined;
                return (
                  <g
                    key={item.key}
                    data-canvas-mark={item.type}
                    data-canvas-tip={index}
                    aria-label={item.text}
                    role={click ? "button" : "img"}
                    tabIndex={click ? 0 : undefined}
                    onClick={click}
                    className={
                      click
                        ? "cursor-pointer outline-none hover:opacity-80 focus-visible:opacity-80"
                        : "hover:opacity-80"
                    }
                    onKeyDown={
                      click
                        ? (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              click();
                            }
                          }
                        : undefined
                    }
                  >
                    <GlyphShape glyph={item} />
                  </g>
                );
              })}
            </g>
          </svg>
        </div>
      </SvgTooltipLayer>
      <SvgLegend
        items={scene.legend ?? []}
        trailing={
          scene.shown && scene.shown[0] !== scene.shown[1]
            ? `${scene.shown[0]}/${scene.shown[1]}`
            : undefined
        }
      />
    </div>
  );
}
