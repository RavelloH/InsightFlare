import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";

import { readBoundedBody } from "@/lib/api-v1";
import { executeAuthorizedExplore } from "@/lib/api-v1/analytics/explore";
import { SiteExploreQueryDtoSchema } from "@/lib/api-v1/contract/dto/explore";
import { EVENT_EXPLORE_DEADLINE_MS } from "@/lib/edge/analytics/application/event-explore-policy";
import {
  runWithAttributionBatch,
  runWithDimensionPageBatch,
  runWithFunnelBatch,
  runWithGoalBatch,
  runWithVisitReportBatch,
} from "@/lib/edge/analytics/composition";
import { withDashboardCache } from "@/lib/edge/analytics/composition/dashboard-cache";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition/edge-runtime";
import { resolveTeamDashboardScope } from "@/lib/edge/analytics/composition/ssr-query-runtime";
import {
  type AnalyticsDomainError,
  EMPTY_FILTER_DOCUMENT,
  type FilterDocument,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  executePrivateQuery,
  executePrivateTeamDashboard,
} from "@/lib/edge/analytics/interfaces/dashboard/private";
import { parseBooleanFlag } from "@/lib/edge/analytics/interfaces/dashboard/protocol/parsers";
import { notAllowed } from "@/lib/edge/analytics/interfaces/dashboard/protocol/responses";
import { DASHBOARD_QUERY_PATHS } from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
import { readPrivateSavedFilterForQuery } from "@/lib/edge/analytics/interfaces/dashboard/saved-filters";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import {
  analyticsFilterRegistry,
  normalizeFilterDocument,
  parseFilterDsl,
} from "@/lib/filter-contract";
import { attachSavedFilterScopePreference } from "@/lib/filter-contract/scope-preference";
import { dashboardCacheMiddleware } from "@/lib/hono/middleware/dashboard-cache";
import {
  requireMethodMiddleware,
  requireMethodsMiddleware,
} from "@/lib/hono/middleware/method";
import { checkOriginOrReferer } from "@/lib/hono/middleware/public-api-gate";
import { resolvePrivateSiteMiddleware } from "@/lib/hono/middleware/site";
import type { AppEnv } from "@/lib/hono/types";
import { executionContext, requestUrl } from "@/lib/hono/utils/context";
import { forb } from "@/lib/response";
const FUNNEL_PATH = "funnels";
const GOAL_PATH = "goals";
const TEAM_DASHBOARD_PATH = "team-dashboard";
function privateQuery(pathname: string) {
  return (c: Context<AppEnv>) => {
    const site = c.get("privateSite");
    if (!site) {
      throw new Error("private site context missing");
    }
    return executePrivateQuery({
      env: c.env,
      siteId: site.id,
      pathname,
      url: requestUrl(c),
      request: c.req.raw,
      dashboardMode: true,
    });
  };
}
export const privateQueryRoutes = new Hono<AppEnv>();
const PRIVATE_BATCH_MAX_BYTES = 48 * 1024;
/** Browser Explore is a session-authenticated read, not an API-key proxy.
 * Keep this POST out of the GET dashboard cache and arbitrary query batch.
 */
