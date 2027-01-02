import {
  retentionCellAt,
  type RetentionCohortView,
  type RetentionComparisonViewModel,
  type RetentionViewModel,
} from "./retention-model";

export type RetentionChartView = "curve" | "trend";
export type RetentionValueMode = "rate" | "count";

/** Cohorts that can be drawn over the overall curve at once. */
export const RETENTION_MAX_SELECTED_COHORTS = 3;

export function retentionKeyPeriods(
  granularity: string,
): readonly [number, number, number] {
  if (granularity === "minute") return [1, 15, 60];
  if (granularity === "hour") return [1, 6, 24];
  if (granularity === "week") return [1, 4, 8];
  if (granularity === "month") return [1, 3, 6];
  return [1, 7, 30];
}

/** The trend shows the key periods, plus the selected one when it is another. */
export function retentionTrendPeriods(
  granularity: string,
  selectedPeriod: number | null,
): number[] {
  const periods: number[] = [...retentionKeyPeriods(granularity)];
  if (selectedPeriod !== null && !periods.includes(selectedPeriod))
    periods.push(selectedPeriod);
  return periods;
}

export function toggleRetentionCohort(
  selected: readonly number[],
  bucket: number,
): number[] {
  if (selected.includes(bucket))
    return selected.filter((item) => item !== bucket);
  return [...selected, bucket].slice(-RETENTION_MAX_SELECTED_COHORTS);
}

/** One plotted value with what it was counted from. */
export interface RetentionPoint {
  readonly visitors: number;
  readonly base: number;
  readonly rate: number;
}

export interface RetentionSeries {
  readonly key: string;
  readonly kind: "overall" | "cohort" | "period";
  /** The other side of a comparison, drawn dashed. */
  readonly comparison: boolean;
  /** Cohort label for a cohort series. */
  readonly label?: string;
  /** Period index for a trend series. */
  readonly period?: number;
  /** Position in its group, for the color. */
  readonly slot: number;
}

export interface RetentionChartRow {
  /** Period index on the curve, cohort position on the trend. */
  readonly x: number;
  /** Cohort date on the trend, empty on the curve. */
  readonly label: string;
  readonly comparisonLabel?: string;
  readonly points: Readonly<Record<string, RetentionPoint | null>>;
}

export interface RetentionChartData {
  readonly series: readonly RetentionSeries[];
  readonly rows: readonly RetentionChartRow[];
}

function cohortPoint(
  cohort: RetentionCohortView | null,
  index: number,
): RetentionPoint | null {
  const cell = retentionCellAt(cohort, index);
  // A period that is not over reads low, so the chart leaves it out.
  if (!cohort || !cell.available || cell.partial) return null;
  return { visitors: cell.visitors, base: cohort.size, rate: cell.rate };
}

function overallPoint(
  viewModel: RetentionViewModel,
  index: number,
): RetentionPoint | null {
  const average = viewModel.periodAverages[index];
  if (!average || average.rate === null) return null;
  return {
    visitors: average.visitors,
    base: average.base,
    rate: average.rate,
  };
}

export function buildRetentionCurve(
  viewModel: RetentionViewModel,
  comparison: RetentionComparisonViewModel | null | undefined,
  selected: readonly number[],
): RetentionChartData {
  const cohorts = viewModel.cohorts.filter((cohort) =>
    selected.includes(cohort.bucket),
  );
  const series: RetentionSeries[] = [
    { key: "overall", kind: "overall", comparison: false, slot: 0 },
  ];
  if (comparison)
    series.push({
      key: "overallComparison",
      kind: "overall",
      comparison: true,
      slot: 0,
    });
  cohorts.forEach((cohort, slot) =>
    series.push({
      key: `cohort${cohort.bucket}`,
      kind: "cohort",
      comparison: false,
      label: cohort.label,
      slot,
    }),
  );

  return {
    series,
    rows: (comparison?.columns ?? viewModel.columns).map((index) => {
      const points: Record<string, RetentionPoint | null> = {
        overall: overallPoint(viewModel, index),
      };
      if (comparison)
        points.overallComparison = overallPoint(comparison.comparison, index);
      for (const cohort of cohorts)
        points[`cohort${cohort.bucket}`] = cohortPoint(cohort, index);
      return { x: index, label: "", points };
    }),
  };
}

export function buildRetentionTrend(
  viewModel: RetentionViewModel,
  comparison: RetentionComparisonViewModel | null | undefined,
  periods: readonly number[],
): RetentionChartData {
  const series: RetentionSeries[] = [];
  periods.forEach((period, slot) => {
    const key = `period${period}`;
    series.push({ key, kind: "period", comparison: false, period, slot });
    if (comparison)
      series.push({
        key: `${key}Comparison`,
        kind: "period",
        comparison: true,
        period,
        slot,
      });
  });
  const entries = comparison
    ? comparison.rows
    : viewModel.cohorts.map((current) => ({ current, comparison: null }));

  return {
    series,
    rows: entries.map((entry, position) => {
      const points: Record<string, RetentionPoint | null> = {};
      for (const period of periods) {
        points[`period${period}`] = cohortPoint(entry.current, period);
        if (comparison)
          points[`period${period}Comparison`] = cohortPoint(
            entry.comparison,
            period,
          );
      }
      return {
        x: position,
        label: entry.current?.label ?? "--",
        ...(entry.comparison
          ? { comparisonLabel: entry.comparison.label }
          : {}),
        points,
      };
    }),
  };
}
