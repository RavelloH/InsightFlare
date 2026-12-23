import { useId, useMemo, useState } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import {
  Area,
  Bar,
  Brush,
  CartesianGrid,
  Cell,
  ComposedChart,
  LabelList,
  Line,
  Rectangle,
  ReferenceLine,
  Scatter,
  XAxis,
  YAxis,
} from "recharts";

import {
  CHART_GRID,
  CHART_MAX_BAR_SIZE,
  CHART_MIN_TICK_GAP,
  CHART_STROKE_WIDTH,
  CHART_TICK,
  chartActiveDot,
  chartDurationScale,
  chartFitDomain,
  chartFlushBarTop,
  chartGradientDefs,
  chartGradientId,
  ChartLegend,
  chartPlotMargin,
  type ChartPolarity,
  type ChartReferenceLabels,
  chartReferenceRows,
  ChartTooltipBox,
  type ChartValueUnit,
  chartZeroBaseline,
  formatChartTick,
  useChartAnimation,
} from "../charts/chart-chrome";
import { KPI_AREA_COLOR, SINGLE_SERIES_COLOR } from "../charts/chart-palette";
import { canvasAxisWidth, CanvasChartEmpty, canvasLegend } from "./plot-kit";

/**
 * The Canvas "layer" plot (lines, areas, bars, steps, streams, combos, bands,
 * ranks and authored cartesian specs) drawn with Recharts. Props only: the
 * app builds the plane (layers, rows, axes, reference lines, formatted
 * tooltip values) and the copy; this file draws it.
 *
 * Unstable: part of the canvas-charts entry point, not covered by semver yet.
 */

export type CanvasLayerMark =
  | "bar"
  | "line"
  | "area"
  | "point"
  | "band"
  | "rect"
  | "rule"
  | "tick"
  | "text"
  | "symbol";
export type CanvasLayerScalar = number | string;
export type CanvasLayerPoint = number | [number, number];
/** One x position: `x` plus a value (or [low, high] pair) per layer key. */
export type CanvasLayerRow = Record<
  string,
  CanvasLayerScalar | CanvasLayerPoint | null
>;
/** How an axis scales its values; log, symlog and sqrt are projected. */
export type CanvasLayerScale =
  | "linear"
  | "log"
  | "symlog"
  | "sqrt"
  | "time"
  | "band"
  | "point"
  | "ordinal"
  | "threshold"
  | "quantize"
  | "quantile";

/** A band's edges are context; its centre line carries it. */
const BAND_EDGE_OPACITY = 0.4;

export interface CanvasLayer {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly axis: "left" | "right";
  readonly unit: string | null;
  /** How the layer's axis formats ticks (V1 unit-aware ticks). */
  readonly valueUnit?: ChartValueUnit;
  readonly mark: CanvasLayerMark;
  readonly dash?: string;
  readonly step?: boolean;
  /** Monotone curve through the points (interpolation "monotone"). */
  readonly smooth?: boolean;
  readonly overlay?: boolean;
  /** A category bar's previous period, read through its own layer's tooltip. */
  readonly referenceOf?: string;
  /** A previous-period time series paired with its current series in legends. */
  readonly comparisonOf?: string;
  /** Another layer whose legend entry also hides this one. */
  readonly hiddenWith?: string;
  /**
   * False keeps a comparison out of the legend: each series' comparison in
   * its own colour reads as that series, which the legend already names.
   */
  readonly legend?: false;
  /** False leaves the layer out of the tooltip, as a range's second edge. */
  readonly tooltip?: false;
  readonly dynamic?: ReadonlyMap<
    CanvasLayerScalar,
    {
      readonly color: string;
      readonly size: number;
      readonly opacity: number;
      readonly shape?: string;
    }
  >;
}

export interface CanvasLayerReferenceMark {
  readonly cell?: { readonly value: number; readonly text: string };
  readonly color: string;
  readonly tick: boolean;
  readonly below: number;
  readonly mark: number;
  readonly scale: number;
}

export interface CanvasLayerPlane {
  readonly layers: readonly CanvasLayer[];
  readonly rows: readonly CanvasLayerRow[];
  /** Tooltip values by JSON [x, layer key], already formatted. */
  readonly exact: ReadonlyMap<string, string>;
  readonly temporal?: boolean;
  readonly referenceLines?: readonly {
    value: number;
    axis: "left" | "right";
    color: string;
    label?: string;
  }[];
  readonly xTicks?: readonly CanvasLayerScalar[];
  readonly sharedDomain?: Readonly<
    Partial<Record<"x" | "left" | "right", [number, number]>>
  >;
  readonly reverse?: boolean;
  readonly stack?: "expand" | "wiggle" | "none";
  /** Series drawn out of those read, when some are left out. */
  readonly shown?: readonly [number, number];
  /**
   * Previous-period values by JSON [x, layer], read in the layer's tooltip:
   * those of category bars, and of stacked series, which draw no comparison of
   * their own. `tick` bars carry a gold tick at `mark`, measured like the bar:
   * `below` and `mark` in the bar's own units, `scale` turning its raw value
   * into them.
   */
  readonly referenceMarks?: ReadonlyMap<string, CanvasLayerReferenceMark>;
  readonly axisOptions?: Readonly<
    Partial<
      Record<
        "x" | "left" | "right",
        {
          type: CanvasLayerScale;
          domain?: { min: number; max: number };
        }
      >
    >
  >;
}

