import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import {
  resolveTimeWindow,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";
export const GROWING_PRESETS: readonly TimeWindow["preset"][] = [
  "today",
  "thisWeek",
  "thisMonth",
  "thisYear",
  "7d",
  "30d",
  "90d",
  "6m",
  "12m",
];

export function resolveObservedOverviewEnd(
  timeWindow: TimeWindow,
  previousEnd: number,
  now: number,
): number | null {
  if (
    !GROWING_PRESETS.includes(timeWindow.preset) ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(previousEnd) ||
    now < previousEnd - 60_000
  )
    return null;
  const current = resolveTimeWindow(timeWindow.preset, now, {
    timeZone: timeWindow.timeZone,
    interval: timeWindow.interval,
  });
  if (current.from !== timeWindow.from) return null;
  return Math.max(previousEnd, now + 1);
}

export function isReportObservationEligible(
  siteId: string,
  timeWindow: TimeWindow,
  filters: FilterDocument,
  comparisonQuery: DashboardComparisonQuery | null,
  authorizationGeneration?: string,
): boolean {
  return (
    (import.meta.env.VITE_DEMO_MODE !== "1" || import.meta.env.DEV) &&
    Boolean(authorizationGeneration) &&
    Boolean(siteId) &&
    !siteId.startsWith("public:") &&
    !comparisonQuery &&
    filters.root === null &&
    GROWING_PRESETS.includes(timeWindow.preset)
  );
}
