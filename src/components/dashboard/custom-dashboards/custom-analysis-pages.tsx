import { useMemo, useRef, useState } from "react";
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
import { Spinner } from "@insightflare/ui/spinner";
import { useQuery } from "@tanstack/react-query";

import {
  analysisHref,
  customAnalysisDetailQueryOptions,
  customAnalysisListQueryOptions,
  CustomAnalysisRequestError,
} from "@/lib/custom-dashboards/client/custom-analyses";
import type { CustomAnalysisDetail } from "@/lib/custom-dashboards/contract/custom-analysis";
import type { CustomDashboardPageData } from "@/lib/custom-dashboards/route-data";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import Link, { useSearchParams } from "@/lib/router";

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
  messages,
}: CustomAnalysisPageProps) {
  const copy = messages.customAnalyses;
  const searchParams = useSearchParams();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<"recent" | "name">("recent");
  const [cursors, setCursors] = useState<string[]>([]);
  const list = useQuery(
    customAnalysisListQueryOptions(
      viewer,
      site.id,
      search.trim(),
      cursors.at(-1),
      sort,
    ),
  );
  return (
    <div className="space-y-4">
      <PageHeading
        title={copy.title}
        subtitle=""
        actions={
          canCreate && (
            <Button asChild>
              <Link href={analysisHref(base + "/new", searchParams)}>
                {copy.create}
              </Link>
            </Button>
          )
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-full max-w-sm">
          <Label htmlFor="project-analyses-search" className="sr-only">
            {copy.search}
          </Label>
          <Input
            id="project-analyses-search"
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
          <SelectTrigger aria-label={copy.sort}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="recent">{copy.sortRecent}</SelectItem>
            <SelectItem value="name">{copy.sortName}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {list.isPending ? (
        <Spinner />
      ) : list.isError ? (
        <p role="alert">{copy.loadFailed}</p>
      ) : (
        <>
          {list.data.items.length ? (
            <ul className="divide-y border">
              {list.data.items.map((analysis) => (
                <li key={analysis.id}>
                  <Link
                    href={analysisHref(
                      base + "/" + encodeURIComponent(analysis.id),
                      searchParams,
                    )}
                    className="block px-4 py-3 hover:bg-accent focus-visible:outline-1 focus-visible:outline-ring"
                  >
                    <span className="block text-sm font-medium">
                      {analysis.name}
                    </span>
                    {analysis.description && (
                      <span className="block text-sm text-muted-foreground">
                        {analysis.description}
                      </span>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="py-6 text-sm text-muted-foreground">{copy.empty}</p>
          )}
          <div className="flex gap-2">
            {cursors.length > 0 && (
              <Button
                variant="outline"
                onClick={() => setCursors(cursors.slice(0, -1))}
              >
                {copy.previous}
              </Button>
            )}
            {list.data.pagination.nextCursor && (
              <Button
                variant="outline"
                onClick={() => {
                  const next = list.data.pagination.nextCursor;
                  if (next) setCursors([...cursors, next]);
                }}
              >
                {copy.next}
              </Button>
            )}
          </div>
        </>
      )}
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
    dashboard: (nextId) => base + "/" + encodeURIComponent(nextId),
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
