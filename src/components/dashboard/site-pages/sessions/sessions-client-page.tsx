import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DetailDrawer } from "@insightflare/product-ui/detail-drawer";
import {
  AnalyticsTableColumnSettings,
  useAnalyticsTableColumns,
} from "@insightflare/product-ui/tables";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { PageHeading } from "@insightflare/ui/page-heading";
import { RiSearchLine } from "@remixicon/react";
import { useInfiniteQuery } from "@tanstack/react-query";

import {
  createSessionTableColumnDefinitions,
  SESSION_TABLE_COLUMNS_STORAGE_KEY,
  type SessionSortKey,
  type SessionSortState,
  SessionsTableCard,
} from "@/components/dashboard/sessions/sessions-table-card";
import { useDashboardDeferredReadTransport } from "@/components/dashboard/shell/dashboard-query-provider";
import { DETAIL_QUERY_PARAM } from "@/components/dashboard/site-pages/common/detail-query-param";
import {
  isLiveListWindow,
  useDashboardQuery,
  useListActivityRefresh,
} from "@/components/dashboard/site-pages/common/use-dashboard-query";
import { SessionDetailClientPage } from "@/components/dashboard/site-pages/sessions/session-detail-client-page";
import { VisitorDetailClientPage } from "@/components/dashboard/site-pages/visitors/visitor-detail-client-page";
import { useRealtimeListActivity } from "@/hooks/use-realtime-channel";
import {
  DEFAULT_SESSION_SORT,
  fetchSessions,
  SESSION_PAGE_SIZE,
  sessionsListQueryOptions,
} from "@/lib/dashboard/client/data/sessions";
import {
  pushUrlWithoutNavigation,
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { type DeferredPrivateReads } from "@/lib/dashboard/client/request";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type {
  JourneySession,
  SessionsData,
} from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
interface SessionsClientPageProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  pathname: string;
  deferredReads?: DeferredPrivateReads | null;
}

