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
import type {
  SessionPathDirection,
  SessionPathReport,
} from "@/lib/session-paths/report";

export function createPathMetricItems({
  locale,
  messages,
  direction,
  report,
  previous,
  comparisonLabel,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly direction: SessionPathDirection;
  readonly report: SessionPathReport | undefined;
  /** Null without a comparison. */
  readonly previous: SessionPathReport | null | undefined;
  readonly comparisonLabel: string;
}): MetricSummaryItem[] {
  const labels = messages.sessionPaths;
  const side = direction === "forward" ? labels.forward : labels.backward;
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
        change && id !== "sessions" ? { ...change, tone: "neutral" } : change,
    };
  };
  return [
    metric(
      "sessions",
      messages.common.sessions,
      <RiPulseLine />,
      (from) => from.sessions,
      count,
      side.sessionsDetail,
    ),
    metric(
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
    metric(
      "single",
      labels.single,
      <RiStopCircleLine />,
      (from) => (from.sessions ? from.single / from.sessions : null),
      ratio,
      formatI18nTemplate(side.singleDetail, {
        count: count(report?.single ?? 0),
      }),
    ),
  ];
}
