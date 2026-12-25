import { memo, useEffect, useMemo, useState } from "react";
import { TrafficPairBarChart } from "@insightflare/product-ui/charts";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  SidebarMenu,
  SidebarMenuButton,
  useSidebar,
} from "@insightflare/ui/sidebar";
import { Spinner } from "@insightflare/ui/spinner";
import { useQuery } from "@tanstack/react-query";

import {
  AnalyticsTimeTooltipProvider,
  AnalyticsTooltipTarget,
} from "@/components/dashboard/analytics-time-tooltip";
import { SiteBrandIcon } from "@/components/dashboard/common/site-brand-icon";
import { useDashboardTimeQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import { numberFormat } from "@/lib/dashboard/format";
import {
  buildSidebarSiteTrends,
  type DeferredSidebarTeamSnapshot,
  takeSidebarTeamSnapshot,
  teamDashboardQueryOptions,
  type TeamDashboardWindow,
  type TeamTrafficPoint,
} from "@/lib/dashboard/team-dashboard-query";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type { ProjectType } from "@/lib/project-type";
import Link from "@/lib/router";

import { groupProjectsByType } from "./dashboard-shell/navigation";
interface SidebarSiteSummary {
  id: string;
  slug: string;
  name: string;
  domain: string;
  iconPath?: string;
  projectType?: ProjectType;
}
interface SidebarSiteDetailsProps {
  locale: Locale;
  messages: AppMessages;
  teamId: string;
  teamSlug: string;
  activeSiteSlug?: string;
  currentSection?: string;
  sites: SidebarSiteSummary[];
  deferredSnapshot?: DeferredSidebarTeamSnapshot | null;
  loading?: boolean;
  loadingLabel: string;
  typeLabels: Record<ProjectType, { name: string }>;
  labels: {
    views: string;
    visitors: string;
  };
}
const SIDEBAR_EXPAND_CHART_DELAY_MS = 380;
const EMPTY_TREND: TeamTrafficPoint[] = [];
const SITE_ROW_DETAIL_CLASS =
  "grid min-w-0 max-w-[20rem] flex-1 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-2 overflow-hidden transition-[max-width,opacity,transform] duration-[380ms] ease-[cubic-bezier(0.4,0,0.2,1)] motion-reduce:transition-none group-data-[collapsible=icon]:pointer-events-none group-data-[collapsible=icon]:max-w-0 group-data-[collapsible=icon]:translate-x-1 group-data-[collapsible=icon]:opacity-0";
function buildSitePath(
  locale: Locale,
  teamSlug: string,
  siteSlug: string,
  section?: string,
): string {
  const base = `/${locale}/app/${teamSlug}/${siteSlug}`;
  if (!section) return base;
  return `${base}/${section}`;
}
interface SidebarSiteRowProps {
  locale: Locale;
  teamSlug: string;
  activeSiteSlug?: string;
  currentSection?: string;
  site: SidebarSiteSummary;
  trend: TeamTrafficPoint[];
  dashboardWindow: TeamDashboardWindow;
  viewsLabel: string;
  visitorsLabel: string;
  shouldRenderCharts: boolean;
  metrics?: {
    views: number;
    visitors: number;
  };
  sidebarState: "expanded" | "collapsed";
  isMobile: boolean;
}
const SidebarSiteRow = memo(function SidebarSiteRow({
  locale,
  teamSlug,
  activeSiteSlug,
  currentSection,
  site,
  trend,
  dashboardWindow,
  viewsLabel,
  visitorsLabel,
  shouldRenderCharts,
  metrics,
  sidebarState,
  isMobile,
}: SidebarSiteRowProps) {
  const isActive = Boolean(
    activeSiteSlug &&
    (site.slug === activeSiteSlug || site.id === activeSiteSlug),
  );
  const tooltipContent =
    sidebarState === "collapsed" ? (
      site.name
    ) : (
      <div className="grid min-w-24 gap-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-background/70">{viewsLabel}</span>
          <span className="font-mono font-medium tabular-nums">
            {metrics ? numberFormat(locale, metrics.views) : "—"}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-background/70">{visitorsLabel}</span>
          <span className="font-mono font-medium tabular-nums">
            {metrics ? numberFormat(locale, metrics.visitors) : "—"}
          </span>
        </div>
      </div>
    );
  const tooltipKey =
    sidebarState === "collapsed"
      ? `sidebar-site:${site.id}:collapsed`
      : `sidebar-site:${site.id}:expanded:${metrics?.views ?? "pending"}:${metrics?.visitors ?? "pending"}`;
  const hasChartData = shouldRenderCharts && trend.length > 0;
  const chartTransitionKey = useMemo(() => {
    if (!hasChartData) return "hidden";

    const trendKey = trend
      .map(({ timestampMs, views, visitors }) =>
        [timestampMs, views, visitors].join(":"),
      )
      .join("|");

    return [
      dashboardWindow.from,
      dashboardWindow.to,
      dashboardWindow.interval,
      dashboardWindow.timeZone,
      trendKey,
    ].join(":");
  }, [
    dashboardWindow.from,
    dashboardWindow.interval,
    dashboardWindow.timeZone,
    dashboardWindow.to,
    hasChartData,
    trend,
  ]);

  const siteLink = (
    <SidebarMenuButton asChild isActive={isActive} className="h-8 rounded-none">
      <Link
        href={buildSitePath(locale, teamSlug, site.slug, currentSection)}
        // The current site of the list. The link may lead to another page of it.
        aria-current={isActive ? "true" : undefined}
      >
        <SiteBrandIcon
          siteId={site.id}
          siteName={site.name}
          domain={site.domain}
          iconSrc={site.iconPath}
          size="sm"
        />
        <div className={SITE_ROW_DETAIL_CLASS}>
          <div className="min-w-0">
            <span className="block truncate text-xs">{site.name}</span>
          </div>
          <div className="min-w-0">
            <AutoTransition
              type="crossFade"
              transitionKey={chartTransitionKey}
              duration={0.2}
              className="h-4 w-full"
            >
              {hasChartData ? (
                <div className="h-4 w-full">
                  <TrafficPairBarChart
                    data={trend}
                    locale={locale}
                    timeZone={dashboardWindow.timeZone}
                    interval={dashboardWindow.interval}
                    viewsLabel={viewsLabel}
                    visitorsLabel={visitorsLabel}
                    compact
                    dataIsComplete
                  />
                </div>
              ) : (
                <div key="hidden" aria-hidden="true" className="h-4 w-full" />
              )}
            </AutoTransition>
          </div>
        </div>
      </Link>
    </SidebarMenuButton>
  );

  return isMobile ? (
    siteLink
  ) : (
    <AnalyticsTooltipTarget
      className="block"
      request={{ key: tooltipKey, content: tooltipContent }}
    >
      {siteLink}
    </AnalyticsTooltipTarget>
  );
});
export const SidebarSiteDetails = memo(function SidebarSiteDetails({
  locale,
  messages,
  teamId,
  teamSlug,
  activeSiteSlug,
  currentSection,
  sites,
  deferredSnapshot,
  loading = false,
  loadingLabel,
  labels,
  typeLabels,
}: SidebarSiteDetailsProps) {
  const { state: sidebarState, isMobile } = useSidebar();
  const { window, queryReady } = useDashboardTimeQuery();
  const [shouldRenderCharts, setShouldRenderCharts] = useState(
    isMobile || sidebarState !== "collapsed",
  );
  const teamDashboardQuery = useQuery(
    teamDashboardQueryOptions({
      teamId,
      window,
      range: window.preset,
      readDeferredSnapshot: () =>
        takeSidebarTeamSnapshot(deferredSnapshot, teamId, window),
      enabled:
        queryReady && Boolean(teamId) && sites.length > 0 && shouldRenderCharts,
    }),
  );
  const dashboardSnapshot = teamDashboardQuery.data;
  const dashboardWindow = dashboardSnapshot?.window ?? window;

  useEffect(() => {
    if (isMobile) {
      setShouldRenderCharts(true);
      return;
    }

    if (sidebarState === "collapsed") {
      setShouldRenderCharts(false);
      return;
    }

    const timeout = setTimeout(() => {
      setShouldRenderCharts(true);
    }, SIDEBAR_EXPAND_CHART_DELAY_MS);

    return () => clearTimeout(timeout);
  }, [sidebarState, isMobile]);

  const trendData = dashboardSnapshot?.data.trend;
  const siteIds = useMemo(() => sites.map((site) => site.id), [sites]);
  const siteTrendById = useMemo(
    () =>
      buildSidebarSiteTrends(
        siteIds,
        trendData,
        dashboardWindow,
        shouldRenderCharts,
      ),
    [trendData, dashboardWindow, siteIds, shouldRenderCharts],
  );

  const siteMetricsById = useMemo(
    () =>
      new Map(
        (dashboardSnapshot?.data.sites ?? []).map((site) => [
          site.id,
          {
            views: site.overview.views,
            visitors: site.overview.visitors,
          },
        ]),
      ),
    [dashboardSnapshot?.data.sites],
  );

  const groups = useMemo(() => groupProjectsByType(sites), [sites]);

  const menu = (
    <SidebarMenu aria-busy={loading}>
      <AutoTransition
        as="li"
        initial={false}
        transitionKey={loading ? "loading" : "sites"}
        duration={0.18}
        type="fade"
        presenceMode="wait"
        aria-hidden={loading ? undefined : groups.length === 0}
        className="group/menu-item relative"
      >
        {loading ? (
          <div role="status" aria-live="polite">
            <SidebarMenuButton type="button" disabled aria-label={loadingLabel}>
              <Spinner aria-hidden="true" />
              <span>{loadingLabel}</span>
            </SidebarMenuButton>
          </div>
        ) : (
          <div className="flex w-full min-w-0 flex-col gap-1">
            {groups.map(({ type, projects }) => (
              <div key={type} className="space-y-1">
                <p className="px-2 text-xs text-sidebar-foreground/65 group-data-[collapsible=icon]:sr-only">
                  {typeLabels[type].name}
                </p>
                {projects.map((site) => (
                  <SidebarSiteRow
                    key={site.id}
                    locale={locale}
                    teamSlug={teamSlug}
                    activeSiteSlug={activeSiteSlug}
                    currentSection={currentSection}
                    site={site}
                    trend={siteTrendById[site.id] ?? EMPTY_TREND}
                    dashboardWindow={dashboardWindow}
                    viewsLabel={labels.views}
                    visitorsLabel={labels.visitors}
                    shouldRenderCharts={shouldRenderCharts}
                    metrics={siteMetricsById.get(site.id)}
                    sidebarState={sidebarState}
                    isMobile={isMobile}
                  />
                ))}
              </div>
            ))}
          </div>
        )}
      </AutoTransition>
    </SidebarMenu>
  );

  return isMobile ? (
    menu
  ) : (
    <AnalyticsTimeTooltipProvider retentionMode="target" messages={messages}>
      {menu}
    </AnalyticsTimeTooltipProvider>
  );
});