/** A category chip under the plot; picking it reports its `select` token. */
export interface CanvasLayerCategory {
  readonly key: string;
  readonly label: string;
  readonly select: unknown;
}

export interface CanvasLayerChartProps {
  readonly plane: CanvasLayerPlane;
  readonly locale: string;
  /** The x tick/label text of a (raw, unprojected) x value. */
  readonly formatX: (value: CanvasLayerScalar) => string;
  readonly showAxes: boolean;
  /** An authored preset (V1 domains) rather than a spec. */
  readonly preset: boolean;
  readonly zeroBaseline?: boolean;
  /** Value labels on every mark ("always"). */
  readonly valueLabels?: boolean;
  readonly legend: boolean;
  readonly tooltip: boolean;
  readonly compact: boolean;
  readonly focus: boolean;
  readonly polarity: ChartPolarity;
  readonly referenceLabels: ChartReferenceLabels;
  /** Shown instead of the plot when a scale cannot draw its values. */
  readonly unsupported: string;
  /** Stroke of the range brush. */
  readonly brushColor: string;
  /** With a label and onRange, a brush over time picks a range. */
  readonly rangeLabel?: string;
  readonly onRange?: (lower: number, upper: number) => void;
  /** Category chips shown under a category axis. */
  readonly categories?: readonly CanvasLayerCategory[];
  readonly onSelect?: (token: unknown) => void;
}

function project(
  scale: CanvasLayerScale | undefined,
  original: number,
): number | null {
  if (!Number.isFinite(original)) return null;
  switch (scale) {
    case "log":
      return original > 0 ? Math.log10(original) : null;
    case "symlog":
      return Math.sign(original) * Math.log1p(Math.abs(original));
    case "sqrt":
      return Math.sign(original) * Math.sqrt(Math.abs(original));
    default:
      return original;
  }
}

function unproject(
  scale: CanvasLayerScale | undefined,
  coordinate: number,
): number | null {
  const raw =
    scale === "log"
      ? 10 ** coordinate
      : scale === "symlog"
        ? Math.sign(coordinate) * Math.expm1(Math.abs(coordinate))
        : scale === "sqrt"
          ? Math.sign(coordinate) * coordinate ** 2
          : coordinate;
  return Number.isFinite(raw) ? raw : null;
}

/** A bar that also carries a gold tick at its previous period. */
function tickedBar(
  marks: ReadonlyMap<string, CanvasLayerReferenceMark>,
  layer: string,
) {
  return function TickedBar(raw: unknown) {
    const shape = raw as {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      payload?: Record<string, unknown>;
    };
    const { x = 0, y = 0, width = 0, height = 0, payload } = shape;
    const original = payload?.__canvasOriginalX;
    const value = payload?.[layer];
    const entry =
      typeof original === "number" || typeof original === "string"
        ? marks.get(JSON.stringify([original, layer]))
        : undefined;
    const size = typeof value === "number" ? value * (entry?.scale ?? 1) : 0;
    if (!entry?.tick || !(size > 0) || !(height > 0))
      return <Rectangle {...(raw as object)} />;
    const unit = height / size;
    const at = y + height + entry.below * unit - entry.mark * unit;
    return (
      <g>
        <Rectangle {...(raw as object)} />
        <line
          x1={x - 2}
          x2={x + width + 2}
          y1={at}
          y2={at}
          stroke={entry.color}
          strokeWidth={CHART_STROKE_WIDTH}
          strokeLinecap="round"
        />
      </g>
    );
  };
}

/** A row's numbers for one layer, a range giving both its ends. */
function layerValues(row: CanvasLayerRow, key: string): readonly number[] {
  const value = row[key];
  return typeof value === "number"
    ? [value]
    : Array.isArray(value)
      ? value
      : [];
}

/**
 * A lone series drawn as a filled area takes chart-1, the area colour; an
 * author's own colour, or more than one series, keep theirs.
 */
function withSingleAreaColor(plane: CanvasLayerPlane): CanvasLayerPlane {
  const series = plane.layers.filter((layer) => !layer.overlay);
  const only = series.length === 1 ? series[0] : undefined;
  if (!only || only.color !== SINGLE_SERIES_COLOR || only.mark !== "area")
    return plane;
  return {
    ...plane,
    layers: plane.layers.map((layer) =>
      layer === only ? { ...layer, color: KPI_AREA_COLOR } : layer,
    ),
  };
}

