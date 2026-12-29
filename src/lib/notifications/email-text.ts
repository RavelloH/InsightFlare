import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";

import type { NotificationContent } from "./content";
import {
  notificationChangeLabel,
  notificationMetricLabel,
  notificationWindowLabel,
} from "./content";
import {
  formatNotificationDateTime,
  formatNotificationMetricValue,
  formatNotificationNumber,
} from "./email-format";
import { NOTIFICATION_EMAIL_MESSAGES } from "./email-i18n";
import {
  insightItemsBySite,
  insightItemsOf,
  insightItemText,
  insightMoreText,
} from "./insight-message";
import type { NotificationMessage } from "./message";
import {
  notificationReportDate,
  reportChange,
  reportNumbers,
  reportOverview,
  reportPeriod,
} from "./report-content";

interface RenderNotificationEmailTextInput {
  content: NotificationContent;
  message: NotificationMessage;
  locale: Locale;
  timeZone?: string | null;
  /** Complete addresses, which only emails need. */
  links?: { readonly open?: string; readonly rules?: string };
}

function rows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> =>
          item !== null && typeof item === "object" && !Array.isArray(item),
      )
    : [];
}

function textValue(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function formatLastSeen(
  value: unknown,
  locale: Locale,
  timeZone?: string | null,
): string {
  const messages = NOTIFICATION_EMAIL_MESSAGES[locale];
  return (
    formatNotificationDateTime(value, locale, timeZone) || messages.common.never
  );
}

function usesFullwidthPunctuation(locale: Locale): boolean {
  return locale === "zh" || locale === "zh-tw" || locale === "ja";
}

function renderReportText(input: RenderNotificationEmailTextInput): string {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  const data = input.message.data;
  const { metrics, previous } = reportNumbers(data);
  const topPages = rows(data.topPages);
  const topReferrers = rows(data.topReferrers);
  const line = (metric: "views" | "visitors" | "sessions") => {
    const change = reportChange(
      input.locale,
      metrics[metric],
      previous?.[metric],
    );
    return `- ${messages.common[metric]}${colon} ${formatNotificationNumber(metrics[metric], input.locale)}${change ? ` (${change})` : ""}`;
  };
  const pageLines =
    topPages.length > 0
      ? topPages.map((page, index) => {
          const path = textValue(page.path, "/");
          const views = formatNotificationNumber(page.views, input.locale);
          return `${index + 1}. ${path} - ${views} ${messages.common.viewsUnit}`;
        })
      : [messages.common.noPageData];
  const referrerLines =
    topReferrers.length > 0
      ? topReferrers.map((referrer, index) => {
          const known = textValue(referrer.referrer);
          const name =
            known && known !== "Direct" ? known : messages.common.direct;
          const visits = formatNotificationNumber(
            referrer.visits,
            input.locale,
          );
          return `${index + 1}. ${name} - ${visits} ${messages.common.visits}`;
        })
      : [messages.common.noReferrerData];
  const colon = usesFullwidthPunctuation(input.locale) ? "：" : ":";
  const overview = reportOverview(data);

  return [
    input.content.title,
    "",
    `${messages.common.date}${colon} ${notificationReportDate(input.locale, data)}`,
    "",
    ...(overview.length > 0
      ? [
          `${messages.report.overview}${colon}`,
          ...overview.map((sentence) => `- ${sentence}`),
          "",
        ]
      : []),
    `${messages.common.coreMetrics}${colon}`,
    line("visitors"),
    line("views"),
    line("sessions"),
    ...(previous
      ? [
          formatI18nTemplate(messages.report.compared, {
            period: messages.report.before[reportPeriod(data)],
          }),
        ]
      : []),
    "",
    `${messages.common.topPages}${colon}`,
    ...pageLines,
    "",
    `${messages.common.topReferrers}${colon}`,
    ...referrerLines,
  ].join("\n");
}

function renderThresholdText(input: RenderNotificationEmailTextInput): string {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  const data = input.message.data;
  const colon = usesFullwidthPunctuation(input.locale) ? "：" : ":";
  const separator = usesFullwidthPunctuation(input.locale) ? "" : " ";
  const operator = textValue(data.operator, ">=");
  return [
    input.content.title,
    "",
    input.content.summary,
    "",
    `${messages.common.metric}${colon}${separator}${notificationMetricLabel(input.locale, data.metric, data)}`,
    `${messages.common.window}${colon}${separator}${notificationWindowLabel(input.locale, data.window)}`,
    `${messages.common.currentValue}${colon}${separator}${formatNotificationMetricValue(data.metric, data.value, input.locale)}`,
    `${messages.common.threshold}${colon}${separator}${operator} ${formatNotificationMetricValue(data.metric, data.target, input.locale)}`,
  ].join("\n");
}

function renderMilestoneText(input: RenderNotificationEmailTextInput): string {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  const data = input.message.data;
  const colon = usesFullwidthPunctuation(input.locale) ? "：" : ":";
  const separator = usesFullwidthPunctuation(input.locale) ? "" : " ";
  return [
    input.content.title,
    "",
    input.content.summary,
    "",
    `${messages.common.metric}${colon}${separator}${notificationMetricLabel(input.locale, data.metric)}`,
    `${messages.common.milestone}${colon}${separator}${formatNotificationNumber(data.bucket, input.locale)}`,
    `${messages.common.currentValue}${colon}${separator}${formatNotificationNumber(data.value, input.locale)}`,
  ].join("\n");
}

function renderChangeText(input: RenderNotificationEmailTextInput): string {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  const data = input.message.data;
  const colon = usesFullwidthPunctuation(input.locale) ? "：" : ":";
  const separator = usesFullwidthPunctuation(input.locale) ? "" : " ";
  const mode =
    data.mode === "percent"
      ? "percent"
      : data.mode === "absolute"
        ? "absolute"
        : String(data.mode || "absolute");
  return [
    input.content.title,
    "",
    input.content.summary,
    "",
    `${messages.common.metric}${colon}${separator}${notificationMetricLabel(input.locale, data.metric, data)}`,
    `${messages.common.window}${colon}${separator}${notificationWindowLabel(input.locale, data.window)}`,
    `${messages.common.previousValue}${colon}${separator}${formatNotificationMetricValue(data.metric, data.previous, input.locale)}`,
    `${messages.common.currentValue}${colon}${separator}${formatNotificationMetricValue(data.metric, data.current, input.locale)}`,
    `${messages.common.change}${colon}${separator}${notificationChangeLabel(input.locale, data)}`,
    `${messages.common.mode}${colon}${separator}${mode}`,
  ].join("\n");
}

function renderHealthText(input: RenderNotificationEmailTextInput): string {
  const messages = NOTIFICATION_EMAIL_MESSAGES[input.locale];
  const colon = usesFullwidthPunctuation(input.locale) ? "：" : ":";
  const separator = usesFullwidthPunctuation(input.locale) ? "" : " ";
  return [
    input.content.title,
    "",
    input.content.summary,
    "",
    `${messages.common.lastSeen}${colon}${separator}${formatLastSeen(
      input.message.data.lastSeenAt,
      input.locale,
      input.timeZone,
    )}`,
  ].join("\n");
}

function renderInsightText({
  content,
  message: { data },
  locale,
}: RenderNotificationEmailTextInput): string {
  const more = insightMoreText(locale, data);
  return [
    content.title,
    ...insightItemsBySite(insightItemsOf(data)).flatMap(({ site, items }) => [
      "",
      site,
      ...items.flatMap((item) => {
        const { title, labels, numbers, change, details } = insightItemText(
          locale,
          item,
        );
        return [
          `- ${title} [${labels.join(" · ")}]`,
          `  ${numbers} (${change})`,
          `  ${details.join(" · ")}`,
        ];
      }),
    ]),
    ...(more ? ["", more] : []),
  ].join("\n");
}

function renderBody(input: RenderNotificationEmailTextInput): string {
  if (input.message.type === "report") return renderReportText(input);
  if (input.message.type === "milestone") return renderMilestoneText(input);
  if (input.message.type === "threshold") return renderThresholdText(input);
  if (input.message.type === "change") return renderChangeText(input);
  if (input.message.type === "health") return renderHealthText(input);
  if (insightItemsOf(input.message.data).length > 0)
    return renderInsightText(input);
  return [input.content.title, "", input.content.bodyText].join("\n").trim();
}

/** The same as the picture of a message, for whoever reads only text. */
export function renderNotificationPlainText(
  input: RenderNotificationEmailTextInput,
): string {
  const { locale, message, links } = input;
  const { common } = NOTIFICATION_EMAIL_MESSAGES[locale];
  const colon = usesFullwidthPunctuation(locale) ? "：" : ": ";
  // Several rules can watch one site, so say which of them this is about.
  const rule = textValue(message.data.ruleName);
  const more = [
    ...(rule ? [`${common.rule}${colon}${rule}`] : []),
    ...(links?.open ? [`${common.open}${colon}${links.open}`] : []),
    ...(links?.rules ? [`${common.manageRule}${colon}${links.rules}`] : []),
  ];
  return [renderBody(input), ...(more.length > 0 ? ["", ...more] : [])].join(
    "\n",
  );
}

export const renderNotificationEmailText = renderNotificationPlainText;
