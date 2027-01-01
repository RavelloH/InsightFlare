import { useCallback, useMemo, useState } from "react";
import { useInfiniteTableSentinel } from "@insightflare/product-ui/tables";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@insightflare/ui/dialog";
import { Label } from "@insightflare/ui/label";
import { PageHeading } from "@insightflare/ui/page-heading";
import { Spinner } from "@insightflare/ui/spinner";
import { Switch } from "@insightflare/ui/switch";
import { RiLightbulbLine } from "@remixicon/react";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { ResourceEmptyState } from "@/components/dashboard/common/resource-empty-state";
import { useDashboardQueryControls } from "@/components/dashboard/shell/dashboard-query-provider";
import { SectionSelect } from "@/components/dashboard/site-pages/attribution/section-select";
import { useReportingTimeZone } from "@/components/time-zone-provider";
import {
  fetchInsightFeed,
  insightKeys,
  saveInsightSettings,
} from "@/lib/dashboard/client/data/insights";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type { InsightFeedItem, InsightFeedSite } from "@/lib/insights/api";
import type { InsightEvidence } from "@/lib/insights/lifecycle";
import { type InsightTextContext, isNewInsight } from "@/lib/insights/text";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";

import { InsightCard } from "./insight-card";
import { insightDataTarget } from "./insight-data-target";
import { InsightDiscoveries, isRecentDiscovery } from "./insight-discoveries";
import {
  ALL_INSIGHTS,
  InsightFilterSelects,
  InsightGroups,
  InsightsLoading,
  useInsightFilters,
} from "./insight-list";

