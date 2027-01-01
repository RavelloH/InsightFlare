import { currencyExponent } from "@insightflare/sdk-core/currencies";

import {
  durationFormat,
  intlLocale,
  numberFormat,
  percentFormat,
} from "@/lib/dashboard/format";
import { decodeUrlDisplayValue } from "@/lib/dashboard/url-display";
import { resolveCountryLabel } from "@/lib/i18n/code-labels";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { InsightItem, InsightSettings } from "@/lib/insights/api";
import type { InsightCause, InsightCauseView } from "@/lib/insights/cause";
import {
  type InsightMetric,
  type InsightSignal,
  perDay,
} from "@/lib/insights/detect";
import { isPerfMetric } from "@/lib/insights/performance";
import { isMostlyOrders } from "@/lib/insights/revenue";
import { insightShape, type ShapedInsight } from "@/lib/insights/shape";

const DAY_MS = 86_400_000;

/** The part of the messages that emails carry along in every language. */
export interface InsightTextMessages {
  readonly common: Pick<AppMessages["common"], "unknown">;
  readonly overview: Pick<AppMessages["overview"], "direct">;
  readonly insights: Pick<
    AppMessages["insights"],
    | "deletedGoal"
    | "subjects"
    | "titles"
    | "numbers"
    | "changes"
    | "important"
    | "automated"
    | "cause"
    | "discoveries"
    | "shape"
  > & {
    readonly detail: Pick<AppMessages["insights"]["detail"], "firstSeen">;
  };
}

/** What is needed to turn stored numbers and names into words. */
export interface InsightTextContext<
  Messages extends InsightTextMessages = AppMessages,
> {
  readonly locale: Locale;
  readonly messages: Messages;
  readonly goals: Readonly<Record<string, string>>;
}
type TextContext = InsightTextContext<InsightTextMessages>;
type NamedSignal = Pick<InsightSignal, "metric" | "name">;

/** Days are calendar days already, so no time zone may move them. */
export function insightDayLabel(
  locale: Locale,
  day: number,
  options: Intl.DateTimeFormatOptions = {},
): string {
  return new Intl.DateTimeFormat(intlLocale(locale), {
    month: "short",
    day: "numeric",
    ...options,
    timeZone: "UTC",
  }).format(day * DAY_MS);
}

