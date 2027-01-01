import {
  CANVAS_NAMED_DESIGN,
  type CanvasNamedBuild as Build,
  type CanvasNamedFrame as Frame,
  canvasNamedFrame as frameOf,
  type CanvasNamedItem as Item,
  type CanvasNamedScene as Scene,
  CanvasNamedSvgChart,
} from "@insightflare/product-ui/canvas-charts";

import { createDatasetKey, type DatasetRow } from "@/lib/analytics/dataset";
import {
  type CanvasBoundField,
  completeReferenceRoles,
  sameCanvasDataset,
} from "@/lib/custom-dashboards/query/canvas-view-model";

import { chartReferenceLabels } from "./canvas-chart-chrome";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import { canvasComparisonColor, resolveCanvasColor } from "./canvas-palette";
import { CanvasBarsPlot } from "./canvas-plot-bars";
import {
  canvasDistributionGroups,
  CanvasDistributionPlot,
  distributionNote,
  placeWideningBins,
} from "./canvas-plot-distribution";
import {
  axisName,
  dataCap,
  drawMode,
  label,
  number,
  range,
  referenceByRow,
  referenceTipRows,
  role,
  tickLabel,
  tickText,
  withStatisticName,
} from "./canvas-plot-fields";
import { CanvasLayerPlot } from "./canvas-plot-layer";
import { CanvasPairsPlot } from "./canvas-plot-pairs";
import { PlotEmpty, plotSelect } from "./canvas-plot-recharts-kit";
import { svgNiceTicks, type SvgTip } from "./canvas-plot-svg-kit";
import { CanvasXyPlot } from "./canvas-plot-xy";
import type { CanvasPlotProps } from "./canvas-render";

const PRIMARY = resolveCanvasColor();
const EMPHASIS = "var(--foreground)";
const DESIGN = CANVAS_NAMED_DESIGN;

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

