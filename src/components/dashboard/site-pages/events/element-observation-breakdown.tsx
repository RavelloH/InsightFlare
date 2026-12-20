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
import { ELEMENT_PAIRED_VIEW_CTR } from "@/lib/edge/analytics/contract/element-observation-report";
import type { FilterDocument } from "@/lib/filter-contract";
import type { AppMessages } from "@/lib/i18n/messages";

type Props = {
  siteId: string;
  filters: FilterDocument;
  window: TimeWindow;
  eventKey: string;
  labels: AppMessages["events"];
  comparison?: { filters: FilterDocument; window: TimeWindow } | null;
  comparisonLabel: string;
  currentLabel: string;
};

function Ranking({
  siteId,
  filters,
  window,
  eventKey,
  labels,
  path,
  periodLabel,
}: Omit<Props, "comparison" | "comparisonLabel" | "currentLabel"> & {
  path: "/elementKey" | "/group";
  periodLabel?: string;
}) {
  const t = labels.elementObservations;
  const query = useQuery({
    enabled: typeof globalThis.window !== "undefined",
    queryKey: [
      "element-observation-ranking",
      siteId,
      eventKey,
      path,
      window,
      filterQueryKey(filters),
    ],
    queryFn: ({ signal }) =>
      fetchEventTypeFieldValues(
        siteId,
        window,
        eventKey,
        path,
        "string",
        filters,
        { limit: 10, signal, preserveErrors: true },
      ),
  });
  const data = query.data?.data;
  const title = path === "/elementKey" ? t.keys : t.groups;
  return (
    <Card aria-busy={query.isPending}>
      <CardHeader>
        <CardTitle>
          {periodLabel ? periodLabel + " · " + title : title}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {query.isError || query.data?.ok === false ? (
          <p role="alert">{labels.loadError}</p>
        ) : data?.items.length ? (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm tabular-nums">
                <thead>
                  <tr className="border-b">
                    <th scope="col" className="p-2 text-left">
                      {path === "/elementKey" ? t.elementKey : t.group}
                    </th>
                    <th scope="col" className="p-2 text-right">
                      {labels.triggerCount}
                    </th>
                    <th scope="col" className="p-2 text-right">
                      {t.knownVisitors}
                    </th>
                    <th scope="col" className="p-2 text-right">
                      {t.unlinkedEvents}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((row) => (
                    <tr key={String(row.value)} className="border-b">
                      <th
                        scope="row"
                        className="break-all p-2 text-left font-medium"
                      >
                        {String(row.value)}
                      </th>
                      <td className="p-2 text-right">
                        {row.events.toLocaleString()}
                      </td>
                      <td className="p-2 text-right">
                        {row.identifiableVisitors?.toLocaleString() ?? "—"}
                      </td>
                      <td className="p-2 text-right">
                        {row.eventsWithoutVisitor?.toLocaleString() ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.pagination.hasMore && (
              <p className="mt-2 text-xs text-muted-foreground">{t.topTen}</p>
            )}
          </>
        ) : !query.isPending ? (
          <p className="text-sm text-muted-foreground">
            {path === "/group" ? t.noGroups : t.empty}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function ElementObservationBreakdowns({
  comparison,
  comparisonLabel,
  currentLabel,
  ...props
}: Props) {
  const t = props.labels.elementObservations;
  const periods = comparison
    ? [
        {
          window: props.window,
          filters: props.filters,
          periodLabel: currentLabel,
        },
        {
          window: comparison.window,
          filters: comparison.filters,
          periodLabel: comparisonLabel,
        },
      ]
    : [{ window: props.window, filters: props.filters }];
  return (
    <section className="space-y-3" aria-label={t.report}>
      <div className="grid gap-4 md:grid-cols-2">
        {periods.flatMap((period, index) =>
          (["/elementKey", "/group"] as const).map((path) => (
            <Ranking key={index + path} {...props} {...period} path={path} />
          )),
        )}
      </div>
      <p className="text-sm text-muted-foreground">{t.coverage}</p>
      <p
        data-ctr-status={ELEMENT_PAIRED_VIEW_CTR.status}
        className="text-sm text-muted-foreground"
      >
        {t.ctrUnavailable}
      </p>
    </section>
  );
}
