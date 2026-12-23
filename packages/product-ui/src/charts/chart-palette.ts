import { buildDisplayCategoryPalette } from "./chart-colors";

/** The theme's five green chart steps, lightest to deepest. */
const QUANTITATIVE_CHART_TOKENS = [
  "--color-chart-1",
  "--color-chart-2",
  "--color-chart-3",
  "--color-chart-4",
  "--color-chart-5",
] as const;

/**
 * Palettes shared with the analysis pages:
 * - shares of one whole (donut, ratio bar) use the theme's green scale with a
 *   neutral "other", like the device and share cards;
 * - several sources side by side stay on the same green scale, alternating
 *   deep and light steps like the overview's visitors/views pair, so
 *   neighbours remain distinct; only large sets fall back to the event
 *   gradient;
 * - amber (chart-secondary) stays reserved for comparison data.
 *
 * Category colours follow three existing palettes and nothing else:
 * up to {@link FEW_CATEGORY_LIMIT} values take the green chart palette,
 * larger sets take the inverse-colour gradient, and comparison series take
 * the gold chart palette.
 */
export const DISTRIBUTION_COLORS = QUANTITATIVE_CHART_TOKENS.map(
  (token) => `var(${token})`,
);

export const OTHER_COLOR = "var(--muted-foreground)";

/** Single series keep the primary trend green. */
export const SINGLE_SERIES_COLOR = "var(--color-chart-3)";

/** Named slices before the rest is grouped as "other". */
export const MAX_NAMED_SLICES = DISTRIBUTION_COLORS.length;

export function distributionColor(index: number, synthetic: boolean): string {
  if (synthetic) return OTHER_COLOR;
  return DISTRIBUTION_COLORS[index % DISTRIBUTION_COLORS.length] ?? OTHER_COLOR;
}

/** Deep and light greens alternate so adjacent sources never look alike. */
const SOURCE_COLORS = [
  "var(--color-chart-4)",
  "var(--color-chart-1)",
  "var(--color-chart-5)",
  "var(--color-chart-2)",
  "var(--color-chart-3)",
] as const;

/** "A few" categories: as many as the green chart palette holds. */
export const FEW_CATEGORY_LIMIT = SOURCE_COLORS.length;

const gradientCache = new Map<number, readonly string[]>();
function gradient(count: number): readonly string[] {
  let palette = gradientCache.get(count);
  if (!palette) {
    palette = buildDisplayCategoryPalette(count);
    gradientCache.set(count, palette);
  }
  return palette;
}

export function sourceColors(count: number): readonly string[] {
  if (count <= 1) return [SINGLE_SERIES_COLOR];
  if (count <= FEW_CATEGORY_LIMIT) return SOURCE_COLORS.slice(0, count);
  return gradient(count);
}

/** The colour of the value at `index` among `count` distinct values in one card. */
export function categoryColorAt(index: number, count: number): string {
  const palette = sourceColors(count);
  return palette[index % palette.length] ?? SINGLE_SERIES_COLOR;
}

/**
 * Slice colour for share charts (donut, ratio bar): green steps 1 to 5 in
 * rank order while the slices fit, the gradient for larger sets, grey for
 * the grouped "other".
 */
export function shareColorAt(
  index: number,
  count: number,
  synthetic: boolean,
): string {
  if (synthetic) return OTHER_COLOR;
  return count > FEW_CATEGORY_LIMIT
    ? categoryColorAt(index, count)
    : distributionColor(index, false);
}

/**
 * Continuous values (heat cells, colour-by-value points) use one ramp: green
 * step 4 mixed over the muted surface, never the category gradient.
 */
export function continuousColor(fraction: number): string {
  const clamped = Number.isFinite(fraction)
    ? Math.min(1, Math.max(0, fraction))
    : 0;
  return `color-mix(in srgb, var(--color-chart-4) ${Math.round(8 + 82 * clamped)}%, var(--color-muted))`;
}

/** Green palette slot used when a value's position in the card is unknown. */
export function fewCategoryColor(slot: number): string {
  return SOURCE_COLORS[slot % FEW_CATEGORY_LIMIT] ?? SINGLE_SERIES_COLOR;
}

/**
 * A lone comparison series takes gold step 3, the same step a lone green
 * series takes ({@link SINGLE_SERIES_COLOR}).
 */
export const COMPARISON_SERIES_COLOR = "var(--color-chart-secondary-3)";

/**
 * The KPI area stays on green step 1 like the overview page, so its
 * comparison line takes the matching gold step 1.
 */
export const KPI_AREA_COLOR = "var(--color-chart-1)";
export const KPI_COMPARISON_COLOR = "var(--color-chart-secondary-1)";

/** Deep and light golds alternate, mirroring the green source order. */
const COMPARISON_COLORS = [
  "var(--color-chart-secondary-4)",
  "var(--color-chart-secondary-1)",
  "var(--color-chart-secondary-5)",
  "var(--color-chart-secondary-2)",
  "var(--color-chart-secondary-3)",
] as const;

/**
 * The comparison colour for series `index` of `count` compared series. Up to
 * {@link FEW_CATEGORY_LIMIT} series pair each green step with its gold step;
 * beyond that the current series use the gradient, which has no gold twin, so
 * every comparison line takes gold step 3 and is told apart by its dash.
 */
export function comparisonColorAt(index: number, count: number): string {
  if (count <= 1 || count > FEW_CATEGORY_LIMIT) return COMPARISON_SERIES_COLOR;
  return (
    COMPARISON_COLORS[index % COMPARISON_COLORS.length] ??
    COMPARISON_SERIES_COLOR
  );
}