privateQueryRoutes.post(
  "/explore",
  resolvePrivateSiteMiddleware(),
  async (c) => {
    const request = c.req.raw;
    const deadlineMs = Date.now() + EVENT_EXPLORE_DEADLINE_MS;
    const session = c.get("session");
    const site = c.get("privateSite");
    if (!session || !site)
      throw new Error("private query authorization context missing");
    const headers = {
      "cache-control": "private, no-store",
      vary: "authorization, cookie",
    };
    const failure = (status: number, error: AnalyticsDomainError) =>
      Response.json({ ok: false, error }, { status, headers });
    const invalid = (path: string, code: string, status = 400) =>
      failure(status, { kind: "invalid-input", issues: [{ path, code }] });
    if (!checkOriginOrReferer(request))
      return failure(403, {
        kind: "capability-denied",
        capability: "same-origin",
      });
    const ids = requestUrl(c).searchParams.getAll("siteId");
    if (ids.length !== 1 || ids[0] !== site.id)
      return invalid("siteId", "invalid_site_id");
    if (
      request.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    )
      return invalid("body", "unsupported_media_type", 415);
    const encoding = request.headers.get("content-encoding");
    if (encoding && encoding.trim().toLowerCase() !== "identity")
      return invalid("body", "unsupported_media_type", 415);
    const body = await readBoundedBody(request, PRIVATE_BATCH_MAX_BYTES);
    if (!body.ok)
      return invalid(
        "body",
        body.reason === "too_large" ? "body_too_large" : "invalid_body",
        body.reason === "too_large" ? 413 : 400,
      );
    let raw: unknown;
    try {
      raw = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(body.bytes),
      );
    } catch {
      return invalid("body", "invalid_json");
    }
    const parsed = SiteExploreQueryDtoSchema.safeParse(raw);
    if (!parsed.success)
      return failure(400, {
        kind: "invalid-input",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          code: "invalid_explore_query",
        })),
      });
    const input = parsed.data;
    if (import.meta.env.VITE_DEMO_MODE === "1") {
      const { executeDemoExplore } = await import("@/lib/demo/runtime/explore");
      const result = executeDemoExplore(site.id, raw, appNow());
      return Response.json(result.payload, { status: result.status, headers });
    }
    let filters: FilterDocument = EMPTY_FILTER_DOCUMENT;
    try {
      if (input.filter?.type === "saved") {
        const stored = await readPrivateSavedFilterForQuery(
          c.env,
          site.id,
          session.userId,
          input.filter.id,
        );
        if (!stored)
          return failure(404, { kind: "not-found", resource: "site" });
        filters = attachSavedFilterScopePreference(
          parseFilterDsl(stored.filterDsl, analyticsFilterRegistry),
          stored.scopePreference,
        );
      }

      if (input.filter?.type === "dsl")
        filters = parseFilterDsl(
          input.filter.expression,
          analyticsFilterRegistry,
        );
      if (input.filter?.type === "inline")
        filters = normalizeFilterDocument(
          { version: 1, root: input.filter.expression },
          analyticsFilterRegistry,
        );
    } catch {
      return invalid("filter", "invalid_filter");
    }
    const result = await executeAuthorizedExplore({
      input,
      context: siteQueryContext(site.id, "private-dashboard"),
      authorizationIdentity: [
        "session",
        session.userId,
        session.credentialVersion ?? null,
        session.systemRole,
        site.id,
        site.canManage ?? false,
      ],
      filters,
      executor: createEdgeSiteAnalyticsRuntime({ env: c.env, siteId: site.id }),
      secrets: c.env,
      nowMs: appNow(),
      deadlineMs,
      signal: request.signal,
    });
    if (result.ok) return Response.json(result, { status: 200, headers });
    const kind = result.error.kind;
    const status =
      kind === "capability-denied"
        ? 403
        : kind === "not-found"
          ? 404
          : kind === "internal"
            ? 500
            : kind === "data-unavailable"
              ? 503
              : kind === "deadline-exceeded"
                ? 504
                : kind === "request-cancelled"
                  ? 499
                  : kind === "query-cost-exceeded" ||
                      kind === "range-not-supported"
                    ? 422
                    : 400;
    return failure(status, result.error);
  },
);
const PRIVATE_BATCH_ITEM_MAX_BYTES = 512 * 1024;
/** A map, or a report whose length depends on the number of buckets. */
const PRIVATE_BATCH_LARGE_ITEM_MAX_BYTES = 2 * 1024 * 1024;
/** Reports whose reads merge if they share the period and the filters. */
const PRIVATE_REPORT_BATCHES = [
  {
    paths: [
      "browser-trend",
      "browser-engine-trend",
      "browser-radar",
      "browser-version-breakdown",
      "browser-cross-breakdown",
      "client-dimension-trend",
      "client-cross-breakdown",
    ],
    run: runWithVisitReportBatch,
  },
  {
    paths: [
      "utm-dimension-trend",
      "utm-source",
      "utm-medium",
      "utm-campaign",
      "utm-term",
      "utm-content",
      "referrer-channel-dimension-trend",
      "referrer-radar",
      "referrer-summary",
      "overview-source-domain",
      "overview-source-channel",
    ],
    run: runWithVisitReportBatch,
  },
  {
    paths: ["attribution-report", "attribution-paths"],
    run: runWithAttributionBatch,
  },
] as const;
const PRIVATE_BATCH_MAX_ITEMS = 7;
const PRIVATE_CARD_BATCH_MAX_ITEMS = 5;
const PRIVATE_CONVERSION_BATCH_MAX_ITEMS = 4;
const PRIVATE_CARD_PATHS = new Set<string>([
  "overview-page-path",
  "overview-page-title",
  "overview-page-hostname",
  "page-query",
  "overview-source-channel",
  "overview-source-domain",
  "overview-client-browser",
  "overview-client-os-version",
  "overview-client-device-type",
  "overview-client-language",
  "overview-client-screen-size",
  "overview-geo-country",
  "overview-geo-region",
  "overview-geo-city",
  "overview-geo-continent",
  "overview-geo-timezone",
  "overview-geo-organization",
  "overview-geo-points",
]);
const PRIVATE_BATCH_PATHS = new Set<string>([
  ...PRIVATE_REPORT_BATCHES.flatMap((batch) => batch.paths),
  ...PRIVATE_CARD_PATHS,
  FUNNEL_PATH,
  "goal-summary",
]);
const privateBatchSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            path: z.string().refine((path) => PRIVATE_BATCH_PATHS.has(path)),
            query: z.string().max(8192),
          })
          .strict(),
      )
      .min(2)
      .max(PRIVATE_BATCH_MAX_ITEMS),
  })
  .strict();

