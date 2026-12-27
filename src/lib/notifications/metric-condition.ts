/**
 * Conditions of threshold and change rules.
 *
 * Rules store version 2. Rules saved before it have no `version`; they are
 * converted while reading, and rewritten only when somebody saves the rule.
 * This module is shared with the browser: it checks the shape of a condition,
 * while the filter language itself is checked by the server.
 */

export const NOTIFICATION_CONDITION_VERSION = 2 as const;
export const MAX_METRIC_CONDITIONS = 5;
export const MAX_ROLLING_HOURS = 744;
/** A rule that filters traffic reads raw visits, so it runs hourly at most. */
export const MIN_FILTERED_INTERVAL_MINUTES = 60;
export const DEFAULT_MIN_SAMPLE = 20;
const MAX_COOLDOWN_MINUTES = 366 * 24 * 60;
const MAX_EVENT_NAME_LENGTH = 200;

export const RULE_METRICS = [
  "views",
  "visitors",
  "sessions",
  "bounceRate",
  "avgDuration",
  "events",
] as const;
export type RuleMetric = (typeof RULE_METRICS)[number];
export type MetricRuleType = "threshold" | "change";
export type ConditionCombinator = "all" | "any";
export type ConditionOperator = ">" | ">=" | "<" | "<=";
export type ChangeMode = "percent" | "absolute";
export type RepeatPolicy = "cooldown" | "after_recovery";
export type MetricComparison =
  "value" | "previous_period" | "same_period_last_week";
export type MetricWindow =
  | { kind: "rolling"; hours: number }
  | { kind: "previous"; unit: "day" | "week" | "month" };

export interface MetricCondition {
  /**
   * Counts are plain numbers, `bounceRate` is a percentage from 0 to 100 and
   * `avgDuration` is in seconds. `value` uses the same unit.
   */
  metric: RuleMetric;
  /** Only for `events`; every event counts when it is missing. */
  eventName?: string;
  /** The name belongs to a built-in event instead of one the site defined. */
  eventSystem?: true;
  filter?: { filterDslVersion: 1; filterDsl: string };
  window: MetricWindow;
  compare: MetricComparison;
  /** Only when comparing with another period. */
  mode?: ChangeMode;
  operator: ConditionOperator;
  value: number;
  /** Smallest sample that can match; 0 accepts any. */
  minSample: number;
}

export interface MetricRuleCondition {
  version: typeof NOTIFICATION_CONDITION_VERSION;
  timezone: string;
  combinator: ConditionCombinator;
  conditions: MetricCondition[];
  repeat: RepeatPolicy;
  cooldownMinutes: number;
}

export type MetricConditionError =
  | "invalid_condition"
  | "invalid_timezone"
  | "invalid_metric"
  | "invalid_event"
  | "invalid_filter"
  | "filter_full_history"
  | "invalid_window"
  | "invalid_compare"
  | "invalid_operator"
  | "invalid_value"
  | "invalid_min_sample"
  | "invalid_repeat"
  | "filter_interval_too_short"
  | "invalid_insight";

export type MetricRuleConditionResult =
  | { ok: true; condition: MetricRuleCondition }
  | { ok: false; reason: MetricConditionError };

class ConditionError extends Error {
  constructor(readonly reason: MetricConditionError) {
    super(reason);
  }
}

