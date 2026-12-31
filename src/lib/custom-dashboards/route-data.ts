import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

import {
  isLayoutColumnCount,
  type LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import type { DeferredPrivateReads } from "@/lib/dashboard/client/request";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  getDashboardProfile,
  getDashboardRuntime,
} from "@/lib/dashboard/server";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import { memoizeRequestRead } from "@/lib/edge/runtime/request-read-cache";

const isDemoBuild = import.meta.env.VITE_DEMO_MODE === "1";

export interface CustomDashboardPageData {
  /**
   * JSON body of GET /api/private/dashboards/:id (the config holds open
   * records the server-function serializer cannot type), or null.
   */
  readonly detail: string | null;
  /** The period of `reads`; null when none are planned. */
  readonly window: TimeWindow | null;
  /** First-screen card reads, streamed; empty when not planned. */
  readonly reads: DeferredPrivateReads;
}

interface CustomDashboardPageInput {
  readonly dashboardId: string;
  readonly search: string;
  /** Columns of the grid in the browser that navigates here. */
  readonly columns?: LayoutColumnCount;
}

/**
 * Reads one dashboard through the same handler, session and authorization as
 * the private API, then starts the first-screen card reads for the sources the
 * viewer can read. Only the config is awaited; card reads stream. Any failure
 * degrades to the browser's normal requests. A page load runs it during SSR,
 * a navigation inside the app calls it from the browser.
 */
export const loadCustomDashboardPage = createServerFn({ method: "GET" })
  .validator((data: CustomDashboardPageInput) => {
    if (
      typeof data.dashboardId !== "string" ||
      data.dashboardId.length > 64 ||
      typeof data.search !== "string" ||
      data.search.length > 8192 ||
      (data.columns !== undefined && !isLayoutColumnCount(data.columns))
    )
      throw new Error("invalid_dashboard_page");
    return data;
  })
  .handler(async ({ data }): Promise<CustomDashboardPageData> => {
    // The demo store lives in the API route; the client reads it directly.
    if (isDemoBuild) return { detail: null, window: null, reads: {} };
    // During SSR the shell and the route ask for the same page.
    const { request } = await getDashboardRuntime();
    return memoizeRequestRead(
      request,
      JSON.stringify(["dashboard:custom-page", data.dashboardId, data.search]),
      () => readCustomDashboardPage(data),
    );
  });

/** Initial project details and first-screen cards are read under the same
 * authorized site and use the same budgets as the browser batch. */
export const loadCustomAnalysisPage = createServerFn({ method: "GET" })
  .validator((data: { siteId: string; analysisId: string; search: string }) => {
    if (
      typeof data.siteId !== "string" ||
      !data.siteId ||
      data.siteId.length > 120 ||
      typeof data.analysisId !== "string" ||
      !data.analysisId ||
      data.analysisId.length > 120 ||
      typeof data.search !== "string" ||
      data.search.length > 8192
    )
      throw new Error("invalid_analysis_page");
    return data;
  })
  .handler(async ({ data }): Promise<CustomDashboardPageData> => {
    const empty: CustomDashboardPageData = {
      detail: null,
      window: null,
      reads: {},
    };
    if (isDemoBuild) return empty;
    const runtime = await getDashboardRuntime();
    const [
      { resolveDashboardSession },
      { resolvePrivateSiteForSession },
      { runCustomAnalysisResource },
      { startCanvasDashboardReads },
    ] = await Promise.all([
      import("@/lib/edge/analytics/providers/d1/operations/team-dashboard"),
      import("@/lib/edge/auth/site-access"),
      import("@/lib/custom-dashboards/server/custom-analyses"),
      import("@/lib/custom-dashboards/server/canvas-initial-reads"),
    ]);
    const session = await resolveDashboardSession(runtime.request, runtime.env);
    if (!session) return empty;
    const url = new URL(runtime.url);
    url.searchParams.set("siteId", data.siteId);
    const site = await resolvePrivateSiteForSession(
      runtime.request,
      runtime.env,
      url,
      session,
    );
    if (site instanceof Response || site.id !== data.siteId) return empty;
    const result = await runCustomAnalysisResource(
      runtime.env,
      {
        site,
        identity: [
          "private-custom-analysis",
          session.userId,
          session.credentialVersion ?? null,
          session.systemRole,
        ],
      },
      { action: "read", id: data.analysisId },
    );
    if (!result.ok || !("config" in result.data)) return empty;
    const analysis = result.data;
    const detail = JSON.stringify(analysis);
    const search = new URLSearchParams(data.search);
    if ([...search.keys()].length) return { ...empty, detail };
    const profile = await getDashboardProfile().catch(() => null);
    return {
      ...empty,
      detail,
      ...startCanvasDashboardReads(analysis.config, runtime, {
        dashboardId: analysis.id,
        dashboardTeamId: null,
        project: { kind: "site", siteId: site.id, revision: analysis.version },
        session,
        timeZone: profile?.user.timeZone,
        columns: documentColumns(runtime.request),
        logger: currentInvocationLogger(),
      }),
    };
  });