/**
 * A bounded, same-site read-only pilot. Keep every child's canonical adapter,
 * validation and cache identity. Never dispatch arbitrary URLs or mutations.
 */
privateQueryRoutes.post(
  "/query-batch",
  resolvePrivateSiteMiddleware(),
  async (c) => {
    const site = c.get("privateSite");
    if (!site) throw new Error("private site context missing");
    const request = c.req.raw;
    const headers = {
      "cache-control": "private, no-store",
      vary: "authorization, cookie",
    };
    const fail = (status: 400 | 413 | 415, code: string) =>
      c.json({ ok: false, error: { code } }, status, headers);
    if (
      request.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    )
      return fail(415, "unsupported_media_type");
    const encoding = request.headers.get("content-encoding");
    if (encoding && encoding.trim().toLowerCase() !== "identity")
      return fail(415, "unsupported_media_type");
    const bounded = await readBoundedBody(request, PRIVATE_BATCH_MAX_BYTES);
    if (!bounded.ok)
      return bounded.reason === "too_large"
        ? fail(413, "body_too_large")
        : fail(400, "invalid_body");
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bounded.bytes),
      );
    } catch {
      return fail(400, "invalid_json");
    }
    const body = privateBatchSchema.safeParse(parsed);
    if (!body.success) return fail(400, "invalid_batch");
    const parentUrl = requestUrl(c);
    const firstPath = body.data.items[0]!.path;
    const conversion =
      firstPath === FUNNEL_PATH || firstPath === "goal-summary";
    const reportBatch = PRIVATE_REPORT_BATCHES.find(({ paths }) =>
      body.data.items.every(({ path }) =>
        (paths as readonly string[]).includes(path),
      ),
    );
    const items = body.data.items.map((item) => {
      const url = new URL(parentUrl);
      url.pathname = "/api/private/" + item.path;
      url.search = item.query;
      const siteIds = url.searchParams.getAll("siteId");
      const limit = Number(url.searchParams.get("limit"));
      const map = item.path === "overview-geo-points";
      if (
        siteIds.length !== 1 ||
        siteIds[0] !== site.id ||
        (conversion
          ? item.path !== firstPath ||
            url.searchParams.getAll("id").length !== 1 ||
            !url.searchParams.get("id")?.trim() ||
            url.searchParams.has("cursor")
          : !reportBatch &&
            (!PRIVATE_CARD_PATHS.has(item.path) ||
              !Number.isInteger(limit) ||
              limit < 1 ||
              limit > (map ? 5000 : 100) ||
              url.searchParams.has("liveGeoCut"))) ||
        !url.searchParams.has("from") ||
        !url.searchParams.has("to") ||
        url.searchParams.has("compare")
      )
        return null;
      return { path: item.path, url };
    });
    if (
      items.some((item) => item === null) ||
      items.length >
        (conversion
          ? PRIVATE_CONVERSION_BATCH_MAX_ITEMS
          : reportBatch
            ? PRIVATE_BATCH_MAX_ITEMS
            : PRIVATE_CARD_BATCH_MAX_ITEMS)
    )
      return fail(400, "invalid_batch_item");

    const capturedAtMs = appNow();
    const childHeaders = new Headers(request.headers);
    childHeaders.delete("content-length");
    childHeaders.delete("content-type");
    const read = async (item: (typeof items)[number]) => {
      if (!item) throw new Error("Invalid batch item");
      try {
        const child = new Request(item.url, {
          headers: childHeaders,
          signal: request.signal,
        });
        const load = () =>
          executePrivateQuery({
            env: c.env,
            siteId: site.id,
            pathname: item.path,
            url: item.url,
            request: child,
            dashboardMode: true,
            batchExecution: { capturedAtMs, signal: request.signal },
          });
        // Match the standalone GET. Funnel definitions can be edited without
        // changing the URL and do not have a versioned edge cache key.
        const response =
          item.path === FUNNEL_PATH
            ? await load()
            : await withDashboardCache(executionContext(c), item.url, load, {
                identity: {
                  scope: "private",
                  tenantId: site.id,
                  route: item.path,
                },
                request: child,
              });
        const result = await readBoundedBody(
          response,
          reportBatch || item.path === "overview-geo-points"
            ? PRIVATE_BATCH_LARGE_ITEM_MAX_BYTES
            : PRIVATE_BATCH_ITEM_MAX_BYTES,
        );
        if (!result.ok)
          return {
            status: 502,
            body: {
              ok: false,
              error: { code: "invalid_batch_response" },
            },
          };
        return {
          status: response.status,
          body: JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(result.bytes),
          ) as unknown,
        };
      } catch {
        return {
          status: 500,
          body: { ok: false, error: { code: "internal" } },
        };
      }
    };
    const results = await (firstPath === FUNNEL_PATH
      ? runWithFunnelBatch(items, read, request.signal)
      : firstPath === "goal-summary"
        ? runWithGoalBatch(items, read, request.signal)
        : reportBatch
          ? reportBatch.run(items, read, request.signal)
          : runWithDimensionPageBatch(
              () => Promise.all(items.map(read)),
              "private-dashboard",
            ));
    return c.json({ ok: true, items: results }, 200, headers);
  },
);

