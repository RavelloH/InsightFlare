import { buildDisplayCategoryPalette } from "@insightflare/product-ui/charts";

import { createDatasetKey, type DatasetValue } from "@/lib/analytics/dataset";
import type { ColorReference } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  continuousChartSlot,
  SIGNED_CHART_TOKENS,
} from "@/lib/dashboard/chart-colors";

import {
  DISTRIBUTION_COLORS,
  distributionColor,
  OTHER_COLOR,
  SINGLE_SERIES_COLOR,
  sourceColors,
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

/** Stable across sorting, visibility, Top N, theme, and range; collisions are possible. */
export function canvasCategoryAppearance(
  scope: string,
  key: readonly DatasetValue[],
): CategoryAppearance {
  const hash = hashText(JSON.stringify([scope, createDatasetKey(key)]));
  const slot = hash % CANVAS_CATEGORY_SLOTS;
  return {
    slot,
    color: categoryColors[slot] ?? SINGLE_SERIES_COLOR,
    linePattern: linePatterns[(hash >>> 11) % linePatterns.length] ?? "solid",
    pointShape: pointShapes[(hash >>> 20) % pointShapes.length] ?? "circle",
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
  context?: { readonly scope: string; readonly key: readonly DatasetValue[] },
): string {
  switch (reference.kind) {
    case "auto":
      return context
        ? canvasCategoryAppearance(context.scope, context.key).color
        : SINGLE_SERIES_COLOR;
    case "seriesSlot":
      return categoryColors[reference.slot] ?? SINGLE_SERIES_COLOR;
    case "semanticRole":
      return semanticColors[reference.role];
    case "approvedThemeToken":
      return reference.token === "border" ||
        reference.token === "muted-foreground"
        ? `var(--${reference.token})`
        : `var(--color-${reference.token})`;
  }
}

export function canvasContinuousColor(fraction: number): string {
  return (
    DISTRIBUTION_COLORS[continuousChartSlot(fraction)] ?? SINGLE_SERIES_COLOR
  );
}

export function canvasLegacySeriesColor(
  index: number,
  count: number,
  share: boolean,
  synthetic: boolean,
): string {
  if (synthetic) return OTHER_COLOR;
  return share
    ? distributionColor(index, false)
    : (sourceColors(count)[index] ?? SINGLE_SERIES_COLOR);
}
