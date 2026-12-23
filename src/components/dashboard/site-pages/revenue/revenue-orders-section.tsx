import { memo, useCallback, useEffect, useState } from "react";
import { DetailDrawer } from "@insightflare/product-ui/detail-drawer";
import { Input } from "@insightflare/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Skeleton } from "@insightflare/ui/skeleton";
import { TableCell, TableHead, TableRow } from "@insightflare/ui/table";
import { RiSearchLine } from "@remixicon/react";
import { useInfiniteQuery } from "@tanstack/react-query";

import { AnalyticsDataTable } from "@/components/dashboard/common/analytics-data-table";
import {
  CategoryLabel,
  useCategoryPresentation,
} from "@/components/dashboard/custom-dashboards/category-labels";
import { SessionDetailClientPage } from "@/components/dashboard/site-pages/sessions/session-detail-client-page";
import { fetchRevenueOrders } from "@/lib/dashboard/client/data/revenue";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { shortDateTime } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { formatMinorAmount } from "@/lib/dashboard-api/client/revenue-format";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import {
  REVENUE_REFUND_STATES,
  type RevenueOrder,
  type RevenueRefundState,
} from "@/lib/revenue/report";

import { revenueKindLabel } from "./revenue-kinds";

const SEARCH_DELAY_MS = 300;
const COLUMN_COUNT = 7;

function refundState(order: RevenueOrder): RevenueRefundState {
  const refunded = BigInt(order.refundedMinor);
  if (refunded === 0n) return "none";
  return refunded < BigInt(order.amountMinor) ? "partial" : "full";
}

