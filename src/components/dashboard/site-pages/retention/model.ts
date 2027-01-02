import type {
  RetentionCohortView,
  RetentionComparisonRow,
  RetentionComparisonViewModel,
  RetentionLoadingShape,
  RetentionViewModel,
} from "@insightflare/product-ui/retention";

import {
  addZonedInterval,
  startOfZonedInterval,
} from "@/lib/analytics/time-zone";
import { type RetentionGranularity } from "@/lib/dashboard/client/data/index";
import { intlLocale } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { RetentionData } from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract/index";
import { filterConditionCount } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
const RETENTION_LOADING_MAX_ROWS = 36;
const RETENTION_LOADING_MAX_COLUMNS = 240;
export type RetentionCopy = AppMessages["retention"];
export function normalizeGranularity(value: string): RetentionGranularity {
  if (
    value === "minute" ||
    value === "hour" ||
    value === "day" ||
    value === "week" ||
    value === "month"
  ) {
    return value;
  }
  return "week";
}
export function formatCohortDate(
  locale: Locale,
  granularity: RetentionGranularity,
  bucket: number,
  timeZone: string,
): string {
  const date = new Date(bucket);
  if (!Number.isFinite(date.getTime())) return "--";

  const options: Intl.DateTimeFormatOptions =
    granularity === "month"
      ? { month: "short", year: "numeric" }
      : granularity === "minute"
        ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }
        : granularity === "hour"
          ? { month: "short", day: "numeric", hour: "2-digit" }
          : granularity === "week"
            ? { month: "short", day: "numeric" }
            : { month: "short", day: "numeric" };

  return new Intl.DateTimeFormat(intlLocale(locale), {
    ...options,
    timeZone,
  }).format(date);
}
export function retentionIntervalFallbackMs(
  granularity: RetentionGranularity,
): number {
  if (granularity === "minute") return 60 * 1000;
  if (granularity === "hour") return 60 * 60 * 1000;
  if (granularity === "day") return 24 * 60 * 60 * 1000;
  if (granularity === "week") return 7 * 24 * 60 * 60 * 1000;
  return 31 * 24 * 60 * 60 * 1000;
}
export function retentionBucketCount(
  window: TimeWindow,
  granularity: RetentionGranularity,
): number {
  if (!Number.isFinite(window.from)) return 1;
  let current = startOfZonedInterval(window.from, granularity, window.timeZone);
  if (!Number.isFinite(current)) return 1;

  const hardLimit = 2000;
  let count = 0;
  for (; count < hardLimit && current <= window.to; count += 1) {
    let next = addZonedInterval(current, granularity, window.timeZone);
    if (!Number.isFinite(next) || next <= current) {
      next = current + retentionIntervalFallbackMs(granularity);
    }
    current = next;
  }

  return Math.max(1, count);
}
export function retentionActiveFilterCount(filters: FilterDocument): number {
  return filterConditionCount(filters);
}
export function retentionLoadingShape(
  window: TimeWindow,
  granularity: RetentionGranularity,
  filters: FilterDocument,
): RetentionLoadingShape {
  const bucketCount = retentionBucketCount(window, granularity);
  const activeFilterCount = retentionActiveFilterCount(filters);
  const rowLimit = activeFilterCount > 0 ? 20 : RETENTION_LOADING_MAX_ROWS;

  return {
    rows: Math.max(4, Math.min(bucketCount, rowLimit)),
    columns: Math.max(1, Math.min(bucketCount, RETENTION_LOADING_MAX_COLUMNS)),
  };
}
export function cohortMaxPeriodIndex(
  cohort: RetentionData["cohorts"][number],
  toMs: number,
  granularity: RetentionGranularity,
  timeZone: string,
): number {
  const start = Number(cohort.bucket ?? 0);
  if (!Number.isFinite(start) || start > toMs) return 0;
  const hardLimit = 2000;
  let index = 0;
  let current = start;
  for (; index < hardLimit; index += 1) {
    const next = addZonedInterval(current, granularity, timeZone);
    if (!Number.isFinite(next) || next <= current || next > toMs) {
      break;
    }
    current = next;
  }
  return index;
}
/**
 * The cohort's latest period when it has not fully passed, by the end of the
 * range or by now, else -1. Period zero is the cohort itself.
 */