export function insightDayRange(
  locale: Locale,
  { startDay, lastDay }: Pick<InsightItem, "startDay" | "lastDay">,
): string {
  return new Intl.DateTimeFormat(intlLocale(locale), {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).formatRange(startDay * DAY_MS, lastDay * DAY_MS);
}

export const insightSlotLabel = (slot: number) =>
  `${String(Math.floor(slot / 2)).padStart(2, "0")}:${slot % 2 ? "30" : "00"}`;

export function insightName(
  { metric, name }: NamedSignal,
  { locale, messages, goals }: TextContext,
): string {
  if (metric === "country")
    return resolveCountryLabel(name, locale, messages.common.unknown).label;
  if (metric === "goal") return goals[name] ?? messages.insights.deletedGoal;
  if (metric === "source") return name || messages.overview.direct;
  if (metric === "page") return decodeUrlDisplayValue(name);
  if (isPerfMetric(metric))
    return name
      ? decodeUrlDisplayValue(name)
      : messages.insights.subjects.wholeSite;
  return name;
}

/** What was counted, for example "Visitors from reddit.com". */
export function insightSubject(
  signal: NamedSignal,
  context: TextContext,
): string {
  const { subjects } = context.messages.insights;
  const { metric, name } = signal;
  if (metric === "source" && !name) return subjects.direct;
  // Nothing arrived at all, and what was missed is told in visitors.
  if (metric === "stopped") return subjects.visitors;
  return formatI18nTemplate(subjects[metric], {
    name: insightName(signal, context),
  });
}

export function insightTitle(
  item: Pick<InsightItem, "family"> & {
    readonly signals: readonly InsightSignal[];
  },
  context: TextContext,
): string {
  const { titles } = context.messages.insights;
  const lead = item.signals[0]!;
  if (lead.metric === "stopped")
    return lead.window === "hours" ? titles.silent : titles.stopped;
  // The direction of an insight tells good from bad, not more from less.
  const isMore = lead.value > lead.expected;
  if (item.family === "performance")
    return formatI18nTemplate(titles.slower, {
      subject: insightSubject(lead, context),
    });
  if (item.family === "poorSource")
    return formatI18nTemplate(titles.poorSource, { name: lead.name });
  if (item.family === "referrer")
    return formatI18nTemplate(titles.referrer, {
      subject: insightSubject(lead, context),
    });
  const template =
    item.family === "trend"
      ? isMore
        ? titles.trendUp
        : titles.trendDown
      : lead.window === "hours"
        ? titles.spike
        : isMore
          ? titles.up
          : titles.down;
  return formatI18nTemplate(template, {
    subject: insightSubject(lead, context),
  });
}

export const isInsightShare = (metric: InsightMetric) =>
  metric === "goal" ||
  metric === "bounceRate" ||
  metric === "unknownCountry" ||
  metric === "engagement";

/** Amounts are kept in minor units; `name` is their currency. */
export function insightValue(
  { metric, name }: NamedSignal,
  value: number,
  locale: Locale,
): string {
  if (metric === "revenue")
    return new Intl.NumberFormat(intlLocale(locale), {
      style: "currency",
      currency: name,
    }).format(value / 10 ** (currencyExponent(name) ?? 0));
  if (isInsightShare(metric)) return percentFormat(locale, value / 100);
  if (metric === "duration") return durationFormat(locale, value * 1000);
  if (metric === "cls")
    return new Intl.NumberFormat(intlLocale(locale), {
      maximumFractionDigits: 3,
    }).format(value);
  if (isPerfMetric(metric)) {
    const isLong = value >= 1000;
    return new Intl.NumberFormat(intlLocale(locale), {
      style: "unit",
      unit: isLong ? "second" : "millisecond",
      unitDisplay: "short",
      maximumFractionDigits: isLong ? 1 : 0,
    }).format(isLong ? value / 1000 : value);
  }
  return numberFormat(locale, Math.round(value));
}

/** What was counted, which may only be known to be no more than that. */
export function insightActual(
  signal: InsightSignal,
  { locale, messages }: TextContext,
): string {
  const value = insightValue(signal, signal.value, locale);
  return signal.atMost
    ? formatI18nTemplate(messages.insights.numbers.atMost, { value })
    : value;
}

/** Visitors of several days, who are counted anew on each of them. */
export const isVisitorDays = ({ metric, window }: InsightSignal) =>
  (window === "week" || window === "month") &&
  ["visitors", "source", "page", "country", "campaign", "ai"].includes(metric);

export function insightNumbers(
  signal: InsightSignal,
  context: TextContext,
): string {
  const { locale, messages } = context;
  // Nothing was usual for a source that is new.
  if (signal.metric === "referrer")
    return formatI18nTemplate(messages.insights.discoveries.visitors, {
      value: insightValue(signal, signal.value, locale),
    });
  const { numbers } = messages.insights;
  const template = isPerfMetric(signal.metric)
    ? numbers.p75
    : signal.metric === "engagement"
      ? numbers.others
      : isVisitorDays(signal)
        ? numbers[signal.window === "week" ? "weekVisitors" : "monthVisitors"]
        : numbers[signal.window];
  return formatI18nTemplate(template, {
    hours: signal.hours ?? 1,
    value: insightActual(signal, context),
    expected: insightValue(signal, signal.expected, locale),
  });
}

/** How many visitors the rates of a goal are made of. */
export function insightGoalText(
  { window, goalCounts }: InsightSignal,
  { locale, messages }: TextContext,
): string | undefined {
  if (!goalCounts) return undefined;
  const { numbers } = messages.insights;
  const { baselineVisitors, baselineConverted, baselineDays } = goalCounts;
  const length = window === "week" ? 7 : 1;
  const count = (value: number) =>
    value > 0 && value < 1
      ? `<${numberFormat(locale, 1)}`
      : numberFormat(locale, Math.round(value));
  return formatI18nTemplate(
    window === "week" ? numbers.goalWeek : numbers.goalDay,
    {
      visitors: count(goalCounts.visitors),
      converted: count(goalCounts.converted),
      usualVisitors: count((baselineVisitors * length) / baselineDays),
      usualConverted: count((baselineConverted * length) / baselineDays),
    },
  );
}

/** The time that a signal is about; null for a single day. */
export function insightWindow(
  { window, hours = 1 }: InsightSignal,
  { messages }: InsightTextContext,
): string | null {
  return window === "day"
    ? null
    : formatI18nTemplate(messages.insights.windows[window], { hours });
}

export function insightChange(
  { metric, value, expected }: InsightSignal,
  { locale, messages }: TextContext,
): string {
  // A percentage of next to nothing says nothing.
  const least =
    isInsightShare(metric) || isPerfMetric(metric) ? Number.MIN_VALUE : 0.5;
  if (expected < least) return messages.insights.detail.firstSeen;
  return new Intl.NumberFormat(intlLocale(locale), {
    style: "percent",
    maximumFractionDigits: 0,
    signDisplay: "exceptZero",
  }).format(value / expected - 1);
}

/**
 * The source behind at least half of a change of all visitors. Only for the
 * last hours: days have causes.
 */
export function insightMainSource({
  signals,
}: Pick<InsightItem, "signals">): InsightSignal | undefined {
  const lead = signals[0]!;
  if (lead.metric !== "visitors") return undefined;
  return signals.find(
    (signal) =>
      signal.metric === "source" &&
      signal.value > signal.expected === lead.value > lead.expected &&
      perDay(signal) >= perDay(lead) / 2,
  );
}

export interface InsightCauseText {
  readonly view: InsightCauseView;
  readonly label: string;
  readonly name: string;
  /** The numbers behind it. */
  readonly numbers: string;
}

/** The device or browser that a slowdown is mostly in. */
export function insightSegmentText(
  signals: readonly InsightSignal[],
  { messages }: TextContext,
): { readonly label: string; readonly name: string } | undefined {
  const segment = signals.find((signal) => signal.segment)?.segment;
  if (!segment) return undefined;
  const { mostly, devices } = messages.insights.cause;
  return {
    label: mostly,
    name:
      segment.by === "device" && Object.hasOwn(devices, segment.name)
        ? devices[segment.name as keyof typeof devices]
        : segment.name,
  };
}

/** How the change came and went, if the days around it tell. */
export function insightShapeText(
  insight: ShapedInsight,
  { messages }: TextContext,
): { readonly label: string; readonly name: string } | undefined {
  const shape = insightShape(insight);
  if (!shape) return undefined;
  const { value, expected } = insight.signals[0]!;
  const copy = messages.insights.shape;
  return {
    label: copy.label,
    name: copy[`${shape}${value > expected ? "Up" : "Down"}`],
  };
}

/** Whether a change of revenue is one of the orders or of their value. */
export function insightOrdersText(
  signal: InsightSignal,
  { locale, messages }: TextContext,
): { readonly label: string; readonly name: string } | undefined {
  const { orders, value, expected } = signal;
  // Without a count of the usual orders nothing can be said about them.
  if (orders?.usual === undefined) return undefined;
  const { mainly, orderCount, orderValue } = messages.insights.cause;
  const isCount = isMostlyOrders(signal);
  const text = (amount: number, count: number) =>
    isCount
      ? numberFormat(locale, Math.round(count))
      : insightValue(signal, amount / count, locale);
  return {
    label: mainly,
    name: formatI18nTemplate(isCount ? orderCount : orderValue, {
      value: text(value, orders.value),
      // The usual value of one order is the amount by its equivalent orders.
      expected: isCount
        ? numberFormat(locale, Math.round(orders.usual))
        : insightValue(signal, expected / orders.expected, locale),
    }),
  };
}

/** What a change came from, or where events happened, the clearest first. */
export function insightCauseTexts(
  cause: InsightCause | undefined,
  context: TextContext,
): InsightCauseText[] {
  if (!cause) return [];
  const { locale, messages } = context;
  const copy = messages.insights.cause;
  const count = (value: number) => numberFormat(locale, Math.round(value));
  const items = cause.items.map(({ metric, name, value, expected }) => ({
    view: { metric, name },
    label: copy[metric],
    name: insightName({ metric, name }, context),
    numbers: formatI18nTemplate(copy.visitors, {
      value: count(value),
      expected: count(expected),
    }),
  }));
  const { page } = cause;
  return page
    ? [
        ...items,
        {
          view: { metric: "page" as const, name: page.name },
          label: copy.mostly,
          name: insightName({ metric: "page", name: page.name }, context),
          numbers: formatI18nTemplate(copy.events, {
            value: count(page.value),
            total: count(page.total),
          }),
        },
      ]
    : items;
}

/** Found within a day, and not while the past was looked at. */
export const isNewInsight = (
  item: Pick<InsightItem, "createdAt" | "startDay">,
  settings: Pick<InsightSettings, "lastDay"> | null,
  now: number,
) =>
  now - item.createdAt < DAY_MS &&
  settings?.lastDay != null &&
  item.startDay >= settings.lastDay - 1;
