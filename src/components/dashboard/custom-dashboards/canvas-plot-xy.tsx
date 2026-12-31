import { useMemo } from "react";
import {
  CANVAS_XY_MAX_AREA,
  CANVAS_XY_POINT_AREA,
  CanvasXyChart,
  type CanvasXyGroup,
  type CanvasXyPoint,
  type CanvasXyScene,
} from "@insightflare/product-ui/canvas-charts";

import {
  createDatasetKey,
  type DatasetRow,
  datasetValue,
} from "@/lib/analytics/dataset";
import {
  type CanvasBoundField,
  canvasFieldValue,
  durationValueHasUnit,
  formatCanvasFieldCell,
  sameCanvasDataset,
} from "@/lib/custom-dashboards/query/canvas-view-model";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

import {
  type ChartLegendItem,
  chartReferenceLabels,
  chartShowsAxes,
} from "./canvas-chart-chrome";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryPalette,
  canvasComparisonColor,
  canvasContinuousColor,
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
} from "./canvas-plot-fields";
import { PlotEmpty } from "./canvas-plot-recharts-kit";
import { svgNiceTicks } from "./canvas-plot-svg-kit";
import type { CanvasPlotProps } from "./canvas-render";

export type { CanvasXyGroup, CanvasXyPoint, CanvasXyScene };

const PRIMARY = resolveCanvasColor();
const MAX_AREA = CANVAS_XY_MAX_AREA;
const POINT_AREA = CANVAS_XY_POINT_AREA;
const MAX_LEGEND = 8;
const COLOR_STEPS = 5;

/** An axis is named for its field, with a unit its ticks do not imply. */
function axisName(props: CanvasPlotProps, field: CanvasBoundField) {
  const { column } = field;
  return column.unit &&
    column.unit !== "count" &&
    column.unit !== "ratio" &&
    !durationValueHasUnit(field, props.model.visual)
    ? `${column.label} (${column.unit})`
    : column.label;
}

/**
 * A measured colour groups points into equal ranges of its values, shaded
 * light to dark, rather than one series per value.
 */
function colorRanges(
  props: CanvasPlotProps,
  field: CanvasBoundField,
  rows: readonly DatasetRow[],
) {
  const values = rows.flatMap((row) => number(field, row) ?? []);
  if (!values.length) return null;
  const [low, high] = [Math.min(...values), Math.max(...values)];
  const steps = high > low ? COLOR_STEPS : 1;
  const width = (high - low) / steps;
  return (row: DatasetRow) => {
    const value = number(field, row);
    if (value == null) return null;
    const index = width
      ? Math.min(steps - 1, Math.floor((value - low) / width))
      : 0;
    const from = tickText(props, field, low + index * width);
    const to = tickText(props, field, low + (index + 1) * width);
    return {
      order: index,
      label: steps > 1 ? `${from} – ${to}` : from,
      color: canvasContinuousColor(
        steps > 1 ? 0.25 + (0.75 * index) / (steps - 1) : 1,
      ),
    };
  };
}

function axis(domain: readonly [number, number], count: number) {
  const nice = svgNiceTicks(padded(domain), count);
  return {
    domain: [nice.domain[0], nice.domain[1]] as [number, number],
    ticks: nice.values,
  };
}

/** A tooltip value: two decimals, or three digits of a small one. */
function rounded(
  props: CanvasPlotProps,
  field: CanvasBoundField,
  row: DatasetRow,
) {
  const value = number(field, row);
  if (value == null || Number.isInteger(value)) return label(props, field, row);
  return formatCanvasFieldCell(
    datasetValue(
      Math.abs(value) >= 1
        ? Math.round(value * 100) / 100
        : Number(value.toPrecision(3)),
    ),
    props.locale,
    field,
    props.model.visual,
  );
}

