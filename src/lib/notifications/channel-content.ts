import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { buildNotificationContent } from "./content";
import {
  type NotificationDetail,
  notificationDetail,
  type NotificationPicture,
} from "./detail";
import { NOTIFICATION_EMAIL_MESSAGES } from "./email-i18n";
import { insightContent, insightItemsOf } from "./insight-message";
import type {
  NotificationMessageType,
  NotificationSeverity,
} from "./message-types";

/** The most a channel may be told. */
export type NotificationDisclosure = "alert" | "summary" | "full";

interface ChannelContentInput {
  disclosure: NotificationDisclosure;
  type: NotificationMessageType;
  severity: NotificationSeverity;
  data: Record<string, unknown>;
  locale: Locale;
  timeZone?: string | null;
}

export interface NotificationChannelContent {
  title: string;
  /** What every provider can show. */
  text: string;
  /** Only for channels that may see all of a message. */
  details?: ReturnType<typeof detailsOf>;
}

/** Insights about these are about the site as a whole, unless they name one. */
const CORE_METRICS = new Set(["visitors", "bounceRate", "duration", "stopped"]);

/**
 * Insights about a page, a source (also direct visits) or the like are more
 * than a summary. Those are only counted.
 */
function insightSummary(locale: Locale, data: Record<string, unknown>) {
  const items = insightItemsOf(data);
  const open = items.filter(
    ({ signal }) => !signal.name && CORE_METRICS.has(signal.metric),
  );
  if (open.length === items.length) return insightContent(locale, data);
  const copy = NOTIFICATION_EMAIL_MESSAGES[locale].channelInsights;
  const count = String(items.length + (Number(data.more) || 0));
  const site = Number(data.siteCount) > 1 ? null : items[0]!.site;
  const known = open.length
    ? insightContent(locale, { ...data, insights: open, more: 0 })
    : null;
  return {
    title: site ? formatI18nTemplate(copy.titleSite, { site }) : copy.title,
    summary: [
      formatI18nTemplate(copy.text, { count }),
      ...(known ? [open.length === 1 ? known.title : known.summary] : []),
    ].join("\n"),
  };
}

const pictureData = ({ chart, label }: NotificationPicture) => ({
  label,
  metric: chart.metric,
  interval: chart.interval,
  timeZone: chart.timeZone,
  times: chart.times,
  values: chart.values,
  ...(chart.previous ? { previous: chart.previous } : {}),
});

/** Named field by field, so that nothing else of a message gets out. */
function detailsOf(detail: NotificationDetail) {
  return {
    overview: detail.overview,
    figures: detail.figures,
    note: detail.note,
    conditions: detail.conditions,
    rankings: detail.rankings.map(({ title, items }) => ({
      title,
      items: items.map(({ name, value, percent }) => ({
        name,
        value,
        percent,
      })),
    })),
    insights: detail.insights.map(({ site, items }) => ({
      site,
      items: items.map((item) => ({
        title: item.title,
        change: item.change,
        numbers: item.numbers,
        labels: item.labels,
        details: item.details,
        ...(item.picture ? { chart: pictureData(item.picture) } : {}),
      })),
    })),
    more: detail.more,
    chart: detail.picture ? pictureData(detail.picture) : null,
  };
}

function contentFor({
  disclosure,
  type,
  severity,
  data,
  locale,
  timeZone,
}: ChannelContentInput): NotificationChannelContent {
  if (disclosure === "alert") {
    const { title, text } = NOTIFICATION_EMAIL_MESSAGES[locale].channelAlert;
    return { title, text };
  }
  if (disclosure === "summary") {
    const insight = type === "insight" ? insightSummary(locale, data) : null;
    if (insight) return { title: insight.title, text: insight.summary };
    // The name of a custom event is not one of the core numbers.
    const { eventName: _, ...core } = data;
    const { title, summary } = buildNotificationContent({
      type,
      severity,
      data: core,
      locale,
    });
    return { title, text: summary };
  }
  const detail = notificationDetail(
    { type, severity, data, title: "", summary: "", bodyText: "" },
    { locale, timeZone },
  );
  return {
    title: detail.content.title,
    text: detail.content.summary,
    details: detailsOf(detail),
  };
}

/** Never fails: what cannot be put into words is only announced. */
export function buildChannelContent(
  input: ChannelContentInput,
): NotificationChannelContent {
  try {
    return contentFor(input);
  } catch {
    return contentFor({ ...input, disclosure: "alert" });
  }
}

/**
 * What a channel may see, as the mail layout takes it. Rule names stay out, as
 * they do for every other channel.
 */
export function buildChannelDetail(
  input: ChannelContentInput,
): NotificationDetail {
  const { disclosure, type, severity, data, locale, timeZone } = input;
  if (disclosure === "full") {
    try {
      const detail = notificationDetail(
        { type, severity, data, title: "", summary: "", bodyText: "" },
        { locale, timeZone },
      );
      return { ...detail, ruleName: null };
    } catch {
      return buildChannelDetail({ ...input, disclosure: "alert" });
    }
  }
  const { title, text } = buildChannelContent(input);
  return {
    content: { subject: title, title, summary: text, bodyText: text },
    lead: text,
    overview: [],
    figures: [],
    note: null,
    picture: null,
    conditions: [],
    rankings: [],
    insights: [],
    more: null,
    ruleName: null,
  };
}

const lines = (...values: (string | null | undefined)[]) =>
  values.filter(Boolean).join("\n");

/** The parts of a message in plain text, the most telling ones first. */
export function channelContentBlocks({
  text,
  details,
}: Pick<NotificationChannelContent, "text" | "details">): string[] {
  if (!details) return [text];
  return [
    text,
    lines(...details.overview),
    lines(
      ...details.figures.map(
        ({ label, value, change }) =>
          `${label}: ${value}${change ? ` (${change.text})` : ""}`,
      ),
      details.note,
    ),
    lines(...details.conditions.map((condition) => `- ${condition.text}`)),
    ...details.rankings
      .filter(({ items }) => items.length > 0)
      .map(({ title, items }) =>
        lines(
          title,
          ...items.map(
            ({ name, value, percent }, index) =>
              `${index + 1}. ${name}: ${value}${percent ? ` (${percent})` : ""}`,
          ),
        ),
      ),
    ...details.insights.flatMap(({ site, items }) =>
      items.map((item) =>
        lines(
          site,
          item.title,
          `${item.numbers} (${item.change})`,
          item.labels.join(", "),
          ...item.details,
        ),
      ),
    ),
    lines(details.more),
  ].filter(Boolean);
}

/** Whole blocks while they fit; an ellipsis stands for those that do not. */
export function fitNotificationText(
  blocks: readonly string[],
  limit: number,
  size: (text: string) => number = (text) => text.length,
): string {
  const ending = "\n\n…";
  let text = "";
  for (const [index, block] of blocks.entries()) {
    const next = text ? `${text}\n\n${block}` : block;
    const isLast = index === blocks.length - 1;
    if (size(next) <= limit - (isLast ? 0 : size(ending))) {
      text = next;
      continue;
    }
    if (text) return `${text}${ending}`;
    // Not even the first one fits; cut between characters, not within.
    let cut = "";
    let used = size("…");
    for (const character of block) {
      used += size(character);
      if (used > limit) break;
      cut += character;
    }
    return `${cut}…`;
  }
  return text;
}
