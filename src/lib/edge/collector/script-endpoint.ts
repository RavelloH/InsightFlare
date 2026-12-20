import { matchBlockingRules, parseBlockingRules } from "@/lib/blocking";
import {
  COLLECT_TOKEN_TTL_SECONDS,
  issueCollectToken,
  requestIp,
} from "@/lib/edge/auth/collect-token";
import {
  normalizeSiteSettingsKey,
  readSiteTrackingConfig,
  readSiteTrackingConfigDirect,
} from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
import { resolveSessionWindowMinutes } from "@/lib/edge/utils";
import { prepareUrlParameterPolicy } from "@/lib/ingest-path-rules";
import { sha256Hex } from "@/lib/sha256";
import {
  allowsPathless404,
  DEFAULT_TRACKER_FEATURE_SETTINGS,
  planTrackerBuild,
} from "@/lib/tracker-settings";
import { assembleTracker } from "@/tracker/next/assemble";
import {
  TRACKER_BUILD,
  TRACKER_FRAGMENTS,
} from "@/tracker/next/fragments.generated";
const SCRIPT_RESPONSE_CACHE_NAME = "insightflare-script-cache";
const SCRIPT_RESPONSE_CACHE_TTL_SECONDS = 10 * 60;
const MAX_SCRIPT_RESPONSE_CACHE_TTL_SECONDS = 24 * 60 * 60;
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
  ignoreDoNotTrack: boolean;
  autoTrackOutboundLinks: boolean;
  performanceSampleRate: number;
  siteDomain: string;
  sessionWindowMinutes: number;
}): string {
  return [
    input.trackingStrength,
    input.trackQueryParams ? "1" : "0",
    input.trackHash ? "1" : "0",
    input.ignoreDoNotTrack ? "1" : "0",
    input.autoTrackOutboundLinks ? "1" : "0",
    String(input.performanceSampleRate),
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
  const encodedFingerprint = encodeURIComponent(fingerprint);
  return new Request(
    `https://insightflare.internal/__script/${encodedSiteId}?eu=${euMode ? "1" : "0"}&fp=${encodedFingerprint}`,
  );
}
function resolveScriptCacheTtlSeconds(env: Env): number {
  const raw = Number(env.SCRIPT_CACHE_TTL_SECONDS || "");
  if (!Number.isFinite(raw) || raw <= 0) {
    return SCRIPT_RESPONSE_CACHE_TTL_SECONDS;
  }
  return Math.max(
    1,
    Math.min(
      MAX_SCRIPT_RESPONSE_CACHE_TTL_SECONDS,
      COLLECT_TOKEN_TTL_SECONDS,
      Math.floor(raw),
    ),
  );
}
function withPrivateNoStore(response: Response): Response {
  // The IP-scoped Worker cache may reuse this response, but clients and shared
  // CDN caches must not store the token-bearing script.
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");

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
  const siteId = normalizeSiteSettingsKey(
    incomingUrl.searchParams.get("siteId"),
  );
  if (!siteId) {
    return responseBadRequest("Missing siteId");
  }

  const refresh = incomingUrl.searchParams.get("if_refresh") === "1";
  let settings;
  try {
    settings = await (
      refresh ? readSiteTrackingConfigDirect : readSiteTrackingConfig
    )(env, siteId);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "site_settings_unavailable";
    return responseInternalServerError(message);
  }
  if (!settings?.siteDomain) {
    return responseNotFound();
  }

  const rule = parseBlockingRules(settings);
  let urlParameterPolicy;
  try {
    const configured = prepareUrlParameterPolicy(
      settings.urlParameterPolicy,
      rule,
    );
    const query = settings.trackQueryParams ? configured?.query : undefined;
    const hash = settings.trackHash ? configured?.hash : undefined;
    if (query || hash) urlParameterPolicy = { query, hash };
  } catch {
    return responseInternalServerError("tracker_assembly_failed");
  }

  const requestEuMode = isEUCountry(request);
  const euMode = determineEuMode(settings.trackingStrength, requestEuMode);
  const sessionWindowMinutes = resolveSessionWindowMinutes(env);
  const ttlSeconds = resolveScriptCacheTtlSeconds(env);
  const clientIp = requestIp(request);
  const performanceSampleRate = Math.max(
    0,
    Math.min(100, Number(settings.performanceSampleRate || 0)),
  );
  const trackerFeatures =
    settings.trackerFeatures ?? DEFAULT_TRACKER_FEATURE_SETTINGS;
  const fingerprint = [
    `sdk-v7-${TRACKER_BUILD}`,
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
    ...(urlParameterPolicy ? [JSON.stringify(urlParameterPolicy)] : []),
    settingsFingerprint({
      ...settings,
      autoTrackOutboundLinks: settings.autoTrackOutboundLinks,
      performanceSampleRate,
      sessionWindowMinutes,
    }),
  ].join("|");
  const cacheKey = scriptCacheKeyRequest(
    siteId,
    euMode,
    fingerprint + "|" + clientIp,
  );
  const scriptCache = refresh
    ? null
    : await openEdgeCache(SCRIPT_RESPONSE_CACHE_NAME);
  if (scriptCache) {
    const cached = await scriptCache.match(cacheKey);
    if (cached) {
      return withPrivateNoStore(cached);
    }
  }

  const sessionWindowMs =
    Math.max(1, Math.floor(sessionWindowMinutes)) * 60 * 1000;
  let collectToken = "";
  try {
    collectToken = await issueCollectToken({
      env,
      siteId,
      ip: clientIp,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "collect_token_unavailable";
    return responseInternalServerError(message);
  }

  let script: string;
  let policy: string;
  const notFound = trackerFeatures.notFound;
  let allowed404Paths: string[] | undefined;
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
    if (rule.ok && typeof notFound === "object") {
      allowed404Paths = notFound.configuredPaths.filter(
        (pathname) =>
          matchBlockingRules(rule, { pathname }).fields.paths.decision ===
          "allow",
      );
    }
  }
  const plan = planTrackerBuild({
    siteId,
    collectToken,
    settings: { ...settings, performanceSampleRate },
    features: trackerFeatures,
    euMode,
    sessionWindowMs,
    ...(allowed404Paths ? { allowed404Paths } : {}),
    pathless404,
    allowPageUrlHook,
    allowPathlessDownloads: !!trackerFeatures.fileDownloads && pathless404,
  });
  try {
    policy = (
      await sha256Hex(JSON.stringify([siteId, euMode, fingerprint]))
    ).slice(0, 32);
    script = assembleTracker(TRACKER_FRAGMENTS, plan.features, {
      ...plan.config,
      ...(urlParameterPolicy ? { urlParameterPolicy } : {}),
      policy,
    });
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
      ...(refresh
        ? {
            "access-control-expose-headers":
              "X-InsightFlare-Collect-Token, X-InsightFlare-Tracker-Policy",
            "x-insightflare-collect-token": collectToken,
            "x-insightflare-tracker-policy": policy,
          }
        : {}),
    },
  });

  if (scriptCache) {
    await scriptCache.put(cacheKey, response.clone());
  }

  return withPrivateNoStore(response);
}
