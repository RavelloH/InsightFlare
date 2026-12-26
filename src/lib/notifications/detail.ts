import { intlLocale } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { type NotificationChart, notificationChartOf } from "./chart";
import type { NotificationTone } from "./chart-image";
import {
  buildNotificationContent,
  type NotificationContent,
  notificationMetricLabel,
  notificationWindowLabel,
  signedChangeLabel,
} from "./content";
import {
  formatNotificationDateTime,
  formatNotificationMetricValue,
  formatNotificationNumber,
  notificationTimeLabel,
} from "./email-format";
import {
  NOTIFICATION_EMAIL_MESSAGES,
  type NotificationEmailMessages,
} from "./email-i18n";
import {
  insightItemsBySite,
  insightItemsOf,
  insightItemText,
  insightMoreText,
  insightPicture,
} from "./insight-message";
import type { NotificationMessage } from "./message";
import {
  notificationReportDate,
  reportChange,
  reportNumbers,
  reportPeriod,
} from "./report-content";
import { sampleTestChart } from "./sample-charts";

export type NotificationDirection = "positive" | "negative" | "neutral";

/** One of the few numbers a message is about. */
export interface NotificationFigure {
  readonly label: string;
  readonly value: string;
  readonly change?: {
    readonly text: string;
    readonly direction: NotificationDirection;
  };
}

/** A chart with the words that the picture itself does not have. */
export interface NotificationPicture {
  readonly chart: NotificationChart;
  readonly tone: NotificationTone;
  readonly label: string;
  readonly caption: string;
  /** What the dashed line stands for, and that in a sentence. */
  readonly dashed?: string;
  readonly legend?: string;
  readonly from: string;
  readonly to: string;
  readonly formatValue: (value: number) => string;
}

export interface NotificationRanking {
  readonly title: string;
  readonly empty: string;
  readonly items: readonly {
    readonly name: string;
    readonly value: string;
    readonly percent: string;
    /** Compared with the first one, between 0 and 1. */
    readonly size: number;
  }[];
}

export interface NotificationInsightDetail {
  readonly key: number;
  readonly title: string;
  readonly change: string;
  readonly direction: NotificationDirection;
  readonly numbers: string;
  readonly labels: readonly string[];
  readonly details: readonly string[];
  readonly picture?: NotificationPicture;
}

/**
 * Everything a message shows, in words. Emails and the notification center
 * only differ in how they lay it out.
 */
export interface NotificationDetail {
  readonly content: NotificationContent;
  /** The sentence below the title, unless the rest already says it. */
  readonly lead: string | null;
  readonly figures: readonly NotificationFigure[];
  readonly note: string | null;
  readonly picture: NotificationPicture | null;
  /** Only when a rule has several of them. */
  readonly conditions: readonly {
    readonly text: string;
    readonly met: boolean;
  }[];
  readonly rankings: readonly NotificationRanking[];
  readonly insights: readonly {
    readonly siteId: string;
    readonly site: string;
    readonly items: readonly NotificationInsightDetail[];
  }[];
  readonly more: string | null;
  readonly ruleName: string | null;
}

interface Reader {
  readonly locale: Locale;
  readonly timeZone?: string | null;
}

type Data = Record<string, unknown>;
type Shown = Partial<
  Pick<
    NotificationDetail,
    | "lead"
    | "figures"
    | "note"
    | "picture"
    | "conditions"
    | "rankings"
    | "insights"
    | "more"
  >
>;

const records = (value: unknown): Data[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is Data =>
          item !== null && typeof item === "object" && !Array.isArray(item),
      )
    : [];

const textOf = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

/** Labels stand on their own here instead of within a sentence. */
const asLabel = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const directionOf = (metric: unknown, change: number): NotificationDirection =>
  change === 0 || Number.isNaN(change)
    ? "neutral"
    : change > 0 === (metric !== "bounceRate")
      ? "positive"
      : "negative";

function pictureOf(
  { locale, timeZone }: Reader,
  chart: NotificationChart | null,
  tone: NotificationTone,
  words: {
    readonly label: string;
    readonly caption: string;
    readonly dashed?: string;
    readonly formatValue?: (value: number) => string;
  },
): NotificationPicture | null {
  if (!chart) return null;
  const zone = chart.timeZone ?? timeZone ?? "UTC";
  const { dashed } = words;
  const at = (time: number) =>
    notificationTimeLabel(time, chart.interval, locale, zone);
  return {
    chart: { ...chart, timeZone: zone },
    tone,
    label: words.label,
    caption: words.caption,
    ...(dashed
      ? {
          dashed,
          legend: formatI18nTemplate(
            NOTIFICATION_EMAIL_MESSAGES[locale].chart.dashed,
            { label: dashed },
          ),
        }
      : {}),
    from: at(chart.times[0]!),
    to: at(chart.times.at(-1)!),
    formatValue:
      words.formatValue ??
      ((value) => formatNotificationMetricValue(chart.metric, value, locale)),
  };
}

