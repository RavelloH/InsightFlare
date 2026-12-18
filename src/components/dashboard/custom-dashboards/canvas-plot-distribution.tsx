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

import { createDatasetKey, type DatasetRow } from "@/lib/analytics/dataset";
import type { DataPolarity } from "@/lib/custom-dashboards/contract/definitions";

import {
  CHART_COMPARISON_DASH,
  CHART_GRID,
  CHART_MIN_TICK_GAP,
  CHART_STROKE_WIDTH,
  CHART_TICK,
  chartActiveDot,
  chartPlotMargin,
  type ChartReferenceLabels,
  chartReferenceLabels,
  chartReferenceRows,
  chartShowsAxes,
  ChartTooltipBox,
  useChartAnimation,
} from "./canvas-chart-chrome";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryPalette,
  canvasComparisonColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  drawMode,
  label,
  number,
  range,
  role,
  tickText,
  unit,
} from "./canvas-plot-fields";
import {
  plotAxisWidth,
  PlotEmpty,
  PlotFrame,
  plotValueAxis,
} from "./canvas-plot-recharts-kit";
import { SVG_MARK_GAP } from "./canvas-plot-svg-kit";
import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldValue,
  canvasInterval,
  sameCanvasDataset,
} from "./canvas-view-model";

const PRIMARY = resolveCanvasColor();
const SHARE_TICKS = [0, 0.25, 0.5, 0.75, 1];
const MAX_GROUPS = 8;

/** One bin or sample point of a distribution, with its plotted height. */
export interface CanvasDistributionCell {
  readonly row: DatasetRow;
  readonly first: number;
  readonly last: number;
  height: number;
  readonly count: number;
}

export interface CanvasDistributionGroup {
  readonly key: string;
  readonly color: string;
  readonly name: string;
  readonly rows: CanvasDistributionCell[];
}

export interface CanvasDistributionData {
  readonly mode: string | null;
  readonly series?: CanvasBoundField;
  readonly example?: CanvasBoundField;
  readonly y: CanvasBoundField;
  /** The bin column, bound or inferred from the value's `_bin` sibling. */
  readonly xInterval?: CanvasBoundField;
  readonly groups: readonly CanvasDistributionGroup[];
  readonly evenBins: boolean;
}

/**
 * Reads a histogram, CDF, density or violin binding into sorted groups of
 * bins. Returns null when the rows cannot form a valid distribution.
 */
export function canvasDistributionGroups(
  props: CanvasPlotProps,
): CanvasDistributionData | null {
  const mode = drawMode(props);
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
  const inferredBin: CanvasBoundField | undefined = intervalSibling
    ? {
        ref: { datasetId: dataset.id, fieldId: intervalSibling.id },
        column: intervalSibling,
        dataset,
      }
    : undefined;
  const xInterval = bin ?? inferredBin;
  const groups = new Map<string, CanvasDistributionGroup>();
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
      key,
      // Violin groups sit on the axis with no legend, so they keep one colour.
      color: value && mode !== "violin" ? seriesColor([value]).color : PRIMARY,
      name: series ? label(props, series, row) : y.column.label,
      rows: [],
    };
    const height = mode === "histogram" ? v / (last - first) : v;
    if (!Number.isFinite(height)) return null;
    group.rows.push({ row, first, last, height, count: v });
    groups.set(key, group);
    if (groups.size > MAX_GROUPS) return null;
  }
  if (!groups.size) return null;
  for (const group of groups.values()) {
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
  }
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
  return {
    mode,
    series,
    example,
    y,
    xInterval,
    groups: [...groups.values()],
    evenBins,
  };
}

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
  /** Source value per group key, for the previous-period change. */
  readonly counts: Readonly<Record<string, number>>;
  /** Formatted source value per group key, for the tooltip. */
  readonly exact: Readonly<Record<string, string>>;
}

export interface CanvasDistributionScene {
  readonly mode: "histogram" | "cdf" | "density";
  /** Bins are drawn as areas, steps and lines as one line per group. */
  readonly shape: "bins" | "step" | "line";
  readonly groups: readonly {
    readonly key: string;
    readonly name: string;
    readonly color: string;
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
    readonly rows: readonly Omit<CanvasDistributionRow, "title">[];
    readonly polarity: DataPolarity;
  } | null;
  readonly xAxis: Axis;
  readonly yAxis: Axis;
  readonly xFormat: (value: number) => string;
  readonly yFormat: (value: number) => string;
  readonly xName?: string;
  readonly yName?: string;
}