interface TeamSite {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

export function TeamInsightsClientPage({
  locale,
  messages,
  teamId,
  teamPath,
  sites,
  canManage,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly teamId: string;
  /** The address of the team; its sites are below it. */
  readonly teamPath: string;
  readonly sites: readonly TeamSite[];
  readonly canManage: boolean;
}) {
  const copy = messages.insights;
  const router = useRouter();
  const { setCustomRange } = useDashboardQueryControls();
  const [isManaging, setIsManaging] = useState(false);
  const { filters, setFilter, searchParams } = useInsightFilters(
    `${teamPath}/manage/insights`,
  );
  const siteId = sites.find(({ id }) => id === searchParams.get("site"))?.id;
  const isFiltered = Object.keys(filters).length > 0 || Boolean(siteId);
  const list = useInfiniteQuery({
    queryKey: insightKeys.feed([teamId], siteId, filters),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      fetchInsightFeed([teamId], filters, {
        siteId,
        cursor: pageParam,
        signal,
      }),
    getNextPageParam: (page) => page.next ?? undefined,
    placeholderData: keepPreviousData,
  });
  const pages = list.data?.pages;
  const items = useMemo(
    () => pages?.flatMap((page) => page.items) ?? [],
    [pages],
  );
  const isWithoutFilters = Object.keys(filters).length === 0;
  const recent = useQuery({
    queryKey: [
      ...insightKeys.feed([teamId], siteId, { category: "discovery" }),
      "first",
    ],
    queryFn: ({ signal }) =>
      fetchInsightFeed([teamId], { category: "discovery" }, { siteId, signal }),
    placeholderData: keepPreviousData,
    enabled: isWithoutFilters,
  });
  const isDiscoveryList = filters.category === "discovery";
  const discoveries = isWithoutFilters
    ? (recent.data?.items.filter((item) =>
        isRecentDiscovery(item, recent.dataUpdatedAt),
      ) ?? [])
    : [];
  const text: InsightTextContext = useMemo(
    () => ({
      locale,
      messages,
      goals: Object.assign({}, ...(pages?.map((page) => page.goals) ?? [])),
    }),
    [locale, messages, pages],
  );
  const known = useMemo(
    () => new Map(sites.map((site) => [site.id, site])),
    [sites],
  );
  const states = useMemo(
    () => new Map(pages?.[0]?.sites.map((site) => [site.id, site])),
    [pages],
  );
  const view = useCallback(
    (item: InsightFeedItem, signal: InsightEvidence, zone: string) => {
      const site = known.get(item.siteId);
      if (!site) return;
      const { path, range } = insightDataTarget(signal, zone);
      setCustomRange(range);
      navigateWithTransition(router, `${teamPath}/${site.slug}${path}`);
    },
    [known, router, setCustomRange, teamPath],
  );
  const isNewItem = (item: InsightFeedItem) =>
    isNewInsight(item, states.get(item.siteId) ?? null, list.dataUpdatedAt);
  const sentinel = useInfiniteTableSentinel({
    enabled: Boolean(
      list.hasNextPage && !list.isFetching && !list.isFetchNextPageError,
    ),
    onReachEnd: () => void list.fetchNextPage(),
  });
  const state = list.isPending
    ? "loading"
    : list.isError && !list.data
      ? "error"
      : "ready";
  const failure = (retry: () => void) => (
    <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-muted-foreground">
      <p role="alert">{copy.loadFailed}</p>
      <Button type="button" variant="outline" size="sm" onClick={retry}>
        {messages.notificationCenter.refresh}
      </Button>
    </div>
  );

  return (
    <div className="min-w-0 max-w-full">
      <PageHeading title={copy.title} subtitle={copy.team.subtitle} />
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
            <CardContent className="p-6">
              {failure(() => void list.refetch())}
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap gap-2">
                <SectionSelect
                  label={copy.team.site}
                  value={siteId ?? ALL_INSIGHTS}
                  options={[
                    [ALL_INSIGHTS, copy.team.allSites],
                    ...sites.map(({ id, name }) => [id, name] as const),
                  ]}
                  onChange={(value) => setFilter("site", value)}
                />
                <InsightFilterSelects
                  filters={filters}
                  copy={copy}
                  onChange={setFilter}
                />
              </div>
              {canManage && states.size > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setIsManaging(true)}
                >
                  {copy.team.manage}
                </Button>
              ) : null}
            </div>
            {discoveries.length > 0 ? (
              <InsightDiscoveries
                collapsible
                items={discoveries}
                text={text}
                siteName={(item) => known.get(item.siteId)?.name}
                isNew={isNewItem}
                onView={view}
              />
            ) : null}
            <AutoResizer initial={false}>
              <AutoTransition
                initial={false}
                transitionKey={
                  items.length > 0 ? "items" : isFiltered ? "filtered" : "empty"
                }
                duration={0.18}
                type="fade"
              >
                {items.length > 0 && isDiscoveryList ? (
                  <InsightDiscoveries
                    items={items}
                    text={text}
                    siteName={(item) => known.get(item.siteId)?.name}
                    isNew={isNewItem}
                    onView={view}
                  />
                ) : items.length > 0 ? (
                  <InsightGroups
                    items={items}
                    now={list.dataUpdatedAt}
                    copy={copy}
                    isLoadingMore={list.isFetchingNextPage}
                    renderItem={(item) => (
                      <InsightCard
                        siteId={item.siteId}
                        siteName={known.get(item.siteId)?.name}
                        item={item}
                        isNew={isNewItem(item)}
                        canManage={canManage}
                        text={text}
                        onView={(signal, zone) => view(item, signal, zone)}
                      />
                    )}
                  />
                ) : isFiltered ? (
                  <p className="py-16 text-center text-sm text-muted-foreground">
                    {copy.filteredEmpty}
                  </p>
                ) : discoveries.length > 0 ? null : (
                  <ResourceEmptyState
                    title={copy.team.empty}
                    description={copy.emptyHint}
                    icon={<RiLightbulbLine className="size-6" />}
                  />
                )}
              </AutoTransition>
            </AutoResizer>
            {list.isFetchNextPageError
              ? failure(() => void list.fetchNextPage())
              : null}
            <div ref={sentinel} aria-hidden="true" className="h-px w-full" />
          </div>
        )}
      </AutoTransition>
      <Dialog open={isManaging} onOpenChange={setIsManaging}>
        <DialogContent>
          <ManageSites
            messages={messages}
            sites={sites}
            states={states}
            onDone={() => setIsManaging(false)}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ManageSites({
  messages,
  sites,
  states,
  onDone,
}: {
  readonly messages: AppMessages;
  readonly sites: readonly TeamSite[];
  readonly states: ReadonlyMap<string, InsightFeedSite>;
  readonly onDone: () => void;
}) {
  const copy = messages.insights;
  const queryClient = useQueryClient();
  const { timeZone } = useReportingTimeZone();
  const [edits, setEdits] = useState<Readonly<Record<string, boolean>>>({});
  const listed = sites.flatMap(({ id, name }) => {
    const site = states.get(id);
    return site ? [{ ...site, name, isOn: edits[id] ?? site.enabled }] : [];
  });
  const changed = listed.filter(({ isOn, enabled }) => isOn !== enabled);
  const setAll = (isOn: boolean) =>
    setEdits(Object.fromEntries(listed.map(({ id }) => [id, isOn])));
  const save = useMutation({
    mutationFn: async () => {
      // One after the other: every start wakes the same task.
      for (const site of changed)
        await saveInsightSettings(site.id, {
          enabled: site.isOn,
          timeZone,
          onlySwitch: true,
        });
    },
    onSuccess: () => {
      toast.success(copy.settings.saved);
      onDone();
    },
    onError: () => toast.error(copy.settings.saveFailed),
    // Some sites may have been saved before one failed.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ["dashboard", "insights"] }),
  });
  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <DialogHeader>
        <DialogTitle>{copy.team.manage}</DialogTitle>
        <DialogDescription>{copy.team.manageHint}</DialogDescription>
      </DialogHeader>
      <div className="flex gap-2">
        {([true, false] as const).map((isOn) => (
          <Button
            key={String(isOn)}
            type="button"
            variant="outline"
            size="sm"
            disabled={save.isPending}
            onClick={() => setAll(isOn)}
          >
            {isOn ? copy.team.allOn : copy.team.allOff}
          </Button>
        ))}
      </div>
      <ul className="max-h-80 divide-y overflow-y-auto border-y">
        {listed.map(({ id, name, isOn }) => (
          <li
            key={id}
            className="flex items-center justify-between gap-4 py-2.5"
          >
            <Label htmlFor={`insights-${id}`} className="min-w-0 truncate">
              {name}
            </Label>
            <Switch
              id={`insights-${id}`}
              checked={isOn}
              disabled={save.isPending}
              onCheckedChange={(value) =>
                setEdits((current) => ({ ...current, [id]: value }))
              }
            />
          </li>
        ))}
      </ul>
      <DialogFooter>
        <Button type="submit" disabled={changed.length === 0 || save.isPending}>
          {save.isPending ? <Spinner data-icon="inline-start" /> : null}
          {copy.team.save}
        </Button>
      </DialogFooter>
    </form>
  );
}