const perInterval = (
  messages: NotificationEmailMessages,
  { interval }: Pick<NotificationChart, "interval">,
  metric: string,
) => formatI18nTemplate(messages.chart.per[interval], { metric });

function ranking(
  locale: Locale,
  words: Pick<NotificationRanking, "title" | "empty">,
  rows: readonly { readonly name: string; readonly count: unknown }[],
  total: number,
): NotificationRanking {
  const counts = rows.map(({ count }) => Number(count) || 0);
  const most = Math.max(1, ...counts);
  const percent = new Intl.NumberFormat(intlLocale(locale), {
    style: "percent",
    maximumFractionDigits: 0,
  });
  return {
    ...words,
    items: rows.map(({ name }, index) => {
      const count = counts[index]!;
      return {
        name,
        value: formatNotificationNumber(count, locale),
        percent: total > 0 ? percent.format(Math.min(1, count / total)) : "",
        size: count / most,
      };
    }),
  };
}

function reportDetail(reader: Reader, data: Data): Shown {
  const { locale } = reader;
  const messages = NOTIFICATION_EMAIL_MESSAGES[locale];
  const { common } = messages;
  const { metrics, previous } = reportNumbers(data);
  const before = messages.report.before[reportPeriod(data)];
  const chart = notificationChartOf(data.chart);
  const figures = (["visitors", "views", "sessions"] as const).map((metric) => {
    const change = reportChange(locale, metrics[metric], previous?.[metric]);
    return {
      label: asLabel(common[metric]),
      value: formatNotificationNumber(metrics[metric], locale),
      ...(change
        ? {
            change: {
              text: change,
              direction: directionOf(
                metric,
                metrics[metric] - previous![metric],
              ),
            },
          }
        : {}),
    };
  });
  return {
    lead: notificationReportDate(locale, data) || null,
    figures,
    note: figures.some(({ change }) => change)
      ? formatI18nTemplate(messages.report.compared, { period: before })
      : null,
    picture: pictureOf(reader, chart, "neutral", {
      label: asLabel(common.visitors),
      caption: chart
        ? perInterval(messages, chart, asLabel(common.visitors))
        : "",
      ...(chart?.previous ? { dashed: before } : {}),
    }),
    rankings: [
      ranking(
        locale,
        { title: common.topPages, empty: common.noPageData },
        records(data.topPages).map(({ path, views }) => ({
          name: textOf(path) || "/",
          count: views,
        })),
        metrics.views,
      ),
      ranking(
        locale,
        { title: common.topReferrers, empty: common.noReferrerData },
        records(data.topReferrers).map(({ referrer, visits }) => ({
          // Messages say "Direct" for visits without a source.
          name:
            textOf(referrer) === "Direct"
              ? common.direct
              : textOf(referrer) || common.direct,
          count: visits,
        })),
        metrics.sessions,
      ),
    ],
  };
}

/** Each condition on a line of its own, such as "Visitors · Yesterday: 80 < 100". */
function conditionLines(locale: Locale, data: Data) {
  const conditions = records(data.conditions);
  if (conditions.length < 2) return [];
  return conditions.map((condition) => {
    const { metric, operator, target, triggered, change } = condition;
    const format = (value: unknown) =>
      formatNotificationMetricValue(metric, value, locale);
    const isChange = change !== undefined;
    const limit =
      isChange && condition.mode === "percent"
        ? `${formatNotificationNumber(target, locale)}%`
        : format(target);
    return {
      text: `${asLabel(notificationMetricLabel(locale, metric, condition))} · ${notificationWindowLabel(locale, condition.window)}: ${
        isChange
          ? signedChangeLabel(locale, condition)
          : format(condition.value)
      } ${textOf(operator) || ">="} ${limit}`,
      met: triggered === true,
    };
  });
}

function thresholdDetail(reader: Reader, data: Data): Shown {
  const { locale } = reader;
  const messages = NOTIFICATION_EMAIL_MESSAGES[locale];
  const label = asLabel(notificationMetricLabel(locale, data.metric, data));
  const format = (value: unknown) =>
    formatNotificationMetricValue(data.metric, value, locale);
  const limit = `${textOf(data.operator) || ">="} ${format(data.target)}`;
  return {
    figures: [
      { label, value: format(data.value) },
      { label: messages.common.threshold, value: limit },
    ],
    picture: pictureOf(reader, notificationChartOf(data.chart), "warning", {
      label,
      caption: formatI18nTemplate(messages.chart.perWindow, { metric: label }),
      dashed: `${messages.common.threshold} ${format(data.target)}`,
    }),
    conditions: conditionLines(locale, data),
  };
}

