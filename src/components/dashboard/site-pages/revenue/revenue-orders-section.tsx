import {
  Fragment,
  memo,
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
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import {
  AnalyticsDetailsTooltipTarget,
  AnalyticsTimeTooltipTarget,
} from "@/components/dashboard/analytics-time-tooltip";
import { AnalyticsDataTable } from "@/components/dashboard/common/analytics-data-table";
import {
  CategoryLabel,
  presentCategory,
} from "@/components/dashboard/custom-dashboards/category-labels";
import {
  BrowserMeta,
  CountryRegionMeta,
  DeviceMeta,
  OsMeta,
  ReferrerMeta,
  RelativeTimeValue,
  resolveVisitorAvatarSeed,
  VisitorAvatar,
} from "@/components/dashboard/journeys/journey-display";
import { DETAIL_QUERY_PARAM } from "@/components/dashboard/site-pages/common/detail-query-param";
import { EventDetailDrawer } from "@/components/dashboard/site-pages/events/event-detail-drawer";
import { SessionDetailClientPage } from "@/components/dashboard/site-pages/sessions/session-detail-client-page";
import { VisitorDetailClientPage } from "@/components/dashboard/site-pages/visitors/visitor-detail-client-page";
import { fetchEventRecordDetail } from "@/lib/dashboard/client/data/index";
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
  REVENUE_IDENTITIES,
  REVENUE_REFUND_STATES,
  type RevenueDiagnosticCounts,
  type RevenueIdentity,
  type RevenueOrder,
  type RevenueRefundState,
} from "@/lib/revenue/report";
import { cn } from "@/lib/utils";

import { RevenueIssues } from "./revenue-issues";
import { revenueKindLabel } from "./revenue-kinds";

const SEARCH_DELAY_MS = 300;
const SKELETON_ROWS = 8;

type OrderColumnId =
  | "orderId"
  | "visitor"
  | "occurredAt"
  | "amount"
  | "refund"
  | "net"
  | "kind"
  | "channel"
  | "referrer"
  | "campaign"
  | "page"
  | "location"
  | "device"
  | "browser"
  | "os"
  | "eventId";

/** As high as an avatar, so that all rows have the same height. */
const ROW_CONTENT = "flex h-6 items-center";

const SKELETON_WIDTHS: Readonly<Record<OrderColumnId, string>> = {
  orderId: "w-40",
  visitor: "w-20",
  occurredAt: "mx-auto w-28",
  amount: "ml-auto w-20",
  refund: "w-24",
  net: "ml-auto w-20",
  kind: "w-20",
  channel: "w-28",
  referrer: "w-28",
  campaign: "w-24",
  page: "w-32",
  location: "w-28",
  device: "w-20",
  browser: "w-24",
  os: "w-24",
  eventId: "w-28",
};

function refundState(order: RevenueOrder): RevenueRefundState {
  const refunded = BigInt(order.refundedMinor);
  if (refunded === 0n) return "none";
  return refunded < BigInt(order.amountMinor) ? "partial" : "full";
}

interface OrderDetail {
  readonly kind: "event" | "visitor";
  readonly id: string;
}
interface NestedDetail {
  readonly kind: "session" | "visitor";
  readonly id: string;
}

/** In the address, an event is its ID alone, as on the events page. */
const VISITOR_PREFIX = "visitor:";
const detailParam = ({ kind, id }: OrderDetail) =>
  kind === "visitor" ? VISITOR_PREFIX + id : id;
function parseDetail(value: string): OrderDetail | null {
  if (!value.startsWith(VISITOR_PREFIX))
    return value ? { kind: "event", id: value } : null;
  const id = value.slice(VISITOR_PREFIX.length);
  return id ? { kind: "visitor", id } : null;
}

function detailHref(
  pathname: string,
  search: URLSearchParams,
  detail: OrderDetail | null,
): string {
  const params = new URLSearchParams(search.toString());
  if (detail) params.set(DETAIL_QUERY_PARAM, detailParam(detail));
  else params.delete(DETAIL_QUERY_PARAM);
  const query = serializeDashboardSearchParams(params);
  return query ? `${pathname}?${query}` : pathname;
}

