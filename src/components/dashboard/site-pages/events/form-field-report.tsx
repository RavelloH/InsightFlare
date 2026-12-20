import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";

import type { FormFieldReport } from "@/lib/edge/analytics/contract/operation-results";
import type { AppMessages } from "@/lib/i18n/messages";
export function FormFieldReportCard({
  labels,
  report,
  loading,
  locale,
}: {
  labels: AppMessages["events"]["formFieldReport"];
  report?: FormFieldReport;
  loading: boolean;
  locale: string;
}) {
  const n = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const declared = (report?.passed ?? 0) + (report?.failed ?? 0);
  const metric = (label: string, value: number | null, rate = false) => (
    <div key={label}>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="tabular-nums">
        {value === null
          ? labels.unavailable
          : (rate ? percent : n).format(value)}
      </dd>
    </div>
  );
  return (
    <Card aria-busy={loading} data-observation-report="form-field">
      <CardHeader>
        <CardTitle>{labels.title}</CardTitle>
        <CardDescription>{labels.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!report ? (
          <p className="text-sm text-muted-foreground">
            {loading ? labels.loading : labels.unavailable}
          </p>
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
              {metric(labels.observed, report.observed)}
              {metric(labels.average, report.interacted)}
              {metric(labels.changed, report.changed)}
              {metric(labels.unchanged, report.unchanged)}
              {metric(labels.unknownChanged, report.unknownChanged)}
              {metric(labels.passed, report.passed)}
              {metric(labels.failed, report.failed)}
              {metric(labels.unknownValidity, report.unknownValidity)}
              {metric(
                labels.failedRate,
                declared ? report.failed / declared : null,
                true,
              )}
            </dl>
            <p className="text-sm text-muted-foreground">
              {labels.coverageNote}
            </p>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <h4 className="text-sm font-medium">{labels.focus}</h4>
                <dl className="grid grid-cols-2 gap-2 text-sm">
                  {[
                    labels.focusUnderOne,
                    labels.focusOneToFive,
                    labels.focusFiveToThirty,
                    labels.focusThirtyPlus,
                    labels.focusUnknown,
                  ].map((label, i) => metric(label, report.focusBuckets[i]))}
                </dl>
              </div>
              <div className="space-y-2">
                <h4 className="text-sm font-medium">{labels.fields}</h4>
                <ul className="space-y-1 text-sm">
                  {report.fields.map((r) => (
                    <li
                      className="flex justify-between gap-3"
                      key={r.formKey + ":" + r.fieldKey}
                    >
                      <span className="break-all">
                        {r.formKey} / {r.fieldKey}
                      </span>
                      <span className="text-end tabular-nums">
                        <span className="block" title={labels.observed}>
                          {n.format(r.observed)}
                        </span>
                        <span
                          className="block text-muted-foreground"
                          title={labels.average}
                        >
                          {r.avgInteractions === null
                            ? labels.unavailable
                            : n.format(r.avgInteractions)}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
