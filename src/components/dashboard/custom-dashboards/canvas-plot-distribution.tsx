import { useMemo } from "react";
import {
  type CanvasDistributionBin,
  CanvasDistributionChart,
  type CanvasDistributionRow,
  type CanvasDistributionScene,
} from "@insightflare/product-ui/canvas-charts";

import { createDatasetKey, type DatasetRow } from "@/lib/analytics/dataset";
import {
  type CanvasBoundField,
  canvasFieldOverride,
  canvasFieldValue,
  canvasInterval,
  canvasUnitText,
  completeReferenceRoles,
  sameCanvasDataset,
} from "@/lib/custom-dashboards/query/canvas-view-model";
import { durationFormat } from "@/lib/dashboard/format";

import {
  type ChartReferenceLabels,
  chartReferenceLabels,
  chartReferenceRows,
  chartShowsAxes,
  type ChartTooltipRow,
} from "./canvas-chart-chrome";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryPalette,
  canvasComparisonColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  axisName,
  axisUnit,
  drawMode,
  label,
  number,
  range,
  role,
  tickText,
} from "./canvas-plot-fields";
import { PlotEmpty, plotValueAxis } from "./canvas-plot-recharts-kit";
import type { CanvasPlotProps } from "./canvas-render";

export type {
  CanvasDistributionBin,
  CanvasDistributionRow,
  CanvasDistributionScene,
};

const PRIMARY = resolveCanvasColor();
const SHARE_TICKS = [0, 0.25, 0.5, 0.75, 1];
const MAX_GROUPS = 8;

/** One bin or sample point of a distribution, with its plotted height. */
export interface CanvasDistributionCell {
  readonly row: DatasetRow;
  first: number;
  last: number;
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
  /** Groups past the first eight, which are not drawn. */
  readonly hidden: number;
}

/** A bound bin or value field, read as the numbers its bins are made of. */
function numericField(field: CanvasBoundField): CanvasBoundField {
  return field.column.unit || field.column.type === "interval"
    ? { ...field, column: { ...field.column, type: "decimal" } }
    : field;
}

/** The statistics that the rows of a bin column were built from, by group. */
function binStatistics(bin: CanvasBoundField | undefined) {
  const provider = bin?.dataset.metadata.provider as
    | {
        readonly statistics?: readonly {
          readonly statistics: Readonly<
            Record<
              string,
              { underflow?: number; overflow?: number; spacing?: string }
            >
          >;
        }[];
      }
    | undefined;
  const id = bin?.column.id.replace(/_bin$/, "") ?? "";
  return (provider?.statistics ?? []).flatMap(
    ({ statistics }) => statistics[id] ?? [],
  );
}

/** Samples outside the bins. */
function outsideBins(bin: CanvasBoundField | undefined): number {
  return binStatistics(bin).reduce(
    (sum, { underflow = 0, overflow = 0 }) => sum + underflow + overflow,
    0,
  );
}

/** An edge as a time the reader knows ("30m"), unless the card formats it. */
function edgeText(
  props: CanvasPlotProps,
  field: CanvasBoundField,
  value: number,
): string {
  const style = canvasFieldOverride(field, props.model.visual);
  return field.column.unit === "ms" &&
    !style?.format &&
    !style?.displayUnit &&
    value % 1_000 === 0
    ? durationFormat(props.locale, value)
    : tickText(props, numericField(field), value);
}

/** The axis of auto bins that widen away from zero. */
export interface CanvasWideningBins {
  /** The edges as text, at 0, 1, 2 and so on. */
  readonly ticks: readonly string[];
  readonly title: (cell: CanvasDistributionCell) => string;
  /** A bin's share of the samples, which stands for its density. */
  readonly share: (cell: CanvasDistributionCell) => string;
}

/**
 * Auto bins that widen away from zero are drawn equally wide, with their edges
 * as ticks: on an even axis the widest one would leave no room for the rest.
 * Moves both periods onto that axis, where a bin's height is its count or its
 * share of the samples. Null when the bins keep to an even axis.
 */
