import { useMemo } from "react";
import {
  CANVAS_XY_MAX_AREA,
  CANVAS_XY_POINT_AREA,
  CanvasXyChart,
  type CanvasXyGroup,
  type CanvasXyPoint,
  type CanvasXyScene,
} from "@insightflare/product-ui/canvas-charts";

import { createDatasetKey } from "@/lib/analytics/dataset";

import { chartShowsAxes } from "./canvas-chart-chrome";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryPalette,
  canvasComparisonColor,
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
  unit,
} from "./canvas-plot-fields";
import { PlotEmpty } from "./canvas-plot-recharts-kit";
import { svgNiceTicks } from "./canvas-plot-svg-kit";
import type { CanvasPlotProps } from "./canvas-render";
import { canvasFieldValue, sameCanvasDataset } from "./canvas-view-model";

export type { CanvasXyGroup, CanvasXyPoint, CanvasXyScene };

const PRIMARY = resolveCanvasColor();
const MAX_AREA = CANVAS_XY_MAX_AREA;
const POINT_AREA = CANVAS_XY_POINT_AREA;
const MAX_LEGEND = 8;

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
  const colorOf = cf
    ? canvasCategoryPalette(
        cf.column.dimensionIdentity ?? cf.column.id,
        visible.map(({ row }) => [canvasFieldValue(cf, row)]),
      )
    : null;
  const previous = referenceByRow(props, yf);
  const polarity = canvasMetricPolarity(
    yf,
    props.model.visual,
    props.model.legacy,
  );
  const groups = new Map<string, CanvasXyGroup & { points: CanvasXyPoint[] }>();
  for (const { row, x, y, size } of visible) {
    const area = sf
      ? max && size != null
        ? (size / max) * MAX_AREA
        : 0
      : POINT_AREA;
    // A zero-size bubble is a true zero, not an invented minimum disk.
    if (area === 0) continue;
    const name = cf ? label(props, cf, row) : "";
    const appearance = cf ? colorOf?.([canvasFieldValue(cf, row)]) : null;
    let group = groups.get(name);
    if (!group) {
      group = {
        key: `g${groups.size}`,
        label: name,
        color: appearance?.color ?? PRIMARY,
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
      title: label(props, lf, row) || name,
      rows: [xf, yf, sf, lf ? cf : undefined].flatMap((field) =>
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
  const list = [...groups.values()];
  return {
    primary: PRIMARY,
    groups: list,
    x: axis(range(all.map(({ x }) => x)), 5),
    y: axis(range(all.map(({ y }) => y)), 4),
    formatX: (value) => tickText(props, xf, value),
    formatY: (value) => tickText(props, yf, value),
    xName: unit(xf),
    yName: unit(yf),
    shown: [visible.length, all.length],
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
