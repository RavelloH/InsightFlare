// Edge-cache helper for read-only dashboard and public share queries.
//
// Cache API entries are scoped by the already-authorized analytics tenant,
// not by cookies or bearer tokens. This lets authorized viewers share a
// result without allowing authentication state into the cache key.

import {
  ANALYTICS_FILTER_REGISTRY_REVISION,
  analyticsFilterRegistry,
  filterFingerprint,
  parseFilterParams,
} from "@/lib/edge/analytics/contract";
import { takeDeferredJsonResponsePayload } from "@/lib/response";
const DASHBOARD_CACHE_NAME = "insightflare-dashboard-query";
const DEFAULT_TTL_SECONDS = 60;
const PUBLIC_QUERY_CACHE_NAME = "insightflare-public-query-v2";
export const PUBLIC_QUERY_CACHE_TTL_SECONDS = 300;
const CACHE_KEY_ORIGIN = "https://analytics-cache.insightflare.internal";
const CACHE_SCHEMA_VERSION = `v2-${ANALYTICS_FILTER_REGISTRY_REVISION}`;
const PUBLIC_QUERY_CACHE_SCHEMA_VERSION = `${CACHE_SCHEMA_VERSION}-public-v2`;
const DYNAMIC_RESPONSE_FIELDS = new Set(["requestId", "timestamp"]);
export const PUBLIC_QUERY_CACHE_OPTIONS = {
  ttlSeconds: PUBLIC_QUERY_CACHE_TTL_SECONDS,
  cacheName: PUBLIC_QUERY_CACHE_NAME,
  applyCacheHeadersOnBypass: true,
  clientCacheScope: "public",
} as const;
function openCacheStorage(): CacheStorage | null {
  if (typeof globalThis !== "object" || !("caches" in globalThis)) {
    return null;
  }
  const maybeCaches = (globalThis as { caches?: CacheStorage }).caches;
  if (!maybeCaches || typeof maybeCaches.open !== "function") {
    return null;
  }
  return maybeCaches;
}
async function openEdgeCache(cacheName: string): Promise<Cache | null> {
  const storage = openCacheStorage();
  if (!storage) return null;
  try {
    return await storage.open(cacheName);
  } catch {
    return null;
  }
}
export type DashboardCacheScope = "private" | "public" | "private-team";
function cacheSchemaVersionForScope(scope?: DashboardCacheScope): string {
  return scope === "public"
    ? PUBLIC_QUERY_CACHE_SCHEMA_VERSION
    : CACHE_SCHEMA_VERSION;
}
export interface DashboardCacheIdentity {
  scope: DashboardCacheScope;
  tenantId: string;
  route: string;
  /**
   * Limits sharing to an authorized audience when a route can return a
   * subset of a tenant's sites, such as the team dashboard.
   */
  audienceId?: string;
  /**
   * Canonicalized into the cache key for team dashboards whose audience is
   * restricted to a subset of the team's sites.
   */
  allowedSiteIds?: readonly string[];
}
function allowedSiteIdsFingerprint(
  allowedSiteIds: readonly string[] | undefined,
): string | undefined {
  if (allowedSiteIds === undefined) return undefined;
  return JSON.stringify([...new Set(allowedSiteIds)].sort());
}
function semanticFilterFingerprint(url: URL): string | undefined {
  if (![...url.searchParams.keys()].some((key) => key.startsWith("filter["))) {
    return undefined;
  }
  try {
    return filterFingerprint(
      parseFilterParams(url, analyticsFilterRegistry),
      analyticsFilterRegistry,
    );
  } catch {
    // Invalid filters are handled by the query route; do not change its error path.
    return undefined;
  }
}
function sortedSearchParams(
  url: URL,
  omitKeys: ReadonlySet<string>,
  omitPredicate?: (key: string) => boolean,
): string {
  const sortedEntries = [...url.searchParams.entries()]
    .filter(([key]) => !omitKeys.has(key) && !omitPredicate?.(key))
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => {
      if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
      if (leftValue !== rightValue) return leftValue < rightValue ? -1 : 1;
      return 0;
    });
  const search = new URLSearchParams();
  for (const [key, value] of sortedEntries) {
    search.append(key, value);
  }
  return search.toString();
}
function buildCacheKeyRequest(
  url: URL,
  identity?: DashboardCacheIdentity,
): Request {
  const normalized = new URL(url.toString());
  if (!identity) {
    normalized.search = sortedSearchParams(normalized, new Set());
    return new Request(normalized.toString(), { method: "GET" });
  }

  const cacheUrl = new URL(CACHE_KEY_ORIGIN);
  const filterKey = semanticFilterFingerprint(normalized);
  cacheUrl.pathname = [
    "analytics",
    cacheSchemaVersionForScope(identity.scope),
    identity.scope,
    encodeURIComponent(identity.tenantId),
    identity.audienceId ? encodeURIComponent(identity.audienceId) : "shared",
    encodeURIComponent(identity.route),
  ].join("/");
  cacheUrl.search = sortedSearchParams(
    normalized,
    new Set(["siteId"]),
    filterKey ? (key) => key.startsWith("filter[") : undefined,
  );
  if (filterKey) cacheUrl.searchParams.set("filterFingerprint", filterKey);
  const allowedSiteIdsKey = allowedSiteIdsFingerprint(identity.allowedSiteIds);
  if (allowedSiteIdsKey !== undefined) {
    cacheUrl.searchParams.set("allowedSiteIdsFingerprint", allowedSiteIdsKey);
  }
  return new Request(cacheUrl.toString(), { method: "GET" });
}
function withCacheControlHeaders(
  response: Response,
  ttlSeconds: number,
  marker?: "HIT" | "MISS",
  scope: "private" | "public" = "private",
  cacheAgeSeconds?: number,
  cacheSchemaVersion: string = CACHE_SCHEMA_VERSION,
): Response {
  const headers = new Headers(response.headers);
  headers.delete("x-insightflare-cache-created-at");
  headers.delete("x-insightflare-cache-had-dynamic-fields");
  headers.set("cache-control", `${scope}, max-age=${ttlSeconds}`);
  if (scope === "public") {
    headers.set(
      "cache-control",
      `public, max-age=${ttlSeconds}, s-maxage=${ttlSeconds}`,
    );
  }
  // Strip per-user vary so the edge can actually share the entry.
  headers.delete("vary");
  if (marker) {
    headers.set("x-edge-cache", marker);
    headers.set("x-insightflare-cache", marker);
    headers.set("x-insightflare-cache-layer", "response");
    headers.set("x-insightflare-cache-version", cacheSchemaVersion);
  }
  if (typeof cacheAgeSeconds === "number") {
    headers.set("x-insightflare-cache-age", String(cacheAgeSeconds));
  }
  if (marker === "HIT") {
    const generatedRowsRead = headers.get("x-insightflare-d1-rows-read");
    if (generatedRowsRead) {
      headers.set("x-insightflare-cached-d1-rows-read", generatedRowsRead);
      headers.set("x-insightflare-d1-rows-read", "0");
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
export interface DashboardCacheOptions {
  ttlSeconds?: number;
  cacheName?: string;
  applyCacheHeadersOnBypass?: boolean;
  clientCacheScope?: "private" | "public";
  identity?: DashboardCacheIdentity;
  request?: Request;
  /** Internal SSR-only consumer: materialize a deferred JSON object directly
   * as canonical JSON. Never use when an HTTP response needs request metadata. */
  canonicalDeferredJson?: boolean;
}
function cacheCreatedAt(response: Response): number | null {
  const value = Number(response.headers.get("x-insightflare-cache-created-at"));
  return Number.isFinite(value) && value > 0 ? value : null;
}
function cacheAgeSeconds(response: Response): number | undefined {
  const createdAt = cacheCreatedAt(response);
  if (!createdAt) return undefined;
  return Math.max(0, Math.floor((Date.now() - createdAt) / 1000));
}
async function removeDynamicResponseFields(response: Response): Promise<{
  response: Response;
  hadDynamicFields: boolean;
}> {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    return { response, hadDynamicFields: false };
  }

  try {
    const payload = (await response.json()) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { response, hadDynamicFields: false };
    }
    const source = payload as Record<string, unknown>;
    const hadDynamicFields = [...DYNAMIC_RESPONSE_FIELDS].some((key) =>
      Object.hasOwn(source, key),
    );
    const sanitized = Object.fromEntries(
      Object.entries(source).filter(
        ([key]) => !DYNAMIC_RESPONSE_FIELDS.has(key),
      ),
    );
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return {
      response: new Response(JSON.stringify(sanitized), {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
      hadDynamicFields,
    };
  } catch {
    return { response, hadDynamicFields: false };
  }
}
async function addDynamicResponseFields(
  response: Response,
  request: Request | undefined,
): Promise<Response> {
  if (!request) return response;
  if (response.headers.get("x-insightflare-cache-had-dynamic-fields") !== "1") {
    return response;
  }
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) return response;

  try {
    const payload = (await response.json()) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return response;
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(
      JSON.stringify({
        ...(payload as Record<string, unknown>),
        requestId:
          request.headers.get("cf-ray") ||
          request.headers.get("x-request-id") ||
          crypto.randomUUID().slice(0, 12),
        timestamp: new Date().toISOString(),
      }),
      {
        status: response.status,
        statusText: response.statusText,
        headers,
      },
    );
  } catch {
    return response;
  }
}
async function cacheStorageResponse(
  response: Response,
  ttlSeconds: number,
  canonical?: { hadDynamicFields: boolean },
): Promise<Response> {
  const sanitized = canonical
    ? { response, ...canonical }
    : await removeDynamicResponseFields(response);
  const headers = new Headers(sanitized.response.headers);
  headers.set("x-insightflare-cache-created-at", String(Date.now()));
  if (sanitized.hadDynamicFields) {
    headers.set("x-insightflare-cache-had-dynamic-fields", "1");
  }
  headers.set(
    "cache-control",
    `public, max-age=${ttlSeconds}, s-maxage=${ttlSeconds}`,
  );
  headers.delete("vary");
  return new Response(sanitized.response.body, {
    status: sanitized.response.status,
    statusText: sanitized.response.statusText,
    headers,
  });
}
/**
 * Wraps a response generator with edge cache lookup. The generator is only
 * invoked on cache miss. Successful (HTTP 2xx) responses are stored back into
 * the cache with internal public cache headers so the Cloudflare Cache API can
 * reuse the entry. Client-facing responses default to private cache headers;
 * public share routes opt into public headers. Non-2xx responses bypass the
 * cache entirely so error pages never poison the cache.
 */
export async function withDashboardCache(
  ctx: ExecutionContext | undefined,
  url: URL,
  generate: () => Promise<Response>,
  options: DashboardCacheOptions = {},
): Promise<Response> {
  const ttlSeconds = Math.max(
    1,
    Math.floor(options.ttlSeconds ?? DEFAULT_TTL_SECONDS),
  );
  const clientCacheScope = options.clientCacheScope ?? "private";
  const cacheSchemaVersion = cacheSchemaVersionForScope(
    options.identity?.scope ?? clientCacheScope,
  );
  // Only the explicitly opted-in internal consumer may request a bodyless
  // response from its producer. Materialize once, before returning or caching.
  const generateFresh = async () => {
    const response = await generate();
    if (!options.canonicalDeferredJson || options.request || !response.ok)
      return { fresh: response };
    const payload = takeDeferredJsonResponsePayload(response);
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      return { fresh: response };
    const source = payload as Record<string, unknown>;
    const hadDynamicFields = [...DYNAMIC_RESPONSE_FIELDS].some((key) =>
      Object.hasOwn(source, key),
    );
    const sanitized = Object.fromEntries(
      Object.entries(source).filter(
        ([key]) => !DYNAMIC_RESPONSE_FIELDS.has(key),
      ),
    );
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return {
      fresh: new Response(JSON.stringify(sanitized), {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
      canonical: { hadDynamicFields },
    };
  };
  const cache = await openEdgeCache(options.cacheName ?? DASHBOARD_CACHE_NAME);
  if (!cache) {
    const { fresh } = await generateFresh();
    if (options.applyCacheHeadersOnBypass && fresh.ok) {
      return withCacheControlHeaders(
        fresh,
        ttlSeconds,
        undefined,
        clientCacheScope,
        undefined,
        cacheSchemaVersion,
      );
    }
    return fresh;
  }
  const cacheKey = buildCacheKeyRequest(url, options.identity);

  try {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const materialized = await addDynamicResponseFields(
        cached,
        options.request,
      );
      return withCacheControlHeaders(
        materialized,
        ttlSeconds,
        "HIT",
        clientCacheScope,
        cacheAgeSeconds(cached),
        cacheSchemaVersion,
      );
    }
  } catch {
    // Fall through to fresh generation on cache read failure.
  }

  const { fresh, canonical } = await generateFresh();
  if (!fresh.ok) {
    return fresh;
  }

  const cacheable = await cacheStorageResponse(
    fresh.clone(),
    ttlSeconds,
    canonical,
  );
  const putPromise = cache.put(cacheKey, cacheable).catch(() => undefined);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(putPromise);
  }

  return withCacheControlHeaders(
    fresh,
    ttlSeconds,
    "MISS",
    clientCacheScope,
    undefined,
    cacheSchemaVersion,
  );
}
