import {
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DetailDrawer } from "@insightflare/product-ui/detail-drawer";
import {
  type AnalyticsTableColumnDefinition,
  AnalyticsTableColumnSettings,
  useAnalyticsTableColumns,
} from "@insightflare/product-ui/tables";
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
import { RiFileList3Line, RiSearchLine } from "@remixicon/react";
import { useInfiniteQuery } from "@tanstack/react-query";

import {
  AnalyticsDetailsTooltipTarget,
  AnalyticsTimeTooltipTarget,
} from "@/components/dashboard/analytics-time-tooltip";
import { AnalyticsDataTable } from "@/components/dashboard/common/analytics-data-table";
import {
  CategoryLabel,
  useCategoryPresentation,
} from "@/components/dashboard/custom-dashboards/category-labels";
import {
  CountryRegionMeta,
  RelativeTimeValue,
} from "@/components/dashboard/journeys/journey-display";
import { DETAIL_QUERY_PARAM } from "@/components/dashboard/site-pages/common/detail-query-param";
import { SessionDetailClientPage } from "@/components/dashboard/site-pages/sessions/session-detail-client-page";
import { fetchRevenueOrders } from "@/lib/dashboard/client/data/revenue";
import {
  pushUrlWithoutNavigation,
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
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
import { cn } from "@/lib/utils";

import { revenueKindLabel } from "./revenue-kinds";

const SEARCH_DELAY_MS = 300;
const SKELETON_ROWS = 8;

type OrderColumnId =
  | "orderId"
  | "occurredAt"
  | "amount"
  | "refund"
  | "kind"
  | "channel"
  | "location";

const SKELETON_WIDTHS: Readonly<Record<OrderColumnId, string>> = {
  orderId: "w-40",
  occurredAt: "mx-auto w-28",
  amount: "ml-auto w-20",
  refund: "w-24",
  kind: "w-20",
  channel: "w-28",
  location: "w-28",
};

function refundState(order: RevenueOrder): RevenueRefundState {
  const refunded = BigInt(order.refundedMinor);
  if (refunded === 0n) return "none";
  return refunded < BigInt(order.amountMinor) ? "partial" : "full";
}

function detailHref(
  pathname: string,
  search: URLSearchParams,
  sessionId: string | null,
): string {
  const params = new URLSearchParams(search.toString());
  if (sessionId) params.set(DETAIL_QUERY_PARAM, sessionId);
  else params.delete(DETAIL_QUERY_PARAM);
  const query = serializeDashboardSearchParams(params);
  return query ? `${pathname}?${query}` : pathname;
}

export const RevenueOrdersSection = memo(function RevenueOrdersSection({
  locale,
  messages,
  siteId,
  pathname,
  window: timeWindow,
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
  const refundLabels = useMemo<Record<RevenueRefundState, string>>(
    () => ({
      none: labels.refundNone,
      partial: labels.refundPartial,
      full: labels.refundFull,
    }),
    [labels],
  );
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [refund, setRefund] = useState<RevenueRefundState | "all">("all");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [query]);
  const channel = useCategoryPresentation("source.channel", locale, messages);

  const columnDefinitions = useMemo<
    readonly AnalyticsTableColumnDefinition<OrderColumnId>[]
  >(
    () => [
      { id: "orderId", label: labels.orderId, required: true },
      { id: "occurredAt", label: labels.time },
      { id: "amount", label: labels.amount, required: true },
      { id: "refund", label: labels.refundStatus },
      { id: "kind", label: labels.kind },
      { id: "channel", label: messages.overview.channelTab },
      { id: "location", label: messages.common.location },
    ],
    [labels, messages],
  );
  const columns = useAnalyticsTableColumns({
    storageKey: "insightflare:analytics-table-columns:revenue-orders",
    columns: columnDefinitions,
  });

  const searchParams = useLiveSearchParams();
  const sessionId = searchParams.get(DETAIL_QUERY_PARAM)?.trim() ?? "";
  const openedFromListRef = useRef(false);
  useEffect(() => {
    if (!sessionId) openedFromListRef.current = false;
  }, [sessionId]);
  const openSession = useCallback(
    (id: string) => {
      openedFromListRef.current = true;
      pushUrlWithoutNavigation(detailHref(pathname, searchParams, id));
    },
    [pathname, searchParams],
  );
  const closeSession = useCallback(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.has(DETAIL_QUERY_PARAM)) return;
    if (openedFromListRef.current) {
      openedFromListRef.current = false;
      window.history.back();
      return;
    }
    replaceUrlWithoutNavigation(detailHref(pathname, params, null));
  }, [pathname]);

  const orders = useInfiniteQuery({
    queryKey: [
      "dashboard",
      "revenue-orders",
      siteId,
      timeWindow.from,
      timeWindow.to,
      filterQueryKey(filters),
      currency,
      search,
      refund,
    ],
    queryFn: ({ pageParam, signal }) =>
      fetchRevenueOrders(siteId, timeWindow, filters, {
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
  const rows = useMemo(
    () => orders.data?.pages.flatMap((page) => page.items) ?? [],
    [orders.data?.pages],
  );
  const { fetchNextPage, hasNextPage, isFetching, isFetchNextPageError } =
    orders;
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetching && !isFetchNextPageError)
      void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetching, isFetchNextPageError]);

  const headers: Record<OrderColumnId, ReactNode> = {
    orderId: <TableHead className="pl-4">{labels.orderId}</TableHead>,
    occurredAt: <TableHead className="text-center">{labels.time}</TableHead>,
    amount: (
      <TableHead className="text-right">
        {labels.amount} ({currency})
      </TableHead>
    ),
    refund: <TableHead>{labels.refundStatus}</TableHead>,
    kind: <TableHead>{labels.kind}</TableHead>,
    channel: <TableHead>{messages.overview.channelTab}</TableHead>,
    location: <TableHead>{messages.common.location}</TableHead>,
  };
  const renderCell = (order: RevenueOrder, column: OrderColumnId) => {
    switch (column) {
      case "orderId":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-64 pl-4">
            <AnalyticsDetailsTooltipTarget
              className="block truncate"
              locale={locale}
              request={{
                key: `order-id:${order.eventId}`,
                items: [
                  {
                    label: labels.orderId,
                    value: order.orderId,
                    copyValue: order.orderId,
                  },
                ],
              }}
            >
              <span className="block truncate font-mono">{order.orderId}</span>
            </AnalyticsDetailsTooltipTarget>
          </TableCell>
        );
      case "occurredAt":
        return (
          <TableCell
            adjustCheckboxPadding={false}
            className="max-w-36 text-center font-mono text-muted-foreground"
          >
            <AnalyticsTimeTooltipTarget
              className="block truncate"
              locale={locale}
              timestamp={order.occurredAt}
            >
              <RelativeTimeValue locale={locale} timestamp={order.occurredAt} />
            </AnalyticsTimeTooltipTarget>
          </TableCell>
        );
      case "amount":
        return (
          <TableCell
            adjustCheckboxPadding={false}
            className="text-right font-mono tabular-nums"
          >
            {formatMinorAmount(order.amountMinor, order.exponent, locale)}
          </TableCell>
        );
      case "refund": {
        const state = refundState(order);
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-52">
            <span className={cn(state === "none" && "text-muted-foreground")}>
              {refundLabels[state]}
            </span>
            {state === "partial" ? (
              <span className="ml-2 font-mono text-muted-foreground tabular-nums">
                {formatMinorAmount(order.refundedMinor, order.exponent, locale)}
              </span>
            ) : null}
          </TableCell>
        );
      }
      case "kind":
        return (
          <TableCell
            adjustCheckboxPadding={false}
            className={cn("max-w-44", !order.kind && "text-muted-foreground")}
          >
            {revenueKindLabel(labels, order.kind ?? "")}
          </TableCell>
        );
      case "channel":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-44">
            {order.channel === null ? (
              <span className="block truncate text-muted-foreground">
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
        );
      case "location":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-52">
            {order.country === null ? (
              <span className="text-muted-foreground">
                {messages.common.noData}
              </span>
            ) : (
              <CountryRegionMeta
                locale={locale}
                messages={messages}
                country={order.country}
                className="w-full"
              />
            )}
          </TableCell>
        );
    }
  };

  return (
    <section className="space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="inline-flex items-center gap-2 text-sm font-medium">
            <RiFileList3Line className="size-4 shrink-0" />
            {labels.ordersTitle}
          </h2>
        </div>
        <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
          <div className="relative min-w-0 flex-1 sm:w-80 sm:flex-none">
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
          <AnalyticsTableColumnSettings
            columns={columnDefinitions}
            orderedIds={columns.orderedIds}
            visibleIds={columns.visibleIds}
            onOrderChange={columns.setOrder}
            onVisibilityChange={columns.setVisible}
            onReset={columns.reset}
            labels={messages.common.tableColumns}
          />
        </div>
      </div>

      <AnalyticsDataTable<RevenueOrder>
        minTableWidth="64rem"
        tableClassName="min-w-[64rem]"
        header={
          <TableRow>
            {columns.visibleIds.map((column) => (
              <Fragment key={column}>{headers[column]}</Fragment>
            ))}
          </TableRow>
        }
        rows={rows}
        getRowKey={(order) => order.eventId}
        renderRow={(order) => {
          const id = order.sessionId;
          return {
            children: columns.visibleIds.map((column) => (
              <Fragment key={column}>{renderCell(order, column)}</Fragment>
            )),
            // An order without a session has nothing to open.
            props: id
              ? {
                  role: "button",
                  tabIndex: 0,
                  className:
                    "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
                  onClick: () => openSession(id),
                  onKeyDown: (event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    openSession(id);
                  },
                }
              : undefined,
          };
        }}
        renderSkeletonRow={(index) =>
          columns.visibleIds.map((column) => (
            <TableCell
              adjustCheckboxPadding={false}
              key={`${index}-${column}`}
              className={column === "orderId" ? "pl-4" : undefined}
            >
              <Skeleton className={cn("h-4", SKELETON_WIDTHS[column])} />
            </TableCell>
          ))
        }
        skeletonRows={SKELETON_ROWS}
        columnCount={columns.visibleIds.length}
        loading={
          !enabled ||
          orders.isPending ||
          (isFetching && !orders.isFetchingNextPage)
        }
        loadingMore={orders.isFetchingNextPage}
        error={orders.isError && rows.length === 0}
        errorContent={labels.loadFailed}
        emptyContent={labels.ordersEmpty}
        appendError={isFetchNextPageError}
        appendErrorContent={labels.loadFailed}
        hasMore={hasNextPage}
        onLoadMore={loadMore}
        enableTimeTooltips
        messages={messages}
      />

      {sessionId ? (
        <DetailDrawer
          ariaLabel={messages.sessionDetail.visitDetailsTitle}
          drawerKey={`session:${sessionId}`}
          open
          onOpenChange={(open) => {
            if (!open) closeSession();
          }}
        >
          <SessionDetailClientPage
            locale={locale}
            messages={messages}
            siteId={siteId}
            pathname={pathname.replace(/\/revenue$/, "/sessions")}
            sessionId={sessionId}
          />
        </DetailDrawer>
      ) : null}
    </section>
  );
});