const SESSION_SKELETON_ROWS = SESSION_PAGE_SIZE;
type NestedJourneyDetail = {
  kind: "session" | "visitor";
  id: string;
  stackKey: string;
};
function appendUniqueSessions(
  current: JourneySession[],
  incoming: JourneySession[],
): JourneySession[] {
  if (current.length === 0) return incoming;
  const seen = new Set(current.map((row) => row.sessionId));
  const nextRows = incoming.filter((row) => !seen.has(row.sessionId));
  return nextRows.length > 0 ? [...current, ...nextRows] : current;
}
function detailQueryTarget(
  pathname: string,
  searchParams: URLSearchParams,
  detailId: string,
): string {
  const params = new URLSearchParams(searchParams.toString());
  params.set(DETAIL_QUERY_PARAM, detailId);
  params.delete("visitorId");
  params.delete("sessionId");
  const query = serializeDashboardSearchParams(params);
  return query ? `${pathname}?${query}` : pathname;
}
export function SessionsClientPage({
  locale,
  messages,
  siteId,
  pathname,
  deferredReads,
}: SessionsClientPageProps) {
  const labels = messages.sessions;
  const sessionColumnDefinitions = useMemo(
    () => createSessionTableColumnDefinitions(labels),
    [labels],
  );
  const sessionColumns = useAnalyticsTableColumns({
    storageKey: SESSION_TABLE_COLUMNS_STORAGE_KEY,
    columns: sessionColumnDefinitions,
  });
  const {
    filters,
    window: timeWindow,
    queryReady,
  } = useDashboardQuery() as {
    filters: FilterDocument;
    window: TimeWindow;
    queryReady: boolean;
  };
  const transport = useDashboardDeferredReadTransport(deferredReads);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sort, setSort] = useState<SessionSortState>(DEFAULT_SESSION_SORT);
  const searchParams = useLiveSearchParams();
  const detailSessionId = searchParams.get(DETAIL_QUERY_PARAM)?.trim() || "";
  const [nestedDetails, setNestedDetails] = useState<NestedJourneyDetail[]>([]);
  const nestedDetailKeyRef = useRef(0);
  const openedDetailFromListRef = useRef(false);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setDebouncedQuery(query.trim());
    }, 300);
    return () => window.clearTimeout(timeoutId);
  }, [query]);

  useEffect(() => {
    if (!detailSessionId) {
      openedDetailFromListRef.current = false;
      setNestedDetails([]);
    }
  }, [detailSessionId]);

  const listGeneration = JSON.stringify([
    siteId,
    timeWindow.preset,
    timeWindow.from,
    timeWindow.to,
    timeWindow.timeZone,
    filterQueryKey(filters),
    debouncedQuery,
    sort.key,
    sort.direction,
    queryReady,
  ]);
  const activityEnabled =
    queryReady &&
    !siteId.startsWith("public:") &&
    filters.root === null &&
    !query.trim() &&
    !debouncedQuery &&
    isLiveListWindow(timeWindow);
  const activity = useRealtimeListActivity(
    siteId,
    "session",
    listGeneration,
    timeWindow.from,
    activityEnabled,
  );
  const listRefresh = useListActivityRefresh<SessionsData>({
    generation: listGeneration,
    enabled: activityEnabled,
    baseWindow: timeWindow,
    queryKey: (window) =>
      sessionsListQueryOptions({
        siteId,
        window,
        filters,
        search: debouncedQuery,
        sort,
      }).queryKey,
    fetchFirstPage: (window, signal) =>
      fetchSessions(siteId, window, filters, {
        limit: SESSION_PAGE_SIZE,
        sortBy: sort.key,
        sortDir: sort.direction,
        search: debouncedQuery,
        signal,
        strict: true,
      }),
    onSuccess: (page, window) =>
      activity.acknowledge(
        new Map(page.data.items.map((row) => [row.sessionId, row.startedAt])),
        window.from,
        window.to,
      ),
  });
  const {
    data,
    error: queryError,
    fetchNextPage,
    hasNextPage,
    isFetchNextPageError,
    isFetching,
    isFetchingNextPage,
    isPending,
  } = useInfiniteQuery(
    sessionsListQueryOptions({
      siteId,
      window: listRefresh.window,
      filters,
      search: debouncedQuery,
      sort,
      transport,
      enabled: queryReady,
    }),
  );
  const rows = useMemo(
    () =>
      data?.pages.reduce<JourneySession[]>(
        (current, page) => appendUniqueSessions(current, page.data.items),
        [],
      ) ?? [],
    [data?.pages],
  );
  const loadingInitial = isPending;
  const loadingMore = isFetchingNextPage;
  const error = Boolean(queryError) && rows.length === 0;
  const appendError = isFetchNextPageError;
  const replacingRows = isPending || (isFetching && !isFetchingNextPage);
  const hasMore = hasNextPage ?? false;
  const loadNextPage = useCallback(() => {
    if (
      loadingInitial ||
      loadingMore ||
      appendError ||
      !hasMore ||
      listRefresh.refreshing
    )
      return;
    void fetchNextPage();
  }, [
    appendError,
    fetchNextPage,
    hasMore,
    loadingInitial,
    loadingMore,
    listRefresh.refreshing,
  ]);

  const toggleSort = useCallback((key: SessionSortKey) => {
    setSort((current) =>
      current.key === key
        ? {
            key,
            direction: current.direction === "desc" ? "asc" : "desc",
          }
        : { key, direction: "desc" },
    );
  }, []);

  const openSessionDetail = useCallback(
    (sessionId: string) => {
      openedDetailFromListRef.current = true;
      pushUrlWithoutNavigation(
        detailQueryTarget(pathname, searchParams, sessionId),
      );
    },
    [pathname, searchParams],
  );
  const openSessionDetailRef = useRef(openSessionDetail);
  openSessionDetailRef.current = openSessionDetail;
  const stableOpenSessionDetail = useCallback((sessionId: string) => {
    openSessionDetailRef.current(sessionId);
  }, []);

  const closeSessionDetail = useCallback(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.has(DETAIL_QUERY_PARAM)) return;

    if (openedDetailFromListRef.current) {
      openedDetailFromListRef.current = false;
      window.history.back();
      return;
    }

    params.delete(DETAIL_QUERY_PARAM);
    const query = serializeDashboardSearchParams(params);
    replaceUrlWithoutNavigation(query ? `${pathname}?${query}` : pathname);
  }, [pathname]);
  const visitorsPathname = useMemo(
    () => pathname.replace(/\/sessions(?:\/detail)?$/, "/visitors"),
    [pathname],
  );
  const openNestedDetail = useCallback(
    (kind: NestedJourneyDetail["kind"], id: string) => {
      const normalizedId = id.trim();
      if (!normalizedId) return;

      setNestedDetails((current) => {
        const topDetail = current.at(-1);
        if (topDetail?.kind === kind && topDetail.id === normalizedId) {
          return current;
        }
        nestedDetailKeyRef.current += 1;
        return [
          ...current,
          {
            kind,
            id: normalizedId,
            stackKey: `${kind}:${normalizedId}:${nestedDetailKeyRef.current}`,
          },
        ];
      });
    },
    [],
  );
  const openVisitorDetail = useCallback(
    (visitorId: string) => openNestedDetail("visitor", visitorId),
    [openNestedDetail],
  );
  const closeNestedDetail = useCallback((stackKey: string) => {
    setNestedDetails((current) => {
      const index = current.findIndex((item) => item.stackKey === stackKey);
      return index < 0 ? current : current.slice(0, index);
    });
  }, []);

  return (
    <div className="space-y-6">
      <PageHeading
        title={messages.sessions.title}
        subtitle={messages.sessions.subtitle}
        actions={
          <div className="flex w-full items-center justify-end gap-2">
            <div className="relative min-w-0 flex-1 sm:w-80 sm:flex-none">
              <RiSearchLine className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={labels.search}
                className="pl-8"
              />
            </div>
            <AnalyticsTableColumnSettings
              columns={sessionColumnDefinitions}
              orderedIds={sessionColumns.orderedIds}
              visibleIds={sessionColumns.visibleIds}
              onOrderChange={sessionColumns.setOrder}
              onVisibilityChange={sessionColumns.setVisible}
              onReset={sessionColumns.reset}
              labels={messages.common.tableColumns}
            />
          </div>
        }
      />

      <div>
        <AutoResizer initial={false}>
          <AutoTransition initial={false} type="fade">
            {activityEnabled && (activity.count > 0 || activity.unknown) ? (
              <div
                key="live-activity-notice"
                className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-sm"
              >
                <div role="status" className="min-w-0">
                  {activity.unknown
                    ? messages.realtime.listActivityUnknown
                    : formatI18nTemplate(
                        messages.realtime.listSessionsActivity,
                        {
                          count: activity.count > 99 ? "99+" : activity.count,
                        },
                      )}
                  {listRefresh.refreshError ? (
                    <p className="text-xs text-destructive">
                      {messages.realtime.listRefreshError}
                    </p>
                  ) : null}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={listRefresh.refreshing || isFetching}
                  onClick={() => void listRefresh.refresh()}
                >
                  {listRefresh.refreshing
                    ? messages.realtime.listRefreshing
                    : messages.realtime.listRefresh}
                </Button>
              </div>
            ) : null}
          </AutoTransition>
        </AutoResizer>

        <SessionsTableCard
          locale={locale}
          messages={messages}
          labels={labels}
          rows={rows}
          onOpenSession={stableOpenSessionDetail}
          onOpenVisitor={openVisitorDetail}
          sort={sort}
          onSort={toggleSort}
          loadingRows={replacingRows}
          loadingMore={loadingMore}
          error={error}
          appendError={appendError}
          hasMore={hasMore}
          skeletonRows={SESSION_SKELETON_ROWS}
          onLoadMore={loadNextPage}
          visibleColumnIds={sessionColumns.visibleIds}
        />
      </div>

      {detailSessionId ? (
        <DetailDrawer
          ariaLabel={messages.sessionDetail.visitDetailsTitle}
          drawerKey={`session:${detailSessionId}`}
          open={Boolean(detailSessionId)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setNestedDetails([]);
              closeSessionDetail();
            }
          }}
        >
          <SessionDetailClientPage
            locale={locale}
            timeWindow={listRefresh.window}
            messages={messages}
            siteId={siteId}
            pathname={pathname}
            sessionId={detailSessionId}
            onOpenVisitor={(visitorId) =>
              openNestedDetail("visitor", visitorId)
            }
          />
        </DetailDrawer>
      ) : null}

      {nestedDetails.map((nestedDetail) => (
        <DetailDrawer
          key={nestedDetail.stackKey}
          ariaLabel={
            nestedDetail.kind === "visitor"
              ? messages.visitors.title
              : messages.sessionDetail.visitDetailsTitle
          }
          drawerKey={nestedDetail.stackKey}
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) closeNestedDetail(nestedDetail.stackKey);
          }}
        >
          {nestedDetail.kind === "visitor" ? (
            <VisitorDetailClientPage
              locale={locale}
              timeWindow={listRefresh.window}
              messages={messages}
              siteId={siteId}
              pathname={visitorsPathname}
              visitorId={nestedDetail.id}
              onOpenSession={(sessionId) =>
                openNestedDetail("session", sessionId)
              }
            />
          ) : (
            <SessionDetailClientPage
              locale={locale}
              timeWindow={listRefresh.window}
              messages={messages}
              siteId={siteId}
              pathname={pathname}
              sessionId={nestedDetail.id}
              onOpenVisitor={(visitorId) =>
                openNestedDetail("visitor", visitorId)
              }
            />
          )}
        </DetailDrawer>
      ))}
    </div>
  );
}
