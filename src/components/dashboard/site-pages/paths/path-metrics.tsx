import type { MetricSummaryItem } from "@insightflare/ui/metric-summary-grid";
import {
  RiFootprintLine,
  RiPercentLine,
  RiPulseLine,
  RiStopCircleLine,
} from "@remixicon/react";

import { metricChange } from "@/components/dashboard/site-pages/revenue/revenue-metrics";
import { intlLocale, numberFormat } from "@/lib/dashboard/format";
import { formatRatio } from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { SessionPathReport } from "@/lib/session-paths/report";

export function createPathMetricItems({
  locale,
  messages,
  start,
  end,
  missed = false,
  through = false,
  report,
  previous,
  comparisonLabel,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** Whether they are chosen. */
  readonly start: boolean;
  readonly end: boolean;
  /** Whether the report is about the sessions that miss the end. */
  readonly missed?: boolean;
  /** Whether only sessions with certain steps count. */
  readonly through?: boolean;
  readonly report: SessionPathReport | undefined;
  /** Null without a comparison. */
  readonly previous: SessionPathReport | null | undefined;
  readonly comparisonLabel: string;
}): MetricSummaryItem[] {
  const labels = messages.sessionPaths;
  const count = (value: number | null) => numberFormat(locale, value ?? 0);
  const ratio = (value: number | null) => formatRatio(value, locale);
  const metric = (
    id: string,
    label: string,
    icon: MetricSummaryItem["icon"],
    read: (from: SessionPathReport) => number | null,
    show: (value: number | null) => string,
    detail: string,
  ): MetricSummaryItem => {
    const now = report ? read(report) : null;
    const item = { id, label, icon, value: show(now) };
    if (previous === null) return { ...item, detail };
    const before = previous ? read(previous) : null;
    const change =
      now === null || before === null ? undefined : metricChange(now, before);
    return {
      ...item,
      detail: `${comparisonLabel}: ${show(before)}`,
      // Whether longer paths are better depends on the site.
      change:
        change && (missed || (id !== "sessions" && id !== "reached"))
          ? { ...change, tone: "neutral" }
          : change,
    };
  };
  return [
    metric(
      "sessions",
      messages.common.sessions,
      <RiPulseLine />,
      (from) => from.sessions,
      count,
      through
        ? labels.sessionsThrough
        : missed
          ? start
            ? labels.sessionsStartMissed
            : labels.missedEnd
          : start && end
            ? labels.sessionsBoth
            : start
              ? labels.sessionsStart
              : end
                ? labels.sessionsEnd
                : labels.sessionsAll,
    ),
    // The sessions that take other steps may reach the end as well.
    start && end && !through
      ? metric(
          "reached",
          missed ? labels.missedRate : labels.reached,
          <RiPercentLine />,
          (from) => (from.started ? from.sessions / from.started : null),
          ratio,
          formatI18nTemplate(labels.reachedDetail, {
            total: count(report?.started ?? 0),
          }),
        )
      : metric(
          "share",
          labels.sessionShare,
          <RiPercentLine />,
          (from) => (from.total ? from.sessions / from.total : null),
          ratio,
          formatI18nTemplate(labels.sessionShareDetail, {
            total: count(report?.total ?? 0),
          }),
        ),
    metric(
      "averageSteps",
      labels.averageSteps,
      <RiFootprintLine />,
      (from) => from.averageSteps,
      (value) =>
        value === null
          ? "—"
          : new Intl.NumberFormat(intlLocale(locale), {
              maximumFractionDigits: 2,
            }).format(value),
      labels.averageStepsDetail,
    ),
    // A path from a start to an end always has two steps.
    start && end && !missed
      ? metric(
          "direct",
          labels.direct,
          <RiStopCircleLine />,
          (from) => (from.sessions ? from.direct / from.sessions : null),
          ratio,
          formatI18nTemplate(labels.directDetail, {
            count: count(report?.direct ?? 0),
          }),
        )
      : metric(
          "single",
          labels.single,
          <RiStopCircleLine />,
          (from) => (from.sessions ? from.single / from.sessions : null),
          ratio,
          formatI18nTemplate(labels.singleDetail, {
            count: count(report?.single ?? 0),
          }),
        ),
  ];
}
