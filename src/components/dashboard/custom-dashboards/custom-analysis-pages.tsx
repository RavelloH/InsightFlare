import { useMemo, useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Skeleton } from "@insightflare/ui/skeleton";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiAddLine,
  RiArrowLeftSLine,
  RiArrowRightSLine,
  RiPieChart2Line,
  RiSearchLine,
} from "@remixicon/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { ResourceEmptyState } from "@/components/dashboard/common/resource-empty-state";
import {
  analysisHref,
  customAnalysisDetailQueryOptions,
  customAnalysisListQueryOptions,
  CustomAnalysisRequestError,
} from "@/lib/custom-dashboards/client/custom-analyses";
import type { CustomAnalysisDetail } from "@/lib/custom-dashboards/contract/custom-analysis";
import type { CustomDashboardPageData } from "@/lib/custom-dashboards/route-data";
import { shortDateTime } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { navigateWithTransition } from "@/lib/page-transition";
import Link, { useRouter, useSearchParams } from "@/lib/router";

import { projectCanvasReadHost } from "./canvas-read-host";
import { DashboardBody, type DashboardPageLinks } from "./dashboard-page";
import type { CatalogSite, CatalogTeam, SourceCatalog } from "./source-catalog";
import { useShownPeriod } from "./use-saved-defaults";

export type CustomAnalysisPageProps = {
  site: CatalogSite;
  team: CatalogTeam;
  viewer: string;
  canCreate: boolean;
  base: string;
  locale: Locale;
  messages: AppMessages;
};