export function cohortOpenPeriod(
  cohort: RetentionData["cohorts"][number],
  toMs: number,
  granularity: RetentionGranularity,
  timeZone: string,
): number {
  const latest = cohortMaxPeriodIndex(cohort, toMs, granularity, timeZone);
  if (latest < 1) return -1;
  let end = Number(cohort.bucket ?? 0);
  for (let index = 0; index <= latest; index += 1) {
    const next = addZonedInterval(end, granularity, timeZone);
    end =
      Number.isFinite(next) && next > end
        ? next
        : end + retentionIntervalFallbackMs(granularity);
  }
  // A range ending on the last millisecond of a period covers it.
  return end > Math.min(toMs, Date.now()) + 1000 ? latest : -1;
}

/** `exact` counts a return in the period, `onOrAfter` one from it onwards. */
export type RetentionCalculation = "exact" | "onOrAfter";

/** Replaces each period by everyone whose last return was there or later. */
function onOrAfterPeriods(
  periods: RetentionData["cohorts"][number]["periods"],
  size: number,
  maxIndex: number,
): RetentionData["cohorts"][number]["periods"] {
  const last = new Map(
    periods.map((period) => [period.index, period.lastVisitors ?? 0]),
  );
  const result: RetentionData["cohorts"][number]["periods"] = [];
  let visitors = 0;
  for (let index = maxIndex; index >= 0; index -= 1) {
    visitors += last.get(index) ?? 0;
    result.push({ index, visitors, rate: size > 0 ? visitors / size : 0 });
  }
  return result;
}

export function buildRetentionViewModel(
  payload: RetentionData | null,
  locale: Locale,
  messages: AppMessages,
  labels: RetentionCopy,
  requestedGranularity: RetentionGranularity,
  window: TimeWindow,
  calculation: RetentionCalculation = "exact",
): RetentionViewModel {
  const granularity = normalizeGranularity(
    String(payload?.granularity || requestedGranularity),
  );
  const sourceCohorts = Array.isArray(payload?.cohorts)
    ? payload.cohorts.filter((cohort) => Number(cohort.size ?? 0) > 0)
    : [];

  const maxObservedIndex = sourceCohorts.reduce(
    (maxIndex, cohort) =>
      Math.max(
        maxIndex,
        ...cohort.periods.map((period) => Number(period.index ?? 0)),
      ),
    0,
  );
  const maxAvailableIndex = sourceCohorts.reduce(
    (maxIndex, cohort) =>
      Math.max(
        maxIndex,
        cohortMaxPeriodIndex(cohort, window.to, granularity, window.timeZone),
      ),
    0,
  );
  const maxIndex = Math.max(0, maxObservedIndex, maxAvailableIndex);
  const columns = Array.from({ length: maxIndex + 1 }, (_, index) => index);

  const periodAverages = columns.map((index) => ({
    index,
    visitors: 0,
    base: 0,
    rate: null as number | null,
  }));

  const cohorts = sourceCohorts.map((cohort) => {
    const size = Math.max(0, Number(cohort.size ?? 0));
    const availableMaxIndex = cohortMaxPeriodIndex(
      cohort,
      window.to,
      granularity,
      window.timeZone,
    );
    const openIndex = cohortOpenPeriod(
      cohort,
      window.to,
      granularity,
      window.timeZone,
    );
    const periods =
      calculation === "onOrAfter"
        ? onOrAfterPeriods(cohort.periods, size, maxIndex)
        : cohort.periods;
    const periodMap = new Map(
      periods.map((period) => [
        Number(period.index ?? 0),
        {
          visitors: Math.max(0, Number(period.visitors ?? 0)),
          rate: Math.max(0, Math.min(1, Number(period.rate ?? 0))),
        },
      ]),
    );

    const cells = columns.map((index) => {
      const available = index <= availableMaxIndex;
      if (!available) {
        return {
          index,
          visitors: 0,
          rate: 0,
          available: false,
        };
      }

      const period = periodMap.get(index);
      const visitors = period?.visitors ?? 0;
      const rate = period?.rate ?? 0;
      // An unfinished period reads low, so no average counts it.
      const partial = index === openIndex;
      if (partial)
        return { index, visitors, rate, available: true, partial: true };

      const average = periodAverages[index];
      if (average) {
        average.visitors += visitors;
        average.base += size;
      }

      return {
        index,
        visitors,
        rate,
        available: true,
      };
    });

    const label = formatCohortDate(
      locale,
      granularity,
      Number(cohort.bucket ?? 0),
      window.timeZone,
    );
    return {
      bucket: Number(cohort.bucket ?? 0),
      label,
      size,
      cells,
    };
  });

  for (const average of periodAverages) {
    average.rate = average.base > 0 ? average.visitors / average.base : null;
  }

  return {
    columns,
    cohorts,
    periodAverages,
    summary: {
      cohortCount: cohorts.length,
      totalVisitors: cohorts.reduce((sum, cohort) => sum + cohort.size, 0),
    },
  };
}
/**
 * One row per value instead of per date: each period is averaged over the
 * cohorts of that value that have completed it. The overall figures stay.
 */
