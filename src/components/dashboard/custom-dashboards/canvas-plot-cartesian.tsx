import { useMemo } from "react";

import {
  createDatasetKey,
  type DatasetRow,
  type DatasetValue,
} from "@/lib/analytics/dataset";

import { canvasCategoryPalette, resolveCanvasColor } from "./canvas-palette";
import { CanvasBarsPlot } from "./canvas-plot-bars";
import {
  dataCap,
  label,
  number,
  options,
  range,
  role,
  tickLabel,
  tickText,
  unit,
} from "./canvas-plot-fields";
import { CanvasLayerPlot } from "./canvas-plot-layer";
import { CanvasPairsPlot } from "./canvas-plot-pairs";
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
  svgNiceTicks,
  svgTextWidth,
  svgThin,
  type SvgTip,
  svgTipFromText,
  SvgTooltipLayer,
  useSvgBox,
  useSvgMotion,
} from "./canvas-plot-svg-kit";
import { CanvasXyPlot } from "./canvas-plot-xy";
import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldValue,
  canvasInterval,
  sameCanvasDataset,
} from "./canvas-view-model";
import { HoverHint } from "./hover-hint";

const PRIMARY = resolveCanvasColor();
const EMPHASIS = "var(--foreground)";
const LABEL = SVG_AXIS_FILL;
type Glyph =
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
  | { type: "path"; path: string; strokeOnly?: boolean };
