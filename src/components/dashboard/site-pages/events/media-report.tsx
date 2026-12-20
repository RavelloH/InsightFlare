import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { useQuery } from "@tanstack/react-query";

import {
  fetchEventTypeDetail,
  fetchEventTypeFieldValues,
} from "@/lib/dashboard/client/data/events";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { MEDIA_REPORT_KEYS as K } from "@/lib/dashboard/media-report-keys";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { EventFieldValueStat } from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract";
import type { AppMessages } from "@/lib/i18n/messages";
type Input = { siteId: string; window: TimeWindow; filters: FilterDocument };
type Labels = AppMessages["events"]["mediaReport"];
export async function readMediaReport(
  { siteId, window, filters }: Input,
  signal?: AbortSignal,
) {
  const opts = { signal, preserveErrors: true };
  async function count(key: string) {
    const r = await fetchEventTypeDetail(siteId, window, key, filters, opts);
    if (!r.ok) throw Error("media_counts_unavailable");
    return r.summary.events;
  }
  async function rank(
    key: string,
    path: string,
    valueType: "string" | "number",
    limit: number,
  ) {
    const r = await fetchEventTypeFieldValues(
      siteId,
      window,
      key,
      path,
      valueType,
      filters,
      { ...opts, limit },
    );
    if (!r.ok) throw Error("media_breakdown_unavailable");
    return r.data.items;
  }
  const [
    start,
    pause,
    progress,
    end,
    error,
    providers,
    keys,
    milestones,
    errors,
    played,
  ] = await Promise.all([
    count(K.start),
    count(K.pause),
    count(K.progress),
    count(K.end),
    count(K.error),
    rank(K.start, "/provider", "string", 3),
    rank(K.start, "/mediaKey", "string", 10),
    rank(K.progress, "/milestone", "number", 4),
    rank(K.error, "/errorCode", "string", 6),
    rank(K.end, "/playedMs", "number", 10),
  ]);
  return {
    counts: { start, pause, progress, end, error },
    providers,
    keys,
    milestones,
    errors,
    played,
  };
}
export function MediaReport({
  labels,
  locale,
  ...input
}: Input & { labels: Labels; locale: string }) {
  const query = useQuery({
    queryKey: [
      "media-observations",
      input.siteId,
      input.window,
      filterQueryKey(input.filters),
    ],
    queryFn: ({ signal }) => readMediaReport(input, signal),
    enabled: typeof globalThis.window !== "undefined",
  });
  const n = new Intl.NumberFormat(locale),
    time = new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "millisecond",
      unitDisplay: "short",
    });
  const rank = (
    heading: string,
    rows: EventFieldValueStat[],
    format: (value: EventFieldValueStat["value"]) => string = String,
  ) => (
    <section className="space-y-2">
      <h4 className="text-sm font-medium">{heading}</h4>
      {rows.length ? (
        <ul className="space-y-1">
          {rows.map((row) => (
            <li
              className="flex justify-between gap-3 text-sm"
              key={String(row.value)}
            >
              <span className="break-all">{format(row.value)}</span>
              <span className="tabular-nums">{n.format(row.events)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          {labels.noCapturedValues}
        </p>
      )}
    </section>
  );
  const d = query.isError ? undefined : query.data;
  return (
    <Card aria-busy={query.isPending} data-observation-report="media">
      <CardHeader>
        <CardTitle>{labels.title}</CardTitle>
        <CardDescription>{labels.note}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {query.isError ? (
          <p className="text-sm text-muted-foreground">{labels.unavailable}</p>
        ) : d ? (
          Object.values(d.counts).some(Boolean) ? (
            <>
              <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                {Object.entries(d.counts).map(([key, value]) => (
                  <div key={key}>
                    <dt className="text-sm text-muted-foreground">
                      {labels[key as keyof typeof d.counts]}
                    </dt>
                    <dd className="tabular-nums">{n.format(value)}</dd>
                  </div>
                ))}
              </dl>
              <div className="grid gap-4 sm:grid-cols-2">
                {rank(labels.providers, d.providers, (v) =>
                  v === "html5"
                    ? "HTML5"
                    : v === "youtube"
                      ? "YouTube"
                      : v === "vimeo"
                        ? "Vimeo"
                        : String(v),
                )}
                {rank(labels.keys, d.keys)}
                {rank(
                  labels.milestones,
                  [...d.milestones].sort(
                    (a, b) => Number(a.value) - Number(b.value),
                  ),
                  (v) => n.format(Number(v)) + "%",
                )}
                {rank(labels.errors, d.errors)}
                {rank(labels.played, d.played, (v) => time.format(Number(v)))}
              </div>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{labels.empty}</p>
          )
        ) : null}
      </CardContent>
    </Card>
  );
}
