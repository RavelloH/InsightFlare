import { useState } from "react";
import { Button } from "@insightflare/ui/button";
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
import {
  LINK_REPORT_KEYS,
  linkDestinationFilter,
  type LinkReportKind,
} from "@/lib/dashboard/link-report";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { EventFieldValueStat } from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract";
import type { AppMessages } from "@/lib/i18n/messages";

type Copy = AppMessages["events"]["linkActivity"];
type Input = { siteId: string; window: TimeWindow; filters: FilterDocument };
type Rank = EventFieldValueStat[];
const kinds = ["internal", "contact", "share"] as const;
async function values(
  { siteId, window, filters }: Input,
  kind: LinkReportKind,
  path: string,
  signal?: AbortSignal,
) {
  const r = await fetchEventTypeFieldValues(
    siteId,
    window,
    LINK_REPORT_KEYS[kind],
    path,
    "string",
    filters,
    { limit: 16, preserveErrors: true, typedEventSelector: true, signal },
  );
  if (!r.ok) throw Error("link_field_values_unavailable");
  return r.data.items;
}
export async function readLinkActivity(
  input: Input,
  kind: LinkReportKind,
  signal?: AbortSignal,
) {
  const summary = fetchEventTypeDetail(
    input.siteId,
    input.window,
    LINK_REPORT_KEYS[kind],
    input.filters,
    { preserveErrors: true, typedEventSelector: true, signal },
  );
  const paths =
    kind === "internal"
      ? ["/host", "/target"]
      : kind === "contact"
        ? ["/channel", "/elementKey"]
        : ["/channel", "/contentKey", "/action"];
  const [result, rows] = await Promise.all([
    summary,
    Promise.all(paths.map((p) => values(input, kind, p, signal))),
  ]);
  if (!result.ok) throw Error("link_summary_unavailable");
  return { total: result.summary.events, rows };
}

export function LinkActivityReport({
  initialKind,
  labels: t,
  locale,
  ...input
}: Input & { initialKind: LinkReportKind; labels: Copy; locale: string }) {
  const [kind, setKind] = useState(initialKind),
    [host, setHost] = useState("");
  const allowed = !input.siteId.startsWith("public:");
  const ready = allowed && typeof globalThis.window !== "undefined";
  const key = [
    "link-activity",
    kind,
    input.siteId,
    input.window,
    filterQueryKey(input.filters),
  ];
  const query = useQuery({
    enabled: ready,
    queryKey: key,
    queryFn: ({ signal }) => readLinkActivity(input, kind, signal),
  });
  const selectedHost = query.data?.rows[0].some((row) => row.value === host)
    ? host
    : "";
  const targets = useQuery({
    enabled: ready && kind === "internal" && Boolean(query.data?.total),
    queryKey: [...key, "target-paths", selectedHost],
    queryFn: ({ signal }) =>
      values(
        {
          ...input,
          filters: linkDestinationFilter(input.filters, selectedHost),
        },
        "internal",
        "/path",
        signal,
      ),
  });
  if (!allowed) return null;
  const number = new Intl.NumberFormat(locale);
  const data = query.data;
  const label = (value: EventFieldValueStat["value"]) =>
    Object.prototype.hasOwnProperty.call(t.values, value as PropertyKey)
      ? t.values[value as keyof Copy["values"]]
      : String(value);
  const rank = (
    title: string,
    rows: Rank,
    format: (value: EventFieldValueStat["value"]) => string = String,
  ) => (
    <section>
      <h4 className="font-medium text-sm mb-2">{title}</h4>
      {rows.length ? (
        <ul className="space-y-1">
          {rows.map((row) => (
            <li
              key={String(row.value)}
              className="flex justify-between gap-3 text-sm"
            >
              <span className="break-all">{format(row.value)}</span>
              <span className="tabular-nums">{number.format(row.events)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{t.empty}</p>
      )}
    </section>
  );
  return (
    <Card aria-busy={query.isPending}>
      <CardHeader>
        <CardTitle>{t.title}</CardTitle>
        <CardDescription>{t.notes[kind]}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex flex-wrap gap-2" role="group" aria-label={t.title}>
          {kinds.map((k) => (
            <Button
              key={k}
              variant={kind === k ? "secondary" : "outline"}
              size="sm"
              aria-pressed={kind === k}
              onClick={() => {
                setHost("");
                setKind(k);
              }}
            >
              {t.tabs[k]}
            </Button>
          ))}
        </div>
        {query.isError ? (
          <p role="alert">{t.unavailable}</p>
        ) : query.isPending ? (
          <p>{t.loading}</p>
        ) : !data?.total ? (
          <p>{t.empty}</p>
        ) : (
          <>
            <dl>
              <dt className="text-muted-foreground">{t.total}</dt>
              <dd className="tabular-nums">{number.format(data.total)}</dd>
            </dl>
            {kind === "internal" ? (
              <div className="grid gap-5 md:grid-cols-2">
                <div className="space-y-3">
                  <label className="text-sm font-medium">
                    {t.destinationScope}
                    <select
                      className="ml-2 border bg-background px-2 py-1"
                      value={selectedHost}
                      onChange={(e) => setHost(e.currentTarget.value)}
                    >
                      <option value="">{t.sameOrigin}</option>
                      {data.rows[0].map((row) => (
                        <option
                          key={String(row.value)}
                          value={String(row.value)}
                        >
                          {String(row.value)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {targets.isError ? (
                    <p role="alert">{t.unavailable}</p>
                  ) : targets.isPending ? (
                    <p>{t.loading}</p>
                  ) : (
                    rank(t.paths, targets.data ?? [])
                  )}
                </div>
                {rank(t.tabTargets, data.rows[1], label)}
              </div>
            ) : (
              <div className="grid gap-5 md:grid-cols-2">
                {rank(t.channels, data.rows[0], label)}
                {rank(
                  kind === "share" ? t.contentKeys : t.elementKeys,
                  data.rows[1],
                )}
                {kind === "share"
                  ? rank(t.outcomes, data.rows[2], label)
                  : null}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
