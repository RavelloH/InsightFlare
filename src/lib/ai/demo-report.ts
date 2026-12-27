import { intlLocale } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { formatNotificationNumber } from "@/lib/notifications/email-format";
import { NOTIFICATION_EMAIL_MESSAGES } from "@/lib/notifications/email-i18n";
import {
  reportChange,
  reportNumbers,
  reportPeriod,
} from "@/lib/notifications/report-content";

/** Fixed sentences filled in from the report. The demo never calls a model. */
export function demoReportOverview(
  locale: Locale,
  data: {
    readonly topReferrers: readonly { referrer: string; visits: number }[];
  } & Record<string, unknown>,
): string[] {
  const { report } = NOTIFICATION_EMAIL_MESSAGES[locale];
  const { metrics, previous } = reportNumbers(data);
  const change = reportChange(locale, metrics.visitors, previous?.visitors);
  const first = data.topReferrers[0];
  return [
    ...(change
      ? [
          formatI18nTemplate(report.demoChange, {
            visitors: formatNotificationNumber(metrics.visitors, locale),
            change,
            period: report.before[reportPeriod(data)],
          }),
        ]
      : []),
    ...(first
      ? [
          formatI18nTemplate(report.demoSource, {
            source: first.referrer,
            visits: formatNotificationNumber(first.visits, locale),
            share: new Intl.NumberFormat(intlLocale(locale), {
              style: "percent",
              maximumFractionDigits: 0,
            }).format(first.visits / metrics.sessions),
          }),
        ]
      : []),
  ];
}
