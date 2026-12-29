import { keepReadsOnPrimary } from "@/lib/edge/observability/bindings";
import type { Env } from "@/lib/edge/types";
import { clampString } from "@/lib/edge/utils";
import { DEFAULT_LOCALE, type Locale } from "@/lib/i18n/config";
import { notificationChangeLabel } from "@/lib/notifications/content";
import {
  formatNotificationMetricValue,
  formatNotificationNumber,
} from "@/lib/notifications/email-format";
import { isInsightRule } from "@/lib/notifications/insight-condition";
import type { InsightNotificationItem } from "@/lib/notifications/insight-message";
import type { NotificationMessageDraft } from "@/lib/notifications/message";
import {
  type ChangeMode,
  type ConditionCombinator,
  type ConditionOperator,
  isMetricRuleType,
  type MetricCondition,
  type MetricRuleType,
  metricWindowKey,
  readMetricRuleCondition,
} from "@/lib/notifications/metric-condition";

import { evaluateInsightRule } from "./insight-rule";
import { loadConditionMetric, metricWindowFor } from "./metric-data";
import { notificationConditionError } from "./metric-filter";
import type { NotificationInvocationCache } from "./notification-cache";
import {
  loadCumulativeMetricValue,
  loadReportData,
  loadSiteInfo,
  loadSiteLastSeenAt,
  type NotificationMetric,
  type NotificationReportType,
  type ReportData,
} from "./report-data";
import type { NotificationRule } from "./rule-store";

export type NotificationRuleEvaluationResult =
  | {
      status: "skipped";
      reason: string;
      data?: Record<string, unknown>;
    }
  | {
      status: "checked";
      triggered: false;
      summary: string;
      /** Saved with the rule even though nothing is sent. */
      state?: Record<string, unknown>;
      /** When to look again, if that is before the next time of the rule. */
      retryAt?: number;
      data?: Record<string, unknown>;
    }
  | {
      status: "triggered";
      message: NotificationMessageDraft;
      cooldownUntil?: number | null;
      state?: Record<string, unknown>;
      data?: Record<string, unknown>;
      /**
       * Everybody gets a message of their own about these. The rule has dealt
       * with them even when there is nobody to tell.
       */
      insights?: {
        readonly items: readonly InsightNotificationItem[];
      } & (
        | {
            readonly upTo: number;
            /**
             * When insights were told while they happened, in seconds. Who
             * heard of them then need not hear of them again.
             */
            readonly toldLive: ReadonlyMap<string, number>;
          }
        | { readonly liveUpTo: number; readonly since: number }
      );
    };

const METRICS = new Set<NotificationMetric>(["views", "visitors", "sessions"]);
const REPORT_TYPES = new Set<NotificationReportType>([
  "daily",
  "weekly",
  "monthly",
  "quarterly",
  "yearly",
]);

function numberWithCommas(
  value: number,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return formatNotificationNumber(value, locale);
}

function conditionString(
  condition: Record<string, unknown>,
  key: string,
): string {
  const value = condition[key];
  return typeof value === "string" ? value.trim() : "";
}

