import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import {
  TRACKER_BUILD,
  TRACKER_FRAGMENTS,
} from "@insightflare/sdk-browser/fragments.generated";
import { activePlugins } from "@insightflare/sdk-config/plugin-settings";
import { planTrackerBuild } from "@insightflare/sdk-config/settings";

import { matchBlockingRules, parseBlockingRules } from "@/lib/blocking";
import {
  normalizeSiteSettingsKey,
  readSiteTrackingConfig,
} from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
import { resolveSessionWindowMinutes } from "@/lib/edge/utils";
import { sha256Hex } from "@/lib/sha256";
import { allowsPathless404 } from "@/lib/tracker-settings";
const SCRIPT_RESPONSE_CACHE_NAME = "insightflare-script-cache";
const SCRIPT_RESPONSE_CACHE_TTL_SECONDS = 10 * 60;
const MAX_SCRIPT_RESPONSE_CACHE_TTL_SECONDS = 24 * 60 * 60;
// Browsers cannot be purged, so this bounds how long a settings change waits.
const MAX_SCRIPT_BROWSER_CACHE_TTL_SECONDS = 5 * 60;
function isEUCountry(request: Request): boolean {
  const cf = (request as Request & { cf?: { isEUCountry?: boolean } }).cf;
  return Boolean(cf?.isEUCountry);
}
function responseBadRequest(message: string): Response {
  return new Response(message, { status: 400 });
}
function responseNotFound(): Response {
  return new Response("Not Found", { status: 404 });
}
function responseMethodNotAllowed(): Response {
  return new Response("Method Not Allowed", { status: 405 });
}
function responseInternalServerError(message: string): Response {
  return new Response(message, { status: 500 });
}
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
async function openEdgeCache(name: string): Promise<Cache | null> {
  const storage = openCacheStorage();
  if (!storage) return null;
  try {
    return await storage.open(name);
  } catch {
    return null;
  }
}
function determineEuMode(
  trackingStrength: "strong" | "smart" | "weak",
  requestEuMode: boolean,
): boolean {
  if (trackingStrength === "strong") return false;
  if (trackingStrength === "weak") return true;
  return requestEuMode;
}
function settingsFingerprint(input: {
  trackingStrength: "strong" | "smart" | "weak";
  trackQueryParams: boolean;
  trackHash: boolean;
  respectPrivacySignals: boolean;
  siteDomain: string;
  sessionWindowMinutes: number;
}): string {
  return [
    input.trackingStrength,
    input.trackQueryParams ? "1" : "0",
    input.trackHash ? "1" : "0",
    input.respectPrivacySignals ? "1" : "0",
    input.siteDomain,
    String(input.sessionWindowMinutes),
  ].join("|");
}
function scriptCacheKeyRequest(
  siteId: string,
  euMode: boolean,
  fingerprint: string,
): Request {
  const encodedSiteId = encodeURIComponent(siteId);
  return new Request(
    `https://insightflare.internal/__script/${encodedSiteId}?eu=${euMode ? "1" : "0"}&fp=${fingerprint}`,
  );
}
function resolveScriptCacheTtlSeconds(env: Env): number {
  const raw = Number(env.SCRIPT_CACHE_TTL_SECONDS || "");
  if (!Number.isFinite(raw) || raw <= 0) {
    return SCRIPT_RESPONSE_CACHE_TTL_SECONDS;
  }
  return Math.max(
    1,
    Math.min(MAX_SCRIPT_RESPONSE_CACHE_TTL_SECONDS, Math.floor(raw)),
  );
}
function withBrowserCache(
  response: Response,
  trackingStrength: "strong" | "smart" | "weak",
  ttlSeconds: number,
): Response {
  // A smart script differs by visitor country, which a shared cache cannot see.
  const scope = trackingStrength === "smart" ? "private" : "public";
  const maxAge = Math.min(ttlSeconds, MAX_SCRIPT_BROWSER_CACHE_TTL_SECONDS);
  const headers = new Headers(response.headers);
  headers.set("cache-control", `${scope}, max-age=${maxAge}`);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
export async function handleTrackerScriptRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "GET") {
    return responseMethodNotAllowed();
  }

  const incomingUrl = new URL(request.url);
  const submitEndpoint = /^https?:$/.test(incomingUrl.protocol)
    ? new URL("/submit", incomingUrl).href
    : undefined;
  const siteId = normalizeSiteSettingsKey(
    incomingUrl.searchParams.get("siteId"),
  );
  if (!siteId) {
    return responseBadRequest("Missing siteId");
  }

  let settings;
  try {
    settings = await readSiteTrackingConfig(env, siteId);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "site_settings_unavailable";
    return responseInternalServerError(message);
  }
  if (!settings?.siteDomain) {
    return responseNotFound();
  }

  const requestEuMode = isEUCountry(request);
  const euMode = determineEuMode(settings.trackingStrength, requestEuMode);
  const sessionWindowMinutes = resolveSessionWindowMinutes(env);
  const ttlSeconds = resolveScriptCacheTtlSeconds(env);
  const trackerFeatures = activePlugins(settings.plugins);
  const fingerprint = [
    `sdk-v7-${TRACKER_BUILD}`,
    submitEndpoint ?? "",
    JSON.stringify(trackerFeatures),
    JSON.stringify([
      settings.allowedHostnames,
      settings.domainWhitelist,
      settings.pathBlacklist,
      settings.pageUrlHookEnabled === true,
      settings.blockingRules,
      settings.botProtectionEnabled,
      settings.hostingProxyBlockingEnabled,
    ]),
    settingsFingerprint({
      ...settings,
      sessionWindowMinutes,
    }),
  ].join("|");
  const cacheKey = scriptCacheKeyRequest(
    siteId,
    euMode,
    // A long rule list must not outgrow the URL length of a cache key.
    await sha256Hex(fingerprint),
  );
  const scriptCache = await openEdgeCache(SCRIPT_RESPONSE_CACHE_NAME);
  if (scriptCache) {
    const cached = await scriptCache.match(cacheKey);
    if (cached) {
      return withBrowserCache(cached, settings.trackingStrength, ttlSeconds);
    }
  }

  const sessionWindowMs =
    Math.max(1, Math.floor(sessionWindowMinutes)) * 60 * 1000;
  let script: string;
  const notFound = trackerFeatures.notFound;
  let allowed404Paths: string[] | undefined;
  const rule = parseBlockingRules(settings);
  // A URL rewrite can hide a pathname, query or prior page/referrer from a
  // blocking rule just as a pathless observation can. Reuse that check.
  const allowsWithheldUrl = allowsPathless404(rule);
  const allowPageUrlHook =
    settings.pageUrlHookEnabled === true && allowsWithheldUrl;
  let pathless404 = false;
  if (
    notFound ||
    trackerFeatures.commerce ||
    trackerFeatures.customDom ||
    trackerFeatures.dataLayer ||
    trackerFeatures.webMcp ||
    trackerFeatures.pwa ||
    trackerFeatures.printTracking ||
    trackerFeatures.networkConnectivity ||
    trackerFeatures.anchorNavigation ||
    trackerFeatures.uiInteraction ||
    trackerFeatures.engagement ||
    trackerFeatures.elementClick ||
    trackerFeatures.elementImpression ||
    trackerFeatures.internalLinks ||
    trackerFeatures.contactLinks ||
    trackerFeatures.shareTracking ||
    trackerFeatures.fileSelection ||
    trackerFeatures.fileDownloads ||
    trackerFeatures.formInteraction ||
    trackerFeatures.clipboard ||
    trackerFeatures.htmlMedia ||
    trackerFeatures.siteSearch ||
    trackerFeatures.formField ||
    trackerFeatures.youtube ||
    trackerFeatures.vimeo
  ) {
    pathless404 = allowsWithheldUrl;
    if (rule.ok && notFound) {
      allowed404Paths = notFound.configuredPaths.filter(
        (pathname) =>
          matchBlockingRules(rule, { pathname }).fields.paths.decision ===
          "allow",
      );
    }
  }
  const plan = planTrackerBuild({
    siteId,
    ...(submitEndpoint ? { endpoint: submitEndpoint } : {}),
    settings,
    features: trackerFeatures,
    euMode,
    sessionWindowMs,
    ...(allowed404Paths ? { allowed404Paths } : {}),
    pathless404,
    allowPageUrlHook,
    allowPathlessDownloads: !!trackerFeatures.fileDownloads && pathless404,
  });
  try {
    script = assembleTracker(TRACKER_FRAGMENTS, plan.features, plan.config);
  } catch {
    return responseInternalServerError("tracker_assembly_failed");
  }
  const sdkHeader = `7; build=${TRACKER_BUILD}; features=${plan.features.join(",")}`;

  const response = new Response(script, {
    status: 200,
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": `public, max-age=${ttlSeconds}, s-maxage=${ttlSeconds}`,
      "access-control-allow-origin": "*",
      "x-insightflare-sdk": sdkHeader,
    },
  });

  if (scriptCache) {
    await scriptCache.put(cacheKey, response.clone());
  }

  return withBrowserCache(response, settings.trackingStrength, ttlSeconds);
}
