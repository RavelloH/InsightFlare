import type { DatasetColumn, TypedDataset } from "@/lib/analytics/dataset";

/** Field-id suffix of each distribution statistic output column, mapped to
 * its message key under customDashboards.canvas.statistics. */
export const CANVAS_STATISTIC_BIN_OUTPUTS = {
  _bin: "bin",
  _bin_x: "binX",
  _bin_y: "binY",
} as const;
export const CANVAS_STATISTIC_VALUE_OUTPUTS = {
  _frequency: "frequency",
  _value: "value",
  _density: "density",
  _cumulative_ratio: "cumulativeRatio",
  _lower: "lower",
  _q1: "q1",
  _median: "median",
  _q3: "q3",
  _upper: "upper",
} as const;
export type CanvasStatisticBinSuffix =
  keyof typeof CANVAS_STATISTIC_BIN_OUTPUTS;
export type CanvasStatisticValueSuffix =
  keyof typeof CANVAS_STATISTIC_VALUE_OUTPUTS;
export type CanvasStatisticOutput =
  | (typeof CANVAS_STATISTIC_BIN_OUTPUTS)[CanvasStatisticBinSuffix]
  | (typeof CANVAS_STATISTIC_VALUE_OUTPUTS)[CanvasStatisticValueSuffix];
export type CanvasStatisticLabels = Readonly<
  Record<CanvasStatisticOutput, string>
>;

/** Locale-neutral label the server stores on the column. The display layer
 * replaces it with customDashboards.canvas.statistics of the route locale;
 * a test keeps it equal to the English message. */
export const CANVAS_STATISTIC_DEFAULT_LABELS: CanvasStatisticLabels = {
  bin: "Bin",
  binX: "X bin",
  binY: "Y bin",
  frequency: "Frequency",
  value: "Value",
  density: "Density",
  cumulativeRatio: "Cumulative ratio",
  lower: "Lower bound",
  q1: "First quartile",
  median: "Median",
  q3: "Third quartile",
  upper: "Upper bound",
};

const DISTRIBUTION_OPERATIONS: ReadonlySet<string> = new Set([
  "histogram",
  "histogram_2d",
  "density",
  "cdf",
  "box_summary",
]);
// Longest first, so `_cumulative_ratio` never resolves as a shorter suffix.
const VALUE_SUFFIXES = (
  Object.keys(CANVAS_STATISTIC_VALUE_OUTPUTS) as CanvasStatisticValueSuffix[]
).sort((left, right) => right.length - left.length);

function binSuffix(identity: string | undefined): string | null {
  if (!identity) return null;
  try {
    const parsed: unknown = JSON.parse(identity);
    return Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[0] === "statistic" &&
      typeof parsed[2] === "string"
      ? parsed[2]
      : null;
  } catch {
    return null;
  }
}

/** The statistic output a dataset column carries, or null for any other
 * field. Recognised from the column's stable semantics, never its label. */
export function canvasStatisticOutput(
  column: DatasetColumn,
): CanvasStatisticOutput | null {
  if (column.role === "dimension") {
    if (column.semanticType !== "distribution-bin") return null;
    const suffix = binSuffix(column.dimensionIdentity);
    return suffix !== null &&
      Object.hasOwn(CANVAS_STATISTIC_BIN_OUTPUTS, suffix)
      ? CANVAS_STATISTIC_BIN_OUTPUTS[suffix as CanvasStatisticBinSuffix]
      : null;
  }
  if (!column.aggregation || !DISTRIBUTION_OPERATIONS.has(column.aggregation))
    return null;
  const suffix = VALUE_SUFFIXES.find(
    (candidate) =>
      column.id.length > candidate.length && column.id.endsWith(candidate),
  );
  return suffix ? CANVAS_STATISTIC_VALUE_OUTPUTS[suffix] : null;
}

/** Localized display label of a statistic output column. Labels that were
 * set explicitly (anything but the field id or the default) are kept. */
export function canvasStatisticColumnLabel(
  column: DatasetColumn,
  labels: CanvasStatisticLabels,
): string {
  const output = canvasStatisticOutput(column);
  if (!output) return column.label;
  return column.label === column.id ||
    column.label === CANVAS_STATISTIC_DEFAULT_LABELS[output]
    ? labels[output]
    : column.label;
}

/** Relabels statistic output columns for display. Returns the same array
 * (and the same dataset objects) when nothing changes. */
export function localizeCanvasStatisticLabels(
  datasets: readonly TypedDataset[],
  labels: CanvasStatisticLabels,
): readonly TypedDataset[] {
  let changed = false;
  const next = datasets.map((dataset): TypedDataset => {
    let relabeled = false;
    const columns = dataset.columns.map((column) => {
      const label = canvasStatisticColumnLabel(column, labels);
      if (label === column.label) return column;
      relabeled = true;
      return { ...column, label };
    });
    if (!relabeled) return dataset;
    changed = true;
    return { ...dataset, columns };
  });
  return changed ? next : datasets;
}
