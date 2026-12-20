import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";

import type { SiteSearchReport as Report } from "@/lib/edge/analytics/contract/operation-results";
import type { AppMessages } from "@/lib/i18n/messages";

export function SiteSearchReport({
  report,
  labels,
  locale,
  loading,
}: {
  report: Report | undefined;
  labels: AppMessages["events"]["siteSearchReport"];
  locale: string;
  loading: boolean;
}) {
  const count = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  return (
    <Card aria-busy={loading}>
      <CardHeader>
        <CardTitle>{labels.title}</CardTitle>
        <p className="text-sm text-muted-foreground">{labels.method}</p>
      </CardHeader>
      <CardContent className="space-y-4">
        {report ? (
          <>
            <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {(
                [
                  [labels.searches, count.format(report.searches)],
                  [labels.results, count.format(report.results)],
                  [labels.noResults, count.format(report.noResults)],
                  [labels.unknown, count.format(report.unknown)],
                  [
                    labels.noResultRate,
                    report.noResultRate === null
                      ? labels.rateUnavailable
                      : percent.format(report.noResultRate),
                  ],
                ] as const
              ).map(([label, value]) => (
                <div key={label}>
                  <dt className="text-sm text-muted-foreground">{label}</dt>
                  <dd className="text-sm font-medium tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            <div>
              <h3 className="font-medium text-sm">{labels.aliases}</h3>
              {report.aliases.length ? (
                <ul className="space-y-1">
                  {report.aliases.map((row) => (
                    <li
                      className="flex justify-between gap-2 text-sm"
                      key={row.key}
                    >
                      <span className="break-all">{row.key}</span>
                      <span className="tabular-nums">
                        {count.format(row.searches)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {labels.noAliases}
                </p>
              )}
              <p className="mt-2 text-sm text-muted-foreground">
                {labels.conversion}
              </p>
            </div>
          </>
        ) : !loading ? (
          <p className="text-sm text-muted-foreground">{labels.unavailable}</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
