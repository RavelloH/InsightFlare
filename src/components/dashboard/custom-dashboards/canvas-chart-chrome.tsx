import {
  type ChartReferenceLabels,
  type ChartValueUnit,
  isChartDurationUnit,
} from "@insightflare/product-ui/charts";

import { dataDefinition } from "@/lib/custom-dashboards/contract/definitions";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { AppMessages } from "@/lib/i18n/messages";

/**
 * The chart chrome lives in product-ui (charts/chart-chrome.tsx); this file
 * keeps only what reads dashboard types: card sizes, messages and data
 * definitions.
 */
export type {
  ChartGradient,
  ChartLegendItem,
  ChartPolarity,
  ChartReferenceLabels,
  ChartTooltipRow,
  ChartValueTone,
  ChartValueUnit,
} from "@insightflare/product-ui/charts";
export {
  CHART_ANIMATION_MS,
  CHART_COMPARISON_DASH,
  CHART_FLUSH_MARGIN,
  CHART_GRID,
  CHART_MARGIN,
  CHART_MAX_BAR_SIZE,
  CHART_MIN_TICK_GAP,
  CHART_STROKE_WIDTH,
  CHART_TICK,
  CHART_TOOLTIP_BOX_CLASS,
  CHART_Y_AXIS_WIDTH,
  chartActiveDot,
  chartAnimation,
  chartDurationScale,
  chartFitDomain,
  chartGradientDefs,
  chartGradientId,
  chartGradientOpacity,
  ChartLegend,
  ChartLegendSwatch,
  chartPlotMargin,
  chartReferenceRows,
  ChartTooltipBox,
  ChartTooltipBoxRow,
  chartTooltipValueClass,
  chartTrendMark,
  chartZeroBaseline,
  formatChartTick,
  isChartDurationUnit,
  useChartAnimation,
} from "@insightflare/product-ui/charts";

/** V1 shows axes and grid only on the large footprint (or when expanded). */
export function chartShowsAxes(size: CardSize, focus = false): boolean {
  return focus || size === "bigCube";
}

/** Tooltip labels for compared marks, from the card's messages. */
export function chartReferenceLabels(
  messages: AppMessages,
): ChartReferenceLabels {
  return {
    previous: messages.dashboardHeader?.previousPeriod ?? "",
    change: messages.common?.change ?? "",
    fresh: messages.customDashboards.card?.newInPeriod ?? "",
  };
}

/**
 * The tick unit of a measure column. `aggregation` holds the legacy data
 * definition, which tells a visit duration ("1分33秒") from a latency
 * ("120 ms", "1.20 s").
 */
export function chartValueUnit(column: {
  readonly unit: string | null;
  readonly aggregation?: string | null;
}): ChartValueUnit {
  const { unit } = column;
  if (unit === "count") return "count";
  if (unit === "ratio" || unit === "fraction") return "ratio";
  if (unit === "percent" || unit === "%") return "percent";
  if (unit === "decimal") return "decimal";
  if (isChartDurationUnit(unit))
    return column.aggregation &&
      dataDefinition(column.aggregation)?.unit === "duration-ms"
      ? "duration"
      : "latency";
  return "number";
}