type Item = Glyph & {
  readonly key: string;
  readonly color: string;
  readonly text: string;
  readonly tip?: SvgTip;
  readonly select?: { field: CanvasBoundField; value: DatasetValue };
};
interface Scene {
  readonly items: readonly Item[];
  readonly x: readonly { point: number; text: string }[];
  readonly y: readonly { point: number; text: string }[];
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
interface Frame {
  readonly W: number;
  readonly H: number;
  readonly L: number;
  readonly T: number;
  readonly R: number;
  readonly B: number;
}
type Build = (frame: Frame) => Scene | null;

const DESIGN = { width: 500, height: 230 };

function frameOf(
  width: number,
  height: number,
  left: number,
  named: { readonly x?: boolean; readonly y?: boolean } = {},
  right = 12,
): Frame {
  const T = named.y ? 22 : 8;
  const B = height - (named.x ? 34 : 20);
  return { W: width, H: height, L: left, T, R: width - right, B };
}

function scale(
  domain: readonly [number, number],
  display: readonly [number, number],
) {
  const [lo, hi] = domain,
    [a, b] = display;
  return (n: number) => a + ((n - lo) / (hi - lo)) * (b - a);
}
function tickCount(f: Frame, horizontal: boolean) {
  return horizontal
    ? Math.max(2, Math.min(6, Math.floor((f.R - f.L) / 72)))
    : Math.max(2, Math.min(5, Math.floor((f.B - f.T) / 34)));
}
/** Rounds a value domain out to the V1-style nice tick grid. */
function nice(
  domain: readonly [number, number],
  f: Frame,
  horizontal: boolean,
): [number, number] {
  const out = svgNiceTicks(domain, tickCount(f, horizontal)).domain;
  return [out[0], out[1]];
}
function ticks(
  props: CanvasPlotProps,
  f: Frame,
  horizontal: boolean,
  domain: readonly [number, number],
  map: (x: number) => number,
  field?: CanvasBoundField,
  percent = false,
) {
  const span = Math.abs(domain[1] - domain[0]) * 1e-9;
  return svgNiceTicks(domain, tickCount(f, horizontal))
    .values.filter((v) => v >= domain[0] - span && v <= domain[1] + span)
    .map((v) => ({ point: map(v), text: tickText(props, field, v, percent) }));
}
/** V1 tooltip rows: the mark's category as the title, then each field. */
function tipOf(
  props: CanvasPlotProps,
  title: string,
  row: DatasetRow,
  fields: readonly (CanvasBoundField | undefined)[],
  color?: string,
): SvgTip {
  return {
    title,
    rows: fields.flatMap((field, index) =>
      field
        ? [
            {
              label: field.column.label,
              value: label(props, field, row),
              color: index === 0 ? color : undefined,
            },
          ]
        : [],
    ),
  };
}
function heightFor(f: Frame, count: number) {
  return (f.B - f.T) / Math.max(1, count);
}

function distribution(props: CanvasPlotProps, f: Frame): Scene | null {
  const mode = props.model.presetId;
  const series = role(props, "series") ?? role(props, "group");
  const example = role(props, "value");
  const bin = role(props, "bin");
  const y = role(
    props,
    mode === "histogram"
      ? "frequency"
      : mode === "cdf"
        ? "cumulativeRatio"
        : "density",
  );
  const dataset = sameCanvasDataset([series, example, bin, y]);
  if (!dataset || !y || (!bin && !example)) return null;
  const intervalSibling =
    example &&
    dataset.columns.find(
      ({ id, type }) =>
        type === "interval" &&
        id === example.ref.fieldId.replace(/_value$/, "_bin"),
    );
  const inferredBin = intervalSibling
    ? {
        ref: { datasetId: dataset.id, fieldId: intervalSibling.id },
        column: intervalSibling,
        dataset,
      }
    : undefined;
  const xInterval = bin ?? inferredBin;
  const groups = new Map<
    string,
    {
      color: string;
      name: string;
      rows: {
        row: DatasetRow;
        first: number;
        last: number;
        height: number;
        count: number;
      }[];
    }
  >();
  const seriesColor = canvasCategoryPalette(
    series?.column.dimensionIdentity ?? "distribution",
    series ? dataset.rows.map((row) => [canvasFieldValue(series, row)]) : [],
  );
  for (const row of dataset.rows) {
    const v = number(y, row),
      point = number(example, row);
    const ed = xInterval
      ? canvasInterval(canvasFieldValue(xInterval, row))
      : null;
    if (
      v == null ||
      v < 0 ||
      (mode === "cdf" && v > 1) ||
      (!ed && point == null)
    )
      continue;
    const first = ed?.lower ?? point!,
      last = ed?.upper ?? point!;
    if (mode === "histogram" && (!(last > first) || !ed)) return null;
    const value = series ? canvasFieldValue(series, row) : null;
    const key = value ? createDatasetKey([value]) : "series";
    const group = groups.get(key) ?? {
      // Violin groups sit on the axis with no legend, so they keep one colour.
      color: value && mode !== "violin" ? seriesColor([value]).color : PRIMARY,
      name: series ? label(props, series, row) : y.column.label,
      rows: [],
    };
    const height = mode === "histogram" ? v / (last - first) : v;
    if (!Number.isFinite(height)) return null;
    group.rows.push({ row, first, last, height, count: v });
    groups.set(key, group);
    if (groups.size > 8) return null;
  }
  if (!groups.size) return null;
  const full = [...groups.values()].flatMap((g) => g.rows);
  // Equal-width bins read as plain counts; only uneven bins need density, so
  // their area (not their height) stays proportional to the count.
  const evenBins =
    mode === "histogram" &&
    full.every(
      ({ first, last }) =>
        Math.abs(last - first - (full[0]!.last - full[0]!.first)) <=
        1e-9 * Math.abs(full[0]!.last - full[0]!.first),
    );
  if (evenBins) for (const cell of full) cell.height = cell.count;
  const xd = nice(
      range(full.flatMap(({ first, last }) => [first, last])),
      f,
      true,
    ),
    rawY = range(
      full.map(({ height }) => height),
      true,
    ),
    yd =
      mode === "cdf"
        ? ([0, 1] as const)
        : mode === "violin"
          ? rawY
          : nice(rawY, f, false);
  const x = scale(xd, [f.L, f.R]),
    yScale = scale(yd, [f.B, f.T]);
  const items: Item[] = [];
  const bandHeight = (f.B - f.T) / groups.size;
  const groupTicks = [...groups.values()].map((group, i) => ({
    point: f.T + bandHeight * (i + 0.5),
    text: group.name,
  }));
  for (const [groupIndex, [groupId, group]] of [
    ...groups.entries(),
  ].entries()) {
    group.rows.sort((a, b) => a.first - b.first || a.last - b.last);
    if (
      group.rows.some(
        (cell, i) =>
          i > 0 && cell.first < (group.rows[i - 1]?.last ?? -Infinity),
      )
    )
      return null;
    if (
      mode === "cdf" &&
      group.rows.some(
        (cell, i) => i > 0 && cell.height < (group.rows[i - 1]?.height ?? 0),
      )
    )
      return null;
    if (mode === "violin" && xInterval) {
      const axis = groupTicks[groupIndex]?.point ?? (f.B + f.T) / 2;
      items.push({
        type: "path",
        key: JSON.stringify([groupId, "outline"]),
        color: group.color,
        text: group.name,
        path: violinOutline(
          group.rows.map((cell) => ({
            from: x(cell.first),
            to: x(cell.last),
            half: bandHeight * 0.43 * Math.min(1, cell.height / (yd[1] || 1)),
          })),
          axis,
        ),
      });
    }
    for (const [i, v] of group.rows.entries()) {
      const key = JSON.stringify([groupId, i]);
      const text = [
        label(props, series, v.row),
        label(props, xInterval ?? example, v.row),
        label(props, y, v.row),
      ]
        .filter(Boolean)
        .join(" · ");
      const tip = tipOf(
        props,
        series
          ? label(props, series, v.row)
          : label(props, xInterval ?? example, v.row),
        v.row,
        [series ? (xInterval ?? example) : undefined, y],
        group.color,
      );
      if (mode === "histogram")
        items.push({
          type: "rect",
          key,
          color: group.color,
          text,
          tip,
          x: x(v.first),
          y: yScale(v.height),
          width: x(v.last) - x(v.first),
          height: f.B - yScale(v.height),
        });
      else if (mode === "cdf") {
        const previous = group.rows[i - 1];
        if (previous) {
          items.push({
            type: "line",
            key: `${key}pre`,
            color: group.color,
            text,
            tip,
            x1: x(previous.last),
            x2: x(v.last),
            y1: yScale(previous.height),
            y2: yScale(previous.height),
          });
          items.push({
            type: "line",
            key: `${key}jump`,
            color: group.color,
            text,
            tip,
            x1: x(v.last),
            x2: x(v.last),
            y1: yScale(previous.height),
            y2: yScale(v.height),
          });
        }
        items.push({
          type: "point",
          key,
          color: group.color,
          text,
          tip,
          x: x(v.last),
          y: yScale(v.height),
          r: 2,
        });
      } else if (mode === "violin") {
        const axis = groupTicks[groupIndex]?.point ?? (f.B + f.T) / 2;
        const half = bandHeight * 0.43 * Math.min(1, v.height / (yd[1] || 1));
        const prev = group.rows[i - 1];
        if (xInterval)
          items.push({
            type: "rect",
            key,
            color: group.color,
            text,
            tip,
            hit: true,
            x: x(v.first),
            y: axis - Math.max(half, 4),
            width: x(v.last) - x(v.first),
            height: 2 * Math.max(half, 4),
          });
        else if (prev) {
          const previousHalf = (bandHeight * 0.43 * prev.height) / (yd[1] || 1);
          items.push({
            type: "path",
            key,
            color: group.color,
            text,
            tip,
            path: `M${x(prev.last)},${axis - previousHalf}L${x(v.last)},${axis - half}L${x(v.last)},${axis + half}L${x(prev.last)},${axis + previousHalf}Z`,
          });
        }
      } else if (xInterval)
        items.push({
          type: "rect",
          key,
          color: group.color,
          text,
          tip,
          x: x(v.first),
          y: yScale(v.height),
          width: x(v.last) - x(v.first),
          height: f.B - yScale(v.height),
        });
      else {
        const prev = group.rows[i - 1];
        if (prev)
          items.push({
            type: "line",
            key,
            color: group.color,
            text,
            tip,
            x1: x(prev.last),
            x2: x(v.last),
            y1: yScale(prev.height),
            y2: yScale(v.height),
          });
      }
    }
  }
  return {
    x: ticks(props, f, true, xd, x, xInterval ?? example),
    y:
      mode === "violin"
        ? groupTicks
        : ticks(props, f, false, yd, yScale, y, mode === "cdf"),
    grid: mode === "violin" ? "x" : "y",
    xName: unit(xInterval ?? example),
    yName:
      mode === "histogram"
        ? evenBins || !xInterval
          ? y.column.label
          : // Uneven bins plot count per unit of width, so say so.
            `${y.column.label} / ${xInterval.column.unit || xInterval.column.label}`
        : unit(y),
    legend:
      mode !== "violin" && groups.size > 1
        ? [...groups.entries()].map(([key, group]) => ({
            key,
            label: group.name,
            color: group.color,
          }))
        : undefined,
    items,
  };
}

/**
 * One smooth, mirrored violin outline through the bin midpoints. Quadratic
 * segments between midpoints stay inside the points' hull, so the edge never
 * crosses the axis.
 */
function violinOutline(
  bins: readonly { from: number; to: number; half: number }[],
  axis: number,
): string {
  const first = bins[0],
    last = bins[bins.length - 1];
  if (!first || !last) return "";
  const top: [number, number][] = [
    [first.from, 0],
    ...bins.map((bin): [number, number] => [(bin.from + bin.to) / 2, bin.half]),
    [last.to, 0],
  ];
  const edge = (points: [number, number][], sign: 1 | -1) =>
    points
      .slice(1, -1)
      .map(([px, ph], i) => {
        const [nx, nh] = points[i + 2]!;
        return `Q${px},${axis + sign * ph} ${(px + nx) / 2},${axis + sign * ((ph + nh) / 2)}`;
      })
      .join("");
  const bottom = [...top].reverse();
  return `M${first.from},${axis}${edge(top, -1)}L${last.to},${axis}${edge(bottom, 1)}Z`;
}

function box(props: CanvasPlotProps, f: Frame): Scene | null {
  const group = role(props, "group"),
    lo = role(props, "lower"),
    hi = role(props, "upper"),
    q1 = role(props, "q1"),
    q3 = role(props, "q3"),
    m = role(props, "median");
  const dataset = sameCanvasDataset([group, lo, hi, q1, q3, m]);
  if (
    !dataset ||
    !lo ||
    !hi ||
    !q1 ||
    !q3 ||
    !m ||
    [hi, q1, q3, m].some((f) => f.column.unit !== lo.column.unit)
  )
    return null;
  const items: Item[] = [];
  const summaries = dataset.rows.flatMap((row) => {
    const lower = number(lo, row),
      first = number(q1, row),
      median = number(m, row),
      third = number(q3, row),
      upper = number(hi, row);
    return lower == null ||
      first == null ||
      median == null ||
      third == null ||
      upper == null
      ? []
      : [{ row, lower, first, median, third, upper }];
  });
  if (
    summaries.some(
      ({ lower, first, median, third, upper }) =>
        lower > first || first > median || median > third || third > upper,
    )
  )
    return null;
  const visible = summaries.slice(0, dataCap(props, 16));
  const xd = nice(
    range(summaries.flatMap(({ lower, upper }) => [lower, upper])),
    f,
    true,
  );
  const x = scale(xd, [f.L, f.R]),
    h = heightFor(f, visible.length);
  for (const [
    i,
    { row, lower, first, median, third, upper },
  ] of visible.entries()) {
    const key = createDatasetKey(row.key),
      mid = f.T + (i + 0.5) * h,
      labelText = [
        label(props, group, row),
        ...([lo, q1, m, q3, hi] as const).map((f) => label(props, f, row)),
      ].join(" · ");
    const tip = tipOf(props, label(props, group, row), row, [
      lo,
      q1,
      m,
      q3,
      hi,
    ]);
    items.push({
      type: "line",
      key: `${key}whiskers`,
      color: PRIMARY,
      text: labelText,
      tip,
      x1: x(lower),
      y1: mid,
      x2: x(upper),
      y2: mid,
    });
    for (const [j, v] of [lower, upper].entries())
      items.push({
        type: "line",
        key: `${key}tick${j}`,
        color: PRIMARY,
        text: labelText,
        tip,
        x1: x(v),
        y1: mid - h * 0.18,
        x2: x(v),
        y2: mid + h * 0.18,
      });
    items.push({
      type: "rect",
      key: `${key}box`,
      color: PRIMARY,
      text: labelText,
      tip,
      x: x(first),
      y: mid - h * 0.25,
      width: x(third) - x(first),
      height: h * 0.5,
    });
    items.push({
      type: "line",
      key: `${key}median`,
      color: EMPHASIS,
      text: labelText,
      tip,
      x1: x(median),
      y1: mid - h * 0.25,
      x2: x(median),
      y2: mid + h * 0.25,
    });
  }
  return {
    x: ticks(props, f, true, xd, x, lo),
    grid: "x",
    y: visible.map(({ row }, i) => ({
      point: f.T + (i + 0.5) * h,
      text: tickLabel(props, group, row),
    })),
    xName: unit(lo),
    items,
    shown: [visible.length, summaries.length],
  };
}

function GlyphShape({ glyph }: { readonly glyph: Item }) {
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
      return (
        <path
          d={glyph.path}
          fill={glyph.strokeOnly ? "none" : glyph.color}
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
function layout(build: Build, width: number, height: number) {
  const probe = build(frameOf(width, height, 40));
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
  const f = frameOf(width, height, left, named, right);
  const scene = build(f);
  return scene ? { scene, f } : null;
}

function NamedSvgPlot({
  build,
  props,
}: {
  readonly build: Build;
  readonly props: CanvasPlotProps;
}) {
  const { ref, box } = useSvgBox(DESIGN);
  const motion = useSvgMotion();
  const laid = useMemo(
    () => layout(build, box.width, box.height),
    [build, box.width, box.height],
  );
  if (!laid) return null;
  const { scene, f } = laid;
  const left = f.L;
  const heading = props.model.presetId ?? "";
  const ticksX = svgThin(scene.x, f.R - left, true);
  const ticksY = svgThin(scene.y, f.B - f.T, false);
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
                  sel && props.onSelect
                    ? () =>
                        props.onSelect?.({
                          kind: "category",
                          field: sel.field.ref,
                          values: [sel.value],
                        })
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
      {scene.legend?.length ? <SvgLegend items={scene.legend} /> : null}
      {scene.shown && scene.shown[0] !== scene.shown[1] ? (
        <p className="text-right text-xs text-muted-foreground">
          {scene.shown[0]}/{scene.shown[1]}
        </p>
      ) : null}
    </div>
  );
}

function builder(props: CanvasPlotProps): Build | null {
  const mode = props.model.presetId;
  switch (mode) {
    case "histogram":
    case "violin":
    case "cdf":
    case "density":
      return (f) => distribution(props, f);
    case "box-plot":
      return (f) => box(props, f);
    default:
      return null;
  }
}

export function CanvasCartesianPlot(props: CanvasPlotProps) {
  const mode = props.model.presetId;
  const layered =
    mode === null ||
    [
      "line",
      "area",
      "time-bar",
      "step",
      "combo",
      "range-band",
      "bump",
      "streamgraph",
    ].includes(mode) ||
    (mode === "category-bar" && options(props).orientation !== "horizontal");
  if (layered) return <CanvasLayerPlot {...props} />;
  if (mode === "scatter" || mode === "bubble")
    return <CanvasXyPlot {...props} />;
  if (
    mode === "slope" ||
    mode === "dumbbell" ||
    mode === "lollipop" ||
    mode === "range-bar"
  )
    return <CanvasPairsPlot {...props} />;
  if (
    mode === "category-bar" ||
    mode === "diverging-bar" ||
    mode === "waterfall" ||
    mode === "pareto" ||
    mode === "ratio-bar"
  )
    return <CanvasBarsPlot {...props} />;
  const build = builder(props);
  const probe = build?.(frameOf(DESIGN.width, DESIGN.height, 40));
  return build && probe && probe.items.length ? (
    <NamedSvgPlot build={build} props={props} />
  ) : (
    <p className="px-4 text-sm text-muted-foreground">
      {props.model.datasets.some(({ rows }) => rows.length)
        ? props.messages.customDashboards.card.unsupported
        : props.messages.common.noData}
    </p>
  );
}
