import { useMemo } from "react";
import {
  CanvasChartEmpty,
  canvasLegend,
  CanvasPairsChart,
  type CanvasPairsRow,
  type CanvasPairsScene,
} from "@insightflare/product-ui/canvas-charts";

import { createDatasetKey, type DatasetRow } from "@/lib/analytics/dataset";
import {
  type CanvasBoundField,
  canvasFieldOverride,
  canvasFieldValue,
  sameCanvasDataset,
} from "@/lib/custom-dashboards/query/canvas-view-model";

import { chartReferenceLabels, chartShowsAxes } from "./canvas-chart-chrome";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryAppearance,
  canvasComparisonColor,
  canvasComparisonInGradient,
  canvasSeriesComparisonColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  axisUnit,
  cappedRows,
  dataCap,
  drawMode,
  label,
  number,
  range,
  referenceByRow,
  type ReferenceCell,
  referenceTipRows,
  role,
  selectCategory,
  tickLabel,
  tickText,
} from "./canvas-plot-fields";
import {
  PlotEmpty,
  plotSelect,
  type PlotTip,
  plotValueAxis,
} from "./canvas-plot-recharts-kit";
import type { CanvasPlotProps } from "./canvas-render";

export type { CanvasPairsRow, CanvasPairsScene };

// Gold stays reserved for the header's period comparison, so a card's own
// "before" end starts grey.
const NEUTRAL = resolveCanvasColor({ kind: "semanticRole", role: "neutral" });
/** The header comparison's previous period: the middle gold. */
const COMPARISON = canvasComparisonColor(0, 1);

function tipOf(
  props: CanvasPlotProps,
  title: string,
  row: DatasetRow,
  fields: readonly (CanvasBoundField | undefined)[],
  colors: readonly string[],
): PlotTip {
  return {
    title,
    rows: fields.flatMap((field, index) =>
      field
        ? [
            {
              label: field.column.label,
              value: label(props, field, row),
              color: colors[index] ?? NEUTRAL,
            },
          ]
        : [],
    ),
  };
}

/**
 * Rows for the paired presets: slope, dumbbell, lollipop and range bar. Pure,
 * so tests can check the marks without rendering a chart.
 */
export function canvasPairsScene(
  props: CanvasPlotProps,
): CanvasPairsScene | null {
  const mode = drawMode(props);
  if (
    mode !== "slope" &&
    mode !== "dumbbell" &&
    mode !== "lollipop" &&
    mode !== "range-bar"
  )
    return null;
  const cat = role(props, "category");
  const before =
    role(props, "before") ?? role(props, "lower") ?? role(props, "value");
  const after = role(props, "after") ?? role(props, "upper");
  const dat = sameCanvasDataset([cat, before, after]);
  if (
    !before ||
    !cat ||
    !dat ||
    (after && before.column.unit !== after.column.unit)
  )
    return null;
  const previousA = referenceByRow(props, before);
  const previousB = after ? referenceByRow(props, after) : null;
  const all = dat.rows.flatMap((row) => {
    const a = number(before, row),
      b = after ? number(after, row) : 0;
    return a == null || b == null ? [] : [{ row, a, b }];
  });
  // A row whose lower end is above its upper end has no range to draw; it is
  // left out of the count shown.
  const drawable =
    mode === "range-bar" ? all.filter(({ a, b }) => a <= b) : all;
  // A colour the user gave a measure wins: each end of a dumbbell takes its
  // own; a lollipop or range bar has one.
  const own = (field: CanvasBoundField | undefined) => {
    const color =
      field && canvasFieldOverride(field, props.model.visual)?.color;
    return color ? resolveCanvasColor(color) : undefined;
  };
  const dumbbell = mode === "dumbbell" && Boolean(after);
  const primary =
    own(after ?? before) ??
    (mode === "range-bar" ? own(before) : undefined) ??
    resolveCanvasColor();
  const neutral = (dumbbell ? own(before) : undefined) ?? NEUTRAL;
  const shown = cappedRows(cat, drawable, dataCap(props, 16));
  const previousOf = (row: DatasetRow) => {
    const key = createDatasetKey(row.key);
    const a = previousA?.get(key);
    const b = after ? previousB?.get(key) : a;
    return { a, b };
  };
  const referenceOf = (row: DatasetRow) => {
    const { a, b } = previousOf(row);
    if (!a || !b) return undefined;
    // A slope's previous line keeps its two sides; other marks take a range.
    return mode === "slope"
      ? ([a.value, b.value] as const)
      : ([Math.min(a.value, b.value), Math.max(a.value, b.value)] as const);
  };
  const domain = range(
    shown.flatMap(({ row, a, b }) => [a, b, ...(referenceOf(row) ?? [])]),
    mode === "lollipop",
  );
  /** The previous-period rows under each measure's own tooltip row. */
  const tipRows = (
    row: DatasetRow,
    a: number,
    b: number,
  ): readonly PlotTip["rows"][] => {
    // A slope's tooltip lists every category, so it words its own.
    if (!previousA || mode === "slope") return [];
    const previous = previousOf(row);
    const rowsOf = (
      field: CanvasBoundField,
      current: number,
      cell: ReferenceCell | undefined,
    ) =>
      referenceTipRows(
        props,
        field.ref.fieldId,
        current,
        cell,
        COMPARISON,
        canvasMetricPolarity(field, props.model.visual),
      );
    return [
      rowsOf(before, a, previous.a),
      after ? rowsOf(after, b, previous.b) : [],
    ];
  };
  return {
    mode,
    primary,
    neutral,
    comparison: COMPARISON,
    // Nice-rounded only, as before: latency ranges should not dip below 0.
    // Four steps fit beside the category labels without thinning.
    axis: plotValueAxis(domain, 4, false),
    format: (value) => tickText(props, before, value),
    sides: [before, after].map((field) => field?.column.label ?? "") as [
      string,
      string,
    ],
    paired: Boolean(after),
    unitName: axisUnit(before, props.model.visual),
    previousLabel: chartReferenceLabels(props.messages).previous,
    shown: [shown.length, all.length],
    rows: shown.map(({ row, a, b }, index) => {
      // Slope draws one line per category, so each takes a category colour;
      // the bar modes already name the category on the axis and stay green.
      const color =
        mode === "slope"
          ? canvasCategoryAppearance(
              cat.column.dimensionIdentity ?? cat.column.id,
              [canvasFieldValue(cat, row)],
              { index, count: shown.length },
            ).color
          : primary;
      const title = label(props, cat, row);
      const tip = tipOf(
        props,
        title,
        row,
        [before, after],
        dumbbell ? [neutral, color] : [color, color],
      );
      const extra = tipRows(row, a, b);
      return {
        key: createDatasetKey(row.key),
        label: mode === "slope" ? title : tickLabel(props, cat, row),
        a,
        b,
        range: a <= b ? [a, b] : [b, a],
        reference: referenceOf(row),
        referenceColor:
          mode === "slope"
            ? canvasSeriesComparisonColor(index, shown.length, color)
            : undefined,
        color,
        tip: {
          title,
          rows: tip.rows.flatMap((entry, index) => [
            entry,
            ...(extra[index] ?? []),
          ]),
        },
        select: selectCategory(cat, row),
      };
    }),
  };
}