privateQueryRoutes.all("/team-dashboard", async (c) => {
  if (c.req.raw.method !== "GET") return notAllowed();
  const session = c.get("session");
  if (!session) {
    throw new Error("private session context missing");
  }
  const url = requestUrl(c);
  const team = await resolveTeamDashboardScope({
    request: c.req.raw,
    env: c.env,
    teamId: url.searchParams.get("teamId") || "",
    session,
  });
  if (team instanceof Response) return team;

  return withDashboardCache(
    executionContext(c),
    url,
    () =>
      executePrivateTeamDashboard({
        env: c.env,
        teamId: team.teamId,
        allowedSiteIds: team.allowedSiteIds,
        url,
      }),
    {
      identity: {
        scope: "private-team",
        tenantId: team.teamId,
        route: "team-dashboard",
        audienceId: session.userId,
        allowedSiteIds: team.allowedSiteIds,
      },
      request: c.req.raw,
    },
  );
});
privateQueryRoutes.use(
  `/${FUNNEL_PATH}`,
  requireMethodsMiddleware(["GET", "POST", "PATCH", "DELETE"]),
);
privateQueryRoutes.all(
  `/${FUNNEL_PATH}`,
  resolvePrivateSiteMiddleware(),
  async (c) => {
    const method = c.req.raw.method;
    const site = c.get("privateSite");
    if (method !== "GET" && !site?.canManage) {
      return forb(
        "Funnel mutations require team owner or admin access",
        undefined,
        c.req.raw,
      );
    }
    return privateQuery(FUNNEL_PATH)(c);
  },
);
privateQueryRoutes.use(
  `/${GOAL_PATH}`,
  requireMethodsMiddleware(["GET", "POST", "PATCH", "DELETE"]),
);
privateQueryRoutes.all(
  `/${GOAL_PATH}`,
  resolvePrivateSiteMiddleware(),
  async (c) => {
    const method = c.req.raw.method;
    const site = c.get("privateSite");
    if (method !== "GET" && !site?.canManage) {
      return forb(
        "Goal mutations require team owner or admin access",
        undefined,
        c.req.raw,
      );
    }
    return privateQuery(GOAL_PATH)(c);
  },
);
for (const path of DASHBOARD_QUERY_PATHS) {
  if (path === FUNNEL_PATH || path === TEAM_DASHBOARD_PATH) continue;
  privateQueryRoutes.use(`/${path}`, requireMethodMiddleware("GET"));
  privateQueryRoutes.all(
    `/${path}`,
    resolvePrivateSiteMiddleware(),
    dashboardCacheMiddleware(
      path === "overview"
        ? {
            bypass: (request) =>
              parseBooleanFlag(new URL(request.url), "includeViewsBaseline"),
          }
        : path === "overview-geo-points"
          ? {
              bypass: (request) =>
                parseBooleanFlag(new URL(request.url), "liveGeoCut"),
            }
          : undefined,
    ),
    privateQuery(path),
  );
}
privateQueryRoutes.use("/*", requireMethodMiddleware("GET"));
privateQueryRoutes.all(
  "/*",
  resolvePrivateSiteMiddleware(),
  dashboardCacheMiddleware(),
  (c) => {
    const pathname = requestUrl(c).pathname.replace(/^\/api\/private\//, "");
    return privateQuery(pathname)(c);
  },
);
