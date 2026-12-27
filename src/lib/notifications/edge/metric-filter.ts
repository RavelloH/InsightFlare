import type {
  FilterDocument,
  QueryWindow,
} from "@/lib/edge/analytics/contract";
import {
  EMPTY_FILTER_DOCUMENT,
  prepareScopedQuery,
  queryWindowToTime,
} from "@/lib/edge/analytics/contract";
import {
  analyticsFilterRegistry,
  assertFilterAudience,
  FILTER_DSL_MAX_LENGTH,
  parseFilterDsl,
} from "@/lib/filter-contract";
import {
  type InsightRuleCondition,
  isInsightRule,
  readInsightCondition,
} from "@/lib/notifications/insight-condition";
import {
  isMetricRuleType,
  type MetricCondition,
  type MetricConditionError,
  type MetricRuleCondition,
  MIN_FILTERED_INTERVAL_MINUTES,
  readMetricRuleCondition,
} from "@/lib/notifications/metric-condition";
import type { NotificationScheduleConfig } from "@/lib/notifications/schedule";

/** The filter of a condition, planned for the window it will be read in. */
export function metricConditionFilter(
  condition: Pick<MetricCondition, "metric" | "filter">,
  siteId: string,
  window: QueryWindow,
): FilterDocument {
  if (!condition.filter) return EMPTY_FILTER_DOCUMENT;
  if (condition.filter.filterDsl.length > FILTER_DSL_MAX_LENGTH) {
    throw new Error("notification_filter_too_long");
  }
  const filters = parseFilterDsl(
    condition.filter.filterDsl,
    analyticsFilterRegistry,
  );
  assertFilterAudience(filters, analyticsFilterRegistry, "private-dashboard");
  const prepared = prepareScopedQuery(
    condition.metric === "events" ? "event-summary" : "overview",
    {
      // The planner reads only the subject of the context.
      context: { subject: { kind: "site", siteId } } as never,
      filters,
      time: queryWindowToTime(window),
    },
  );
  // The window bounds what a scheduled rule may read. Filters that look at
  // everything a visitor ever did would read the whole history every time.
  if (prepared.time.fullHistory) {
    throw new NotificationConditionError("filter_full_history");
  }
  return prepared.filters ?? filters;
}

function filterError(condition: MetricCondition): MetricConditionError | null {
  const nowMs = Date.now();
  try {
    metricConditionFilter(condition, "", {
      startMs: nowMs - 60 * 60 * 1000,
      endExclusiveMs: nowMs,
      nowMs,
      timeZone: "UTC",
    });
    return null;
  } catch (error) {
    return error instanceof NotificationConditionError
      ? error.reason
      : "invalid_filter";
  }
}

/** Why the condition of a rule cannot be used, or null when it can. */
export function notificationConditionError(
  type: string,
  raw: Record<string, unknown>,
  schedule: NotificationScheduleConfig,
): MetricConditionError | null {
  if (isInsightRule(type, raw))
    return readInsightCondition(raw) ? null : "invalid_insight";
  const checked = checkNotificationCondition(type, raw, schedule);
  return checked && !checked.ok ? checked.reason : null;
}

function checkNotificationCondition(
  type: string,
  raw: Record<string, unknown>,
  schedule: NotificationScheduleConfig,
) {
  if (!isMetricRuleType(type)) return null;
  const result = readMetricRuleCondition(
    type,
    raw,
    "timezone" in schedule ? schedule.timezone : undefined,
  );
  if (!result.ok) return result;
  const filtered = result.condition.conditions.filter((item) => item.filter);
  for (const item of filtered) {
    const reason = filterError(item);
    if (reason) return { ok: false, reason } as const;
  }
  if (
    filtered.length > 0 &&
    schedule.kind === "interval" &&
    schedule.everyMinutes < MIN_FILTERED_INTERVAL_MINUTES
  ) {
    return { ok: false, reason: "filter_interval_too_short" } as const;
  }
  return result;
}

export class NotificationConditionError extends Error {
  constructor(readonly reason: MetricConditionError) {
    super(`Invalid notification condition: ${reason}`);
    this.name = "NotificationConditionError";
  }
}

/**
 * The condition to store. Threshold, change and insight conditions are always
 * saved in the current version; the other rule types keep what they were given.
 */
export function notificationConditionForWrite(
  type: string,
  raw: Record<string, unknown>,
  schedule: NotificationScheduleConfig,
): Record<string, unknown> | MetricRuleCondition | InsightRuleCondition {
  if (isInsightRule(type, raw)) {
    const insight = readInsightCondition(raw);
    if (!insight) throw new NotificationConditionError("invalid_insight");
    return insight;
  }
  const checked = checkNotificationCondition(type, raw, schedule);
  if (!checked) return raw;
  if (!checked.ok) throw new NotificationConditionError(checked.reason);
  // A rule saved before version 2 could hold an empty or longer list.
  const stored = readMetricRuleCondition(
    type as "threshold" | "change",
    checked.condition as unknown as Record<string, unknown>,
  );
  if (!stored.ok) throw new NotificationConditionError(stored.reason);
  return stored.condition;
}