/**
 * What each colour means: one entry per slope line (and its previous period,
 * unless the lines take a gradient), the two dumbbell ends and their previous
 * period, or the current and previous period once a bar mode shows the
 * comparison. A single-colour plot needs none.
 */
function pairsLegend(props: CanvasPlotProps, scene: CanvasPairsScene) {
  const previous = chartReferenceLabels(props.messages).previous;
  if (scene.mode === "slope") {
    const named = !canvasComparisonInGradient(scene.rows.length);
    return scene.rows.flatMap(
      ({ key, label, color, reference, referenceColor }) => [
        { key, label, color },
        ...(named && previous && reference && referenceColor
          ? [
              {
                key: `previous-${key}`,
                label: `${label} · ${previous}`,
                color: referenceColor,
                dashed: true,
              },
            ]
          : []),
      ],
    );
  }
  if (scene.mode === "dumbbell" && scene.paired)
    return [
      { key: "before", label: scene.sides[0], color: scene.neutral },
      { key: "after", label: scene.sides[1], color: scene.primary },
      ...(previous && scene.rows.some((row) => row.reference)
        ? [{ key: "previous", label: previous, color: scene.comparison }]
        : []),
    ];
  if (!previous || !scene.rows.some((row) => row.reference)) return [];
  return [
    {
      key: "current",
      label: scene.sides.filter(Boolean).join(" – "),
      color: scene.primary,
    },
    { key: "previous", label: previous, color: scene.comparison },
  ];
}

/**
 * Slope, dumbbell, lollipop and range bar: the card's data as a pairs
 * scene, drawn by product-ui's CanvasPairsChart.
 */
export function CanvasPairsPlot(props: CanvasPlotProps) {
  const scene = useMemo(() => canvasPairsScene(props), [props]);
  if (scene?.mode === "range-bar" && !scene.rows.length && scene.shown[1])
    return (
      <CanvasChartEmpty
        unsupported
        text={props.messages.customDashboards.card.rangeReversed}
      />
    );
  if (!scene || !scene.rows.length) return <PlotEmpty props={props} />;
  // Seven names under a short slope would leave its lines no height; there it
  // is the bare chart, whose tooltip lists every line with its colour.
  const bare = scene.mode === "slope" && props.short && !props.focus;
  const { legend, more } = canvasLegend(bare ? [] : pairsLegend(props, scene));
  return (
    <CanvasPairsChart
      scene={scene}
      showAxes={chartShowsAxes(props.size, props.focus)}
      legend={legend}
      more={more}
      onSelect={plotSelect(props)}
    />
  );
}
