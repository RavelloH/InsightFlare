import { buildComplementaryOklchPalette } from "@insightflare/product-ui/charts";

/**
 * Palettes shared with the analysis pages:
 * - shares of one whole (donut, ratio bar) use the theme's green scale with a
 *   neutral "other", like the device and share cards;
 * - several sources side by side use the same complementary gradient as the
 *   event and team-site stacks;
 * - amber (chart-secondary) stays reserved for the comparison period.
 */
export const DISTRIBUTION_COLORS = [
  "var(--color-chart-1)",
  "var(--color-chart-2)",
  "var(--color-chart-3)",
  "var(--color-chart-4)",
  "var(--color-chart-5)",
] as const;

export const OTHER_COLOR = "var(--muted-foreground)";

/** Single series keep the primary trend green. */
export const SINGLE_SERIES_COLOR = "var(--color-chart-3)";

/** Named slices before the rest is grouped as "other". */
export const MAX_NAMED_SLICES = DISTRIBUTION_COLORS.length;

export function distributionColor(index: number, synthetic: boolean): string {
  if (synthetic) return OTHER_COLOR;
  return DISTRIBUTION_COLORS[index % DISTRIBUTION_COLORS.length] ?? OTHER_COLOR;
}

export function sourceColors(count: number): readonly string[] {
  if (count <= 1) return [SINGLE_SERIES_COLOR];
  return buildComplementaryOklchPalette(count);
}
