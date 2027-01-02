import type { Locale } from "@/lib/i18n/config";
import { insightText } from "@/lib/i18n/generated/notification-email";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { InsightItem } from "@/lib/insights/api";
import { insightBars, insightHourBars } from "@/lib/insights/bars";
import type { InsightCause } from "@/lib/insights/cause";
import type { InsightSignal } from "@/lib/insights/detect";
import type {
  InsightChangeKind,
  InsightHours,
  InsightSeries,
} from "@/lib/insights/lifecycle";
import {
  insightCauseTexts,
  insightChange,
  insightDayRange,
  insightGoalText,
  insightName,
  insightNumbers,
  insightOrdersText,
  insightSegmentText,
  insightShapeText,
  insightSubject,
  type InsightTextContext,
  type InsightTextMessages,
  insightTitle,
  insightValue,
} from "@/lib/insights/text";

import type { NotificationChart } from "./chart";
import { NOTIFICATION_EMAIL_MESSAGES } from "./email-i18n";
import type { NotificationMessageDraft } from "./message";
import type { NotificationSeverity } from "./message-types";

/** One insight as a message tells about it; it does not change afterwards. */
export interface InsightNotificationItem extends Pick<
  InsightItem,
  "family" | "direction" | "important" | "automated" | "startDay" | "lastDay"
> {
  /** The latest of the changes that are told about. */
  readonly changeId: number;
  /** Messages from before this was known do not have it. */
  readonly insightId?: string;
  readonly siteId: string;
  readonly site: string;
  readonly kind: InsightChangeKind;
  readonly signal: InsightSignal;
  /**
   * The source of the last hours, or of messages from before there were causes;
   * empty for visitors without a referrer.
   */
  readonly source?: string;
  readonly cause?: InsightCause;
  /** Goals are stored by ID, and may be gone when the message is read. */
  readonly goal?: string;
  /** The days around the change. */
  readonly series?: InsightSeries;
  /** The hours before it was seen, for what was told at once. */
  readonly hourly?: InsightHours & { readonly timeZone: string };
}

/** The change is over, so its direction no longer tells good from bad. */
const isOver = (kind: InsightChangeKind) =>
  kind === "recovered" || kind === "ended";

/** More are only counted, and are on the insights page. */
export const MAX_INSIGHTS_IN_MESSAGE = 20;
const TITLES_IN_SUMMARY = 3;

const contextOf = (
  locale: Locale,
  { signal, goal }: InsightNotificationItem,
): InsightTextContext<InsightTextMessages> => ({
  locale,
  messages: insightText[locale],
  goals: goal === undefined ? {} : { [signal.name]: goal },
});

const itemTitle = (locale: Locale, item: InsightNotificationItem): string =>
  insightTitle(
    { family: item.family, signals: [item.signal] },
    contextOf(locale, item),
  );

export interface InsightItemText {
  readonly title: string;
  readonly labels: readonly string[];
  readonly numbers: string;
  readonly change: string;
  readonly details: readonly string[];
}

export function insightItemText(
  locale: Locale,
  item: InsightNotificationItem,
): InsightItemText {
  const context = contextOf(locale, item);
  const { insights } = context.messages;
  const colon = locale === "en" ? ": " : "：";
  const [cause] = insightCauseTexts(item.cause, context);
  const segment =
    insightSegmentText([item.signal], context) ??
    insightOrdersText(item.signal, context);
  const goalText = insightGoalText(item.signal, context);
  const shape = insightShapeText({ ...item, signals: [item.signal] }, context);
  return {
    title: itemTitle(locale, item),
    labels: [
      insights.changes[item.kind],
      ...(item.important && item.kind !== "important"
        ? [insights.important]
        : []),
      ...(item.automated ? [insights.automated] : []),
    ],
    // These changes come without numbers of their own.
    numbers:
      item.kind === "recovered" || item.kind === "level"
        ? formatI18nTemplate(insights.numbers.whenFound, {
            numbers: insightNumbers(item.signal, context),
          })
        : insightNumbers(item.signal, context),
    change: insightChange(item.signal, context),
    details: [
      insightDayRange(locale, item),
      ...(goalText ? [goalText] : []),
      ...(item.source === undefined
        ? []
        : [
            `${insights.cause.source}${colon}${insightName(
              { metric: "source", name: item.source },
              context,
            )}`,
          ]),
      ...(shape ? [`${shape.label}${colon}${shape.name}`] : []),
      ...(cause ? [`${cause.label}${colon}${cause.name}`] : []),
      ...(segment ? [`${segment.label}${colon}${segment.name}`] : []),
    ],
  };
}

const DAY = 86_400;

