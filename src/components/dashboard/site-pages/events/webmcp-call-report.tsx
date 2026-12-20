import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";

import type { WebMcpCallReport } from "@/lib/edge/analytics/contract/operation-results";
import type { AppMessages } from "@/lib/i18n/messages";

export function WebMcpReport({
  report,
  labels: t,
  locale,
  loading,
}: {
  report?: WebMcpCallReport;
  labels: AppMessages["events"]["webMcpReport"];
  locale: string;
  loading: boolean;
}) {
  const number = new Intl.NumberFormat(locale);
  const latency = (n: number | null) =>
    n === null ? t.unavailable : number.format(n) + " ms";
  return (
    <Card aria-busy={loading}>
      <CardHeader>
        <CardTitle>{t.title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p>{t.subtitle}</p>
        {!report ? (
          !loading && t.unavailable
        ) : !report.calls ? (
          t.empty
        ) : (
          <>
            <dl className="grid gap-3 sm:grid-cols-2">
              {[
                [t.calls, number.format(report.calls)],
                ...(
                  ["success", "failure", "cancelled", "unknown"] as const
                ).map((k) => [t[k], number.format(report.outcomes[k])]),
                [
                  t.failureRate,
                  report.failureRate === null
                    ? t.unavailable
                    : new Intl.NumberFormat(locale, {
                        style: "percent",
                        maximumFractionDigits: 2,
                      }).format(report.failureRate),
                ],
                [t.p50Ms, latency(report.p50Ms)],
                [t.p95Ms, latency(report.p95Ms)],
                [t.durationSamples, number.format(report.durationSamples)],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt className="text-sm text-muted-foreground">{label}</dt>
                  <dd className="tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            <h3>{t.tools}</h3>
            <ol>
              {report.tools.map((tool) => (
                <li key={tool.key} className="flex justify-between gap-3">
                  <span>{tool.key}</span>
                  <span>{number.format(tool.calls)}</span>
                </li>
              ))}
            </ol>
          </>
        )}
      </CardContent>
    </Card>
  );
}
