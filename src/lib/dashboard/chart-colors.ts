export { buildComplementaryOklchPalette } from "@insightflare/product-ui/charts";

export const QUANTITATIVE_CHART_TOKENS = [
  "--color-chart-1",
  "--color-chart-2",
  "--color-chart-3",
  "--color-chart-4",
  "--color-chart-5",
] as const;

export const SIGNED_CHART_TOKENS = {
  positive: "--color-metric-positive",
  negative: "--color-metric-negative",
  zero: QUANTITATIVE_CHART_TOKENS[0],
} as const;

export function continuousChartSlot(fraction: number): number {
  return Number.isFinite(fraction)
    ? Math.round(Math.max(0, Math.min(1, fraction)) * 4)
    : 0;
}
