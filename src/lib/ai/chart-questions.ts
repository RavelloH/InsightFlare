import { intlLocale } from "@/lib/dashboard/format";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import type { ChartExplainInput } from "./chart-explanation";
import type { PlaceChart } from "./conversations";

/** What a conversation has to know of a chart. It reads the numbers itself. */
export function chartOf(
  { title, dimension, metrics, comparison, trend }: ChartExplainInput,
  detailed: boolean,
  findings: readonly string[] | undefined,
): PlaceChart {
  // The series are values where the chart has no rows of its own.
  const values = metrics.length > 0 ? metrics : (trend?.series ?? []);
  return {
    title,
    ...(dimension && { dimension }),
    metrics: values.map(({ label }) => label),
    ...(comparison && comparison.from < comparison.to && { comparison }),
    ...(findings?.length && {
      findings: findings.slice(0, 6).map((text) => text.slice(0, 600)),
    }),
    detailed,
  };
}

/** Questions about what stands out: the largest change, or the highest point. */
export function chartQuestions(
  input: ChartExplainInput,
  messages: AppMessages,
  detailed: boolean,
): string[] {
  const { rows, metrics, trend, locale, timeZone } = input;
  const t = messages.aiCharts.questions;
  if (!detailed) {
    const changes = rows.flatMap(({ label, kind, values }) =>
      kind
        ? []
        : values.flatMap(({ value, previous }, index) =>
            previous === undefined || previous === value
              ? []
              : [{ label, index, by: Math.abs(value - previous) }],
          ),
    );
    const first = changes[0]?.index;
    const [largest] = changes
      .filter(({ index }) => index === first)
      .sort((a, b) => b.by - a.by);
    if (largest)
      return [
        formatI18nTemplate(t.change, {
          name: largest.label,
          metric: metrics[largest.index]!.label,
        }),
      ];
  }
  const compare = messages.conversations.examples.compare;
  if (rows.length > 0 || !trend || trend.points.length < 3) return [compare];
  const peak = trend.points.reduce((best, point) =>
    point.values[0]! > best.values[0]! ? point : best,
  );
  const withTime = trend.interval === "hour" || trend.interval === "minute";
  return [
    formatI18nTemplate(t.peak, {
      time: new Intl.DateTimeFormat(intlLocale(locale), {
        dateStyle: "medium",
        ...(withTime && { timeStyle: "short" }),
        timeZone,
      }).format(peak.at),
      metric: trend.series[0]!.label,
    }),
    compare,
  ];
}
