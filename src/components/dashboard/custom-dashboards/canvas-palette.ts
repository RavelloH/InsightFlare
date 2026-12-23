import { buildDisplayCategoryPalette } from "@insightflare/product-ui/charts";

import { createDatasetKey, type DatasetValue } from "@/lib/analytics/dataset";
import type { ColorReference } from "@/lib/custom-dashboards/contract/visualization-v2";
import { SIGNED_CHART_TOKENS } from "@/lib/dashboard/chart-colors";

import {
  categoryColorAt,
  comparisonColorAt,
  continuousColor,
  FEW_CATEGORY_LIMIT,
  fewCategoryColor,
  OTHER_COLOR,
  SINGLE_SERIES_COLOR,
} from "./palette";

export const CANVAS_CATEGORY_SLOTS = 10;
const categoryColors = buildDisplayCategoryPalette(CANVAS_CATEGORY_SLOTS);
const linePatterns = ["solid", "dash", "dot", "dash-dot"] as const;
const pointShapes = ["circle", "square", "triangle", "diamond"] as const;

export interface CategoryAppearance {
  readonly slot: number;
  readonly color: string;
  readonly linePattern: (typeof linePatterns)[number];
  readonly pointShape: (typeof pointShapes)[number];
}

function hashText(text: string): number {
  let state = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    state ^= text.charCodeAt(i);
    state = Math.imul(state, 0x01000193);
  }
  return state >>> 0;
}

/** A value's position among the distinct values one card draws. */
export interface CategoryOrder {
  readonly index: number;
  readonly count: number;
}

/**
 * With `order`, colours come from the value's position in the card: the green
 * chart palette for up to {@link FEW_CATEGORY_LIMIT} values, the inverse
 * gradient beyond, so values in one card never share a colour. Without it the
 * value hashes onto the green palette (stable, but collisions are possible).
 * Line pattern and point shape always come from the hash.
 */
export function canvasCategoryAppearance(
  scope: string,
  key: readonly DatasetValue[],
  order?: CategoryOrder,
): CategoryAppearance {
  const hash = hashText(JSON.stringify([scope, createDatasetKey(key)]));
  const slot = order ? order.index : hash % FEW_CATEGORY_LIMIT;
  return {
    slot,
    color: order
      ? categoryColorAt(order.index, order.count)
      : fewCategoryColor(slot),
    linePattern: linePatterns[(hash >>> 11) % linePatterns.length] ?? "solid",
    pointShape: pointShapes[(hash >>> 20) % pointShapes.length] ?? "circle",
  };
}

/**
 * Orders the distinct keys of one card by first appearance and returns their
 * appearances, so a card with a few values gets distinct greens and a card
 * with many gets distinct gradient steps.
 */
export function canvasCategoryPalette(
  scope: string,
  keys: Iterable<readonly DatasetValue[]>,
): (key: readonly DatasetValue[]) => CategoryAppearance {
  const positions = new Map<string, number>();
  for (const key of keys) {
    const id = createDatasetKey(key);
    if (!positions.has(id)) positions.set(id, positions.size);
  }
  const count = positions.size;
  return (key) => {
    const index = positions.get(createDatasetKey(key));
    return canvasCategoryAppearance(
      scope,
      key,
      index === undefined ? undefined : { index, count },
    );
  };
}

const semanticColors: Record<
  Extract<ColorReference, { kind: "semanticRole" }>["role"],
  string
> = {
  positive: `var(${SIGNED_CHART_TOKENS.positive})`,
  negative: `var(${SIGNED_CHART_TOKENS.negative})`,
  neutral: OTHER_COLOR,
  comparison: "var(--data-comparison)",
  missing: "var(--border)",
  other: OTHER_COLOR,
  "threshold-good": "var(--color-success-indicator)",
  "threshold-warn": "var(--color-warning-indicator)",
  "threshold-bad": "var(--color-danger-indicator)",
};

export function resolveCanvasColor(
  reference: ColorReference = { kind: "auto" },
  context?: {
    readonly scope: string;
    readonly key: readonly DatasetValue[];
    readonly order?: CategoryOrder;
  },
): string {
  switch (reference.kind) {
    case "auto":
      return context
        ? canvasCategoryAppearance(context.scope, context.key, context.order)
            .color
        : SINGLE_SERIES_COLOR;
    case "seriesSlot":
      return canvasSlotColor(reference.slot, reference.slot + 1);
    case "semanticRole":
      return semanticColors[reference.role];
    case "approvedThemeToken":
      return reference.token === "border" ||
        reference.token === "muted-foreground"
        ? `var(--${reference.token})`
        : `var(--color-${reference.token})`;
  }
}

/**
 * The colour of explicit series slot `slot` in a card that uses `slotCount`
 * slots: the green palette while the card fits in it, the inverse gradient for
 * the whole card once it does not, so one card never mixes the two.
 */
export function canvasSlotColor(slot: number, slotCount: number): string {
  const count = Math.max(slotCount, slot + 1);
  if (count <= FEW_CATEGORY_LIMIT) return fewCategoryColor(slot);
  return count <= CANVAS_CATEGORY_SLOTS
    ? categoryColorAt(slot, count)
    : (categoryColors[slot] ?? SINGLE_SERIES_COLOR);
}

/** Comparison marks use the gold palette: one series keeps the comparison role colour. */
export function canvasComparisonColor(index: number, count: number): string {
  return count <= 1
    ? semanticColors.comparison
    : comparisonColorAt(index, count);
}

/**
 * Past the chart-1..5 palette the series take a gradient, and each comparison
 * is read by its series' colour rather than named on its own.
 */
export function canvasComparisonInGradient(count: number): boolean {
  return count > FEW_CATEGORY_LIMIT;
}

/** Larger gradients reuse each series colour for its comparison line. */
export function canvasSeriesComparisonColor(
  index: number,
  count: number,
  seriesColor: string,
): string {
  return canvasComparisonInGradient(count)
    ? seriesColor
    : canvasComparisonColor(index, count);
}

/** Colour-by-value marks share the heatmap's single green ramp. */
export function canvasContinuousColor(fraction: number): string {
  return continuousColor(fraction);
}