/**
 * Marks for histograms, CDFs and densities. Pure, so tests can check bin
 * edges and heights without rendering.
 */
export function canvasDistributionScene(
  props: CanvasPlotProps,
): CanvasDistributionScene | null {
  const mode = drawMode(props);
  if (mode !== "histogram" && mode !== "cdf" && mode !== "density") return null;
  const data = canvasDistributionGroups(props);
  if (!data) return null;
  const { example, y, xInterval, evenBins } = data;
  const shape =
    mode === "cdf"
      ? "step"
      : mode === "histogram" || xInterval
        ? "bins"
        : "line";
  const groups = data.groups.map((group, index) => ({
    ...group,
    key: `g${index}`,
  }));
  const bins: CanvasDistributionBin[] = [];
  const rows = new Map<
    number,
    {
      x: number;
      title: string;
      values: Record<string, number>;
      counts: Record<string, number>;
      exact: Record<string, string>;
    }
  >();
  for (const group of groups)
    for (const cell of group.rows) {
      if (shape === "bins")
        bins.push({
          group: group.key,
          first: cell.first,
          last: cell.last,
          height: cell.height,
        });
      const x = shape === "bins" ? (cell.first + cell.last) / 2 : cell.last;
      const row = rows.get(x) ?? {
        x,
        title: label(props, xInterval ?? example, cell.row),
        values: {},
        counts: {},
        exact: {},
      };
      row.values[group.key] = cell.height;
      row.counts[group.key] = cell.count;
      row.exact[group.key] = label(props, y, cell.row);
      rows.set(x, row);
    }
  // The header's previous period, read by the same rules and matched to the
  // current groups; a group that only existed last period is left out.
  const prior = canvasDistributionGroups({
    ...props,
    model: { ...props.model, roles: props.model.referenceRoles },
  });
  const keyOf = new Map(
    data.groups.map((group, index) => [group.key, `g${index}`] as const),
  );
  const referenceBins: CanvasDistributionBin[] = [];
  const reference = new Map<
    number,
    {
      x: number;
      values: Record<string, number>;
      counts: Record<string, number>;
      exact: Record<string, string>;
    }
  >();
  for (const group of prior?.groups ?? []) {
    const key = keyOf.get(group.key);
    if (!key || !prior) continue;
    for (const cell of group.rows) {
      if (shape === "bins")
        referenceBins.push({
          group: key,
          first: cell.first,
          last: cell.last,
          height: cell.height,
        });
      const x = shape === "bins" ? (cell.first + cell.last) / 2 : cell.last;
      const row = reference.get(x) ?? { x, values: {}, counts: {}, exact: {} };
      row.values[key] = cell.height;
      row.counts[key] = cell.count;
      row.exact[key] = label(props, prior.y, cell.row);
      reference.set(x, row);
    }
  }
  const priorHeights = [...reference.values()].flatMap((row) =>
    Object.values(row.values),
  );
  const full = groups.flatMap((group) => group.rows);
  const xField = xInterval ?? example;
  const percent = mode === "cdf";
  return {
    mode,
    shape,
    groups: groups.map(({ key, name, color }) => ({ key, name, color })),
    bins,
    rows: [...rows.values()].sort((a, b) => a.x - b.x),
    reference: reference.size
      ? {
          bins: referenceBins,
          rows: [...reference.values()].sort((a, b) => a.x - b.x),
          polarity: canvasMetricPolarity(
            y,
            props.model.visual,
            props.model.legacy,
          ),
        }
      : null,
    xAxis: plotValueAxis(
      range(full.flatMap(({ first, last }) => [first, last])),
      4,
      false,
    ),
    yAxis: percent
      ? { domain: [0, 1], ticks: SHARE_TICKS }
      : plotValueAxis(
          range([...full.map(({ height }) => height), ...priorHeights], true),
          4,
          false,
        ),
    xFormat: (value) => tickText(props, xField, value),
    yFormat: (value) => tickText(props, y, value, percent),
    xName: unit(xField),
    yName:
      mode === "histogram"
        ? evenBins || !xInterval
          ? y.column.label
          : // Uneven bins plot count per unit of width, so say so.
            `${y.column.label} / ${xInterval.column.unit || xInterval.column.label}`
        : unit(y),
  };
}

