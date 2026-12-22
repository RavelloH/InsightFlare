import { useMemo } from "react";
import {
  CANVAS_XY_MAX_AREA,
  CANVAS_XY_POINT_AREA,
  CanvasXyChart,
  type CanvasXyGroup,
  type CanvasXyPoint,
  type CanvasXyScene,
} from "@insightflare/product-ui/canvas-charts";

import { createDatasetKey, type DatasetRow } from "@/lib/analytics/dataset";

import { chartShowsAxes } from "./canvas-chart-chrome";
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
import {
  type CanvasBoundField,
  canvasFieldValue,
  sameCanvasDataset,
} from "./canvas-view-model";

export type { CanvasXyGroup, CanvasXyPoint, CanvasXyScene };

const PRIMARY = resolveCanvasColor();
const MAX_AREA = CANVAS_XY_MAX_AREA;
const POINT_AREA = CANVAS_XY_POINT_AREA;
const MAX_LEGEND = 8;
const COLOR_STEPS = 5;

/** An axis is named for its field, with a unit its ticks do not imply. */
function axisName({ column }: CanvasBoundField) {
  return column.unit && column.unit !== "count" && column.unit !== "ratio"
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
  let max = 0;
  for (const each of all) max = Math.max(max, each.size ?? 0);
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
  const previous = referenceByRow(props, yf);
  const polarity = canvasMetricPolarity(yf, props.model.visual);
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
    group.points.push({
      key: createDatasetKey(row.key),
      x,
      y,
      area,
      title: label(props, lf, row) || (rangeOf ? "" : name),
      rows: [xf, yf, sf, lf || rangeOf ? cf : undefined].flatMap((field) =>
        field
          ? [{ label: field.column.label, value: label(props, field, row) }]
          : [],
      ),
      reference: previous
        ? referenceTipRows(
            props,
            "y",
            y,
            previous.get(createDatasetKey(row.key)),
            canvasComparisonColor(0, 1),
            polarity,
          )
        : [],
    });
  }
  const list = [...groups.values()].sort(
    (a, b) => (order.get(a.label) ?? 0) - (order.get(b.label) ?? 0),
  );
  const drawn = list.reduce((sum, group) => sum + group.points.length, 0);
  return {
    primary: PRIMARY,
    groups: list,
    x: axis(range(all.map(({ x }) => x)), 5),
    y: axis(range(all.map(({ y }) => y)), 4),
    formatX: (value) => tickText(props, xf, value),
    formatY: (value) => tickText(props, yf, value),
    xName: axisName(xf),
    yName: axisName(yf),
    // Zero-size bubbles are not drawn, so they count as not shown.
    shown: [drawn, all.length],
    ...(list.length > MAX_LEGEND ? { more: list.length - MAX_LEGEND } : {}),
    legend:
      cf && list.length > 1
        ? list.slice(0, MAX_LEGEND).map(({ key, label, color }) => ({
            key,
            label,
            color,
          }))
        : [],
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