export function CustomAnalysisListPage({
  site,
  viewer,
  canCreate,
  base,
  locale,
  messages,
}: CustomAnalysisPageProps) {
  const copy = messages.customAnalyses;
  const searchParams = useSearchParams();
  const router = useRouter();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<"recent" | "name">("recent");
  const [cursors, setCursors] = useState<string[]>([]);
  const list = useQuery({
    ...customAnalysisListQueryOptions(
      viewer,
      site.id,
      search.trim(),
      cursors.at(-1),
      sort,
    ),
    placeholderData: keepPreviousData,
  });
  const createHref = analysisHref(base + "/new", searchParams);
  const untouched = !search.trim() && !cursors.length;
  return (
    <div className="space-y-4">
      <PageHeading
        title={copy.title}
        subtitle={copy.subtitle}
        actions={
          canCreate && (
            <Button asChild>
              <Link href={createHref}>
                <RiAddLine data-icon="inline-start" />
                {copy.create}
              </Link>
            </Button>
          )
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-sm">
          <Label htmlFor="project-analyses-search" className="sr-only">
            {copy.search}
          </Label>
          <RiSearchLine
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            id="project-analyses-search"
            type="search"
            className="pl-9"
            value={search}
            maxLength={120}
            placeholder={copy.search}
            onChange={(event) => {
              setSearch(event.target.value);
              setCursors([]);
            }}
          />
        </div>
        <Select
          value={sort}
          onValueChange={(value) => {
            setSort(value === "name" ? "name" : "recent");
            setCursors([]);
          }}
        >
          <SelectTrigger aria-label={copy.sort} className="sm:ml-auto">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="recent">{copy.sortRecent}</SelectItem>
            <SelectItem value="name">{copy.sortName}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <AutoResizer duration={0.2}>
        <AutoTransition
          className="space-y-4 p-px"
          duration={0.15}
          initial={false}
          transitionKey={
            list.isPending
              ? "loading"
              : list.isError
                ? "error"
                : list.data.items.map((item) => item.id).join() ||
                  (untouched ? "none" : "no-match")
          }
        >
          {list.isPending ? (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {[0, 1, 2].map((index) => (
                <Skeleton key={index} className="h-32" />
              ))}
            </div>
          ) : list.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {copy.loadFailed}
            </p>
          ) : (
            <>
              {list.data.items.length ? (
                <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {list.data.items.map((analysis) => (
                    <li key={analysis.id}>
                      <Link
                        href={analysisHref(
                          base + "/" + encodeURIComponent(analysis.id),
                          searchParams,
                        )}
                        className="flex h-full min-h-32 flex-col gap-3 border bg-card p-4 transition-colors hover:border-primary/60 hover:bg-accent/40 focus-visible:outline-1 focus-visible:outline-ring"
                      >
                        <span className="flex items-start gap-3">
                          <span className="flex size-8 shrink-0 items-center justify-center bg-muted text-muted-foreground">
                            <RiPieChart2Line className="size-4" aria-hidden />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">
                              {analysis.name}
                            </span>
                            {analysis.description && (
                              <span className="mt-1 line-clamp-2 text-xs/relaxed text-muted-foreground">
                                {analysis.description}
                              </span>
                            )}
                          </span>
                        </span>
                        <span className="mt-auto text-xs text-muted-foreground">
                          {copy.updated}{" "}
                          {shortDateTime(locale, analysis.updatedAt * 1000)}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : untouched ? (
                <ResourceEmptyState
                  title={copy.emptyTitle}
                  description={copy.emptyDescription}
                  icon={<RiPieChart2Line className="size-5" />}
                  actionLabel={canCreate ? copy.create : undefined}
                  onCreate={() => navigateWithTransition(router, createHref)}
                />
              ) : (
                <p className="border py-10 text-center text-sm text-muted-foreground">
                  {copy.empty}
                </p>
              )}
              {(cursors.length > 0 || list.data.pagination.nextCursor) && (
                <div className="flex justify-end gap-2">
                  <Button
                    variant="outline"
                    disabled={!cursors.length}
                    onClick={() => setCursors(cursors.slice(0, -1))}
                  >
                    <RiArrowLeftSLine data-icon="inline-start" />
                    {copy.previous}
                  </Button>
                  <Button
                    variant="outline"
                    disabled={!list.data.pagination.nextCursor}
                    onClick={() => {
                      const next = list.data.pagination.nextCursor;
                      if (next) setCursors([...cursors, next]);
                    }}
                  >
                    {copy.next}
                    <RiArrowRightSLine data-icon="inline-end" />
                  </Button>
                </div>
              )}
            </>
          )}
        </AutoTransition>
      </AutoResizer>
    </div>
  );
}

export function useProjectCanvasCatalog(
  site: CatalogSite,
  team?: CatalogTeam,
): SourceCatalog {
  return useMemo(
    () => ({
      sites: [site],
      teams: team ? [team] : [],
      loading: false,
      label: (source) =>
        source.type === "site" ? site.name : (team?.name ?? site.name),
    }),
    [site, team],
  );
}

export function CustomAnalysisDetailPage({
  id,
  site,
  team,
  viewer,
  base,
  locale,
  messages,
  snapshot,
}: CustomAnalysisPageProps & {
  id: string;
  snapshot?: CustomDashboardPageData | null;
}) {
  const initial = useMemo(
    () =>
      snapshot?.detail
        ? (JSON.parse(snapshot.detail) as CustomAnalysisDetail)
        : undefined,
    [snapshot],
  );
  const query = useQuery({
    ...customAnalysisDetailQueryOptions(viewer, site.id, id),
    initialData: initial,
  });
  const catalog = useProjectCanvasCatalog(site);
  const copyCatalog = useProjectCanvasCatalog(site, team);
  const appliedDefaults = useRef<string | null>(null);
  const [openedPeriod] = useState(useShownPeriod());
  const analysis = query.data;
  const version = analysis?.version;
  const host = useMemo(
    () =>
      version ? projectCanvasReadHost(viewer, site.id, id, version) : null,
    [viewer, site.id, id, version],
  );
  const search = useSearchParams();
  const links: DashboardPageLinks = {
    home: analysisHref(base, search),
    dashboard: (nextId) =>
      analysisHref(base + "/" + encodeURIComponent(nextId), search),
    copyDestination: (dashboardId, teamId) => {
      const teamSlug = base.split("/")[3];
      return (
        "/" +
        locale +
        "/app" +
        (teamId ? "/" + teamSlug : "") +
        "/dashboards/" +
        encodeURIComponent(dashboardId)
      );
    },
  };
  if (query.isPending) return <Spinner />;
  if (!analysis || !host)
    return (
      <p role="alert">
        {query.error instanceof CustomAnalysisRequestError &&
        query.error.status === 404
          ? messages.customDashboards.notFound
          : messages.customAnalyses.loadFailed}
      </p>
    );
  return (
    <DashboardBody
      key={id + ":" + version}
      dashboard={{
        ...analysis,
        revision: analysis.version,
        canDelete: analysis.canEdit,
        teamId: null,
        visibility: "private",
        project: { siteId: site.id, host, catalog: copyCatalog },
      }}
      catalog={catalog}
      userId={viewer}
      locale={locale}
      messages={messages}
      links={links}
      opening={
        initial?.version === version && snapshot?.window && version
          ? {
              revision: version,
              window: snapshot.window,
              reads: snapshot.reads,
            }
          : null
      }
      openedPeriod={openedPeriod}
      appliedDefaults={appliedDefaults}
    />
  );
}