export function buildRetentionSegmentViewModel(
  overall: RetentionViewModel,
  segments: readonly {
    readonly label: string;
    readonly viewModel: RetentionViewModel;
  }[],
): RetentionViewModel {
  return {
    columns: overall.columns,
    periodAverages: overall.periodAverages,
    summary: overall.summary,
    cohorts: segments.map(({ label, viewModel }, position) => ({
      // Rows are told apart by this, and no date starts this early.
      bucket: position + 1,
      label,
      size: viewModel.summary.totalVisitors,
      cells: overall.columns.map((index) => {
        const average = viewModel.periodAverages[index];
        return average && average.rate !== null
          ? {
              index,
              visitors: average.visitors,
              base: average.base,
              rate: average.rate,
              available: true,
            }
          : { index, visitors: 0, rate: 0, available: false };
      }),
    })),
  };
}
export function retentionCohortPosition(
  window: TimeWindow,
  granularity: RetentionGranularity,
  bucket: number,
): number | null {
  const target = Number(bucket);
  if (!Number.isFinite(window.from)) return null;
  let current = startOfZonedInterval(window.from, granularity, window.timeZone);
  if (!Number.isFinite(target) || !Number.isFinite(current)) return null;

  for (let index = 0; index < 2000; index += 1) {
    if (current === target) return index;
    if (current > target) return null;
    let next = addZonedInterval(current, granularity, window.timeZone);
    if (!Number.isFinite(next) || next <= current) {
      next = current + retentionIntervalFallbackMs(granularity);
    }
    current = next;
  }
  return null;
}
export function retentionCohortRowKey(
  window: TimeWindow,
  granularity: RetentionGranularity,
  cohort: RetentionCohortView,
): string {
  const position = retentionCohortPosition(window, granularity, cohort.bucket);
  return position === null ? `bucket:${cohort.bucket}` : `position:${position}`;
}
export function retentionCohortRowSortKey(
  window: TimeWindow,
  granularity: RetentionGranularity,
  cohort: RetentionCohortView,
): number {
  return (
    retentionCohortPosition(window, granularity, cohort.bucket) ?? cohort.bucket
  );
}
export function buildRetentionComparisonViewModel(
  current: RetentionViewModel,
  comparison: RetentionViewModel,
  currentWindow: TimeWindow,
  comparisonWindow: TimeWindow,
  granularity: RetentionGranularity,
): RetentionComparisonViewModel {
  const rows = new Map<string, RetentionComparisonRow & { sortKey: number }>();

  for (const cohort of current.cohorts) {
    const key = retentionCohortRowKey(currentWindow, granularity, cohort);
    rows.set(key, {
      key,
      current: cohort,
      comparison: null,
      sortKey: retentionCohortRowSortKey(currentWindow, granularity, cohort),
    });
  }

  for (const cohort of comparison.cohorts) {
    const key = retentionCohortRowKey(comparisonWindow, granularity, cohort);
    const existing = rows.get(key);
    if (existing) {
      existing.comparison = cohort;
    } else {
      rows.set(key, {
        key,
        current: null,
        comparison: cohort,
        sortKey: retentionCohortRowSortKey(
          comparisonWindow,
          granularity,
          cohort,
        ),
      });
    }
  }

  return {
    current,
    comparison,
    columns: Array.from(
      { length: Math.max(current.columns.length, comparison.columns.length) },
      (_, index) => index,
    ),
    rows: Array.from(rows.values())
      .sort((left, right) => left.sortKey - right.sortKey)
      .map(({ key, current: currentCohort, comparison: comparisonCohort }) => ({
        key,
        current: currentCohort,
        comparison: comparisonCohort,
      })),
  };
}
export function retentionChangeClass(value: number | null): string {
  if (value === null) return "text-muted-foreground";
  return value >= 0 ? "text-metric-positive" : "text-metric-negative";
}
