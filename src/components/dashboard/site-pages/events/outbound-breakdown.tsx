import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { useQuery } from "@tanstack/react-query";

import { fetchEventTypeFieldValues } from "@/lib/dashboard/client/data/events";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { OUTBOUND_EVENT_KEY } from "@/lib/edge/analytics/contract/event-identity";
import type { FilterDocument } from "@/lib/filter-contract";

export function OutboundBreakdown({
  siteId,
  filters,
  window,
  path,
  eventKey = OUTBOUND_EVENT_KEY,
  valueLabels,
  title,
  empty,
  error,
  count,
}: {
  siteId: string;
  filters: FilterDocument;
  window: TimeWindow;
  path: "/domain" | "/url" | "/detection";
  eventKey?: string;
  valueLabels?: Readonly<Record<string, string>>;
  title: string;
  empty: string;
  error: string;
  count: string;
}) {
  const query = useQuery({
    enabled: typeof globalThis.window !== "undefined",
    queryKey: [
      "event-field-breakdown",
      eventKey,
      siteId,
      window,
      filterQueryKey(filters),
      path,
    ],
    queryFn: ({ signal }) =>
      fetchEventTypeFieldValues(
        siteId,
        window,
        eventKey,
        path,
        "string",
        filters,
        { signal, limit: 10, preserveErrors: true },
      ),
  });
  const rows = query.data?.data.items ?? [];
  return (
    <Card aria-busy={query.isPending}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        {query.isError ? (
          <p role="alert" className="text-sm text-muted-foreground">
            {error}
          </p>
        ) : rows.length ? (
          <ul className="space-y-2">
            {rows.map(({ value, events }) => (
              <li
                key={String(value)}
                className="flex justify-between gap-3 text-sm"
              >
                <span className="break-all">
                  {valueLabels?.[String(value)] ?? String(value)}
                </span>
                <span
                  className="shrink-0 tabular-nums"
                  aria-label={`${count}: ${events}`}
                >
                  {events}
                </span>
              </li>
            ))}
          </ul>
        ) : query.isPending ? null : (
          <p className="text-sm text-muted-foreground">{empty}</p>
        )}
      </CardContent>
    </Card>
  );
}