export const RevenueOrdersSection = memo(function RevenueOrdersSection({
  locale,
  messages,
  siteId,
  pathname,
  window,
  filters,
  currency,
  enabled,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly pathname: string;
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
  readonly currency: string;
  readonly enabled: boolean;
}) {
  const labels = messages.revenue;
  const refundLabels: Record<RevenueRefundState, string> = {
    none: labels.refundNone,
    partial: labels.refundPartial,
    full: labels.refundFull,
  };
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [refund, setRefund] = useState<RevenueRefundState | "all">("all");
  const [sessionId, setSessionId] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [query]);
  const channel = useCategoryPresentation("source.channel", locale, messages);
  const country = useCategoryPresentation("geo.country", locale, messages);

  const orders = useInfiniteQuery({
    queryKey: [
      "dashboard",
      "revenue-orders",
      siteId,
      window.from,
      window.to,
      filterQueryKey(filters),
      currency,
      search,
      refund,
    ],
    queryFn: ({ pageParam, signal }) =>
      fetchRevenueOrders(siteId, window, filters, {
        currency,
        search,
        refund: refund === "all" ? undefined : refund,
        cursor: pageParam,
        signal,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: ({ pagination }) =>
      pagination.hasMore ? (pagination.nextCursor ?? undefined) : undefined,
    enabled,
  });
  const rows = orders.data?.pages.flatMap((page) => page.items) ?? [];
  const { fetchNextPage, hasNextPage, isFetching, isFetchNextPageError } =
    orders;
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetching && !isFetchNextPageError)
      void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetching, isFetchNextPageError]);

  return (
    <section className="space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h2 className="text-sm font-medium">{labels.ordersTitle}</h2>
        <div className="flex min-w-0 items-center gap-2">
          <div className="relative min-w-0 flex-1 sm:w-64 sm:flex-none">
            <RiSearchLine className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={labels.searchOrders}
              aria-label={labels.searchOrders}
              className="pl-8"
            />
          </div>
          <Select
            value={refund}
            onValueChange={(value) =>
              setRefund(value as RevenueRefundState | "all")
            }
          >
            <SelectTrigger aria-label={labels.refundStatus}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{labels.allRefundStates}</SelectItem>
              {REVENUE_REFUND_STATES.map((state) => (
                <SelectItem key={state} value={state}>
                  {refundLabels[state]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <AnalyticsDataTable<RevenueOrder>
        header={
          <TableRow>
            <TableHead className="pl-4">{labels.time}</TableHead>
            <TableHead>{labels.orderId}</TableHead>
            <TableHead className="text-right">
              {labels.amount} ({currency})
            </TableHead>
            <TableHead>{labels.kind}</TableHead>
            <TableHead>{messages.overview.channelTab}</TableHead>
            <TableHead>{labels.country}</TableHead>
            <TableHead className="pr-4">{labels.refundStatus}</TableHead>
          </TableRow>
        }
        rows={rows}
        getRowKey={(order) => order.eventId}
        renderRow={(order) => {
          const open = order.sessionId
            ? () => setSessionId(order.sessionId)
            : undefined;
          const state = refundState(order);
          return {
            props: open && {
              className: "cursor-pointer",
              role: "button",
              tabIndex: 0,
              "aria-label": `${messages.sessionDetail.visitDetailsTitle}: ${order.orderId}`,
              onClick: open,
              onKeyDown: (event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                open();
              },
            },
            children: (
              <>
                <TableCell className="pl-4 font-mono tabular-nums">
                  {shortDateTime(locale, order.occurredAt, window.timeZone)}
                </TableCell>
                <TableCell className="max-w-64 truncate font-mono">
                  {order.orderId}
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {formatMinorAmount(order.amountMinor, order.exponent, locale)}
                </TableCell>
                <TableCell>
                  {revenueKindLabel(labels, order.kind ?? "")}
                </TableCell>
                <TableCell>
                  {order.channel === null ? (
                    <span className="text-muted-foreground">
                      {order.identity === "missing"
                        ? labels.visitNotFound
                        : order.identity === "none"
                          ? labels.noIdentity
                          : labels.unattributed}
                    </span>
                  ) : (
                    <CategoryLabel presentation={channel(order.channel)} />
                  )}
                </TableCell>
                <TableCell>
                  {order.country === null ? (
                    <span className="text-muted-foreground">—</span>
                  ) : (
                    <CategoryLabel presentation={country(order.country)} />
                  )}
                </TableCell>
                <TableCell className="pr-4">
                  <span
                    className={
                      state === "none" ? "text-muted-foreground" : undefined
                    }
                  >
                    {refundLabels[state]}
                  </span>
                  {state === "partial" ? (
                    <span className="ml-2 font-mono text-muted-foreground tabular-nums">
                      {formatMinorAmount(
                        order.refundedMinor,
                        order.exponent,
                        locale,
                      )}
                    </span>
                  ) : null}
                </TableCell>
              </>
            ),
          };
        }}
        renderSkeletonRow={(index) =>
          Array.from({ length: COLUMN_COUNT }, (_, column) => (
            <TableCell
              key={`${index}-${column}`}
              className={column === 0 ? "pl-4" : undefined}
            >
              <Skeleton className="h-4 w-20" />
            </TableCell>
          ))
        }
        skeletonRows={8}
        columnCount={COLUMN_COUNT}
        minTableWidth="56rem"
        loading={!enabled || orders.isPending}
        loadingMore={orders.isFetchingNextPage}
        error={orders.isError && rows.length === 0}
        errorContent={labels.loadFailed}
        emptyContent={labels.ordersEmpty}
        appendError={isFetchNextPageError}
        appendErrorContent={labels.loadFailed}
        hasMore={hasNextPage}
        onLoadMore={loadMore}
      />

      <DetailDrawer
        ariaLabel={messages.sessionDetail.visitDetailsTitle}
        drawerKey={sessionId ?? "closed"}
        open={sessionId !== null}
        onOpenChange={(open) => {
          if (!open) setSessionId(null);
        }}
      >
        {sessionId ? (
          <SessionDetailClientPage
            locale={locale}
            messages={messages}
            siteId={siteId}
            pathname={pathname.replace(/\/revenue$/, "/sessions")}
            sessionId={sessionId}
          />
        ) : null}
      </DetailDrawer>
    </section>
  );
});