function conditionNumber(
  condition: Record<string, unknown>,
  key: string,
): number | null {
  const value = Number(condition[key]);
  if (!Number.isFinite(value)) return null;
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function reportTypeFor(condition: Record<string, unknown>) {
  const value = conditionString(condition, "reportType");
  return REPORT_TYPES.has(value as NotificationReportType)
    ? (value as NotificationReportType)
    : "daily";
}

function cooldownUntilFor(
  condition: Record<string, unknown>,
  now: number,
): number | null {
  const minutes = conditionNumber(condition, "cooldownMinutes");
  if (!minutes || minutes <= 0) return null;
  return now + Math.trunc(minutes) * 60;
}

function siteDisplayName(input: { siteName: string; siteDomain: string }) {
  return input.siteDomain || input.siteName || "Site";
}

function testRule(): NotificationRuleEvaluationResult {
  return {
    status: "triggered",
    message: {
      type: "test",
      severity: "info",
      requiresAttention: false,
      title: "InsightFlare notification test",
      summary: "This is a test notification from InsightFlare.",
      bodyText:
        "This is a test notification from InsightFlare. If email is configured and enabled, this message also verifies Resend delivery.",
      data: {
        source: "rule_test",
      },
    },
  };
}

function reportTypeLabel(reportType: NotificationReportType) {
  if (reportType === "weekly") return "weekly";
  if (reportType === "monthly") return "monthly";
  if (reportType === "quarterly") return "quarterly";
  if (reportType === "yearly") return "yearly";
  return "daily";
}

function reportBody(input: ReportData | null, locale: Locale = DEFAULT_LOCALE) {
  if (!input) return "";
  const reportLabel = reportTypeLabel(input.reportType);
  const pageLines =
    input.topPages.length > 0
      ? input.topPages
          .map(
            (page, index) =>
              `${index + 1}. ${page.path} - ${numberWithCommas(page.views, locale)} views`,
          )
          .join("\n")
      : "No page data.";
  const referrerLines =
    input.topReferrers.length > 0
      ? input.topReferrers
          .map(
            (referrer, index) =>
              `${index + 1}. ${referrer.referrer} - ${numberWithCommas(referrer.visits, locale)} visits`,
          )
          .join("\n")
      : "No referrer data.";
  return `${siteDisplayName(input)} ${reportLabel} traffic report

Range: ${input.range.label}

Core metrics:
- Views: ${numberWithCommas(input.metrics.views, locale)}
- Visitors: ${numberWithCommas(input.metrics.visitors, locale)}
- Sessions: ${numberWithCommas(input.metrics.sessions, locale)}

Top Pages:
${pageLines}

Top Referrers:
${referrerLines}`;
}

async function evaluateReportRule(
  env: Env,
  rule: NotificationRule,
  now: number,
  cache?: NotificationInvocationCache,
  locale: Locale = DEFAULT_LOCALE,
): Promise<NotificationRuleEvaluationResult> {
  if (!rule.siteId) {
    return { status: "skipped", reason: "missing_site_id" };
  }
  const reportType = reportTypeFor(rule.condition);
  const data = await loadReportData(env, {
    siteId: rule.siteId,
    now,
    reportType,
    cache,
    timezone:
      typeof rule.schedule === "object" && "timezone" in rule.schedule
        ? rule.schedule.timezone
        : undefined,
  });
  if (!data) return { status: "skipped", reason: "site_not_found" };
  const displayName = siteDisplayName(data);
  const reportLabel = reportTypeLabel(reportType);
  return {
    status: "triggered",
    message: {
      type: "report",
      severity: "info",
      requiresAttention: false,
      title: `${displayName} ${reportLabel} traffic report`,
      summary: `${data.range.label}: ${numberWithCommas(data.metrics.visitors, locale)} visitors and ${numberWithCommas(data.metrics.views, locale)} views.`,
      bodyText: reportBody(data, locale),
      data: {
        ruleId: rule.id,
        ruleName: rule.name,
        siteId: rule.siteId,
        siteName: data.siteName,
        siteDomain: data.siteDomain,
        type: "report",
        reportType,
        range: data.range,
        metrics: data.metrics,
        ...(data.previous ? { previous: data.previous } : {}),
        ...(data.chart ? { chart: data.chart } : {}),
        topPages: data.topPages,
        topReferrers: data.topReferrers,
      },
    },
    data: {
      range: data.range,
      metrics: data.metrics,
    },
  };
}

export function compareThreshold(
  value: number,
  operator: ConditionOperator,
  target: number,
): boolean {
  if (operator === ">") return value > target;
  if (operator === ">=") return value >= target;
  if (operator === "<") return value < target;
  return value <= target;
}

interface MetricConditionEvaluation {
  metric: MetricCondition["metric"];
  eventName?: string;
  filtered?: true;
  window: string;
  compare: MetricCondition["compare"];
  /** Current value; `current` repeats it for change rules. */
  value: number;
  current?: number;
  previous?: number;
  change?: number;
  mode?: ChangeMode;
  operator: ConditionOperator;
  target: number;
  triggered: boolean;
  /** Too little traffic to decide either way. */
  sampleTooSmall?: true;
  range: { from: number; to: number };
  previousRange?: { from: number; to: number };
}

function combineTriggered(
  combinator: ConditionCombinator,
  items: Array<{ triggered: boolean }>,
) {
  if (items.length === 0) return false;
  return combinator === "any"
    ? items.some((item) => item.triggered)
    : items.every((item) => item.triggered);
}

function changeBetween(
  current: number,
  previous: number,
  mode: ChangeMode | undefined,
): number {
  const absolute = current - previous;
  if (mode !== "percent") return absolute;
  if (previous === 0) return current === 0 ? 0 : 100;
  return (absolute / previous) * 100;
}

async function evaluateCondition(
  env: Env,
  siteId: string,
  condition: MetricCondition,
  timezone: string,
  now: number,
  cache?: NotificationInvocationCache,
): Promise<MetricConditionEvaluation> {
  const { compare } = condition;
  const read = (compareTo?: "previous_period" | "same_period_last_week") =>
    loadConditionMetric(env, {
      siteId,
      condition,
      window: metricWindowFor({
        window: condition.window,
        now,
        timezone,
        compareTo,
      }),
      cache,
    });
  const [current, previous] = await Promise.all([
    read(),
    compare === "value" ? null : read(compare),
  ]);
  const change = previous
    ? changeBetween(current.value, previous.value, condition.mode)
    : undefined;
  const sampleTooSmall =
    Math.max(current.sample, previous?.sample ?? 0) < condition.minSample;
  return {
    metric: condition.metric,
    ...(condition.eventName ? { eventName: condition.eventName } : {}),
    ...(condition.filter ? { filtered: true } : {}),
    window: metricWindowKey(condition.window),
    compare,
    value: current.value,
    ...(previous
      ? { current: current.value, previous: previous.value, change }
      : {}),
    ...(condition.mode ? { mode: condition.mode } : {}),
    operator: condition.operator,
    target: condition.value,
    triggered:
      !sampleTooSmall &&
      compareThreshold(
        change ?? current.value,
        condition.operator,
        condition.value,
      ),
    ...(sampleTooSmall ? { sampleTooSmall } : {}),
    range: current.range,
    ...(previous ? { previousRange: previous.range } : {}),
  };
}

function conditionSummary(
  evaluations: MetricConditionEvaluation[],
  locale: Locale = DEFAULT_LOCALE,
) {
  return evaluations
    .map((item) => {
      const name = `${item.window.replaceAll("_", " ")} ${item.eventName ?? item.metric}${item.filtered ? " (filtered)" : ""}`;
      const format = (value: number) =>
        formatNotificationMetricValue(item.metric, value, locale);
      const result =
        item.change === undefined
          ? `${name} ${format(item.value)} ${item.operator} ${format(item.target)}`
          : `${name} changed ${notificationChangeLabel(locale, { ...item })} (${format(item.previous ?? 0)} to ${format(item.value)})`;
      return item.sampleTooSmall ? `${result}, sample too small` : result;
    })
    .join("; ");
}

function ruleStateSection(
  state: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  return isRecord(state[key]) ? (state[key] as Record<string, unknown>) : {};
}

/**
 * Identifies the windows a rule has already alerted about. Written the way it
 * was before version 2, so an upgrade repeats nothing. Events and filters are
 * left out: changing them clears the state of the rule.
 */
function triggerKey(
  type: MetricRuleType,
  combinator: ConditionCombinator,
  evaluations: MetricConditionEvaluation[],
) {
  return [
    type,
    combinator,
    ...evaluations.map((item) =>
      [
        item.metric,
        item.window,
        ...(item.mode ? [item.mode] : []),
        item.operator,
        item.target,
        item.range.from,
        item.range.to,
        ...(item.previousRange
          ? [item.previousRange.from, item.previousRange.to]
          : []),
      ].join(":"),
    ),
  ].join("|");
}

async function getSiteDisplay(
  env: Env,
  siteId: string,
  cache?: NotificationInvocationCache,
): Promise<string | null> {
  const row = await loadSiteInfo(env, siteId, cache);
  if (!row) return null;
  return row.domain || row.name || "Site";
}

async function evaluateMetricRule(
  env: Env,
  rule: NotificationRule,
  type: MetricRuleType,
  now: number,
  cache?: NotificationInvocationCache,
  locale: Locale = DEFAULT_LOCALE,
): Promise<NotificationRuleEvaluationResult> {
  if (!rule.siteId) return { status: "skipped", reason: "missing_site_id" };
  const site = await getSiteDisplay(env, rule.siteId, cache);
  if (!site) return { status: "skipped", reason: "site_not_found" };
  const read = readMetricRuleCondition(
    type,
    rule.condition,
    "timezone" in rule.schedule ? rule.schedule.timezone : undefined,
  );
  if (!read.ok) return { status: "skipped", reason: read.reason };
  const { condition } = read;
  // A saved filter can stop being valid when the filter language changes.
  if (condition.conditions.some((item) => item.filter)) {
    const reason = notificationConditionError(
      type,
      rule.condition,
      rule.schedule,
    );
    if (reason) return { status: "skipped", reason };
  }

  const evaluations: MetricConditionEvaluation[] = [];
  for (const item of condition.conditions) {
    evaluations.push(
      await evaluateCondition(
        env,
        rule.siteId,
        item,
        condition.timezone,
        now,
        cache,
      ),
    );
  }
  const triggered = combineTriggered(condition.combinator, evaluations);
  // With "any", name the condition that matched instead of the first one.
  const primary = evaluations.find((item) => item.triggered) ?? evaluations[0];
  const data = {
    ruleId: rule.id,
    ruleName: rule.name,
    siteId: rule.siteId,
    siteName: site,
    siteDomain: site,
    ...primary,
    combinator: condition.combinator,
    conditions: evaluations,
    triggered,
  };
  const label = type === "threshold" ? "Threshold" : "Change";
  const summary = conditionSummary(evaluations, locale);
  const section = ruleStateSection(rule.state, type);
  const nextState = (patch: Record<string, unknown>) => ({
    ...rule.state,
    [type]: { ...section, ...patch, updatedAt: now },
  });
  const quiet = (
    text: string,
    extra: { data?: Record<string, unknown>; state?: Record<string, unknown> },
  ): NotificationRuleEvaluationResult => ({
    status: "checked",
    triggered: false,
    summary: `${label} conditions ${text}: ${summary}.`,
    data: { ...data, ...extra.data },
    ...(extra.state ? { state: extra.state } : {}),
  });

  const afterRecovery = condition.repeat === "after_recovery";
  if (!triggered) {
    // Too little traffic says nothing about whether the problem is over. With
    // "all", one condition that clearly fails is enough to say so.
    const enough = (item: MetricConditionEvaluation) => !item.sampleTooSmall;
    const recovered =
      afterRecovery &&
      section.active === true &&
      (condition.combinator === "all"
        ? evaluations.some((item) => enough(item) && !item.triggered)
        : evaluations.every(enough));
    return quiet(
      "did not match",
      recovered ? { state: nextState({ active: false }) } : {},
    );
  }

  const key = triggerKey(type, condition.combinator, evaluations);
  if (afterRecovery) {
    if (section.active === true) {
      return quiet("still match and were already reported", {
        data: { duplicate: true },
      });
    }
    // Cooling down here instead of pausing the rule keeps watching for the
    // recovery, and still reports a problem that outlasts the cooldown.
    const notifiedAt = Number(section.notifiedAt ?? 0);
    const waitUntil = notifiedAt + condition.cooldownMinutes * 60;
    if (notifiedAt > 0 && now < waitUntil) {
      return quiet("matched again during the cooldown", {
        data: { coolingDownUntil: waitUntil },
      });
    }
  } else if (section.lastTriggerKey === key) {
    return quiet("already triggered for this window", {
      data: { duplicate: true, triggerKey: key },
    });
  }

  const title =
    type === "threshold"
      ? `${site} traffic threshold reached`
      : `${site} traffic change detected`;
  const messageSummary =
    type === "threshold"
      ? `${condition.combinator.toUpperCase()} threshold matched: ${summary}.`
      : summary;
  return {
    status: "triggered",
    cooldownUntil:
      !afterRecovery && condition.cooldownMinutes > 0
        ? now + condition.cooldownMinutes * 60
        : null,
    state: nextState({
      lastTriggerKey: key,
      ...(afterRecovery ? { active: true, notifiedAt: now } : {}),
    }),
    data,
    message: {
      type,
      severity: "warning",
      requiresAttention: true,
      title,
      summary: messageSummary,
      bodyText: `${title}\n\n${messageSummary}`,
      data,
    },
  };
}

async function evaluateMilestoneRule(
  env: Env,
  rule: NotificationRule,
  now: number,
  cache?: NotificationInvocationCache,
  locale: Locale = DEFAULT_LOCALE,
): Promise<NotificationRuleEvaluationResult> {
  if (!rule.siteId) return { status: "skipped", reason: "missing_site_id" };
  const site = await getSiteDisplay(env, rule.siteId, cache);
  if (!site) return { status: "skipped", reason: "site_not_found" };
  const metric = conditionString(
    rule.condition,
    "metric",
  ) as NotificationMetric;
  if (!METRICS.has(metric))
    return { status: "skipped", reason: "invalid_metric" };
  const step =
    conditionNumber(rule.condition, "step") ??
    conditionNumber(rule.condition, "every") ??
    conditionNumber(rule.condition, "value");
  if (!step || step <= 0) return { status: "skipped", reason: "invalid_step" };
  const value = await loadCumulativeMetricValue(env, {
    siteId: rule.siteId,
    metric,
    now,
    cache,
  });
  const bucket = Math.floor(value / step) * step;
  const milestoneState = isRecord(rule.state.milestone)
    ? rule.state.milestone
    : {};
  const metricState = isRecord(milestoneState[metric])
    ? (milestoneState[metric] as Record<string, unknown>)
    : {};
  // The first check only records where the total stands: a site that passed
  // the milestone long ago has nothing new to report. Older versions saved
  // nothing until the first milestone, so a rule they already checked without
  // leaving a milestone state has not reached one yet.
  const unrecorded = metricState.lastBucket === undefined;
  const firstCheck =
    unrecorded &&
    (rule.lastCheckedAt === null || rule.state.milestone !== undefined);
  const lastBucket = firstCheck
    ? bucket
    : unrecorded
      ? 0
      : Math.trunc(Number(metricState.lastBucket));
  const triggered = bucket > 0 && bucket > lastBucket;
  const nextState = {
    ...rule.state,
    milestone: {
      ...milestoneState,
      [metric]: {
        lastBucket: Math.max(lastBucket, bucket),
        lastValue: value,
        updatedAt: now,
      },
    },
  };
  const data = {
    ruleId: rule.id,
    ruleName: rule.name,
    siteId: rule.siteId,
    siteName: site,
    siteDomain: site,
    metric,
    value,
    step,
    bucket,
    lastBucket,
    triggered,
  };
  if (firstCheck) {
    return {
      status: "checked",
      triggered: false,
      summary: `${metric} total ${numberWithCommas(value, locale)} recorded as the starting point.`,
      state: nextState,
      data: { ...data, firstCheck },
    };
  }
  if (!triggered) {
    return {
      status: "checked",
      triggered: false,
      summary: `${metric} total ${numberWithCommas(value, locale)} has not crossed the next ${numberWithCommas(step, locale)} milestone.`,
      data,
    };
  }
  return {
    status: "triggered",
    state: nextState,
    data,
    message: {
      type: "milestone",
      severity: "success",
      requiresAttention: false,
      title: `${site} reached ${numberWithCommas(bucket, locale)} ${metric}`,
      summary: `${site} reached ${numberWithCommas(bucket, locale)} total ${metric}.`,
      bodyText: `${site} reached a traffic milestone.

Metric: ${metric}
Milestone: ${numberWithCommas(bucket, locale)}
Current value: ${numberWithCommas(value, locale)}`,
      data,
    },
  };
}

async function evaluateHealthRule(
  env: Env,
  rule: NotificationRule,
  now: number,
  cache?: NotificationInvocationCache,
): Promise<NotificationRuleEvaluationResult> {
  if (!rule.siteId) return { status: "skipped", reason: "missing_site_id" };
  if (conditionString(rule.condition, "check") !== "no_data") {
    return { status: "skipped", reason: "unsupported_health_check" };
  }
  const hours = conditionNumber(rule.condition, "hours");
  if (!hours || hours <= 0)
    return { status: "skipped", reason: "invalid_hours" };
  const site = await getSiteDisplay(env, rule.siteId, cache);
  if (!site) return { status: "skipped", reason: "site_not_found" };
  const lastSeenAt = await loadSiteLastSeenAt(env, rule.siteId, cache);
  const thresholdSeconds = Math.trunc(hours) * 3600;
  const triggered = lastSeenAt === null || now - lastSeenAt >= thresholdSeconds;
  const data = {
    ruleId: rule.id,
    ruleName: rule.name,
    siteId: rule.siteId,
    siteName: site,
    siteDomain: site,
    check: "no_data",
    hours,
    lastSeenAt,
    triggered,
  };
  if (!triggered) {
    return {
      status: "checked",
      triggered: false,
      summary: `${site} received data recently.`,
      data,
    };
  }
  const summary =
    lastSeenAt === null
      ? "No historical traffic data was found. Check that the tracking script is installed."
      : "Please check whether the tracking script is installed correctly or whether the site still has traffic.";
  return {
    status: "triggered",
    cooldownUntil: cooldownUntilFor(rule.condition, now),
    data,
    message: {
      type: "health",
      severity: "critical",
      requiresAttention: true,
      title: `${site} has not received data for ${Math.trunc(hours)} hours`,
      summary,
      bodyText: `${site} has not received data for ${Math.trunc(hours)} hours.

${summary}

Last seen: ${lastSeenAt ? new Date(lastSeenAt * 1000).toISOString() : "never"}`,
      data,
    },
  };
}

export async function evaluateNotificationRule(
  env: Env,
  rule: NotificationRule,
  now: number,
  cache?: NotificationInvocationCache,
  locale: Locale = DEFAULT_LOCALE,
  /** Whether this is a run of the schedule and not one that was asked for. */
  isScheduled = false,
): Promise<NotificationRuleEvaluationResult> {
  // A rule that is run by hand comes to the same answer as on its schedule.
  keepReadsOnPrimary(env);
  if (rule.siteId) {
    const site = await loadSiteInfo(env, rule.siteId, cache);
    if (!site) {
      return { status: "skipped", reason: "site_not_found" };
    }
    if (!rule.teamId || site.teamId !== rule.teamId) {
      return { status: "skipped", reason: "site_team_mismatch" };
    }
  }
  if (rule.type === "test") return testRule();
  if (rule.type === "report")
    return evaluateReportRule(env, rule, now, cache, locale);
  if (rule.type === "milestone")
    return evaluateMilestoneRule(env, rule, now, cache, locale);
  if (isMetricRuleType(rule.type))
    return evaluateMetricRule(env, rule, rule.type, now, cache, locale);
  if (isInsightRule(rule.type, rule.condition))
    return evaluateInsightRule(env, rule, now, isScheduled);
  if (rule.type === "health") return evaluateHealthRule(env, rule, now, cache);
  return {
    status: "skipped",
    reason: `unsupported_rule_type:${clampString(rule.type, 60)}`,
  };
}
