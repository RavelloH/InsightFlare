import type { Context } from "hono";

import { jsonError } from "@/lib/api-v1";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { AppEnv } from "@/lib/hono/types";

export function principal(c: Context<AppEnv>): ApiKeyPrincipal {
  const value = c.get("apiPrincipal");
  if (!value) {
    throw new Error("api principal context missing");
  }
  return value;
}

export function resourceNotFound(c: Context<AppEnv>): Response {
  return jsonError(
    "resource_not_found",
    "Resource not found",
    404,
    undefined,
    c.req.raw,
  );
}

export function withProjectId(
  c: Context<AppEnv>,
  handler: (projectId: string) => Promise<Response>,
): Promise<Response> | Response {
  const projectId = c.req.param("projectId");
  if (!projectId) return resourceNotFound(c);
  return handler(projectId);
}

export function withSiteId(
  c: Context<AppEnv>,
  handler: (siteId: string) => Promise<Response>,
): Promise<Response> | Response {
  const siteId = c.req.param("siteId");
  if (!siteId) return resourceNotFound(c);
  return handler(siteId);
}

/** Only internally dispatched batch children receive the parent's clock. */
export function apiQueryCapturedAtMs(c: Context<AppEnv>): number {
  return c.get("apiBatchCapturedAtMs") ?? Date.now();
}