export function placeWideningBins(
  props: CanvasPlotProps,
  current: CanvasDistributionData,
  prior: CanvasDistributionData | null,
): CanvasWideningBins | null {
  const field = current.xInterval;
  if (
    !field ||
    !binStatistics(field).some(({ spacing }) => spacing === "widening")
  )
    return null;
  const cells = [current, prior].flatMap(
    (data) => data?.groups.flatMap(({ rows }) => rows) ?? [],
  );
  const edges = [
    ...new Set(cells.flatMap(({ first, last }) => [first, last])),
  ].sort((a, b) => a - b);
  const place = new Map(edges.map((edge, index) => [edge, index]));
  for (const cell of cells) {
    if (current.mode === "histogram") cell.height = cell.count;
    else if (current.mode !== "cdf") cell.height *= cell.last - cell.first;
    cell.first = place.get(cell.first)!;
    cell.last = place.get(cell.last)!;
  }
  const ticks = edges.map((edge) => edgeText(props, field, edge));
  return {
    ticks,
    title: ({ first, last }) =>
      `[${ticks[first]}, ${ticks[last]}${last === edges.length - 1 ? "]" : ")"}`,
    share: ({ height }) => tickText(props, current.y, height, true),
  };
}

/** The "N outside the bins" line, for this period and the compared one. */
export function distributionNote(
  props: CanvasPlotProps,
  current: CanvasBoundField | undefined,
  reference: CanvasBoundField | undefined,
): string {
  return [current, reference]
    .flatMap((field, index) => {
      const count = outsideBins(field);
      if (!count) return [];
      const text =
        props.messages.customDashboards.canvas.render.outOfRange.replace(
          "{count}",
          new Intl.NumberFormat(props.locale).format(count),
        );
      return [
        index
          ? `${props.messages.dashboardHeader.previousPeriod} ${text}`
          : text,
      ];
    })
    .join(" · ");
}

/**
 * Reads a histogram, CDF, density or violin binding into sorted groups of
 * bins. Returns null when the rows cannot form a valid distribution.
 */