function changeDetail(reader: Reader, data: Data): Shown {
  const { locale } = reader;
  const messages = NOTIFICATION_EMAIL_MESSAGES[locale];
  const label = asLabel(notificationMetricLabel(locale, data.metric, data));
  const format = (value: unknown) =>
    formatNotificationMetricValue(data.metric, value, locale);
  const direction = directionOf(data.metric, Number(data.change));
  const before =
    data.compare === "same_period_last_week"
      ? messages.chart.lastWeek
      : messages.chart.previousPeriod;
  const chart = notificationChartOf(data.chart);
  return {
    figures: [
      {
        label,
        value: format(data.current),
        change: { text: signedChangeLabel(locale, data), direction },
      },
      { label: messages.common.previousValue, value: format(data.previous) },
    ],
    picture: pictureOf(reader, chart, direction, {
      label,
      ...(chart?.previous
        ? { caption: perInterval(messages, chart, label), dashed: before }
        : {
            caption: formatI18nTemplate(messages.chart.perWindow, {
              metric: label,
            }),
          }),
    }),
    conditions: conditionLines(locale, data),
  };
}

function milestoneDetail(reader: Reader, data: Data): Shown {
  const { locale } = reader;
  const { common, chart } = NOTIFICATION_EMAIL_MESSAGES[locale];
  const label = formatI18nTemplate(chart.total, {
    metric: notificationMetricLabel(locale, data.metric),
  });
  const bucket = formatNotificationNumber(data.bucket, locale);
  return {
    figures: [
      { label: common.milestone, value: bucket },
      {
        label: common.currentValue,
        value: formatNotificationNumber(data.value, locale),
      },
    ],
    picture: pictureOf(reader, notificationChartOf(data.chart), "positive", {
      label,
      caption: label,
      dashed: `${common.milestone} ${bucket}`,
    }),
  };
}

function silenceDetail(reader: Reader, data: Data): Shown {
  const { locale, timeZone } = reader;
  const messages = NOTIFICATION_EMAIL_MESSAGES[locale];
  const { common } = messages;
  const chart = notificationChartOf(data.chart);
  const label = asLabel(common.views);
  return {
    figures: [
      {
        label: common.lastSeen,
        value:
          formatNotificationDateTime(data.lastSeenAt, locale, timeZone) ||
          common.never,
      },
    ],
    picture: pictureOf(reader, chart, "negative", {
      label,
      caption: chart ? perInterval(messages, chart, label) : "",
    }),
  };
}

function insightDetail(reader: Reader, data: Data): Shown {
  const { locale } = reader;
  const messages = NOTIFICATION_EMAIL_MESSAGES[locale];
  const items = insightItemsOf(data);
  if (items.length === 0) return {};
  return {
    lead: null,
    insights: insightItemsBySite(items).map((group) => ({
      siteId: group.items[0]!.siteId,
      site: group.site,
      items: group.items.map((item) => {
        const direction = item.direction === "up" ? "positive" : "negative";
        const found = insightPicture(locale, item);
        const picture =
          found &&
          pictureOf(reader, found.chart, direction, {
            label: found.label,
            caption: perInterval(messages, found.chart, found.label),
            dashed: `${messages.chart.usual} ${found.formatValue(found.chart.level)}`,
            formatValue: found.formatValue,
          });
        return {
          key: item.changeId,
          direction,
          ...insightItemText(locale, item),
          ...(picture ? { picture } : {}),
        };
      }),
    })),
    more: insightMoreText(locale, data),
  };
}

/** Tells whether pictures arrive as well. */
function testDetail(reader: Reader, createdAt: number): Shown {
  const { chart, test } = NOTIFICATION_EMAIL_MESSAGES[reader.locale];
  return {
    lead: test.body,
    picture: pictureOf(reader, sampleTestChart(createdAt), "neutral", {
      label: chart.sample,
      caption: chart.sample,
      dashed: chart.previousPeriod,
    }),
  };
}

function shownOf(
  reader: Reader,
  {
    type,
    data,
    createdAt,
  }: Pick<NotificationMessage, "type" | "data" | "createdAt">,
): Shown {
  if (type === "report") return reportDetail(reader, data);
  if (type === "threshold") return thresholdDetail(reader, data);
  if (type === "change") return changeDetail(reader, data);
  if (type === "milestone") return milestoneDetail(reader, data);
  if (type === "health") return silenceDetail(reader, data);
  if (type === "insight") return insightDetail(reader, data);
  if (type === "test") return testDetail(reader, createdAt);
  return {};
}

export function notificationDetail(
  message: Pick<
    NotificationMessage,
    | "type"
    | "severity"
    | "data"
    | "title"
    | "summary"
    | "bodyText"
    | "createdAt"
  >,
  reader: Reader,
): NotificationDetail {
  const content = buildNotificationContent({
    type: message.type,
    severity: message.severity,
    data: message.data,
    fallbackTitle: message.title,
    fallbackSummary: message.summary,
    fallbackBodyText: message.bodyText,
    locale: reader.locale,
  });
  const shown = shownOf(reader, message);
  const isPlain = Object.keys(shown).length === 0;
  return {
    content,
    lead: isPlain ? content.bodyText : content.summary,
    figures: [],
    note: null,
    picture: null,
    conditions: [],
    rankings: [],
    insights: [],
    more: null,
    ...shown,
    ruleName: textOf(message.data.ruleName) || null,
  };
}