/** The course of an insight, unless it was sent without one. */
export function insightPicture(
  locale: Locale,
  item: InsightNotificationItem,
): {
  readonly chart: NotificationChart & { readonly level: number };
  readonly label: string;
  readonly formatValue: (value: number) => string;
} | null {
  const { signal, series, hourly } = item;
  const text = {
    label: insightSubject(signal, contextOf(locale, item)),
    formatValue: (value: number) => insightValue(signal, value, locale),
  };
  if (hourly && signal.window === "hours") {
    const { expected, bars, range } = insightHourBars(signal, hourly);
    return {
      chart: {
        kind: "bars",
        metric: signal.metric,
        interval: "hour",
        timeZone: hourly.timeZone,
        times: bars.map(({ at }) => at / 1000),
        values: bars.map(({ value }) => value),
        level: expected,
        marks: bars.flatMap(({ changed }, index) => (changed ? [index] : [])),
        range: [...range],
      },
      ...text,
    };
  }
  if (!series || series.values.length < 2) return null;
  const { expected, firstDay, bars } = insightBars(signal, series, item);
  const last = bars.length - 1;
  const place = (day: number) =>
    Math.min(last, Math.max(0, day - series.first));
  return {
    chart: {
      kind: "bars",
      metric: signal.metric,
      interval: "day",
      // Days of the site already, whoever looks at them.
      timeZone: "UTC",
      times: bars.map(({ day }) => day * DAY),
      values: bars.map(({ value }) => value),
      level: expected,
      marks: bars.flatMap(({ changed }, index) => (changed ? [index] : [])),
      range: [place(firstDay), place(item.lastDay)],
    },
    ...text,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function insightItemsOf(
  data: Record<string, unknown>,
): InsightNotificationItem[] {
  return Array.isArray(data.insights)
    ? data.insights.filter(
        (item): item is InsightNotificationItem =>
          isRecord(item) && isRecord(item.signal),
      )
    : [];
}

export function insightItemsBySite(
  items: readonly InsightNotificationItem[],
): { readonly site: string; readonly items: InsightNotificationItem[] }[] {
  const sites = new Map<string, InsightNotificationItem[]>();
  for (const item of items)
    sites.set(item.siteId, [...(sites.get(item.siteId) ?? []), item]);
  return [...sites.values()].map((group) => ({
    site: group[0]!.site,
    items: group,
  }));
}

/** That there are more than the message lists, or null. */
export function insightMoreText(
  locale: Locale,
  data: Record<string, unknown>,
): string | null {
  const more = Number(data.more);
  return more > 0
    ? formatI18nTemplate(NOTIFICATION_EMAIL_MESSAGES[locale].insight.more, {
        count: String(more),
      })
    : null;
}

export function insightContent(
  locale: Locale,
  data: Record<string, unknown>,
): { readonly title: string; readonly summary: string } | null {
  const copy = NOTIFICATION_EMAIL_MESSAGES[locale].insight;
  const items = insightItemsOf(data);
  const [first] = items;
  if (!first) return null;
  const titleWithSite = (item: InsightNotificationItem) =>
    formatI18nTemplate(copy.titleOne, {
      site: item.site,
      title: itemTitle(locale, item),
    });
  if (items.length === 1) {
    const { labels, numbers, change } = insightItemText(locale, first);
    return {
      title: titleWithSite(first),
      summary: `${labels[0]} · ${numbers} (${change})`,
    };
  }
  const siteCount = Number(data.siteCount) || 1;
  return {
    title: formatI18nTemplate(
      siteCount > 1 ? copy.titleSites : copy.titleSite,
      {
        count: String(items.length + (Number(data.more) || 0)),
        sites: String(siteCount),
        site: first.site,
      },
    ),
    summary: items
      .slice(0, TITLES_IN_SUMMARY)
      .map((item) =>
        siteCount > 1 ? titleWithSite(item) : itemTitle(locale, item),
      )
      .join(locale === "en" ? "; " : locale === "ja" ? "、" : "；"),
  };
}

export function severityOf(
  items: readonly InsightNotificationItem[],
): NotificationSeverity {
  if (
    items.some(
      ({ important, kind, direction }) =>
        important && !isOver(kind) && direction === "down",
    )
  )
    return "warning";
  // The end of a change for the worse is good news as well.
  return items.every(
    ({ kind, direction }) => isOver(kind) === (direction === "down"),
  )
    ? "success"
    : "info";
}

/**
 * The message about some insights, important ones first; null without any.
 * `heard` is the last change that whoever gets it has heard about, of those that
 * are sent at once or of all others.
 */
export function insightMessageDraft(
  rule: { readonly id: string; readonly name: string },
  items: readonly InsightNotificationItem[],
  heard: { readonly upTo: number } | { readonly liveUpTo: number },
): NotificationMessageDraft | null {
  const sorted = [...items].sort(
    (left, right) =>
      Number(right.important) - Number(left.important) ||
      right.changeId - left.changeId,
  );
  const data = {
    ruleId: rule.id,
    ruleName: rule.name,
    check: "insight",
    insights: sorted.slice(0, MAX_INSIGHTS_IN_MESSAGE),
    more: Math.max(0, sorted.length - MAX_INSIGHTS_IN_MESSAGE),
    siteCount: new Set(sorted.map(({ siteId }) => siteId)).size,
    ...heard,
  };
  const content = insightContent("en", data);
  return content
    ? {
        type: "insight",
        severity: severityOf(sorted),
        requiresAttention: true,
        title: content.title,
        summary: content.summary,
        bodyText: content.summary,
        data,
      }
    : null;
}
