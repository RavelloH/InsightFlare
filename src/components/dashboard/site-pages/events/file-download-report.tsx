import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";

import type { EventTypeDetailData } from "@/lib/dashboard-api/client/edge";
import type { AppMessages } from "@/lib/i18n/messages";

export function FileDownloadReport({
  report,
  labels,
  locale,
  loading,
}: {
  report: EventTypeDetailData["fileDownloadReport"];
  labels: AppMessages["events"]["fileDownloads"];
  locale: string;
  loading: boolean;
}) {
  const format = new Intl.NumberFormat(locale);
  if (!report)
    return (
      <Card aria-busy={loading}>
        <CardContent className="py-4 text-sm text-muted-foreground">
          {!loading && labels.unavailable}
        </CardContent>
      </Card>
    );
  const groups = [
    "fileKeys",
    "extensions",
    "localPaths",
    "externalHosts",
    "referrers",
  ] as const;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <p className="text-sm text-muted-foreground md:col-span-2">
        {labels.rankingsDescription}
      </p>
      {groups.map((group) => (
        <Card key={group}>
          <CardHeader>
            <CardTitle>{labels[group]}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {report[group].length ? (
              <ul className="space-y-2">
                {report[group].map(({ value, intents }) => (
                  <li
                    key={value}
                    className="flex justify-between gap-3 text-sm"
                  >
                    <span className="break-all">{value}</span>
                    <span
                      className="shrink-0 tabular-nums"
                      aria-label={
                        labels.intents + ": " + format.format(intents)
                      }
                    >
                      {format.format(intents)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">{labels.noValues}</p>
            )}
            {group === "referrers" && (
              <p className="text-sm text-muted-foreground">
                {labels.withoutReferrer}:{" "}
                {format.format(report.withoutReferrer)}
              </p>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