function fail(reason: MetricConditionError): never {
  throw new ConditionError(reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isMetricRuleType(type: string): type is MetricRuleType {
  return type === "threshold" || type === "change";
}

/** Rates are averages over sessions; everything else is a count. */
export function isRatioMetric(metric: RuleMetric): boolean {
  return metric === "bounceRate" || metric === "avgDuration";
}

function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function readOperator(value: unknown): ConditionOperator {
  const operator = typeof value === "string" ? value.trim() : value;
  return operator === ">" ||
    operator === ">=" ||
    operator === "<" ||
    operator === "<="
    ? operator
    : fail("invalid_operator");
}

function readWindow(value: unknown): MetricWindow {
  if (!isRecord(value)) return fail("invalid_window");
  if (value.kind === "rolling") {
    const { hours } = value;
    return typeof hours === "number" &&
      Number.isInteger(hours) &&
      hours >= 1 &&
      hours <= MAX_ROLLING_HOURS
      ? { kind: "rolling", hours }
      : fail("invalid_window");
  }
  if (
    value.kind === "previous" &&
    (value.unit === "day" || value.unit === "week" || value.unit === "month")
  ) {
    return { kind: "previous", unit: value.unit };
  }
  return fail("invalid_window");
}

/**
 * "Same period last week" needs a window that fits in one week; the week
 * before a week is already its previous period.
 */
export function supportsSamePeriodLastWeek(window: MetricWindow): boolean {
  return window.kind === "rolling" ? window.hours < 168 : window.unit === "day";
}

function readCondition(type: MetricRuleType, value: unknown): MetricCondition {
  if (!isRecord(value)) return fail("invalid_condition");
  const metric = RULE_METRICS.find((item) => item === value.metric);
  if (!metric) return fail("invalid_metric");
  const window = readWindow(value.window);

  const compare = value.compare;
  if (type === "threshold") {
    if (compare !== "value") return fail("invalid_compare");
  } else if (
    compare !== "previous_period" &&
    !(compare === "same_period_last_week" && supportsSamePeriodLastWeek(window))
  ) {
    return fail("invalid_compare");
  }
  const mode = value.mode;
  if (type === "change" && mode !== "percent" && mode !== "absolute") {
    return fail("invalid_compare");
  }

  const eventName =
    typeof value.eventName === "string" ? value.eventName.trim() : "";
  if (value.eventName !== undefined && typeof value.eventName !== "string") {
    return fail("invalid_event");
  }
  if (
    (eventName && metric !== "events") ||
    eventName.length > MAX_EVENT_NAME_LENGTH ||
    (value.eventSystem !== undefined && typeof value.eventSystem !== "boolean")
  ) {
    return fail("invalid_event");
  }
  const eventSystem = value.eventSystem === true;
  if (eventSystem && !eventName) return fail("invalid_event");

  let filter: MetricCondition["filter"];
  if (value.filter !== undefined && value.filter !== null) {
    if (
      !isRecord(value.filter) ||
      value.filter.filterDslVersion !== 1 ||
      typeof value.filter.filterDsl !== "string"
    ) {
      return fail("invalid_filter");
    }
    // An empty filter is the same as no filter.
    if (value.filter.filterDsl.trim()) {
      filter = { filterDslVersion: 1, filterDsl: value.filter.filterDsl };
    }
  }

  if (typeof value.value !== "number" || !Number.isFinite(value.value)) {
    return fail("invalid_value");
  }
  // A count that has to stay small would never reach a minimum sample.
  const samples = type === "change" || isRatioMetric(metric);
  const minSample =
    value.minSample === undefined
      ? samples
        ? DEFAULT_MIN_SAMPLE
        : 0
      : value.minSample;
  if (
    typeof minSample !== "number" ||
    !Number.isInteger(minSample) ||
    minSample < 0 ||
    (minSample > 0 && !samples)
  ) {
    return fail("invalid_min_sample");
  }

  return {
    metric,
    ...(eventName ? { eventName } : {}),
    ...(eventSystem ? { eventSystem } : {}),
    ...(filter ? { filter } : {}),
    window,
    compare: compare as MetricComparison,
    ...(type === "change" ? { mode: mode as ChangeMode } : {}),
    operator: readOperator(value.operator),
    value: value.value,
    minSample,
  };
}

function readCurrent(
  type: MetricRuleType,
  raw: Record<string, unknown>,
  scheduleTimezone: unknown,
): MetricRuleCondition {
  if (!isTimeZone(raw.timezone)) return fail("invalid_timezone");
  if (raw.combinator !== "all" && raw.combinator !== "any") {
    return fail("invalid_condition");
  }
  if (
    !Array.isArray(raw.conditions) ||
    raw.conditions.length === 0 ||
    raw.conditions.length > MAX_METRIC_CONDITIONS
  ) {
    return fail("invalid_condition");
  }
  const repeat = raw.repeat ?? "after_recovery";
  const cooldownMinutes = raw.cooldownMinutes ?? 0;
  if (
    (repeat !== "cooldown" && repeat !== "after_recovery") ||
    typeof cooldownMinutes !== "number" ||
    !Number.isInteger(cooldownMinutes) ||
    cooldownMinutes < 0 ||
    cooldownMinutes > MAX_COOLDOWN_MINUTES
  ) {
    return fail("invalid_repeat");
  }
  return {
    version: NOTIFICATION_CONDITION_VERSION,
    // Only rules that run at an interval need a time zone of their own.
    timezone: isTimeZone(scheduleTimezone) ? scheduleTimezone : raw.timezone,
    combinator: raw.combinator,
    conditions: raw.conditions.map((item) => readCondition(type, item)),
    repeat,
    cooldownMinutes,
  };
}

function legacyNumber(value: unknown): number | null {
  try {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  } catch {
    // Older versions saved anything, and some objects cannot become a number.
    return null;
  }
}

function legacyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const LEGACY_WINDOWS: Record<string, MetricWindow> = {
  last_1h: { kind: "rolling", hours: 1 },
  last_24h: { kind: "rolling", hours: 24 },
  yesterday: { kind: "previous", unit: "day" },
};

/** Rules saved before version 2 keep deciding exactly as they did. */
function readLegacy(
  type: MetricRuleType,
  raw: Record<string, unknown>,
  timezone: unknown,
): MetricRuleCondition {
  const listed = [raw.all, raw.any, raw.conditions].find(Array.isArray);
  const items: Record<string, unknown>[] = Array.isArray(listed)
    ? listed.filter(isRecord)
    : [raw];
  const combinator = Array.isArray(raw.all)
    ? "all"
    : Array.isArray(raw.any) ||
        raw.combinator === "any" ||
        raw.operator === "any"
      ? "any"
      : "all";
  const cooldown = legacyNumber(raw.cooldownMinutes);
  return {
    version: NOTIFICATION_CONDITION_VERSION,
    timezone: isTimeZone(timezone) ? timezone : "UTC",
    combinator,
    conditions: items.map((item): MetricCondition => {
      const metric = legacyString(item.metric);
      if (metric !== "views" && metric !== "visitors" && metric !== "sessions")
        return fail("invalid_metric");
      const windowKey = legacyString(item.window);
      const window = Object.hasOwn(LEGACY_WINDOWS, windowKey)
        ? LEGACY_WINDOWS[windowKey]!
        : fail("invalid_window");
      const mode = legacyString(item.mode);
      if (type === "change" && mode !== "percent" && mode !== "absolute")
        return fail("invalid_compare");
      const operator = readOperator(item.operator);
      return {
        metric,
        window: { ...window },
        compare: type === "change" ? "previous_period" : "value",
        ...(type === "change" ? { mode: mode as ChangeMode } : {}),
        operator,
        value: legacyNumber(item.value) ?? fail("invalid_value"),
        minSample: 0,
      };
    }),
    repeat: "cooldown",
    cooldownMinutes: cooldown && cooldown > 0 ? Math.trunc(cooldown) : 0,
  };
}

/** Read the condition of a threshold or change rule, whichever way it was saved. */
export function readMetricRuleCondition(
  type: MetricRuleType,
  raw: Record<string, unknown>,
  scheduleTimezone?: unknown,
): MetricRuleConditionResult {
  try {
    if (raw.version !== undefined) {
      return raw.version === NOTIFICATION_CONDITION_VERSION
        ? { ok: true, condition: readCurrent(type, raw, scheduleTimezone) }
        : { ok: false, reason: "invalid_condition" };
    }
    return { ok: true, condition: readLegacy(type, raw, scheduleTimezone) };
  } catch (error) {
    if (error instanceof ConditionError) {
      return { ok: false, reason: error.reason };
    }
    throw error;
  }
}

/** Short name of a window; the first three match rules saved before version 2. */
export function metricWindowKey(window: MetricWindow): string {
  if (window.kind === "rolling") return `last_${window.hours}h`;
  return window.unit === "day" ? "yesterday" : `previous_${window.unit}`;
}

export function rollingHoursFromKey(key: unknown): number | null {
  const match = typeof key === "string" ? /^last_(\d{1,3})h$/.exec(key) : null;
  return match ? Number(match[1]) : null;
}
