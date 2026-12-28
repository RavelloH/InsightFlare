import { useMemo, useRef, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { PageHeading } from "@insightflare/ui/page-heading";
import { Spinner } from "@insightflare/ui/spinner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  analysisHref,
  createCustomAnalysis,
  customAnalysisDetailQueryOptions,
  customAnalysisKeys,
  customAnalysisListQueryOptions,
  CustomAnalysisRequestError,
} from "@/lib/custom-dashboards/client/custom-analyses";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import type { CustomAnalysisDetail } from "@/lib/custom-dashboards/contract/custom-analysis";
import type { CustomDashboardPageData } from "@/lib/custom-dashboards/route-data";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { navigateWithTransition } from "@/lib/page-transition";
import Link, { useRouter, useSearchParams } from "@/lib/router";

import { projectCanvasReadHost } from "./canvas-read-host";
import { DashboardBody, type DashboardPageLinks } from "./dashboard-page";
import type { CatalogSite, CatalogTeam, SourceCatalog } from "./source-catalog";

const blank = dashboardConfigV2Schema.parse({
  version: 2,
  defaults: {},
  cards: [],
  layout: { baseColumns: 6, items: [] },
});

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
  const [cursors, setCursors] = useState<string[]>([]);
  const list = useQuery(
    customAnalysisListQueryOptions(
      viewer,
      site.id,
      search.trim(),
      cursors.at(-1),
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
      <div className="max-w-sm">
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

export function NewCustomAnalysisPage({
  site,
  viewer,
  canCreate,
  base,
  messages,
}: CustomAnalysisPageProps) {
  const copy = messages.customAnalyses;
  const common = messages.customDashboards;
  const router = useRouter();
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const [name, setName] = useState("");
  const save = useMutation({
    mutationFn: () => createCustomAnalysis(site.id, { name, config: blank }),
    onSuccess: (next) => {
      queryClient.setQueryData(
        customAnalysisKeys.detail(viewer, site.id, next.id),
        next,
      );
      void queryClient.invalidateQueries({
        queryKey: customAnalysisKeys.lists(viewer, site.id),
      });
      navigateWithTransition(
        router,
        analysisHref(
          base + "/" + encodeURIComponent(next.id),
          searchParams,
          true,
        ),
      );
    },
  });
  return (
    <div className="space-y-4">
      <PageHeading title={copy.create} subtitle="" />
      {canCreate ? (
        <form
          className="max-w-lg space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && !save.isPending) save.mutate();
          }}
        >
          <div className="space-y-2">
            <Label htmlFor="custom-analysis-name">{common.settings.name}</Label>
            <Input
              id="custom-analysis-name"
              value={name}
              maxLength={120}
              required
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          {save.isError && (
            <p role="alert" className="text-sm text-destructive">
              {common.toasts.saveFailed}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={save.isPending || !name.trim()}>
              {save.isPending && <Spinner data-icon="inline-start" />}
              {common.actions.save}
            </Button>
            <Button asChild variant="outline">
              <Link href={analysisHref(base, searchParams)}>
                {common.actions.cancel}
              </Link>
            </Button>
          </div>
        </form>
      ) : (
        <p>{copy.forbidden}</p>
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
      appliedDefaults={appliedDefaults}
    />
  );
}