function DistributionChart({
  scene,
  labels,
  showAxes,
}: {
  readonly scene: CanvasDistributionScene;
  readonly labels: ChartReferenceLabels;
  /** Both axes are values, so both show only on big cards. */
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
    return [...byPoint.values()].sort((a, b) => (a.x ?? 0) - (b.x ?? 0));
  }, [scene]);
  const byX = useMemo(
    () => new Map(scene.rows.map((row) => [row.x, row])),
    [scene],
  );
  const priorByX = useMemo(
    () => new Map(scene.reference?.rows.map((row) => [row.x, row])),
    [scene],
  );
  const colors = useMemo(
    () => new Map(scene.groups.map((group) => [group.key, group.color])),
    [scene],
  );
  const gold = useMemo(
    () =>
      new Map(
        scene.groups.map((group, index) => [
          group.key,
          canvasComparisonColor(index, scene.groups.length),
        ]),
      ),
    [scene],
  );
  // Overlapping groups stay readable through each other.
  const several = scene.groups.length > 1;
  const activeX = active == null ? undefined : data[active]?.x;
  const activeRow = activeX === undefined ? undefined : byX.get(activeX);
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart
        data={data}
        // Room for half of the top tick, so the even thinning below never
        // has to drop it and skip most of the axis.
        margin={chartPlotMargin(showAxes, 12)}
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
          width={plotAxisWidth(scene.yAxis.ticks.map(scene.yFormat))}
          // Thin a short axis in even steps that keep the zero line labelled.
          interval="equidistantPreserveStart"
          minTickGap={4}
        />
        <ChartTooltip
          cursor={false}
          content={({ active: shown, label: x }) => {
            const row = byX.get(Number(x));
            const prior = priorByX.get(Number(x));
            return shown && row ? (
              <ChartTooltipBox
                title={row.title}
                rows={scene.groups.flatMap((group) =>
                  group.key in row.exact
                    ? [
                        {
                          key: group.key,
                          label: group.name,
                          color: group.color,
                          value: row.exact[group.key] ?? "",
                        },
                        ...(scene.reference
                          ? chartReferenceRows(
                              group.key,
                              row.counts[group.key] ?? 0,
                              prior?.counts[group.key],
                              () => prior?.exact[group.key] ?? "",
                              labels,
                              gold.get(group.key) ?? PRIMARY,
                              scene.reference.polarity,
                            )
                          : []),
                      ]
                    : [],
                )}
              />
            ) : null;
          }}
        />
        {scene.shape === "bins"
          ? scene.bins.map((bin) => {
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
                  fill={colors.get(bin.group) ?? PRIMARY}
                  // Solid bins; the hovered one stays solid while the rest dim.
                  fillOpacity={
                    several ? (lit ? 0.8 : 0.5) : activeRow && !lit ? 0.6 : 1
                  }
                  // A thin card-coloured seam keeps neighbouring bins apart.
                  stroke={SVG_MARK_GAP}
                  strokeWidth={1}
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
                stroke={gold.get(bin.group) ?? PRIMARY}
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
                  ? { r: 2, fill: group.color, stroke: group.color }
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
export function CanvasDistributionPlot(props: CanvasPlotProps) {
  const scene = useMemo(() => canvasDistributionScene(props), [props]);
  if (!scene || !scene.rows.length) return <PlotEmpty props={props} />;
  return (
    <PlotFrame
      xName={scene.xName}
      yName={scene.yName}
      legend={
        scene.groups.length > 1
          ? scene.groups.map(({ key, name, color }) => ({
              key,
              label: name,
              color,
            }))
          : []
      }
    >
      <DistributionChart
        scene={scene}
        labels={chartReferenceLabels(props.messages)}
        showAxes={chartShowsAxes(props.size, props.focus)}
      />
    </PlotFrame>
  );
}
