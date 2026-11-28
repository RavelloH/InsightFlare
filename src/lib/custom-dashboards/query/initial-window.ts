import type { DashboardRangePreset } from "@/lib/custom-dashboards/contract/config";
import {
  readDashboardQueryPreferences,
  resolveDashboardInitialWindow,
} from "@/lib/dashboard/query-preferences";
import {
  resolveTimeWindow,
  type TimeWindow,
} from "@/lib/dashboard/query-state";

/**
 * The window a full page load settles on: a dashboard applies its default
 * range on first view, which (like the range control) resets the interval to
 * the finest one for that range. Otherwise the cookie selection is kept.
 */
export function dashboardInitialWindow(
  cookieHeader: string | null,
  preset: DashboardRangePreset,
  now: number,
  accountTimeZone?: string,
): TimeWindow {
  const base = resolveDashboardInitialWindow(
    cookieHeader,
    now,
    accountTimeZone,
  );
  if (readDashboardQueryPreferences(cookieHeader).range === preset) return base;
  return resolveTimeWindow(preset, now, {
    interval: null,
    timeZone: base.timeZone,
  });
}