export const RevenueOrdersSection = memo(function RevenueOrdersSection({
  locale,
  messages,
  siteId,
  canManage,
  pathname,
  window: timeWindow,
  filters,
  currency,
  converted,
  exponent,
  enabled,
  diagnostics,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly canManage: boolean;
  readonly pathname: string;
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
  readonly currency: string;
  /** List all orders, with their amounts converted to `currency`. */
  readonly converted: boolean;
  readonly exponent: number;
  readonly enabled: boolean;
  /** Absent under a filter, which cannot select refunds without an order. */
  readonly diagnostics?: RevenueDiagnosticCounts | null;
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
  const [link, setLink] = useState<RevenueIdentity | "all">("all");
  const linkLabels: Readonly<Record<RevenueIdentity, string>> = {
    visit: labels.linkVisit,
    direct: labels.linkDirect,
    missing: labels.visitNotFound,
    none: labels.noIdentity,
  };
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const columnDefinitions = useMemo<
    readonly AnalyticsTableColumnDefinition<OrderColumnId>[]
  >(
    () => [
      { id: "orderId", label: labels.orderId, required: true },
      { id: "visitor", label: messages.events.visitor },
      { id: "occurredAt", label: labels.time },
      { id: "amount", label: labels.amount, required: true },
      { id: "refund", label: labels.refundStatus },
      { id: "net", label: labels.net, defaultVisible: false },
      { id: "kind", label: labels.kind },
      { id: "channel", label: messages.overview.channelTab },
      { id: "referrer", label: messages.common.referrer },
      { id: "campaign", label: labels.campaign, defaultVisible: false },
      { id: "page", label: labels.orderPage, defaultVisible: false },
      { id: "location", label: messages.common.location },
      { id: "device", label: labels.device, defaultVisible: false },
      { id: "browser", label: messages.common.browser, defaultVisible: false },
      {
        id: "os",
        label: messages.common.operatingSystem,
        defaultVisible: false,
      },
      { id: "eventId", label: messages.events.eventId, defaultVisible: false },
    ],
    [labels, messages],
  );
  const columns = useAnalyticsTableColumns({
    storageKey: "insightflare:analytics-table-columns:revenue-orders",
    columns: columnDefinitions,
  });

  const searchParams = useLiveSearchParams();
  const detailValue = searchParams.get(DETAIL_QUERY_PARAM)?.trim() ?? "";
  const detail = useMemo(() => parseDetail(detailValue), [detailValue]);
  const eventId = detail?.kind === "event" ? detail.id : "";
  const eventDetail = useQuery({
    queryKey: [
      "dashboard",
      "event-record-detail",
      siteId,
      eventId,
      timeWindow.from,
      timeWindow.to,
    ],
    queryFn: ({ signal }) =>
      fetchEventRecordDetail(siteId, eventId, timeWindow, {
        signal,
        preserveErrors: true,
      }),
    enabled: Boolean(eventId),
  });
  const event = eventDetail.data?.data ?? null;
  // Details opened from the visitor, on top of the one in the address.
  const [nested, setNested] = useState<readonly NestedDetail[]>([]);
  const openedFromListRef = useRef(false);
  useEffect(() => {
    setNested([]);
    if (!detailValue) openedFromListRef.current = false;
  }, [detailValue]);
  const openDetail = useCallback(
    (kind: OrderDetail["kind"], id: string) => {
      openedFromListRef.current = true;
      pushUrlWithoutNavigation(
        detailHref(pathname, searchParams, { kind, id }),
      );
    },
    [pathname, searchParams],
  );
  const openNested = useCallback(
    (kind: NestedDetail["kind"], id: string) =>
      setNested((current) => [...current, { kind, id }]),
    [],
  );
  const closeDetail = useCallback(() => {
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
      converted,
      search,
      refund,
      link,
    ],
    queryFn: ({ pageParam, signal }) =>
      fetchRevenueOrders(siteId, timeWindow, filters, {
        currency,
        converted,
        search,
        refund: refund === "all" ? undefined : refund,
        link: link === "all" ? undefined : link,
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

  const header = (column: AnalyticsTableColumnDefinition<OrderColumnId>) => {
    switch (column.id) {
      case "orderId":
        return <TableHead className="pl-4">{column.label}</TableHead>;
      case "occurredAt":
        return <TableHead className="text-center">{column.label}</TableHead>;
      case "amount":
      case "net":
        return (
          <TableHead className="text-right">
            {column.label} ({currency})
          </TableHead>
        );
      default:
        return <TableHead>{column.label}</TableHead>;
    }
  };
  /** The amount in the report currency, with the paid one next to it. */
  const amount = (
    order: RevenueOrder,
    read: (from: {
      readonly amountMinor: string;
      readonly refundedMinor: string;
    }) => string,
  ) => {
    const own = formatMinorAmount(read(order), order.exponent, locale);
    if (order.currency === currency) return own;
    const paid = (
      <span className="text-muted-foreground">
        {own} {order.currency}
      </span>
    );
    if (!order.converted) return paid;
    return (
      <span className="inline-flex items-center gap-2">
        {paid}
        <span>
          {formatMinorAmount(read(order.converted), exponent, locale)}
        </span>
      </span>
    );
  };
  const missing = (
    <span className="text-muted-foreground">{messages.common.noData}</span>
  );
  const identityGap = (order: RevenueOrder) =>
    order.identity === "missing"
      ? labels.visitNotFound
      : order.identity === "none"
        ? labels.noIdentity
        : null;
  const copyable = (
    key: string,
    label: string,
    value: string,
    muted = false,
  ) => (
    <AnalyticsDetailsTooltipTarget
      className="block truncate"
      locale={locale}
      request={{ key, items: [{ label, value, copyValue: value }] }}
    >
      <span
        className={cn(
          "block truncate font-mono",
          muted && "text-muted-foreground",
        )}
      >
        {value}
      </span>
    </AnalyticsDetailsTooltipTarget>
  );
  const visitor = (order: RevenueOrder) => {
    const { userId, visitorId } = order;
    const name = userId ?? visitorId;
    if (!name)
      return (
        <div className={cn(ROW_CONTENT, "text-muted-foreground")}>
          <span className="truncate">
            {identityGap(order) ?? messages.common.noData}
          </span>
        </div>
      );
    const content = (
      <>
        <VisitorAvatar
          seed={resolveVisitorAvatarSeed(userId, visitorId)}
          className="size-6"
        />
        <AnalyticsDetailsTooltipTarget
          className="min-w-0 truncate"
          locale={locale}
          request={{
            key: `order-visitor:${order.eventId}`,
            items: [
              { label: messages.visitorDetail.userId, value: userId },
              { label: messages.visitorDetail.visitorId, value: visitorId },
            ].flatMap(({ label, value }) =>
              value ? [{ label, value, copyValue: value }] : [],
            ),
          }}
        >
          <span className="min-w-0 truncate font-mono">{name}</span>
        </AnalyticsDetailsTooltipTarget>
      </>
    );
    const className = "flex w-28 min-w-0 items-center gap-2";
    // A user ID alone does not lead to a visitor.
    return visitorId ? (
      <button
        type="button"
        aria-label={`${messages.events.openVisitor}: ${name}`}
        className={cn(
          className,
          "cursor-pointer text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
        )}
        onClick={(event) => {
          event.stopPropagation();
          openDetail("visitor", visitorId);
        }}
        // The row opens the order with the same keys.
        onKeyDown={(event) => event.stopPropagation()}
      >
        {content}
      </button>
    ) : (
      <div className={className}>{content}</div>
    );
  };
  const renderCell = (order: RevenueOrder, column: OrderColumnId) => {
    switch (column) {
      case "orderId":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-64 pl-4">
            <div className={ROW_CONTENT}>
              {copyable(
                `order-id:${order.eventId}`,
                labels.orderId,
                order.orderId,
              )}
            </div>
          </TableCell>
        );
      case "visitor":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-36">
            {visitor(order)}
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
            {amount(order, ({ amountMinor }) => amountMinor)}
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
                {amount(order, ({ refundedMinor }) => refundedMinor)}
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
                {identityGap(order) ?? labels.unattributed}
              </span>
            ) : (
              <CategoryLabel
                presentation={presentCategory(
                  "channel",
                  order.channel,
                  locale,
                  messages,
                )}
              />
            )}
          </TableCell>
        );
      case "net":
        return (
          <TableCell
            adjustCheckboxPadding={false}
            className="text-right font-mono tabular-nums"
          >
            {amount(order, ({ amountMinor, refundedMinor }) =>
              String(BigInt(amountMinor) - BigInt(refundedMinor)),
            )}
          </TableCell>
        );
      case "referrer":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-44">
            {order.referrer === null ? (
              missing
            ) : (
              <ReferrerMeta
                referrerHost={order.referrer}
                directLabel={messages.overview.direct}
                className="w-full"
              />
            )}
          </TableCell>
        );
      case "campaign":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-44">
            {order.campaign === null ? (
              missing
            ) : (
              <span
                className={cn(
                  "block truncate",
                  !order.campaign && "text-muted-foreground",
                )}
              >
                {order.campaign || labels.noCampaign}
              </span>
            )}
          </TableCell>
        );
      case "page":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-64">
            {order.pathname === null
              ? missing
              : copyable(
                  `order-page:${order.eventId}`,
                  labels.orderPage,
                  order.pathname || "/",
                )}
          </TableCell>
        );
      case "device":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-36">
            {order.device === null ? (
              missing
            ) : (
              <DeviceMeta
                deviceType={order.device}
                deviceLabels={messages.common.deviceLabels}
                unknownLabel={messages.common.unknown}
                className="w-full"
              />
            )}
          </TableCell>
        );
      case "browser":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-40">
            {order.browser === null ? (
              missing
            ) : (
              <BrowserMeta
                browser={order.browser}
                unknownLabel={messages.common.unknown}
                className="w-full"
              />
            )}
          </TableCell>
        );
      case "os":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-40">
            {order.os === null ? (
              missing
            ) : (
              <OsMeta
                os={order.os}
                unknownLabel={messages.common.unknown}
                className="w-full"
              />
            )}
          </TableCell>
        );
      case "eventId":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-32">
            {copyable(
              `order-event:${order.eventId}`,
              messages.events.eventId,
              order.eventId,
              true,
            )}
          </TableCell>
        );
      case "location":
        return (
          <TableCell adjustCheckboxPadding={false} className="max-w-52">
            {order.country === null ? (
              missing
            ) : (
              <CountryRegionMeta
                locale={locale}
                messages={messages}
                country={order.country}
                region={order.region}
                className="w-full"
              />
            )}
          </TableCell>
        );
    }
  };

  return (
    <>
      <RevenueIssues
        locale={locale}
        messages={messages}
        issues={diagnostics?.issues ?? []}
        total={
          diagnostics
            ? diagnostics.unmatchedRefunds +
              diagnostics.currencyMismatchedRefunds +
              diagnostics.overRefundedOrders +
              diagnostics.conflictingReports
            : 0
        }
        onOpen={(id) => openDetail("event", id)}
        siteId={siteId}
        canManage={canManage}
      />
      <section className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="inline-flex items-center gap-2 text-sm font-medium">
              <RiFileList3Line className="size-4 shrink-0" />
              {labels.ordersTitle}
            </h2>
          </div>
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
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
            <Select
              value={link}
              onValueChange={(value) =>
                setLink(value as RevenueIdentity | "all")
              }
            >
              <SelectTrigger aria-label={labels.linkStatus}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{labels.allLinkStates}</SelectItem>
                {REVENUE_IDENTITIES.map((status) => (
                  <SelectItem key={status} value={status}>
                    {linkLabels[status]}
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
          minTableWidth="80rem"
          tableClassName="min-w-[80rem]"
          header={
            <TableRow>
              {columns.visibleIds.map((id) => (
                <Fragment key={id}>
                  {header(
                    columnDefinitions.find((column) => column.id === id)!,
                  )}
                </Fragment>
              ))}
            </TableRow>
          }
          rows={rows}
          getRowKey={(order) => order.eventId}
          renderRow={(order) => ({
            children: columns.visibleIds.map((column) => (
              <Fragment key={column}>{renderCell(order, column)}</Fragment>
            )),
            props: {
              role: "button",
              tabIndex: 0,
              className:
                "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
              onClick: () => openDetail("event", order.eventId),
              onKeyDown: (event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                openDetail("event", order.eventId);
              },
            },
          })}
          renderSkeletonRow={(index) =>
            columns.visibleIds.map((column) => (
              <TableCell
                adjustCheckboxPadding={false}
                key={`${index}-${column}`}
                className={column === "orderId" ? "pl-4" : undefined}
              >
                <div className={cn(ROW_CONTENT, "gap-2")}>
                  {column === "visitor" ? (
                    <Skeleton className="size-6 shrink-0 rounded-full" />
                  ) : null}
                  <Skeleton className={cn("h-4", SKELETON_WIDTHS[column])} />
                </div>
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

        <EventDetailDrawer
          locale={locale}
          messages={messages}
          labels={messages.events}
          siteId={siteId}
          pathname={pathname}
          open={Boolean(eventId)}
          onOpenChange={(open) => {
            if (!open) closeDetail();
          }}
          detail={event}
          loading={eventDetail.isPending && !event}
          error={eventDetail.isError && !event}
          eventKind="custom"
          expectsOrder
        />

        {(detail?.kind === "visitor"
          ? [{ kind: detail.kind, id: detail.id }, ...nested]
          : []
        ).map(({ kind, id }, index) => (
          <DetailDrawer
            key={`${index}:${kind}:${id}`}
            ariaLabel={
              kind === "visitor"
                ? messages.visitors.title
                : messages.sessionDetail.visitDetailsTitle
            }
            drawerKey={`${index}:${kind}:${id}`}
            open
            onOpenChange={(open) => {
              if (open) return;
              if (index === 0) closeDetail();
              else setNested((current) => current.slice(0, index - 1));
            }}
          >
            {kind === "visitor" ? (
              <VisitorDetailClientPage
                locale={locale}
                messages={messages}
                siteId={siteId}
                pathname={pathname.replace(/\/revenue$/, "/visitors")}
                visitorId={id}
                onOpenSession={(next) => openNested("session", next)}
              />
            ) : (
              <SessionDetailClientPage
                locale={locale}
                messages={messages}
                siteId={siteId}
                pathname={pathname.replace(/\/revenue$/, "/sessions")}
                sessionId={id}
                onOpenVisitor={(next) => openNested("visitor", next)}
              />
            )}
          </DetailDrawer>
        ))}
      </section>
    </>
  );
});
