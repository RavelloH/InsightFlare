import type { Locale } from "@/lib/i18n/config";

import {
  formatNotificationDecimal,
  formatNotificationMetricValue,
  formatNotificationNumber,
} from "./email-format";
import { NOTIFICATION_EMAIL_MESSAGES } from "./email-i18n";
import { insightContent } from "./insight-message";
import type {
  NotificationMessageType,
  NotificationSeverity,
} from "./message-types";
import { rollingHoursFromKey, RULE_METRICS } from "./metric-condition";

export { formatNotificationNumber } from "./email-format";

export interface NotificationContentInput {
  type: NotificationMessageType;
  severity: NotificationSeverity;
  data: Record<string, unknown>;
  fallbackTitle?: string;
  fallbackSummary?: string;
  fallbackBodyText?: string;
  locale: Locale;
}

export interface NotificationContent {
  subject: string;
  title: string;
  summary: string;
  bodyText: string;
}

function format(template: string, values: Record<string, string>): string {
  return template.replace(
    /\{([a-zA-Z0-9_]+)\}/g,
    (_, key: string) => values[key] ?? "",
  );
}

export function notificationSiteName(data: Record<string, unknown>): string {
  for (const key of ["siteDomain", "domain", "siteName", "hostname"]) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "Site";
}

/** Name of the metric a message is about, with its event and filter. */
export function notificationMetricLabel(
  locale: Locale,
  value: unknown,
  data: Record<string, unknown> = {},
): string {
  const messages = NOTIFICATION_EMAIL_MESSAGES[locale].threshold;
  const metric =
    RULE_METRICS.find((candidate) => candidate === value) ?? "views";
  const label =
    metric === "events" && typeof data.eventName === "string" && data.eventName
      ? format(messages.namedEvent, { event: data.eventName })
      : messages.metricLabels[metric];
  return data.filtered === true
    ? format(messages.filtered, { metric: label })
    : label;
}

export function notificationWindowLabel(
  locale: Locale,
  value: unknown,
): string {
  const { windows } = NOTIFICATION_EMAIL_MESSAGES[locale].threshold;
  if (
    value === "last_24h" ||
    value === "yesterday" ||
    value === "previous_week" ||
    value === "previous_month"
  ) {
    return windows[value];
  }
  const hours = rollingHoursFromKey(value) ?? 1;
  if (hours === 1) return windows.last_1h;
  return hours % 24 === 0
    ? format(windows.last_days, { days: String(hours / 24) })
    : format(windows.last_hours, { hours: String(hours) });
}

/** How far a metric moved, in percent or in the unit of the metric. */
export function notificationChangeLabel(
  locale: Locale,
  data: Record<string, unknown>,
): string {
  const change = Number(data.change);
  if (data.mode === "percent" || !Number.isFinite(change)) {
    return `${formatNotificationNumber(change, locale)}${data.mode === "percent" ? "%" : ""}`;
  }
  if (data.metric === "bounceRate") {
    return format(
      NOTIFICATION_EMAIL_MESSAGES[locale].threshold.percentagePoints,
      { value: formatNotificationDecimal(change, locale) },
    );
  }
  // Durations have no negative form of their own.
  const negative = change < 0 && data.metric === "avgDuration";
  return `${negative ? "-" : ""}${formatNotificationMetricValue(
    data.metric,
    negative ? -change : change,
    locale,
  )}`;
}

function reportContent(input: NotificationContentInput): NotificationContent {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  const site = notificationSiteName(input.data);
  const reportType =
    typeof input.data.reportType === "string" && input.data.reportType
      ? input.data.reportType
      : "daily";
  const periodLabel =
    messages.report.periodLabels[
      reportType as keyof typeof messages.report.periodLabels
    ] ?? reportType;
  const range =
    input.data.range && typeof input.data.range === "object"
      ? (input.data.range as Record<string, unknown>)
      : {};
  const date =
    typeof range.label === "string" && range.label ? range.label : "";
  const metrics =
    input.data.metrics && typeof input.data.metrics === "object"
      ? (input.data.metrics as Record<string, unknown>)
      : {};
  const subject = format(messages.report.subject, { site, periodLabel });
  const summary = format(messages.report.summary, {
    date,
    visitors: formatNotificationNumber(metrics.visitors, input.locale),
    views: formatNotificationNumber(metrics.views, input.locale),
  });
  return {
    subject,
    title: format(messages.report.title, { site, periodLabel }),
    summary,
    bodyText: summary,
  };
}

