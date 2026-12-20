import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";

import type { EventTypeDetailData } from "@/lib/dashboard-api/client/edge";
import type { AppMessages } from "@/lib/i18n/messages";

export function NotFoundReport({
  report,
  labels,
  locale,
  loading,
}: {
  report: EventTypeDetailData["notFoundReport"];
  labels: AppMessages["events"]["notFound"];
  locale: string;
  loading: boolean;
}) {
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  return (
    <Card aria-busy={loading}>
      <CardHeader>
        <CardTitle>{labels.byPage}</CardTitle>
        <p className="text-sm text-muted-foreground">{labels.method}</p>
      </CardHeader>
      <CardContent className="space-y-5">
        {report ? (
          <>
            {report.pages.length ? (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr>
                      {[
                        labels.page,
                        labels.observations,
                        labels.affectedVisits,
                        labels.visitCount,
                        labels.rate,
                      ].map((text) => (
                        <th
                          scope="col"
                          key={text}
                          className="px-2 py-1 text-start"
                        >
                          {text}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {report.pages.map((row) => (
                      <tr
                        key={JSON.stringify([row.hostname, row.pathname])}
                        className="border-t"
                      >
                        <td className="break-all px-2 py-1">
                          {row.hostname}
                          {row.pathname}
                        </td>
                        <td className="px-2 tabular-nums">{row.events}</td>
                        <td className="px-2 tabular-nums">
                          {row.affectedVisits}
                        </td>
                        <td className="px-2 tabular-nums">{row.visits}</td>
                        <td className="px-2 tabular-nums">
                          {row.visits > 0
                            ? percent.format(row.affectedVisits / row.visits)
                            : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {labels.noAttribution}
              </p>
            )}
            <p className="text-sm">
              {labels.unattributed}:{" "}
              <span className="tabular-nums">{report.unattributedEvents}</span>
            </p>
            <div className="grid gap-4 md:grid-cols-2">
              {(
                [
                  [
                    labels.entries,
                    report.entries.map(
                      (r) => [r.hostname + r.pathname, r.events] as const,
                    ),
                  ],
                  [
                    labels.referrers,
                    report.referrers.map((r) => [r.domain, r.events] as const),
                  ],
                ] as const
              ).map(([heading, rows]) => {
                return (
                  <div key={heading}>
                    <h3 className="mb-2 text-sm font-medium">{heading}</h3>
                    {rows.length ? (
                      <ul className="space-y-1">
                        {rows.map(([name, count]) => (
                          <li
                            key={name}
                            className="flex justify-between gap-2 text-sm"
                          >
                            <span className="break-all">{name}</span>
                            <span className="tabular-nums">{count}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        {labels.noAttribution}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        ) : !loading ? (
          <p className="text-sm text-muted-foreground">{labels.unavailable}</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
