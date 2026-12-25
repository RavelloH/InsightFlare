import { intlLocale, numberFormat } from "@/lib/dashboard/format";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import type { ChartExplainInput } from "./chart-explanation";

/** Fixed sentences filled in from the chart. The demo never calls a model. */
export function demoChartFindings(
  input: ChartExplainInput,
  messages: AppMessages,
): string[] {
  const t = messages.aiCharts.demo;
  const { locale, rows, metrics, trend } = input;
  const findings: string[] = [];
  const metric = metrics[0]?.label ?? "";
  const names = rows.filter((row) => !row.kind);
  (names.length > 0 ? names : rows).slice(0, 2).forEach((row, index) => {
    const cell = row.values[0];
    if (!cell) return;
    findings.push(
      formatI18nTemplate(index === 0 ? t.first : t.second, {
        name: row.label,
        metric,
        value: cell.text ?? numberFormat(locale, cell.value),
      }),
    );
  });
  if (trend) {
    const peak = trend.points.reduce((best, point) =>
      (point.values[0] ?? 0) > (best.values[0] ?? 0) ? point : best,
    );
    const withTime = trend.interval === "hour" || trend.interval === "minute";
    findings.push(
      formatI18nTemplate(t.peak, {
        name: trend.series[0]?.label ?? "",
        time: new Intl.DateTimeFormat(intlLocale(locale), {
          dateStyle: "medium",
          ...(withTime ? { timeStyle: "short" as const } : {}),
          timeZone: input.timeZone,
        }).format(peak.at),
        value: numberFormat(locale, peak.values[0] ?? 0),
      }),
    );
  }
  return findings;
}
