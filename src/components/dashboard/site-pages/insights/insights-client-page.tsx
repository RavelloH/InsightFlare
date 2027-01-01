import { useCallback, useEffect, useMemo, useRef } from "react";
import { useInfiniteTableSentinel } from "@insightflare/product-ui/tables";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import { PageHeading } from "@insightflare/ui/page-heading";
import { Spinner } from "@insightflare/ui/spinner";
import { RiLightbulbLine } from "@remixicon/react";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { PageNotes } from "@/components/dashboard/common/page-notes";
import { ResourceEmptyState } from "@/components/dashboard/common/resource-empty-state";
import { useDashboardQueryControls } from "@/components/dashboard/shell/dashboard-query-provider";
import { useReportingTimeZone } from "@/components/time-zone-provider";
import {
  fetchInsights,
  insightKeys,
  runInsights,
  saveInsightSettings,
} from "@/lib/dashboard/client/data/insights";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { InsightSettings } from "@/lib/insights/api";
import { MIN_INSIGHT_DAYS } from "@/lib/insights/detect";
import type { InsightEvidence } from "@/lib/insights/lifecycle";
import {
  insightDayLabel,
  insightSlotLabel,
  type InsightTextContext,
  isNewInsight,
} from "@/lib/insights/text";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";

import { InsightCard } from "./insight-card";
import { insightDataTarget } from "./insight-data-target";
import { InsightDiscoveries, isRecentDiscovery } from "./insight-discoveries";
import {
  InsightFilterSelects,
  InsightGroups,
  InsightsLoading,
  useInsightFilters,
} from "./insight-list";

/** From then on the past 8 weeks are what is usual. */
const LONG_HISTORY_DAYS = 63;
const PENDING_REFETCH_MS = 15_000;
/** The task starts insights at most half an hour after the first data. */
const START_REFETCH_MS = 2 * 60_000;

/** What to know about the results, the most pressing first. */
function insightNotes(
  settings: InsightSettings | null,
  copy: AppMessages["insights"],
): string[] {
  if (!settings) return [copy.notStarted];
  if (!settings.enabled) return [copy.offNote];
  const { failed, historyDays } = settings;
  if (settings.pending === "history")
    return [failed ? copy.failed : copy.preparing];
  const missing = MIN_INSIGHT_DAYS - (historyDays ?? 0);
  return [
    ...(failed ? [copy.failed] : []),
    ...(settings.lastDay === null
      ? []
      : missing > 0
        ? [formatI18nTemplate(copy.waiting, { count: missing })]
        : historyDays! < LONG_HISTORY_DAYS
          ? [copy.short]
          : []),
  ];
}

