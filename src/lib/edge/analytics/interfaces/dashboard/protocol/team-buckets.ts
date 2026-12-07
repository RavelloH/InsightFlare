import {
  buildCalendarBucketPlan,
  createTimeRange,
  normalizeReportingTimeZone,
} from "@/lib/edge/analytics/contract";

import type { parseInterval, parseWindow } from "./parsers";
import { badRequest, queryErrorResponse } from "./responses";

export function teamDashboardBucketError(
  window: ReturnType<typeof parseWindow> extends infer Window
    ? Exclude<Window, null>
    : never,
  interval: ReturnType<typeof parseInterval>,
): Response | null {
  // Keep the HTTP boundary aligned with the D1 provider's 2,000-bucket
  // calendar plan limit. The provider intentionally truncates plans for
  // callers that need partial data, but a dashboard trend must reject before
  // that truncated plan is interpolated into a large SQL CASE expression.
  if (
    !Number.isSafeInteger(window.startMs) ||
    !Number.isSafeInteger(window.endExclusiveMs)
  ) {
    return badRequest("Invalid time window");
  }
  const plan = buildCalendarBucketPlan({
    range: createTimeRange(window.startMs, window.endExclusiveMs),
    granularity: interval,
    reportingTimeZone: normalizeReportingTimeZone(window.timeZone),
  });
  return plan.truncated
    ? queryErrorResponse({
        kind: "range-not-supported",
        reason: "too-many-buckets",
      })
    : null;
}
