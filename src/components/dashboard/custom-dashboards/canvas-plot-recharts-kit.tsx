import {
  canvasAxisWidth,
  canvasCategoryTick,
  CanvasChartEmpty,
  CanvasChartFrame,
  type CanvasChartTip,
  CanvasChartTipBox,
  canvasValueAxis,
} from "@insightflare/product-ui/canvas-charts";

import type { selectCategory } from "./canvas-plot-fields";
import type { CanvasPlotProps } from "./canvas-render";

/**
 * The Recharts plot frame lives in product-ui (canvas-charts/plot-kit.tsx);
 * this file keeps the parts that read the card: its messages and its dashboard selection.
 */
export type PlotTip = CanvasChartTip;
export const plotValueAxis = canvasValueAxis;
export const plotAxisWidth = canvasAxisWidth;
export const PlotFrame = CanvasChartFrame;
export const PlotTipBox = CanvasChartTipBox;
export const plotCategoryTick = canvasCategoryTick;

/** The "no data" or "unsupported" line shown in place of a plot. */
export function PlotEmpty({ props }: { readonly props: CanvasPlotProps }) {
  const unsupported = props.model.datasets.some(({ rows }) => rows.length);
  return (
    <CanvasChartEmpty
      unsupported={unsupported}
      text={
        unsupported
          ? props.messages.customDashboards.card.unsupported
          : props.messages.common.noData
      }
    />
  );
}

export type PlotSelection = ReturnType<typeof selectCategory>;

/** Click handler that filters the dashboard by a mark's category. */
export function plotPick(
  props: Pick<CanvasPlotProps, "onSelect">,
  select: PlotSelection,
): (() => void) | undefined {
  return select && props.onSelect
    ? () =>
        props.onSelect?.({
          kind: "category",
          field: select.field.ref,
          values: [select.value],
        })
    : undefined;
}

/** A product-ui chart's selection callback for this card. */
export function plotSelect(props: Pick<CanvasPlotProps, "onSelect">) {
  return props.onSelect
    ? (token: unknown) => plotPick(props, token as PlotSelection)?.()
    : undefined;
}