/** The colour groups, then the previous period's marks when any are drawn. */
function xyLegend(
  props: CanvasPlotProps,
  groups: readonly CanvasXyGroup[],
  coloured: boolean,
  gold: string,
): ChartLegendItem[] {
  const compared = groups.some(({ points }) =>
    points.some(({ prior }) => prior),
  );
  // Identify the largest named bubble without requiring pointer hover.
  if (
    !compared &&
    !coloured &&
    props.model.presetId === "bubble" &&
    role(props, "label")
  ) {
    const group = groups[0];
    const points = group?.points ?? [];
    const largest = points.reduce<CanvasXyPoint | undefined>(
      (best, point) => (!best || point.area > best.area ? point : best),
      undefined,
    );
    if (
      group &&
      largest?.title &&
      points.some(({ area }) => area < largest.area)
    ) {
      const copy = getRuntimeMessages(props.locale).customDashboards.canvas
        .render;
      return [
        {
          key: "largest",
          label: copy.largestBubble + " · " + largest.title,
          color: group.color,
        },
      ];
    }
  }
  const named =
    coloured && groups.length > 1
      ? groups.slice(0, MAX_LEGEND)
      : // One colour needs naming only beside the previous period's.
        compared
        ? [
            {
              key: "current",
              label: props.messages.customDashboards.card.currentPeriod,
              color: groups[0]!.color,
            },
          ]
        : [];
  return [
    ...named.map(({ key, label, color }) => ({ key, label, color })),
    ...(compared
      ? [
          {
            key: "previous",
            label: chartReferenceLabels(props.messages).previous,
            color: gold,
            dashed: true,
          },
        ]
      : []),
  ];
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
  // The header's previous period, matched by row, measure by measure.
  const [priorX, priorY, priorSize] = [xf, yf, sf].map((field) =>
    referenceByRow(props, field),
  );
  const priorOf = (row: DatasetRow) => {
    const key = createDatasetKey(row.key);
    return {
      x: priorX?.get(key),
      y: priorY?.get(key),
      size: priorSize?.get(key),
    };
  };
  const priors = all.map(({ row }) => priorOf(row));
  let max = 0;
  for (const each of all) max = Math.max(max, each.size ?? 0);
  for (const each of priors) max = Math.max(max, each.size?.value ?? 0);
  const rangeOf =
    cf?.column.role === "measure"
      ? colorRanges(
          props,
          cf,
          visible.map(({ row }) => row),
        )
      : null;
  const order = new Map<string, number>();
  const colorOf =
    cf && !rangeOf
      ? canvasCategoryPalette(
          cf.column.dimensionIdentity ?? cf.column.id,
          visible.map(({ row }) => [canvasFieldValue(cf, row)]),
        )
      : null;
  const gold = canvasComparisonColor(0, 1);
  const groups = new Map<string, CanvasXyGroup & { points: CanvasXyPoint[] }>();
  for (const { row, x, y, size } of visible) {
    // With every size zero there is nothing to scale: plain points show
    // where the facts are.
    const area = sf && max ? ((size ?? 0) / max) * MAX_AREA : POINT_AREA;
    // A zero-size bubble is a true zero, not an invented minimum disk.
    if (area === 0) continue;
    const shade = rangeOf?.(row);
    const name = shade?.label ?? (cf ? label(props, cf, row) : "");
    const appearance = colorOf?.([canvasFieldValue(cf, row)]);
    let group = groups.get(name);
    if (!group) {
      if (shade) order.set(name, shade.order);
      group = {
        key: `g${groups.size}`,
        label: name,
        color: shade?.color ?? appearance?.color ?? PRIMARY,
        shape: appearance?.pointShape ?? "circle",
        points: [],
      };
      groups.set(name, group);
    }
    const was = priorOf(row);
    const wasArea =
      sf && max ? ((was.size?.value ?? 0) / max) * MAX_AREA : POINT_AREA;
    group.points.push({
      key: createDatasetKey(row.key),
      x,
      y,
      area,
      title: label(props, lf, row) || (rangeOf ? "" : name),
      rows: [xf, yf, sf, lf || rangeOf ? cf : undefined].flatMap(
        (field, index) => {
          if (!field) return [];
          const measure = [
            ["x", was.x],
            ["y", was.y],
            ["size", was.size],
          ] as const;
          const [key, before] = measure[index] ?? [];
          const current = number(field, row);
          return [
            {
              label: field.column.label,
              value: rounded(props, field, row),
              ...(key && priorY && current != null
                ? {
                    reference: referenceTipRows(
                      props,
                      key,
                      current,
                      before && {
                        value: before.value,
                        text: formatCanvasFieldCell(
                          datasetValue(Math.round(before.value * 100) / 100),
                          props.locale,
                          field,
                          props.model.visual,
                        ),
                      },
                      gold,
                      canvasMetricPolarity(field, props.model.visual),
                    ),
                  }
                : {}),
            },
          ];
        },
      ),
      ...(was.x && was.y && wasArea > 0
        ? { prior: { x: was.x.value, y: was.y.value, area: wasArea } }
        : {}),
    });
  }
  const list = [...groups.values()].sort(
    (a, b) => (order.get(a.label) ?? 0) - (order.get(b.label) ?? 0),
  );
  const drawn = list.reduce((sum, group) => sum + group.points.length, 0);
  return {
    primary: PRIMARY,
    groups: list,
    // The axes also cover last period, so no mark falls outside the plot.
    x: axis(
      range([
        ...all.map(({ x }) => x),
        ...priors.flatMap(({ x }) => x?.value ?? []),
      ]),
      5,
    ),
    y: axis(
      range([
        ...all.map(({ y }) => y),
        ...priors.flatMap(({ y }) => y?.value ?? []),
      ]),
      4,
    ),
    referenceColor: gold,
    formatX: (value) => tickText(props, xf, value),
    formatY: (value) => tickText(props, yf, value),
    xName: axisName(props, xf),
    yName: axisName(props, yf),
    // Zero-size bubbles are not drawn, so they count as not shown.
    shown: [drawn, all.length],
    ...(list.length > MAX_LEGEND ? { more: list.length - MAX_LEGEND } : {}),
    legend: xyLegend(props, list, !!cf, gold),
  };
}

/** Scatter and bubble presets, drawn by product-ui's CanvasXyChart. */
export function CanvasXyPlot(props: CanvasPlotProps) {
  const scene = useMemo(() => canvasXyScene(props), [props]);
  if (!scene || !scene.groups.length) return <PlotEmpty props={props} />;
  return (
    <CanvasXyChart
      scene={scene}
      bubble={props.model.presetId === "bubble"}
      // Both axes are values, so both show only on big cards.
      showAxes={chartShowsAxes(props.size, props.focus)}
    />
  );
}
