import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";

import type {
  SupplementalEventReport,
  SupplementalRank,
  SupplementalReportKind,
} from "@/lib/edge/analytics/contract/supplemental-event-report";
import type { AppMessages } from "@/lib/i18n/messages";

export function SupplementalReport({
  kind,
  report,
  labels: t,
  loading,
  locale,
}: {
  kind: SupplementalReportKind;
  report?: SupplementalEventReport;
  labels: AppMessages["events"]["supplementalReports"];
  loading: boolean;
  locale: string;
}) {
  const n = new Intl.NumberFormat(locale);
  const duration = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "second",
    unitDisplay: "short",
    maximumFractionDigits: 3,
  });
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const count = (v: number) => n.format(v);
  const ms = (v: number | null) =>
    v === null ? t.unavailable : duration.format(v / 1000);
  const metric = (name: string, value: string) => (
    <div key={name}>
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
  const rank = (title: string, rows: readonly SupplementalRank[]) => (
    <div key={title} className="space-y-2">
      <h4 className="font-medium">{title}</h4>
      {rows.length ? (
        <ul className="space-y-1">
          {rows.map((row) => (
            <li key={row.value} className="flex justify-between gap-3 text-sm">
              <span className="break-all">{row.value}</span>
              <span className="tabular-nums">{count(row.events)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{t.empty}</p>
      )}
    </div>
  );
  return (
    <Card data-supplemental-report={kind} aria-busy={loading}>
      <CardHeader>
        <CardTitle>{t[kind]}</CardTitle>
        <CardDescription>{t.selectedScope}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!loading && (!report || report.kind !== kind) ? (
          <p role="status">{t.unavailable}</p>
        ) : null}
        {report?.kind === "engagement" && kind === "engagement" ? (
          <>
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
              {metric(t.segments, count(report.segments))}
              {metric(t.validSegments, count(report.validSegments))}
              {metric(t.activeTime, ms(report.activeMs))}
              {metric(t.visibleTime, ms(report.visibleMs))}
              {metric(
                t.activeShare,
                report.activeRatio === null
                  ? t.unavailable
                  : percent.format(report.activeRatio),
              )}
            </dl>
            <p className="text-sm text-muted-foreground">{t.engagementNote}</p>
            {rank(t.endReasons, report.endReasons)}
          </>
        ) : null}
        {report?.kind === "anchorNavigation" && kind === "anchorNavigation" ? (
          <>
            <dl className="text-sm">
              {metric(t.navigations, count(report.navigations))}
            </dl>
            <p className="text-sm text-muted-foreground">{t.anchorNote}</p>
            <div className="grid gap-4 sm:grid-cols-3">
              {rank(t.anchors, report.anchors)}
              {rank(t.methods, report.methods)}
              {rank(t.actions, report.actions)}
            </div>
          </>
        ) : null}
        {report?.kind === "uiInteraction" && kind === "uiInteraction" ? (
          <>
            <dl className="text-sm">
              {metric(t.changes, count(report.changes))}
            </dl>
            <p className="text-sm text-muted-foreground">{t.uiNote}</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {rank(t.components, report.components)}
              {rank(t.types, report.types)}
              {rank(t.actions, report.actions)}
              {rank(t.options, report.options)}
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