export function CanvasLayerChart({
  plane: sourcePlane,
  locale,
  formatX,
  showAxes,
  preset,
  zeroBaseline,
  valueLabels = false,
  legend: shouldLegend,
  tooltip: showTooltip,
  compact,
  focus,
  polarity,
  referenceLabels,
  unsupported,
  brushColor,
  rangeLabel,
  onRange,
  categories,
  onSelect,
}: CanvasLayerChartProps) {
  const plane = withSingleAreaColor(sourcePlane);
  const id = useId();
  const animation = useChartAnimation();
  const xScale = plane.axisOptions?.x?.type;
  const hasProjection = (type: CanvasLayerScale | undefined) =>
    type === "log" || type === "symlog" || type === "sqrt";
  const { rows, layers } = plane;
  const leftScale = plane.axisOptions?.left?.type;
  const rightScale = plane.axisOptions?.right?.type;
  const axes = { left: leftScale, right: rightScale };
  // Recharts resets its travellers when its data array changes reference.
  // The projected rows belong to the plane, not to legend or brush UI state.
  const projection = useMemo(() => {
    let invalid = false;
    const rawX = new Map<CanvasLayerScalar, CanvasLayerScalar>();
    const projectValue = (
      scale: CanvasLayerScale | undefined,
      value: number,
    ) => {
      const result = project(scale, value);
      if (result === null) invalid = true;
      return result ?? 0;
    };
    const chartRows = rows.map((row) => {
      const xOriginal = row.x as CanvasLayerScalar;
      const x =
        typeof xOriginal === "number"
          ? projectValue(xScale, xOriginal)
          : xOriginal;
      if (rawX.has(x) && rawX.get(x) !== xOriginal) invalid = true;
      rawX.set(x, xOriginal);
      const result: CanvasLayerRow = {
        ...row,
        x,
        __canvasOriginalX: xOriginal,
      };
      for (const { key, axis } of layers) {
        const val = row[key];
        const scale = axis === "left" ? leftScale : rightScale;
        if (scale !== "log" && scale !== "symlog" && scale !== "sqrt") continue;
        if (typeof val === "number") result[key] = projectValue(scale, val);
        else if (Array.isArray(val))
          result[key] = [
            projectValue(scale, val[0]),
            projectValue(scale, val[1]),
          ];
      }
      return result;
    });
    return { chartRows, rawX, invalid };
  }, [rows, layers, xScale, leftScale, rightScale]);
  const { chartRows, rawX } = projection;
  let invalid = projection.invalid;
  const projectChecked = (
    scale: CanvasLayerScale | undefined,
    value: number,
  ) => {
    const result = project(scale, value);
    if (result === null) invalid = true;
    return result ?? 0;
  };
  // Ticks read in the unit of the axis' first layer (all layers on one axis
  // share a unit), like the V1 cards: "1分33秒", "47.2%", "1.20 s".
  const axisUnit = (axis: "left" | "right" | "x"): ChartValueUnit => {
    if (axis === "x") return "number";
    if (plane.stack === "expand") return "ratio";
    // Ranks may tie at half positions: show them as they are.
    if (plane.reverse) return "number";
    return layers.find((layer) => layer.axis === axis)?.valueUnit ?? "number";
  };
  const formatTick = (v: unknown, axis: "left" | "right" | "x") => {
    const scale = axis === "x" ? xScale : axes[axis];
    const raw = typeof v === "number" ? unproject(scale, v) : null;
    if (raw === null) return String(v);
    const unit = axisUnit(axis);
    const durationScale =
      axis !== "x" && (unit === "duration" || unit === "latency")
        ? chartDurationScale(
            layers.find((layer) => layer.axis === axis)?.unit ?? null,
          )
        : 1;
    return formatChartTick(locale, unit, raw * durationScale);
  };

  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  // A hidden series hides its comparison too.
  const hiddenKeys = new Set(
    plane.layers.flatMap((layer) =>
      hidden.has(layer.key) ||
      hidden.has(layer.hiddenWith ?? "") ||
      hidden.has(layer.comparisonOf ?? layer.referenceOf ?? "")
        ? [layer.key]
        : [],
    ),
  );
  const [pendingBrush, setBrush] = useState<{
    readonly data: readonly CanvasLayerRow[];
    readonly indices: readonly [number, number];
  } | null>(null);
  // Never apply indices selected against a different dataset or projection.
  const brush = pendingBrush?.data === chartRows ? pendingBrush.indices : null;
  const canRange = Boolean(onRange && rangeLabel);
  const isContinuous = Boolean(plane.temporal || plane.xTicks);
  const projectedXTick = (v: CanvasLayerScalar) => {
    const known = rawX.get(v);
    if (known !== undefined) return formatX(known);
    return typeof v === "number" && hasProjection(xScale)
      ? formatTick(v, "x")
      : formatX(v);
  };
  const config = Object.fromEntries(
    plane.layers.map((l) => [l.key, { label: l.label, color: l.color }]),
  );
  const visible = plane.stack
    ? plane.layers
    : plane.layers.filter(({ key }) => !hiddenKeys.has(key));
  // A category bar's gold twin speaks through its own bar's tooltip rows.
  const referenceLayers = new Set(
    plane.layers.flatMap((l) =>
      l.referenceOf || l.tooltip === false ? [l.key] : [],
    ),
  );
  const left =
    visible.some(({ axis }) => axis === "left") ||
    plane.referenceLines?.some(({ axis }) => axis === "left");
  const right =
    visible.some(({ axis }) => axis === "right") ||
    plane.referenceLines?.some(({ axis }) => axis === "right");
  const xDomain = plane.axisOptions?.x?.domain;
  // A fitted domain is not handed to the axis as fixed numbers, which would
  // give uneven ticks; the axis keeps Recharts' own nice ticks and reaches the
  // fitted bounds through invisible lines that extend its domain.
  const fitBounds: Partial<Record<"left" | "right", number[]>> = {};
  const domainFor = (
    axis: "left" | "right",
  ): [number | string, number | string | ((max: number) => number)] => {
    const shared = plane.sharedDomain?.[axis];
    const custom = plane.axisOptions?.[axis]?.domain;
    if (custom)
      return [
        projectChecked(axes[axis], custom.min),
        projectChecked(axes[axis], custom.max),
      ];
    if (plane.stack === "expand") return [0, 1];
    if (shared)
      return [
        projectChecked(axes[axis], shared[0]),
        projectChecked(axes[axis], shared[1]),
      ];
    const axisLayers = visible.filter((l) => l.axis === axis);
    if (axisLayers.some((l) => l.mark === "bar")) {
      // Bars stand on zero, and each axis reads only its own signs.
      const values = plane.rows.flatMap((row) =>
        axisLayers.flatMap((l) => layerValues(row, l.key)),
      );
      const negative = values.some((value) => value < 0);
      const positive = values.some((value) => value > 0);
      return [
        negative ? "auto" : 0,
        // Without axes the tallest bar stops short of the card's top.
        negative && !positive
          ? 0
          : showAxes
            ? "auto"
            : (max: number) => chartFlushBarTop(0, max),
      ];
    }
    if (plane.stack === "none") return [0, "auto"];
    // Ranks: whole positions from the best to the last observed.
    if (plane.reverse) return ["dataMin", "dataMax"];
    // V1 domains for preset trends: counts from zero, other units fitted.
    if (
      preset &&
      !plane.stack &&
      !plane.reverse &&
      !hasProjection(axes[axis])
    ) {
      const values = plane.rows.flatMap((row) =>
        visible
          .filter((layer) => layer.axis === axis)
          .flatMap((layer) => {
            const value = row[layer.key];
            return typeof value === "number"
              ? [value]
              : Array.isArray(value)
                ? value
                : [];
          }),
      );
      if (values.length) {
        const fitted = chartFitDomain(values, axisUnit(axis));
        const [low, high] = zeroBaseline ? chartZeroBaseline(fitted) : fitted;
        fitBounds[axis] = [low, high].filter(
          (bound): bound is number => typeof bound === "number",
        );
        return [
          typeof low === "number" ? "auto" : low,
          typeof high === "number" ? "auto" : high,
        ];
      }
    }
    return ["auto", "auto"];
  };
  const leftDomain = domainFor("left"),
    rightDomain = domainFor("right");
  const shownX = xDomain
    ? ([
        projectChecked(xScale, xDomain.min),
        projectChecked(xScale, xDomain.max),
      ] as [number, number])
    : (plane.sharedDomain?.x?.map((v) => projectChecked(xScale, v)) as
        [number, number] | undefined);
  const gapBars =
    isContinuous && !shownX && visible.some((l) => l.mark === "bar");
  // Recharts' "gap" padding is the smallest step over the whole span. With
  // exactly two positions that is all of the width, so both bars vanish: give
  // each of the two its own half of the plot instead.
  const barPositions = gapBars
    ? [
        ...new Set(
          chartRows.flatMap(({ x }) => (typeof x === "number" ? [x] : [])),
        ),
      ].sort((a, b) => a - b)
    : [];
  const barPair =
    barPositions.length === 2
      ? { at: barPositions, half: (barPositions[1]! - barPositions[0]!) / 2 }
      : null;
  const references = (plane.referenceLines ?? []).map((r) => ({
    ...r,
    projected: projectChecked(axes[r.axis], r.value),
  }));
  const axisWidth = (axis: "left" | "right") => {
    const axisLayers = visible.filter((layer) => layer.axis === axis);
    const values =
      plane.stack === "expand"
        ? []
        : plane.rows.flatMap((row) => {
            const rowValues = axisLayers.flatMap((layer) => {
              const value = row[layer.key];
              return typeof value === "number"
                ? [value]
                : Array.isArray(value)
                  ? value
                  : [];
            });
            // Only a drawn tick reaches the axis; other marks are tooltip text.
            const comparisonValues = axisLayers.flatMap((layer) => {
              const mark = plane.referenceMarks?.get(
                JSON.stringify([row.x, layer.key]),
              );
              return mark?.tick && mark.cell ? [mark.cell.value] : [];
            });
            return plane.stack
              ? [
                  ...rowValues,
                  ...comparisonValues,
                  rowValues.reduce((sum, value) => sum + value, 0),
                  comparisonValues.reduce((sum, value) => sum + value, 0),
                ]
              : [...rowValues, ...comparisonValues];
          });
    const scale = axes[axis];
    const labels = values.flatMap((value) => {
      const projected = project(scale, value);
      return projected === null ? [] : [formatTick(projected, axis)];
    });
    if (plane.stack === "expand")
      labels.push(formatTick(0, axis), formatTick(1, axis));
    for (const value of [
      ...(plane.sharedDomain?.[axis] ?? []),
      ...(plane.axisOptions?.[axis]?.domain
        ? [
            plane.axisOptions[axis]!.domain!.min,
            plane.axisOptions[axis]!.domain!.max,
          ]
        : []),
    ]) {
      const projected = project(scale, value);
      if (projected !== null) labels.push(formatTick(projected, axis));
    }
    for (const reference of references)
      if (reference.axis === axis)
        labels.push(formatTick(reference.projected, axis));
    for (const bound of fitBounds[axis] ?? [])
      labels.push(formatTick(bound, axis));
    return canvasAxisWidth(labels);
  };
  const leftWidth = axisWidth("left");
  const rightWidth = axisWidth("right");
  const curve = (l: CanvasLayer) =>
    l.step ? "stepAfter" : l.smooth ? "monotone" : "linear";
  // A percent stack labels each mark with the share it draws.
  const shareOf = (l: CanvasLayer) => (row: CanvasLayerRow) => {
    const total = layers.reduce(
      (sum, other) =>
        other.overlay || other.axis !== l.axis
          ? sum
          : sum + Number(row[other.key] ?? 0),
      0,
    );
    const value = row[l.key];
    return typeof value === "number" && total > 0 ? value / total : null;
  };
  const labelsFor = (l: CanvasLayer, inside: boolean) =>
    valueLabels && !l.overlay && l.mark !== "band" && !hiddenKeys.has(l.key) ? (
      <LabelList
        dataKey={plane.stack === "expand" ? shareOf(l) : l.key}
        position={inside ? "center" : "top"}
        fill={inside ? "var(--background)" : CHART_TICK.fill}
        fontSize={CHART_TICK.fontSize}
        // An empty slice of a stack has no room for its zero.
        formatter={(v: unknown) =>
          typeof v === "number" && (v !== 0 || !plane.stack)
            ? formatTick(v, l.axis)
            : ""
        }
      />
    ) : null;
  // Without axes the plot runs to the card's left, right and bottom edges.
  const flush = !showAxes;
  const comparisonMark = plane.referenceMarks
    ? [...plane.referenceMarks.values()].find(({ tick }) => tick)
    : undefined;
  const hasComparisonLegend = Boolean(
    comparisonMark && !plane.layers.some(({ referenceOf }) => referenceOf),
  );
  // A series' first comparison speaks for all of them (a range's two edges).
  const comparisonLayers = new Map<string, CanvasLayer>();
  for (const layer of plane.layers) {
    const currentKey = layer.comparisonOf ?? layer.referenceOf;
    if (currentKey && !comparisonLayers.has(currentKey))
      comparisonLayers.set(currentKey, layer);
  }
  const comparisonLayerKeys = new Set(
    plane.layers.filter((layer) => layer.comparisonOf ?? layer.referenceOf),
  );
  const legendLayers = plane.layers
    .filter((layer) => !comparisonLayerKeys.has(layer))
    .flatMap((layer) => {
      const comparison = comparisonLayers.get(layer.key);
      if (!comparison || comparison.legend === false)
        return [{ layer, dashed: Boolean(layer.dash) }];
      return [
        { layer, dashed: Boolean(layer.dash) },
        {
          layer: comparison,
          dashed: comparison.color !== layer.color && Boolean(comparison.dash),
        },
      ];
    });
  const colorOf = new Map(
    plane.layers.map((layer) => [layer.key, layer.color]),
  );
  // A band's previous edges read as faintly as its own.
  const bandEdges = new Set(
    plane.layers.flatMap((layer) =>
      layer.comparisonOf &&
      plane.layers.some(
        ({ key, mark }) => key === layer.comparisonOf && mark === "band",
      )
        ? [layer.key]
        : [],
    ),
  );
  // A point between two gaps draws no segment: mark it, or it cannot be seen.
  const isolatedDots = (l: CanvasLayer) => {
    if (hiddenKeys.has(l.key) || bandEdges.has(l.key)) return false;
    const has = (row: CanvasLayerRow | undefined) => row?.[l.key] != null;
    const alone = new Set<unknown>(
      chartRows.filter(
        (row, i) =>
          has(row) && !has(chartRows[i - 1]) && !has(chartRows[i + 1]),
      ),
    );
    if (!alone.size) return false;
    return function IsolatedDot(raw: unknown) {
      const { key, cx, cy, payload } = raw as {
        key?: string;
        cx?: number;
        cy?: number;
        payload?: unknown;
      };
      return alone.has(payload) &&
        typeof cx === "number" &&
        typeof cy === "number" ? (
        <circle key={key} cx={cx} cy={cy} r={2} fill={l.color} />
      ) : (
        <g key={key} />
      );
    };
  };
  // A previous-period bar stands before its own bar (or, in a stack, the
  // previous stack before the current one), as on the overview's trend.
  const isPreviousBar = (layer: CanvasLayer) =>
    layer.mark === "bar" && Boolean(layer.comparisonOf);
  const previousBars = new Map<string, CanvasLayer[]>();
  for (const layer of visible)
    if (isPreviousBar(layer) && layer.comparisonOf)
      previousBars.set(layer.comparisonOf, [
        ...(previousBars.get(layer.comparisonOf) ?? []),
        layer,
      ]);
  const drawn = plane.stack
    ? [
        ...visible.filter(isPreviousBar),
        ...visible.filter((l) => !isPreviousBar(l)),
      ]
    : visible.flatMap((layer) =>
        isPreviousBar(layer)
          ? []
          : [...(previousBars.get(layer.key) ?? []), layer],
      );
  const gradientScope = chartGradientId(id, "fill");
  const filled = visible.filter((l) => {
    const mark = l.mark;
    return mark === "area" || mark === "band";
  });
  const legend = canvasLegend(
    [
      ...(hasComparisonLegend && comparisonMark
        ? [
            {
              key: "previous-period",
              label: referenceLabels.previous,
              color: comparisonMark.color,
              line: true,
            },
          ]
        : []),
      ...legendLayers.map(({ layer, dashed }) => ({
        key: layer.key,
        label: layer.label,
        color: layer.color,
        dashed,
        pressed: !hidden.has(layer.key),
      })),
    ],
    compact && !focus,
  );
  const legendShown =
    shouldLegend && legend.legend.length + Number(legend.more > 0) > 1;
  const counted =
    plane.shown && plane.shown[0] < plane.shown[1]
      ? `${plane.shown[0]}/${plane.shown[1]}`
      : undefined;
  if (invalid) return <CanvasChartEmpty text={unsupported} unsupported />;
  return (
    <div
      className={`flex min-h-0 flex-1 flex-col ${
        flush ? (legendShown || counted ? "pb-3" : "") : "px-2 pb-3"
      }`}
    >
      <ChartContainer
        config={config}
        className="aspect-auto min-h-0 w-full min-w-0 flex-1"
      >
        <ComposedChart
          data={chartRows}
          margin={chartPlotMargin(showAxes)}
          stackOffset={plane.stack}
          // Bars paired with their previous period space as the overview's.
          {...(previousBars.size ? { barGap: 2, barCategoryGap: "12%" } : {})}
        >
          {filled.length
            ? chartGradientDefs(
                filled.map((layer) => ({
                  id: chartGradientId(gradientScope, layer.key),
                  color: layer.color,
                })),
                filled.filter((layer) => !layer.overlay).length,
                Boolean(plane.stack),
              )
            : null}
          {/* Recharts finds axes by element type: no fragments here. */}
          {showAxes ? <CartesianGrid {...CHART_GRID} /> : null}
          <XAxis
            dataKey="x"
            type={isContinuous ? "number" : "category"}
            scale={
              isContinuous ? "linear" : xScale === "point" ? "point" : "band"
            }
            domain={
              shownX ??
              (barPair
                ? [barPair.at[0]! - barPair.half, barPair.at[1]! + barPair.half]
                : isContinuous
                  ? ["dataMin", "dataMax"]
                  : undefined)
            }
            // A set domain narrower than the data clips it.
            allowDataOverflow={Boolean(xDomain)}
            hide={!showAxes}
            // Keep the first and last bar of a time axis inside the plot.
            padding={gapBars && !barPair ? "gap" : undefined}
            ticks={barPair?.at}
            tickFormatter={projectedXTick}
            tick={CHART_TICK}
            tickLine={false}
            axisLine={false}
            minTickGap={compact ? 38 : CHART_MIN_TICK_GAP}
          />
          {left ? (
            <YAxis
              yAxisId="left"
              hide={!showAxes}
              domain={leftDomain}
              allowDataOverflow={Boolean(plane.axisOptions?.left?.domain)}
              tickFormatter={(v: unknown) => formatTick(v, "left")}
              allowDecimals={axisUnit("left") !== "count"}
              reversed={plane.reverse}
              tick={CHART_TICK}
              tickLine={false}
              axisLine={false}
              width={leftWidth}
              scale="linear"
            />
          ) : null}
          {right ? (
            <YAxis
              yAxisId="right"
              orientation="right"
              hide={!showAxes}
              domain={rightDomain}
              allowDataOverflow={Boolean(plane.axisOptions?.right?.domain)}
              tickFormatter={(v: unknown) => formatTick(v, "right")}
              allowDecimals={axisUnit("right") !== "count"}
              reversed={plane.reverse}
              tick={CHART_TICK}
              tickLine={false}
              axisLine={false}
              width={rightWidth}
              scale="linear"
            />
          ) : null}
          {(["left", "right"] as const).flatMap((axis) =>
            (axis === "left" ? left : right)
              ? (fitBounds[axis] ?? []).map((bound) => (
                  <ReferenceLine
                    key={`fit-${axis}-${bound}`}
                    yAxisId={axis}
                    y={bound}
                    stroke="none"
                    ifOverflow="extendDomain"
                  />
                ))
              : [],
          )}
          {references.map((r, i) => (
            <ReferenceLine
              key={i}
              yAxisId={r.axis}
              y={r.projected}
              stroke={r.color}
              strokeWidth={1}
              // A target past the data widens the axis, unless its range is set.
              ifOverflow={
                plane.axisOptions?.[r.axis]?.domain || plane.stack === "expand"
                  ? "discard"
                  : "extendDomain"
              }
              label={{
                value: r.label,
                position: "insideTopRight",
                fontSize: 11,
                fill: "var(--muted-foreground)",
              }}
            />
          ))}
          {showTooltip ? (
            <ChartTooltip
              cursor={false}
              content={({ active, payload, label }) =>
                active && payload?.length ? (
                  <ChartTooltipBox
                    title={projectedXTick(label as CanvasLayerScalar)}
                    rows={payload.flatMap((item) => {
                      const key = String(item.dataKey);
                      if (
                        item.value == null ||
                        hiddenKeys.has(key) ||
                        referenceLayers.has(key)
                      )
                        return [];
                      const at = JSON.stringify([
                        rawX.get(label as CanvasLayerScalar) ?? label,
                        key,
                      ]);
                      const prior = plane.referenceMarks?.get(at);
                      const current = (
                        item.payload as Record<string, unknown> | undefined
                      )?.[key];
                      return [
                        {
                          key,
                          label: config[key]?.label ?? key,
                          color: colorOf.get(key) ?? String(item.color),
                          value: plane.exact.get(at) ?? String(item.value),
                        },
                        ...(prior && typeof current === "number"
                          ? chartReferenceRows(
                              key,
                              current,
                              prior.cell?.value,
                              () => prior.cell?.text ?? "",
                              referenceLabels,
                              prior.color,
                              polarity,
                            )
                          : []),
                      ];
                    })}
                  />
                ) : null
              }
            />
          ) : null}
          {canRange ? (
            <Brush
              dataKey="x"
              startIndex={brush?.[0]}
              endIndex={brush?.[1]}
              height={20}
              stroke={brushColor}
              fill="var(--card)"
              tickFormatter={formatX}
              onChange={({ startIndex, endIndex }) => {
                if (
                  typeof startIndex === "number" &&
                  typeof endIndex === "number"
                )
                  setBrush((prev) =>
                    prev?.data === chartRows &&
                    prev.indices[0] === startIndex &&
                    prev.indices[1] === endIndex
                      ? prev
                      : { data: chartRows, indices: [startIndex, endIndex] },
                  );
              }}
            />
          ) : null}
          {drawn.map((l) => {
            const alpha = hiddenKeys.has(l.key) ? 0 : 1;
            const key = l.key,
              graphicId = `${id}-${key}`;
            const stack = !plane.stack
              ? undefined
              : isPreviousBar(l)
                ? `stack-${l.axis}-previous`
                : !l.overlay
                  ? `stack-${l.axis}`
                  : undefined;
            if (l.mark === "bar" || l.mark === "rect")
              return (
                <Bar
                  key={key}
                  id={graphicId}
                  yAxisId={l.axis}
                  dataKey={key}
                  fill={l.color}
                  opacity={alpha}
                  stackId={stack}
                  maxBarSize={CHART_MAX_BAR_SIZE}
                  shape={
                    plane.referenceMarks && !l.overlay
                      ? tickedBar(plane.referenceMarks, key)
                      : undefined
                  }
                  {...animation}
                >
                  {labelsFor(l, Boolean(stack))}
                  {l.dynamic
                    ? plane.rows.map((row, i) => {
                        const style = l.dynamic?.get(
                          row.x as CanvasLayerScalar,
                        );
                        return (
                          <Cell
                            key={i}
                            fill={style?.color ?? l.color}
                            fillOpacity={style?.opacity ?? 1}
                          />
                        );
                      })
                    : null}
                </Bar>
              );
            if (l.mark === "area" || l.mark === "band")
              return (
                <Area
                  key={key}
                  id={graphicId}
                  yAxisId={l.axis}
                  dataKey={key}
                  stroke={l.color}
                  strokeWidth={CHART_STROKE_WIDTH}
                  strokeOpacity={
                    l.mark === "band" ? BAND_EDGE_OPACITY : undefined
                  }
                  fill={`url(#${chartGradientId(gradientScope, key)})`}
                  opacity={alpha}
                  stackId={stack}
                  strokeDasharray={l.dash}
                  type={curve(l)}
                  dot={isolatedDots(l)}
                  activeDot={
                    l.mark === "band" || !alpha
                      ? false
                      : chartActiveDot(l.color)
                  }
                  connectNulls={false}
                  {...animation}
                >
                  {labelsFor(l, false)}
                </Area>
              );
            if (l.mark === "point" || l.mark === "symbol")
              return (
                <Scatter
                  key={key}
                  id={graphicId}
                  yAxisId={l.axis}
                  dataKey={key}
                  fill={l.color}
                  shape={
                    l.dynamic
                      ? (glyph: unknown) => {
                          const g = glyph as {
                            cx?: number;
                            cy?: number;
                            payload?: Record<string, unknown>;
                          };
                          const original = g.payload?.__canvasOriginalX;
                          const v =
                            typeof original === "number" ||
                            typeof original === "string"
                              ? l.dynamic?.get(original)
                              : undefined;
                          const cx = g.cx,
                            cy = g.cy,
                            r = (v ? Math.sqrt(v.size) : 0.3) * 10;
                          if (
                            typeof cx !== "number" ||
                            typeof cy !== "number" ||
                            !Number.isFinite(cx) ||
                            !Number.isFinite(cy) ||
                            r <= 0
                          )
                            return <g />;
                          const color = v?.color ?? l.color,
                            opacity = v?.opacity ?? 1;
                          if (v?.shape === "square")
                            return (
                              <rect
                                x={cx - 0.886 * r}
                                y={cy - 0.886 * r}
                                width={1.772 * r}
                                height={1.772 * r}
                                fill={color}
                                opacity={opacity}
                              />
                            );
                          if (v?.shape === "diamond") {
                            const a = Math.sqrt(Math.PI / 2) * r;
                            return (
                              <path
                                d={
                                  "M" +
                                  cx +
                                  "," +
                                  (cy - a) +
                                  "L" +
                                  (cx + a) +
                                  "," +
                                  cy +
                                  "L" +
                                  cx +
                                  "," +
                                  (cy + a) +
                                  "L" +
                                  (cx - a) +
                                  "," +
                                  cy +
                                  "Z"
                                }
                                fill={color}
                                opacity={opacity}
                              />
                            );
                          }
                          if (v?.shape === "triangle") {
                            const a = Math.sqrt(Math.PI / 2) * r;
                            return (
                              <path
                                d={
                                  "M" +
                                  cx +
                                  "," +
                                  (cy - (a * 4) / 3) +
                                  "L" +
                                  (cx + a) +
                                  "," +
                                  (cy + (a * 2) / 3) +
                                  "L" +
                                  (cx - a) +
                                  "," +
                                  (cy + (a * 2) / 3) +
                                  "Z"
                                }
                                fill={color}
                                opacity={opacity}
                              />
                            );
                          }
                          return (
                            <circle
                              cx={cx}
                              cy={cy}
                              r={r}
                              fill={color}
                              opacity={opacity}
                            />
                          );
                        }
                      : undefined
                  }
                  isAnimationActive={false}
                />
              );
            if (l.mark === "text")
              return (
                <Line
                  key={key}
                  id={graphicId}
                  yAxisId={l.axis}
                  dataKey={key}
                  stroke="none"
                  dot={false}
                  isAnimationActive={false}
                >
                  <LabelList
                    dataKey={key}
                    fill={l.color}
                    fontSize={CHART_TICK.fontSize}
                  />
                </Line>
              );
            if (l.mark === "tick")
              return (
                <Bar
                  key={key}
                  id={graphicId}
                  yAxisId={l.axis}
                  dataKey={key}
                  fill={l.color}
                  barSize={1}
                  isAnimationActive={false}
                />
              );
            return (
              <Line
                key={key}
                id={graphicId}
                yAxisId={l.axis}
                dataKey={key}
                stroke={l.color}
                strokeOpacity={
                  bandEdges.has(l.key) ? BAND_EDGE_OPACITY : undefined
                }
                strokeDasharray={l.dash}
                type={curve(l)}
                opacity={alpha ? undefined : 0}
                dot={isolatedDots(l)}
                activeDot={
                  bandEdges.has(l.key) || !alpha
                    ? false
                    : chartActiveDot(l.color)
                }
                strokeWidth={CHART_STROKE_WIDTH}
                connectNulls={false}
                {...animation}
              >
                {labelsFor(l, false)}
              </Line>
            );
          })}
        </ComposedChart>
      </ChartContainer>
      {canRange && brush && brush[0] < brush[1] ? (
        <button
          type="button"
          className="mb-1 self-end px-2 text-xs text-muted-foreground underline"
          onClick={() => {
            const lower = plane.rows[brush[0]]?.x,
              upper = plane.rows[brush[1]]?.x;
            if (
              typeof lower === "number" &&
              typeof upper === "number" &&
              lower < upper
            )
              onRange?.(lower, upper);
          }}
        >
          {rangeLabel}
        </button>
      ) : null}
      {legendShown || counted ? (
        <ChartLegend
          items={legendShown ? legend.legend : []}
          more={legendShown ? legend.more : 0}
          trailing={counted}
          onToggle={(key) =>
            setHidden((prev) => {
              const next = new Set(prev);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            })
          }
        />
      ) : null}
      {onSelect && categories?.length ? (
        // Filter links for keyboard and screen-reader users, shown only while
        // one has focus; sighted pointer users pick on the chart itself.
        <div className="sr-only flex shrink-0 flex-wrap gap-1 px-1 text-xs focus-within:not-sr-only">
          {categories.map((cell) => (
            <button
              key={cell.key}
              type="button"
              className="truncate text-muted-foreground underline"
              onClick={() => onSelect(cell.select)}
            >
              {cell.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