/** A phone shows two columns. Other sizes are not known before hydration. */
function documentColumns(request: Request): LayoutColumnCount | undefined {
  const mobile = request.headers.get("sec-ch-ua-mobile");
  return mobile === "?1" ||
    (!mobile && /\bMobile\b/.test(request.headers.get("user-agent") ?? ""))
    ? 2
    : undefined;
}

async function readCustomDashboardPage(
  data: CustomDashboardPageInput,
): Promise<CustomDashboardPageData> {
  const none: CustomDashboardPageData = {
    detail: null,
    window: null,
    reads: {},
  };
  const logger = currentInvocationLogger();
  const navigation = new URL(getRequest().url).pathname.startsWith(
    "/_serverFn/",
  );
  // A fixed identifier, separate from the full page load.
  if (navigation) logger?.setRouteKey("server_function.dashboard.custom");
  // In the browser the reporting zone is settled and kept in a cookie. A page
  // load needs the account, which the shell reads at the same time.
  const profile = navigation ? null : getDashboardProfile().catch(() => null);
  const runtime = await getDashboardRuntime();
  const [
    { resolveDashboardSession },
    { handleDashboards },
    { dashboardConfigV2Schema },
    { startCanvasDashboardReads },
  ] = await Promise.all([
    import("@/lib/edge/analytics/providers/d1/operations/team-dashboard"),
    import("@/lib/custom-dashboards/server/dashboards"),
    import("@/lib/custom-dashboards/contract/config-v2"),
    import("@/lib/custom-dashboards/server/canvas-initial-reads"),
  ]);
  const session = await resolveDashboardSession(runtime.request, runtime.env);
  if (!session) return none;
  const url = new URL(
    `/api/private/dashboards/${encodeURIComponent(data.dashboardId)}`,
    runtime.url,
  );
  url.searchParams.set("configVersion", "2");
  const response = await handleDashboards(
    new Request(url, { method: "GET", headers: runtime.request.headers }),
    runtime.env,
    { session, dashboardId: data.dashboardId },
  );
  if (!response.ok) return none;
  const detail = await response.text();
  // URL filters, scope or comparison change the browser's first requests;
  // only the plain view is planned so streamed reads always match.
  const search = new URLSearchParams(data.search);
  if ([...search.keys()].some((key) => key !== "edit"))
    return { ...none, detail };
  const dashboard = (
    JSON.parse(detail) as {
      dashboard?: { config?: unknown; teamId?: string | null };
    }
  ).dashboard;
  const canvas = dashboardConfigV2Schema.safeParse(dashboard?.config);
  if (!canvas.success) return { ...none, detail };
  // The saved Canvas endpoint is the only warm-up path, including eligible
  // migrated cards. Do not also warm old fixed-browser queries.
  try {
    const started = startCanvasDashboardReads(canvas.data, runtime, {
      dashboardId: data.dashboardId,
      dashboardTeamId: dashboard?.teamId ?? null,
      session,
      timeZone: (await profile)?.user.timeZone,
      columns: data.columns ?? documentColumns(runtime.request),
      logger,
    });
    return { ...none, detail, ...started };
  } catch {
    return { ...none, detail };
  }
}