/** Several rules can watch one site, so say which of them this is about. */
function withRuleName(
  input: NotificationContentInput,
  summary: string,
): string {
  const { ruleName } = input.data;
  if (typeof ruleName !== "string" || !ruleName.trim()) return summary;
  return `${ruleName.trim()}${input.locale === "en" ? ": " : "："}${summary}`;
}

function thresholdContent(
  input: NotificationContentInput,
): NotificationContent {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  const site = notificationSiteName(input.data);
  const metric = notificationMetricLabel(
    input.locale,
    input.data.metric,
    input.data,
  );
  const window = notificationWindowLabel(input.locale, input.data.window);
  const operator =
    typeof input.data.operator === "string" ? input.data.operator : ">=";
  const value = formatNotificationMetricValue(
    input.data.metric,
    input.data.value,
    input.locale,
  );
  const target = formatNotificationMetricValue(
    input.data.metric,
    input.data.target,
    input.locale,
  );
  const subject = format(messages.threshold.subject, { site });
  const summary = withRuleName(
    input,
    format(messages.threshold.summary, {
      window,
      metric,
      value,
      operator,
      target,
    }),
  );
  return {
    subject,
    title: format(messages.threshold.title, { site }),
    summary,
    bodyText: summary,
  };
}

function healthContent(input: NotificationContentInput): NotificationContent {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  const site = notificationSiteName(input.data);
  const hours = formatNotificationNumber(input.data.hours, input.locale);
  const subject = format(messages.health.subject, { site, hours });
  const summary =
    input.data.lastSeenAt === null
      ? messages.health.noHistory
      : messages.common.trackingHint;
  return {
    subject,
    title: format(messages.health.title, { site, hours }),
    summary,
    bodyText: summary,
  };
}

function milestoneContent(
  input: NotificationContentInput,
): NotificationContent {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  const site = notificationSiteName(input.data);
  const metric = notificationMetricLabel(input.locale, input.data.metric);
  const bucket = formatNotificationNumber(input.data.bucket, input.locale);
  const subject = format(messages.milestone.subject, { site, bucket, metric });
  const summary = format(messages.milestone.summary, { bucket, metric });
  return {
    subject,
    title: format(messages.milestone.title, { site, bucket, metric }),
    summary,
    bodyText: summary,
  };
}

function changeContent(input: NotificationContentInput): NotificationContent {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  const site = notificationSiteName(input.data);
  const metric = notificationMetricLabel(
    input.locale,
    input.data.metric,
    input.data,
  );
  const window = notificationWindowLabel(input.locale, input.data.window);
  const change = notificationChangeLabel(input.locale, input.data);
  const subject = format(messages.change.subject, { site });
  const summary = withRuleName(
    input,
    format(
      input.data.compare === "same_period_last_week"
        ? messages.change.summaryLastWeek
        : messages.change.summary,
      {
        window,
        metric,
        change,
      },
    ),
  );
  return {
    subject,
    title: format(messages.change.title, { site }),
    summary,
    bodyText: summary,
  };
}

export function buildNotificationContent(
  input: NotificationContentInput,
): NotificationContent {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  if (input.type === "test") {
    return {
      subject: messages.test.subject,
      title: messages.test.title,
      summary: messages.test.summary,
      bodyText: messages.test.body,
    };
  }
  if (input.type === "report") return reportContent(input);
  if (input.type === "milestone") return milestoneContent(input);
  if (input.type === "threshold") return thresholdContent(input);
  if (input.type === "change") return changeContent(input);
  if (input.type === "health") return healthContent(input);

  if (input.type === "insight") {
    const content = insightContent(input.locale, input.data);
    if (content)
      return {
        subject: content.title,
        title: content.title,
        summary: content.summary,
        bodyText: content.summary,
      };
  }

  const title = input.fallbackTitle || messages.common.fallbackSubject;
  const summary = input.fallbackSummary || title;
  return {
    subject: title,
    title,
    summary,
    bodyText: input.fallbackBodyText || summary,
  };
}