/** Violin outlines per group; histograms, CDFs and densities use Recharts. */
function violin(props: CanvasPlotProps, f: Frame): Scene | null {
  const data = canvasDistributionGroups(props);
  if (!data) return null;
  const { series, example, y, xInterval, groups } = data;
  // The header's previous period, read by the same rules and matched by group.
  const prior = canvasDistributionGroups(
    {
      ...props,
      model: { ...props.model, roles: completeReferenceRoles(props.model) },
    },
    new Set(groups.map((group) => group.key)),
  );
  const widening = placeWideningBins(props, data, prior);
  const priorOf = new Map(prior?.groups.map((group) => [group.key, group]));
  const polarity = canvasMetricPolarity(y, props.model.visual);
  const full = groups.flatMap((g) => g.rows);
  const priorFull = groups.flatMap((g) => priorOf.get(g.key)?.rows ?? []);
  const xd: [number, number] = widening
      ? [0, widening.ticks.length - 1]
      : nice(
          range(
            [...full, ...priorFull].flatMap(({ first, last }) => [first, last]),
          ),
          f,
          true,
        ),
    yd = range(
      [...full, ...priorFull].map(({ height }) => height),
      true,
    );
  const x = scale(xd, [f.L, f.R]);
  const items: Item[] = [];
  // Compared, each lane splits: this period above its axis, the last below.
  const compared = priorFull.length > 0;
  const bandHeight = (f.B - f.T) / groups.length;
  const groupTicks = groups.map((group, i) => ({
    point: f.T + bandHeight * (i + 0.5),
    text: group.name,
  }));
  for (const [groupIndex, group] of groups.entries()) {
    const axis = groupTicks[groupIndex]?.point ?? (f.B + f.T) / 2;
    const halfOf = (height: number) =>
      bandHeight * 0.43 * Math.min(1, height / (yd[1] || 1));
    if (xInterval)
      items.push({
        type: "path",
        key: JSON.stringify([group.key, "outline"]),
        color: group.color,
        text: group.name,
        path: violinOutline(
          group.rows.map((cell) => ({
            from: x(cell.first),
            to: x(cell.last),
            half: halfOf(cell.height),
          })),
          axis,
          compared ? "top" : "both",
        ),
      });
    const previous = priorOf.get(group.key);
    const gold = canvasComparisonColor(groupIndex, groups.length);
    const priorCells = new Map(
      previous?.rows.map((cell) => [`${cell.first}:${cell.last}`, cell]),
    );
    if (previous?.rows.length && prior)
      items.push({
        type: "path",
        key: JSON.stringify([group.key, "reference"]),
        color: gold,
        text: group.name,
        outline: true,
        path: violinOutline(
          previous.rows.map((cell) => ({
            from: x(xInterval ? cell.first : cell.last),
            to: x(cell.last),
            half: halfOf(cell.height),
          })),
          axis,
          "bottom",
        ),
      });
    for (const [i, v] of group.rows.entries()) {
      const key = JSON.stringify([group.key, i]);
      const bounds =
        widening?.title(v) ?? label(props, xInterval ?? example, v.row);
      const density = widening?.share(v) ?? label(props, y, v.row);
      const text = [label(props, series, v.row), bounds, density]
        .filter(Boolean)
        .join(" · ");
      let tip: SvgTip = {
        title: series ? label(props, series, v.row) : bounds,
        rows: [{ label: y.column.label, value: density, color: group.color }],
      };
      if (series)
        tip = {
          ...tip,
          rows: [
            {
              label: (xInterval ?? example)?.column.label ?? "",
              value: bounds,
              color: group.color,
            },
            ...tip.rows.map((row) => ({ ...row, color: undefined })),
          ],
        };
      const was = priorCells.get(`${v.first}:${v.last}`);
      if (previous && prior)
        tip = {
          ...tip,
          rows: [
            ...tip.rows,
            ...referenceTipRows(
              props,
              key,
              v.count,
              was && {
                value: was.count,
                text: widening?.share(was) ?? label(props, prior.y, was.row),
              },
              gold,
              polarity,
            ),
          ],
        };
      const half = halfOf(v.height);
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
          path: `M${x(prev.last)},${axis - previousHalf}L${x(v.last)},${axis - half}L${x(v.last)},${axis + (compared ? 0 : half)}L${x(prev.last)},${axis + (compared ? 0 : previousHalf)}Z`,
        });
      }
    }
  }
  const sampled = example ?? xInterval;
  const valueField =
    sampled?.column.type === "interval" && sampled.column.unit
      ? { ...sampled, column: { ...sampled.column, type: "decimal" as const } }
      : sampled;
  return {
    // Ticks are values of the sampled field, written in its format.
    x: widening
      ? widening.ticks.map((text, index) => ({ point: x(index), text }))
      : ticks(props, f, true, xd, x, valueField),
    y: groupTicks,
    allY: true,
    grid: "x",
    xName: [
      axisName(props, xInterval ?? example),
      data.hidden ? `+${data.hidden}` : "",
      distributionNote(props, xInterval, prior?.xInterval),
    ]
      .filter(Boolean)
      .join(" · "),
    items,
    ...(compared
      ? {
          legend: [
            {
              key: "current",
              label: props.messages.customDashboards.card.currentPeriod,
              color: PRIMARY,
            },
            {
              key: "previous",
              label: chartReferenceLabels(props.messages).previous,
              color: canvasComparisonColor(0, 1),
              dashed: true,
            },
          ],
        }
      : {}),
  };
}

/**
 * One smooth violin outline through the bin midpoints, mirrored or one half. Quadratic
 * segments between midpoints stay inside the points' hull, so the edge never
 * crosses the axis.
 */