export function canvasDistributionGroups(
  props: CanvasPlotProps,
  /** The groups to read, for matching the compared period to the current one. */
  only?: ReadonlySet<string>,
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
  const keyOf = (row: DatasetRow) =>
    series ? createDatasetKey([canvasFieldValue(series, row)]) : "series";
  // The eight largest groups by sample count, in the query's own order.
  const frequency = dataset.columns.find(({ id }) => id.endsWith("_frequency"));
  const sizes = new Map<string, number>();
  for (const row of dataset.rows) {
    const cell = frequency && row.values[frequency.id];
    sizes.set(
      keyOf(row),
      (sizes.get(keyOf(row)) ?? 0) +
        (cell?.kind === "value" ? Number(cell.value) : 0),
    );
  }
  const kept =
    only ??
    new Set(
      [...sizes]
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_GROUPS)
        .map(([key]) => key),
    );
  const rows = dataset.rows.filter((row) => kept.has(keyOf(row)));
  const seriesColor = canvasCategoryPalette(
    series?.column.dimensionIdentity ?? "distribution",
    series ? rows.map((row) => [canvasFieldValue(series, row)]) : [],
  );
  for (const row of rows) {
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
    const key = keyOf(row);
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
    hidden: only ? 0 : sizes.size - kept.size,
  };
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
  // The header's previous period, read by the same rules and matched to the
  // current groups; a group that only existed last period is left out.
  const prior = canvasDistributionGroups(
    {
      ...props,
      model: { ...props.model, roles: completeReferenceRoles(props.model) },
    },
    new Set(data.groups.map((group) => group.key)),
  );
  const { example, y, xInterval } = data;
  const widening = placeWideningBins(props, data, prior);
  const evenBins = data.evenBins || !!widening;
  // On the axis of widening bins a density is the share of each bin.
  const share = mode === "density" ? widening?.share : undefined;
  const exact = (field: CanvasBoundField, cell: CanvasDistributionCell) =>
    share?.(cell) ?? label(props, field, cell.row);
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
        title:
          widening?.title(cell) ?? label(props, xInterval ?? example, cell.row),
        values: {},
        counts: {},
        exact: {},
      };
      row.values[group.key] = cell.height;
      row.counts[group.key] = cell.count;
      row.exact[group.key] = exact(y, cell);
      rows.set(x, row);
    }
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
      row.exact[key] = exact(prior.y, cell);
      reference.set(x, row);
    }
  }
  const priorHeights = [...reference.values()].flatMap((row) =>
    Object.values(row.values),
  );
  const full = groups.flatMap((group) => group.rows);
  // The axis also covers last period's bins, so none falls outside the plot.
  const drawn = [
    ...full,
    ...(prior?.groups.flatMap((group) =>
      keyOf.has(group.key) ? group.rows : [],
    ) ?? []),
  ];
  const xField = xInterval ?? example;
  const note = distributionNote(props, xInterval, prior?.xInterval);
  const percent = mode === "cdf";
  const gold = new Map(
    groups.map((group, index) => [
      group.key,
      canvasComparisonColor(index, groups.length),
    ]),
  );
  const polarity = canvasMetricPolarity(y, props.model.visual);
  const labels: ChartReferenceLabels = chartReferenceLabels(props.messages);
  const hasReference = reference.size > 0;
  /** A stop's tooltip: each group's value, then its previous-period rows. */
  const tipOf = (row: {
    readonly x: number;
    readonly counts: Readonly<Record<string, number>>;
    readonly exact: Readonly<Record<string, string>>;
  }): ChartTooltipRow[] => {
    const prior = reference.get(row.x);
    return groups.flatMap((group) =>
      group.key in row.exact
        ? [
            {
              key: group.key,
              label: group.name,
              color: group.color,
              value: row.exact[group.key] ?? "",
            },
            ...(hasReference
              ? chartReferenceRows(
                  group.key,
                  row.counts[group.key] ?? 0,
                  prior?.counts[group.key],
                  () => prior?.exact[group.key] ?? "",
                  labels,
                  gold.get(group.key) ?? PRIMARY,
                  polarity,
                )
              : []),
          ]
        : [],
    );
  };
  return {
    mode,
    shape,
    primary: PRIMARY,
    groups: groups.map(({ key, name, color, rows }) => ({
      key,
      name,
      color,
      reference: gold.get(key) ?? PRIMARY,
      // A cumulative curve rises from nothing at its first bin's lower edge.
      ...(percent && rows[0] && rows[0].first < rows[0].last
        ? { start: rows[0].first }
        : {}),
    })),
    bins,
    rows: [...rows.values()]
      .sort((a, b) => a.x - b.x)
      .map((row) => ({
        x: row.x,
        title: row.title,
        values: row.values,
        tip: tipOf(row),
      })),
    reference: hasReference
      ? {
          bins: referenceBins,
          rows: [...reference.values()]
            .sort((a, b) => a.x - b.x)
            .map(({ x, values }) => ({ x, values })),
        }
      : null,
    xAxis: widening
      ? {
          domain: [0, widening.ticks.length - 1],
          ticks: widening.ticks.map((_, index) => index),
        }
      : plotValueAxis(
          range(drawn.flatMap(({ first, last }) => [first, last])),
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
    xFormat: (value) =>
      widening?.ticks[value] ??
      tickText(props, xField && numericField(xField), value),
    yFormat: (value) => tickText(props, y, value, percent || !!share),
    // The ticks already carry the unit, so the axis is named for its field.
    xName: axisName(props, xField),
    yName:
      percent || share
        ? // The ticks already read as percentages.
          undefined
        : mode !== "histogram"
          ? axisUnit(y, props.model.visual)
          : evenBins || !xInterval
            ? y.column.label
            : // Uneven bins plot count per unit of width, so say so.
              canvasUnitText(xInterval.column.unit)
              ? `${y.column.label} / ${canvasUnitText(xInterval.column.unit)}`
              : props.messages.customDashboards.canvas.render.perWidth.replace(
                  "{value}",
                  y.column.label,
                ),
    ...(data.hidden ? { more: data.hidden } : {}),
    ...(note ? { note } : {}),
  };
}

/** Histograms, CDFs and densities, drawn by product-ui's CanvasDistributionChart. */
export function CanvasDistributionPlot(props: CanvasPlotProps) {
  const scene = useMemo(() => canvasDistributionScene(props), [props]);
  if (!scene || !scene.rows.length) return <PlotEmpty props={props} />;
  return (
    <CanvasDistributionChart
      scene={scene}
      showAxes={props.size === "fat" || chartShowsAxes(props.size, props.focus)}
      legend={
        scene.groups.length > 1
          ? scene.groups.map(({ key, name, color }) => ({
              key,
              label: name,
              color,
            }))
          : []
      }
    />
  );
}
