import { useCallback, useMemo } from "react";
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
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { PageNotes } from "@/components/dashboard/common/page-notes";
import { ResourceEmptyState } from "@/components/dashboard/common/resource-empty-state";
import { useDashboardQueryControls } from "@/components/dashboard/shell/dashboard-query-provider";
import { SectionSelect } from "@/components/dashboard/site-pages/attribution/section-select";
import { useReportingTimeZone } from "@/components/time-zone-provider";
import {
  fetchInsights,
  insightKeys,
  runInsights,
  saveInsightSettings,
} from "@/lib/dashboard/client/data/insights";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import {
  INSIGHT_CATEGORIES,
  INSIGHT_STATUSES,
  type InsightFilters,
  type InsightItem,
  type InsightSettings,
} from "@/lib/insights/api";
import { MIN_INSIGHT_DAYS } from "@/lib/insights/detect";
import type { InsightEvidence } from "@/lib/insights/lifecycle";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";

import { insightDataTarget } from "./insight-data-target";
import { InsightRow } from "./insight-row";
import {
  insightDayLabel,
  insightSlotLabel,
  type InsightTextContext,
  isNewInsight,
} from "./insight-text";

/** From then on the past 8 weeks are what is usual. */
const LONG_HISTORY_DAYS = 63;
const PENDING_REFETCH_MS = 15_000;
/** The task starts insights at most half an hour after the first data. */
const START_REFETCH_MS = 2 * 60_000;
const ALL = "all";

function readFilters(params: URLSearchParams): InsightFilters {
  const category = INSIGHT_CATEGORIES.find(
    (value) => value === params.get("category"),
  );
  const status = INSIGHT_STATUSES.find(
    (value) => value === params.get("status"),
  );
  return {
    ...(category ? { category } : {}),
    ...(status ? { status } : {}),
    ...(params.get("important") === "1" ? { important: true } : {}),
  };
}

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

function groupByDay(items: readonly InsightItem[]) {
  const groups: { day: number; items: InsightItem[] }[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last?.day === item.lastDay) last.items.push(item);
    else groups.push({ day: item.lastDay, items: [item] });
  }
  return groups;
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
  const searchParams = useLiveSearchParams();
  const { timeZone } = useReportingTimeZone();
  const { setCustomRange } = useDashboardQueryControls();
  const filters = useMemo(() => readFilters(searchParams), [searchParams]);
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
  const items = useMemo(
    () => pages?.flatMap((page) => page.items) ?? [],
    [pages],
  );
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
            timeZone: settings?.timeZone ?? timeZone,
          }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: insightKeys.site(siteId) }),
    onError: () => toast.error(copy.actionFailed),
  });

  const setFilter = (key: string, value: string) => {
    const params = new URLSearchParams(globalThis.location.search);
    if (value === ALL) params.delete(key);
    else params.set(key, value);
    const query = serializeDashboardSearchParams(params);
    replaceUrlWithoutNavigation(
      `${sitePath}/insights${query ? `?${query}` : ""}`,
    );
  };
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
          <div className="flex min-h-60 items-center justify-center">
            <Spinner className="size-5" aria-label={messages.common.loading} />
          </div>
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
                <SectionSelect
                  label={copy.filters.category}
                  value={filters.category ?? ALL}
                  options={[
                    [ALL, copy.filters.all],
                    ...INSIGHT_CATEGORIES.map(
                      (key) => [key, copy.categories[key]] as const,
                    ),
                  ]}
                  onChange={(value) => setFilter("category", value)}
                />
                <SectionSelect
                  label={copy.filters.importance}
                  value={filters.important ? "1" : ALL}
                  options={[
                    [ALL, copy.filters.allImportance],
                    ["1", copy.filters.important],
                  ]}
                  onChange={(value) => setFilter("important", value)}
                />
                <SectionSelect
                  label={copy.filters.status}
                  value={filters.status ?? ALL}
                  options={[
                    [ALL, copy.filters.allStatus],
                    ...INSIGHT_STATUSES.map(
                      (key) => [key, copy.status[key]] as const,
                    ),
                  ]}
                  onChange={(value) => setFilter("status", value)}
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
                {items.length > 0 ? (
                  <div className="space-y-6">
                    {groupByDay(items).map(({ day, items: ofDay }) => (
                      <section key={day} className="space-y-2">
                        <h2 className="text-xs font-medium text-muted-foreground">
                          {insightDayLabel(locale, day, {
                            year: "numeric",
                            weekday: "short",
                          })}
                        </h2>
                        <Card className="gap-0 py-0">
                          {ofDay.map((item) => (
                            <InsightRow
                              key={item.id}
                              siteId={siteId}
                              item={item}
                              isNew={isNewInsight(
                                item,
                                settings,
                                list.dataUpdatedAt,
                              )}
                              text={text}
                              onView={view}
                            />
                          ))}
                        </Card>
                      </section>
                    ))}
                  </div>
                ) : isFiltered ? (
                  <p className="py-16 text-center text-sm text-muted-foreground">
                    {copy.filteredEmpty}
                  </p>
                ) : (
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
