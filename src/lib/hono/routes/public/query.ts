import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";

import { PUBLIC_QUERY_CACHE_OPTIONS } from "@/lib/edge/analytics/composition/dashboard-cache";
import {
  jsonResponse,
  notFound,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/responses";
import {
  applyPublicQueryPolicy,
  isPublicDashboardQueryPath,
  PUBLIC_QUERY_PATHS,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
import { executePublicQuery } from "@/lib/edge/analytics/interfaces/dashboard/public";
import { dashboardCacheMiddleware } from "@/lib/hono/middleware/dashboard-cache";
import { requireMethodMiddleware } from "@/lib/hono/middleware/method";
import { resolvePublicSiteMiddleware } from "@/lib/hono/middleware/site";
import type { AppEnv } from "@/lib/hono/types";
import { requestUrl } from "@/lib/hono/utils/context";

function publicSlug(c: Context<AppEnv>): string {
  return c.req.param("slug") || "";
}

function derivePublicPathname(url: URL): string {
  const segments = url.pathname.split("/").filter(Boolean);
  const shareIndex = segments.indexOf("share");
  return shareIndex >= 0
    ? segments.slice(shareIndex + 2).join("/")
    : segments.slice(2).join("/");
}

function requireAllowedPublicQueryMiddleware(
  fixedPathname?: string,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const url = requestUrl(c);
    const pathname = fixedPathname ?? derivePublicPathname(url);
    if (
      !isPublicDashboardQueryPath(pathname) ||
      !applyPublicQueryPolicy(url).allowed
    ) {
      return notFound();
    }
    await next();
    return c.res;
  };
}

function publicQuery(pathname: string) {
  return (c: Context<AppEnv>) => {
    const site = c.get("publicSite");
    if (!site) {
      throw new Error("public site context missing");
    }
    return executePublicQuery({
      env: c.env,
      siteId: site.id,
      pathname,
      url: requestUrl(c),
      request: c.req.raw,
    });
  };
}

export const publicQueryRoutes = new Hono<AppEnv>();

publicQueryRoutes.use("/:slug/*", requireMethodMiddleware("GET"));

publicQueryRoutes.get(
  "/:slug/site",
  resolvePublicSiteMiddleware(),
  dashboardCacheMiddleware(PUBLIC_QUERY_CACHE_OPTIONS),
  (c) => {
    const site = c.get("publicSite");
    if (!site) {
      throw new Error("public site context missing");
    }
    return jsonResponse({
      ok: true,
      data: {
        slug: publicSlug(c),
        name: site.name,
        domain: site.domain,
        id: site.id,
      },
    });
  },
);

for (const path of PUBLIC_QUERY_PATHS) {
  publicQueryRoutes.get(
    `/:slug/${path}`,
    resolvePublicSiteMiddleware(),
    requireAllowedPublicQueryMiddleware(path),
    dashboardCacheMiddleware(PUBLIC_QUERY_CACHE_OPTIONS),
    publicQuery(path),
  );
}

publicQueryRoutes.all(
  "/:slug/*",
  resolvePublicSiteMiddleware(),
  requireAllowedPublicQueryMiddleware(),
  dashboardCacheMiddleware(PUBLIC_QUERY_CACHE_OPTIONS),
  (c) => publicQuery(derivePublicPathname(requestUrl(c)))(c),
);
