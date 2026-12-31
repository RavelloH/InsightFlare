import { handleDemoDashboards } from "@/lib/custom-dashboards/demo/store";
import {
  DEMO_SITE_PROFILES,
  DEMO_TEAMS,
  findSiteProfileByPublicSlug,
} from "@/lib/demo/data/site-profiles";
import {
  type DemoMutationMethod,
  demoPublicQueryRoute,
  isDemoLocalMutationPath,
  isDemoLocalReadPath,
} from "@/lib/demo/transport/protocol";
import {
  AnalyticsProviderRegistry,
  typedQueryProviderFor,
} from "@/lib/edge/analytics/application/provider-registry";
import { TypedQueryApplicationService } from "@/lib/edge/analytics/application/service";
import {
  type CanonicalResult,
  createQueryTime,
  parseFilterUrlForAudience,
  siteQueryContext,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  parseInterval,
  parseMockDashboardQuery,
  parseWindow,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/parsers";
import { queryErrorResponse } from "@/lib/edge/analytics/interfaces/dashboard/protocol/responses";
import {
  applyPublicQueryPolicy,
  operationForQueryRoute,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
import { teamDashboardBucketError } from "@/lib/edge/analytics/interfaces/dashboard/protocol/team-buckets";
import { bad, getRequestId, jsonResponseWith, nf } from "@/lib/response";

import { executeDemoExplore } from "./explore";
import { runDemoQuery } from "./query-execution";
import { readDemoTeamDashboardData } from "./team-query";

type DemoBrowserQueryResult = {
  readonly status: number;
  readonly payload: unknown;
};

async function resultFrom(response: Response): Promise<DemoBrowserQueryResult> {
  return {
    status: response.status,
    payload: (await response.json()) as unknown,
  };
}

async function executeTeamQuery(url: URL): Promise<DemoBrowserQueryResult> {
  const teamId = url.searchParams.get("teamId")?.trim();
  if (!teamId || !DEMO_TEAMS.some((team) => team.id === teamId)) {
    return resultFrom(nf("Team not found"));
  }
  const window = parseWindow(url);
  if (!window) return resultFrom(bad("Invalid time window"));
  const interval = parseInterval(url);
  const bucketError = teamDashboardBucketError(window, interval);
  if (bucketError) return resultFrom(bucketError);
  const allowedSiteIds = DEMO_SITE_PROFILES.filter(
    (site) => site.teamId === teamId,
  ).map((site) => site.id);
  let filters;
  try {
    filters = parseFilterUrlForAudience("private-dashboard", url);
  } catch (error) {
    return resultFrom(
      bad(error instanceof Error ? error.message : "Invalid filters"),
    );
  }
  const registry = new AnalyticsProviderRegistry().register("team-dashboard", {
    execute: async () => {
      const dashboard = readDemoTeamDashboardData({
        teamId,
        window,
        interval,
        allowedSiteIds,
      });
      return { value: dashboard.data, source: dashboard.source };
    },
  });
  const result = await new TypedQueryApplicationService().execute({
    kind: "typed-query",
    operation: "team-dashboard",
    query: {
      context: teamQueryContext(teamId, "private-dashboard", allowedSiteIds),
      time: createQueryTime(
        window.startMs,
        window.endExclusiveMs,
        window.timeZone,
        window.nowMs,
      ),
      filters,
    },
    providerRegistry: registry,
  });
  if (!result.ok) return resultFrom(queryErrorResponse(result.error));
  return resultFrom(
    jsonResponseWith(
      { requestId: getRequestId(new Request(url)) },
      { ok: true, data: result.data },
      200,
    ),
  );
}

/** Fixture-only URL, never a network request or an authorization boundary. */
export async function executeDemoBrowserQuery(
  path: string,
  method: DemoMutationMethod | "GET" = "GET",
  body?: unknown,
): Promise<DemoBrowserQueryResult> {
  let url = new URL(path, "https://demo.invalid");
  if (url.origin !== "https://demo.invalid") return resultFrom(nf());
  if (url.pathname === "/api/private/explore" && method === "POST") {
    const ids = url.searchParams.getAll("siteId");
    const siteId = ids[0] ?? "";
    if (
      ids.length !== 1 ||
      !DEMO_SITE_PROFILES.some((site) => site.id === siteId)
    )
      return resultFrom(nf("Site not found"));
    return executeDemoExplore(siteId, body);
  }
  if (
    url.pathname === "/api/private/custom-analyses/preview" &&
    method === "POST"
  ) {
    const { readDemoProjectAnalysis } =
      await import("@/lib/demo/runtime/project-analysis");
    return readDemoProjectAnalysis(url, body);
  }
  // Dashboard configuration and its referenced definitions live in the
  // same fixture-only state domain. Preserve the existing resource envelope.
  const dashboardRoute = /^\/api\/private\/dashboards(?:\/([^/]+))?$/.exec(
    url.pathname,
  );
  if (dashboardRoute) {
    let dashboardId: string | undefined;
    try {
      dashboardId = dashboardRoute[1]
        ? decodeURIComponent(dashboardRoute[1])
        : undefined;
    } catch {
      return resultFrom(bad("Invalid dashboard ID"));
    }
    if (["data", "data-batch"].includes(url.searchParams.get("view") ?? "")) {
      const { handleDemoCanvasCardData } =
        await import("@/lib/custom-dashboards/demo/store");
      const result = await handleDemoCanvasCardData({
        method,
        dashboardId,
        params: url.searchParams,
        body,
      });
      return { status: result.status, payload: result.body };
    }
    const result = handleDemoDashboards({
      method,
      dashboardId,
      teamId: url.searchParams.get("teamId") || null,
      configVersion:
        url.searchParams.get("configVersion") === "2" ? 2 : undefined,
      body,
      locale: url.searchParams.get("locale"),
    });
    return { status: result.status, payload: result.body };
  }
  if (method !== "GET" && !isDemoLocalMutationPath(url.pathname, method))
    return resultFrom(nf());
  if (url.pathname === "/api/private/team-dashboard")
    return executeTeamQuery(url);
  const publicRoute = demoPublicQueryRoute(url.pathname);
  let pathname: string;
  let siteId: string;
  if (publicRoute) {
    const policy = applyPublicQueryPolicy(url);
    if (!policy.allowed) return resultFrom(nf());
    url = policy.url;
    const profile = findSiteProfileByPublicSlug(publicRoute.slug);
    if (!profile) return resultFrom(nf("Public site not found"));
    siteId = profile.id;
    pathname = publicRoute.endpoint;
  } else {
    if (!isDemoLocalReadPath(url.pathname)) return resultFrom(nf());
    pathname = url.pathname.replace(/^\/api\/private\//, "");
    const id = url.searchParams.get("siteId")?.trim();
    if (!id) return resultFrom(bad("siteId is required"));
    if (!DEMO_SITE_PROFILES.some((site) => site.id === id))
      return resultFrom(nf("Site not found"));
    siteId = id;
  }
  const request = new Request(url, {
    method,
    ...(body !== undefined && method !== "GET"
      ? {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        }
      : {}),
  });
  if (pathname === "saved-filters" || pathname.startsWith("saved-filters/")) {
    const result = await runDemoQuery(
      { request, url, siteId },
      (payload, status) => ({ payload, status }),
    );
    return resultFrom(
      jsonResponseWith(
        { requestId: getRequestId(request) },
        result.payload as Record<string, unknown>,
        result.status,
      ),
    );
  }
  const operation = operationForQueryRoute(pathname);
  const parsed = parseMockDashboardQuery(
    url,
    siteQueryContext(
      siteId,
      publicRoute ? "public-share" : "private-dashboard",
    ),
  );
  if (!parsed.ok) return resultFrom(bad(parsed.message));
  const registry = new AnalyticsProviderRegistry().register(
    operation,
    typedQueryProviderFor(operation, async (query) => {
      const result = await runDemoQuery(
        {
          request,
          url,
          siteId,
          operation,
          canonicalQuery: query,
          resolvedScope:
            "scopePlan" in query ? query.scopePlan?.scope : undefined,
        },
        (payload, status) => ({ payload, status }),
      );
      return {
        value: result as unknown as CanonicalResult<typeof operation>,
        source: "mock" as const,
      };
    }),
  );
  const result = await new TypedQueryApplicationService().execute({
    kind: "typed-query",
    operation,
    query: parsed.query,
    providerRegistry: registry,
  });
  if (!result.ok) return resultFrom(queryErrorResponse(result.error));
  const { payload, status } = result.data as unknown as DemoBrowserQueryResult;
  const responseBody =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : { data: payload };
  // Match the HTTP JSON boundary (undefined and non-finite numbers included).
  return resultFrom(
    jsonResponseWith(
      { requestId: getRequestId(request) },
      responseBody,
      status,
    ),
  );
}