export function InsightsClientPage({
  locale,
  messages,
  siteId,
  sitePath,
  canManage,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  /** The address of the overview; the other pages are below it. */
  readonly sitePath: string;
  readonly canManage: boolean;
}) {
  const copy = messages.insights;
  const router = useRouter();
  const queryClient = useQueryClient();
  const { timeZone } = useReportingTimeZone();
  const { setCustomRange } = useDashboardQueryControls();
  const { filters, setFilter } = useInsightFilters(`${sitePath}/insights`);
  const isFiltered = Object.keys(filters).length > 0;

  const list = useInfiniteQuery({
    queryKey: insightKeys.list(siteId, filters),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      fetchInsights(siteId, filters, { cursor: pageParam, signal }),
    getNextPageParam: (page) => page.next ?? undefined,
    placeholderData: keepPreviousData,
    refetchInterval: ({ state: { data } }) => {
      if (!data) return false;
      const current = data.pages[0]?.settings;
      if (!current) return START_REFETCH_MS;
      return current.pending ? PENDING_REFETCH_MS : false;
    },
  });
  const pages = list.data?.pages;
  const settings = pages?.[0]?.settings ?? null;
  // The dot on the tab may be older than this list.
  const lastRunAt = pages ? (settings?.lastRunAt ?? null) : undefined;
  const seenRunAt = useRef(lastRunAt);
  useEffect(() => {
    if (seenRunAt.current !== lastRunAt)
      void queryClient.invalidateQueries({
        queryKey: insightKeys.important(siteId),
      });
    seenRunAt.current = lastRunAt;
  }, [lastRunAt, queryClient, siteId]);
  const items = useMemo(
    () => pages?.flatMap((page) => page.items) ?? [],
    [pages],
  );
  const recent = useQuery({
    queryKey: [
      ...insightKeys.list(siteId, { category: "discovery" }),
      "first",
      lastRunAt,
    ],
    queryFn: ({ signal }) =>
      fetchInsights(siteId, { category: "discovery" }, { signal }),
    placeholderData: keepPreviousData,
    enabled: !isFiltered && lastRunAt !== undefined,
  });
  const isDiscoveryList = filters.category === "discovery";
  const discoveries = isFiltered
    ? []
    : (recent.data?.items.filter((item) =>
        isRecentDiscovery(item, recent.dataUpdatedAt),
      ) ?? []);
  const text: InsightTextContext = useMemo(
    () => ({
      locale,
      messages,
      goals: Object.assign({}, ...(pages?.map((page) => page.goals) ?? [])),
    }),
    [locale, messages, pages],
  );

  const change = useMutation({
    mutationFn: (action: "enable" | "run") =>
      action === "run"
        ? runInsights(siteId)
        : saveInsightSettings(siteId, {
            enabled: true,
            timeZone,
            onlySwitch: true,
          }),
    onSuccess: () =>
      Promise.all(
        [insightKeys.site(siteId), insightKeys.feeds].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      ),
    onError: () => toast.error(copy.actionFailed),
  });

  const view = useCallback(
    (signal: InsightEvidence, zone: string) => {
      const { path, range } = insightDataTarget(signal, zone);
      setCustomRange(range);
      navigateWithTransition(router, sitePath + path);
    },
    [router, setCustomRange, sitePath],
  );
  const sentinel = useInfiniteTableSentinel({
    enabled: Boolean(
      list.hasNextPage && !list.isFetching && !list.isFetchNextPageError,
    ),
    onReachEnd: () => void list.fetchNextPage(),
  });

  const isOff = settings?.enabled === false;
  const isBusy = change.isPending || Boolean(settings?.pending);
  const state = list.isPending
    ? "loading"
    : list.isError && !list.data
      ? "error"
      : isOff && items.length === 0 && !isFiltered
        ? "off"
        : "ready";
  const enableButton = canManage ? (
    <Button
      type="button"
      disabled={change.isPending}
      onClick={() => change.mutate("enable")}
    >
      {change.isPending ? <Spinner data-icon="inline-start" /> : null}
      {copy.turnOn}
    </Button>
  ) : null;

  return (
    <div className="min-w-0 max-w-full">
      <PageHeading title={copy.title} subtitle={copy.subtitle} />
      <PageNotes
        notes={state === "ready" ? insightNotes(settings, copy) : []}
      />
      <AutoTransition
        initial={false}
        transitionKey={state}
        duration={0.18}
        type="fade"
        presenceMode="wait"
        className="min-w-0 pt-6"
      >
        {state === "loading" ? (
          <InsightsLoading label={messages.common.loading} />
        ) : state === "error" ? (
          <Card>
            <CardContent className="space-y-3 p-6 text-center text-muted-foreground">
              <p role="alert">{copy.loadFailed}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void list.refetch()}
              >
                {messages.notificationCenter.refresh}
              </Button>
            </CardContent>
          </Card>
        ) : state === "off" ? (
          <Card>
            <CardContent className="flex min-h-60 flex-col items-center justify-center gap-4 px-4 py-8 text-center">
              <div className="flex size-12 items-center justify-center bg-muted/40 text-muted-foreground">
                <RiLightbulbLine className="size-6" />
              </div>
              <div className="max-w-md space-y-1">
                <h2 className="text-sm font-medium">{copy.offTitle}</h2>
                <p className="text-xs/relaxed text-muted-foreground">
                  {copy.offHint}
                </p>
              </div>
              {enableButton ?? (
                <p className="text-xs text-muted-foreground">
                  {copy.offManagers}
                </p>
              )}
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap gap-2">
                <InsightFilterSelects
                  filters={filters}
                  copy={copy}
                  onChange={setFilter}
                />
              </div>
              {canManage ? (
                <div className="flex flex-wrap gap-2">
                  {isOff ? (
                    enableButton
                  ) : (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() =>
                          navigateWithTransition(
                            router,
                            `${sitePath}/settings?section=insights`,
                          )
                        }
                      >
                        {copy.openSettings}
                      </Button>
                      <Button
                        type="button"
                        disabled={isBusy || !settings}
                        onClick={() => change.mutate("run")}
                      >
                        {isBusy ? <Spinner data-icon="inline-start" /> : null}
                        {isBusy ? copy.analyzing : copy.analyze}
                      </Button>
                    </>
                  )}
                </div>
              ) : null}
            </div>
            {discoveries.length > 0 ? (
              <InsightDiscoveries
                collapsible
                items={discoveries}
                text={text}
                isNew={(item) =>
                  isNewInsight(item, settings, list.dataUpdatedAt)
                }
                onView={(_, signal, zone) => view(signal, zone)}
              />
            ) : null}
            <AutoResizer initial={false}>
              <AutoTransition
                initial={false}
                transitionKey={
                  items.length > 0
                    ? "items"
                    : isFiltered
                      ? "filtered"
                      : `empty:${settings?.pending ?? ""}`
                }
                duration={0.18}
                type="fade"
              >
                {items.length > 0 && isDiscoveryList ? (
                  <InsightDiscoveries
                    items={items}
                    text={text}
                    isNew={(item) =>
                      isNewInsight(item, settings, list.dataUpdatedAt)
                    }
                    onView={(_, signal, zone) => view(signal, zone)}
                  />
                ) : items.length > 0 ? (
                  <InsightGroups
                    items={items}
                    now={list.dataUpdatedAt}
                    copy={copy}
                    isLoadingMore={list.isFetchingNextPage}
                    renderItem={(item) => (
                      <InsightCard
                        siteId={siteId}
                        item={item}
                        isNew={isNewInsight(item, settings, list.dataUpdatedAt)}
                        canManage={canManage}
                        text={text}
                        onView={view}
                      />
                    )}
                  />
                ) : isFiltered ? (
                  <p className="py-16 text-center text-sm text-muted-foreground">
                    {copy.filteredEmpty}
                  </p>
                ) : discoveries.length > 0 ? null : (
                  <EmptyInsights settings={settings} copy={copy} />
                )}
              </AutoTransition>
            </AutoResizer>
            {list.isFetchNextPageError ? (
              <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-muted-foreground">
                <p role="alert">{copy.loadFailed}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={list.isFetchingNextPage}
                  onClick={() => void list.fetchNextPage()}
                >
                  {messages.notificationCenter.refresh}
                </Button>
              </div>
            ) : null}
            {settings && !isOff && settings.lastDay !== null ? (
              <p className="text-xs text-muted-foreground">
                {formatI18nTemplate(copy.schedule, {
                  day: insightDayLabel(locale, settings.lastDay),
                  time: insightSlotLabel(settings.runSlot),
                  timeZone: settings.timeZone,
                })}
              </p>
            ) : null}
            <div ref={sentinel} aria-hidden="true" className="h-px w-full" />
          </div>
        )}
      </AutoTransition>
    </div>
  );
}

/** Only says that nothing was found when the days were looked at. */
function EmptyInsights({
  settings,
  copy,
}: {
  readonly settings: InsightSettings | null;
  readonly copy: AppMessages["insights"];
}) {
  const isWaiting =
    settings?.pending === "history" ||
    settings?.lastDay == null ||
    (settings.historyDays ?? 0) < MIN_INSIGHT_DAYS;
  // The note above tells what is still missing.
  if (isWaiting)
    return (
      <div className="flex min-h-44 items-center justify-center text-muted-foreground">
        {settings?.pending ? (
          <Spinner className="size-5" aria-label={copy.analyzing} />
        ) : (
          <p className="text-sm">{copy.emptyHint}</p>
        )}
      </div>
    );
  return (
    <ResourceEmptyState
      title={copy.empty}
      description={copy.emptyHint}
      icon={<RiLightbulbLine className="size-6" />}
    />
  );
}
