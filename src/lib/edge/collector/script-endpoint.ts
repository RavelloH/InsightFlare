import {
  COLLECT_TOKEN_TTL_SECONDS,
  issueCollectToken,
  requestIp,
} from "@/lib/edge/auth/collect-token";
import { wantsLogDo } from "@/lib/edge/ingest/v2/selection";
import {
  normalizeSiteSettingsKey,
  readSiteTrackingConfig,
  readSiteTrackingConfigDirect,
} from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
import { resolveSessionWindowMinutes } from "@/lib/edge/utils";
import { sha256Hex } from "@/lib/sha256";
import {
  DEFAULT_TRACKER_FEATURE_SETTINGS,
  planTrackerBuild,
} from "@/lib/tracker-settings";
import { assembleTracker } from "@/tracker/next/assemble";
import {
  TRACKER_BUILD,
  TRACKER_FRAGMENTS,
} from "@/tracker/next/fragments.generated";
import { SDK_MIN as SDK_FULL } from "@/tracker/sdk.min";
import { SDK_MIN as SDK_NO_PERF } from "@/tracker/sdk.no-perf.min";
const SCRIPT_RESPONSE_CACHE_NAME = "insightflare-script-cache";
const SCRIPT_RESPONSE_CACHE_TTL_SECONDS = 10 * 60;
const SCRIPT_CACHE_VERSION = "sdk-prebuilt-v1";
/** The new wire requires LogDO and an explicit rollout. */
function servesLegacyTracker(env: Env, siteId: string): boolean {
  return env.TRACKER_SDK !== "v7" || !wantsLogDo(env, siteId);
}
const MAX_SCRIPT_RESPONSE_CACHE_TTL_SECONDS = 24 * 60 * 60;
const TRACKER_RUNTIME_CONFIG_KEY = "__insightflare_tracker_runtime_config__";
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
function applyConfigToSdk(
  template: string,
  config: {
    siteId: string;
    isEUMode: boolean;
    trackQueryParams: boolean;
    trackHash: boolean;
    ignoreDoNotTrack: boolean;
    autoTrackOutboundLinks: boolean;
    performanceSampleRate: number;
    sessionWindowMs: number;
    collectToken: string;
  },
): string {
  const assignment = `globalThis[${JSON.stringify(TRACKER_RUNTIME_CONFIG_KEY)}] = ${JSON.stringify(config)};\n`;
  const strictDirective = '"use strict";';
  return template.startsWith(strictDirective)
    ? `${strictDirective}${assignment}${template.slice(strictDirective.length)}`
    : `${assignment}${template}`;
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

  const legacy = servesLegacyTracker(env, siteId);
  const refresh = !legacy && incomingUrl.searchParams.get("if_refresh") === "1";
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
    legacy ? SCRIPT_CACHE_VERSION : `sdk-v7-${TRACKER_BUILD}`,
    legacy ? "" : JSON.stringify(trackerFeatures),
    legacy
      ? ""
      : JSON.stringify([
          settings.allowedHostnames,
          settings.domainWhitelist,
          settings.pathBlacklist,
          settings.blockingRules,
          settings.botProtectionEnabled,
          settings.hostingProxyBlockingEnabled,
        ]),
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
  let sdkHeader: string;
  let policy = "";
  if (legacy) {
    const sdkTemplate = performanceSampleRate > 0 ? SDK_FULL : SDK_NO_PERF;
    script = applyConfigToSdk(sdkTemplate, {
      siteId,
      isEUMode: euMode,
      trackQueryParams: settings.trackQueryParams,
      trackHash: settings.trackHash,
      ignoreDoNotTrack: settings.ignoreDoNotTrack,
      autoTrackOutboundLinks: settings.autoTrackOutboundLinks,
      performanceSampleRate,
      sessionWindowMs,
      collectToken,
    });
    sdkHeader = "6";
  } else {
    const plan = planTrackerBuild({
      siteId,
      collectToken,
      settings: { ...settings, performanceSampleRate },
      features: trackerFeatures,
      euMode,
      sessionWindowMs,
    });
    try {
      policy = (
        await sha256Hex(JSON.stringify([siteId, euMode, fingerprint]))
      ).slice(0, 32);
      script = assembleTracker(TRACKER_FRAGMENTS, plan.features, {
        ...plan.config,
        policy,
      });
    } catch {
      return responseInternalServerError("tracker_assembly_failed");
    }
    sdkHeader = `7; build=${TRACKER_BUILD}; features=${plan.features.join(",")}`;
  }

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