function violinOutline(
  bins: readonly { from: number; to: number; half: number }[],
  axis: number,
  side: "both" | "top" | "bottom",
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
  if (side === "top") return `M${first.from},${axis}${edge(top, -1)}Z`;
  if (side === "bottom") return `M${last.to},${axis}${edge(bottom, 1)}Z`;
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
  // Without a bound group, the query's own categories still name each box.
  const names: CanvasBoundField[] = group
    ? [group]
    : dataset.columns
        .filter(
          ({ role, semanticType }) =>
            role === "dimension" && semanticType !== "distribution-bin",
        )
        .map((column) => ({
          ref: { datasetId: dataset.id, fieldId: column.id },
          column,
          dataset,
        }));
  const nameOf = (row: DatasetRow) =>
    names.map((field) => label(props, field, row)).join(" / ");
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
  const lowest = withStatisticName(props, lo, [q1, m, q3, hi]);
  // The header's previous period, matched by row key: a gold dashed box and
  // median over the current one.
  const previous = {
    lower: referenceByRow(props, lo),
    first: referenceByRow(props, q1),
    median: referenceByRow(props, m),
    third: referenceByRow(props, q3),
    upper: referenceByRow(props, hi),
  };
  const priorOf = (row: DatasetRow) => {
    const key = createDatasetKey(row.key);
    return {
      lower: previous.lower?.get(key),
      first: previous.first?.get(key),
      median: previous.median?.get(key),
      third: previous.third?.get(key),
      upper: previous.upper?.get(key),
    };
  };
  const gold = canvasComparisonColor(0, 1);
  const polarity = canvasMetricPolarity(m, props.model.visual);
  const xd = nice(
    range(
      summaries.flatMap(({ row, lower, upper }) => {
        const was = priorOf(row);
        return [
          lower,
          upper,
          was.first?.value ?? lower,
          was.third?.value ?? upper,
        ];
      }),
    ),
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
        nameOf(row),
        ...([lo, q1, m, q3, hi] as const).map((f) => label(props, f, row)),
      ].join(" · ");
    const was = priorOf(row);
    const base = tipOf(props, nameOf(row), row, [lowest, q1, m, q3, hi]);
    const tip = previous.median
      ? {
          ...base,
          rows: [
            ...base.rows,
            ...referenceTipRows(props, key, median, was.median, gold, polarity),
          ],
        }
      : base;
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
    if (was.first && was.third) {
      const top = mid - h * 0.25,
        bottom = mid + h * 0.25;
      items.push({
        type: "path",
        key: `${key}reference`,
        color: gold,
        text: labelText,
        tip,
        outline: true,
        path:
          `M${x(was.first.value)},${top}H${x(was.third.value)}V${bottom}H${x(was.first.value)}Z` +
          (was.median ? `M${x(was.median.value)},${top}V${bottom}` : ""),
      });
    }
  }
  return {
    x: ticks(props, f, true, xd, x, lo),
    grid: "x",
    y: visible.map(({ row }, i) => ({
      point: f.T + (i + 0.5) * h,
      text: names.length === 1 ? tickLabel(props, names[0], row) : nameOf(row),
    })),
    allY: true,
    xName: axisName(props, lo),
    items,
    shown: [visible.length, summaries.length],
  };
}

function builder(props: CanvasPlotProps): Build | null {
  const mode = drawMode(props);
  switch (mode) {
    case "violin":
      return (f) => violin(props, f);
    case "box-plot":
      return (f) => box(props, f);
    default:
      return null;
  }
}

export function CanvasCartesianPlot(props: CanvasPlotProps) {
  const mode = drawMode(props);
  const layered =
    mode === null ||
    ["line", "area", "time-bar", "combo", "range-band", "bump"].includes(mode);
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
  if (mode === "histogram" || mode === "cdf" || mode === "density")
    return <CanvasDistributionPlot {...props} />;
  const build = builder(props);
  const probe = build?.(frameOf(DESIGN.width, DESIGN.height, 40));
  return build && probe && probe.items.length ? (
    <CanvasNamedSvgChart
      build={build}
      heading={props.model.presetId ?? ""}
      onSelect={plotSelect(props)}
    />
  ) : (
    <PlotEmpty props={props} />
  );
}
