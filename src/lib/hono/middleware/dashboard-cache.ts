import type { MiddlewareHandler } from "hono";

import {
  type DashboardCacheIdentity,
  type DashboardCacheOptions,
  withDashboardCache,
} from "@/lib/edge/analytics/composition/dashboard-cache";
import type { AppEnv } from "@/lib/hono/types";
import { executionContext, requestUrl } from "@/lib/hono/utils/context";
function cacheIdentity(
  c: Parameters<MiddlewareHandler<AppEnv>>[0],
): DashboardCacheIdentity | undefined {
  const privateSite = c.get("privateSite");
  if (privateSite) {
    return {
      scope: "private",
      tenantId: privateSite.id,
      route: c.req.path.replace(/^\/api\/private\//, ""),
    };
  }

  const publicSite = c.get("publicSite");
  if (publicSite) {
    const segments = c.req.path.split("/").filter(Boolean);
    const shareIndex = segments.indexOf("share");
    return {
      scope: "public",
      tenantId: publicSite.id,
      route:
        shareIndex >= 0
          ? segments.slice(shareIndex + 2).join("/")
          : segments.slice(2).join("/"),
    };
  }

  return undefined;
}
export interface DashboardCacheMiddlewareOptions extends DashboardCacheOptions {
  /** Skip Cache API for an explicitly requested time-sensitive response. */
  bypass?: (request: Request) => boolean;
}
export function dashboardCacheMiddleware(
  options?: DashboardCacheMiddlewareOptions,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (options?.bypass?.(c.req.raw)) {
      await next();
      return c.res;
    }
    const identity = cacheIdentity(c);
    const cacheOptions = { ...options };
    delete cacheOptions.bypass;
    const response = await withDashboardCache(
      executionContext(c),
      requestUrl(c),
      async () => {
        await next();
        return c.res;
      },
      identity
        ? { ...cacheOptions, identity, request: c.req.raw }
        : cacheOptions,
    );
    c.res = response;
    return response;
  };
}
