import { hasConflictingBridgeMappings } from "@insightflare/sdk-config/settings";

import { applyBlockingRulesPatch, parseBlockingRules } from "@/lib/blocking";
import { assertIngestPathRules } from "@/lib/edge/ingest/processing/path-rules";
import type { Env } from "@/lib/edge/types";
import { compileOrdinaryEventRules } from "@/lib/ordinary-event-rules";
import {
  assertExpectedVersion,
  contentVersion,
} from "@/lib/resources/mutation/version";
import {
  DEFAULT_SITE_SCRIPT_SETTINGS,
  normalizeSiteScriptSettings,
  normalizeSiteTrackingConfig,
  type SiteScriptSettings,
  type SiteTrackingConfig,
} from "@/lib/site-settings";
import { hasInertQueryRules } from "@/lib/tracker-settings";

export class ConflictingBridgeMappingsError extends Error {
  constructor() {
    super(
      "Data Layer and Commerce mappings must use distinct sources and destinations",
    );
  }
}

export class InertQueryRulesError extends Error {
  constructor() {
    super(
      "Query parameter blocking rules need query parameters to be recorded",
    );
  }
}

export class UrlParameterPolicyUnavailableError extends Error {
  constructor() {
    super("URL parameter filtering is not available for live collection");
  }
}

const SITE_SETTINGS_CACHE_NAME = "insightflare-site-settings-cache";
const SITE_SETTINGS_CACHE_TTL_SECONDS = 60 * 60;
const SITE_SETTINGS_MAX_ID_LENGTH = 120;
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
function cacheRequestForSiteSettings(siteId: string): Request {
  return new Request(
    `https://insightflare.internal/__site-settings/${encodeURIComponent(siteId)}`,
  );
}
function cacheResponseForSiteSettings(settings: SiteTrackingConfig): Response {
  return new Response(JSON.stringify(settings), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${SITE_SETTINGS_CACHE_TTL_SECONDS}, s-maxage=${SITE_SETTINGS_CACHE_TTL_SECONDS}`,
    },
  });
}
async function readSettingsFromCache(
  siteId: string,
): Promise<SiteTrackingConfig | null> {
  const cache = await openEdgeCache(SITE_SETTINGS_CACHE_NAME);
  if (!cache) return null;
  const hit = await cache.match(cacheRequestForSiteSettings(siteId));
  if (!hit) return null;
  try {
    return normalizeSiteTrackingConfig(await hit.json());
  } catch {
    return null;
  }
}
async function writeSettingsToCache(
  siteId: string,
  settings: SiteTrackingConfig,
): Promise<void> {
  const cache = await openEdgeCache(SITE_SETTINGS_CACHE_NAME);
  if (!cache) return;
  await cache.put(
    cacheRequestForSiteSettings(siteId),
    cacheResponseForSiteSettings(settings),
  );
}
async function deleteSettingsFromCache(siteId: string): Promise<void> {
  const cache = await openEdgeCache(SITE_SETTINGS_CACHE_NAME);
  if (!cache) return;
  await cache.delete(cacheRequestForSiteSettings(siteId));
}
function siteSettingsBinding(env: Env): KVNamespace {
  if (!env.SITE_SETTINGS_KV) {
    throw new Error("SITE_SETTINGS_KV binding is missing");
  }
  return env.SITE_SETTINGS_KV;
}
export function normalizeSiteSettingsKey(input: unknown): string {
  const value = String(input ?? "").trim();
  if (!value) return "";
  return value.slice(0, SITE_SETTINGS_MAX_ID_LENGTH);
}
function serializeSiteTrackingConfig(
  settings: SiteTrackingConfig,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    siteId: settings.siteId,
    siteDomain: settings.siteDomain,
    trackingStrength: settings.trackingStrength,
    trackQueryParams: settings.trackQueryParams,
    trackHash: settings.trackHash,
    autoTrackOutboundLinks: settings.autoTrackOutboundLinks,
    respectPrivacySignals: settings.respectPrivacySignals,
  };

  if (settings.pageUrlHookEnabled !== undefined)
    payload.pageUrlHookEnabled = settings.pageUrlHookEnabled;
  const parsedBlockingRules = parseBlockingRules(settings);
  if (parsedBlockingRules.fields.domains.source !== "versioned") {
    payload.domainWhitelist = settings.domainWhitelist;
  }
  if (parsedBlockingRules.fields.paths.source !== "versioned") {
    payload.pathBlacklist = settings.pathBlacklist;
  }
  if (settings.blockingRules !== undefined) {
    payload.blockingRules = settings.blockingRules;
  }
  if (settings.ingestEventRules !== undefined)
    payload.ingestEventRules = settings.ingestEventRules;
  if (settings.ingestPathRules !== undefined) {
    payload.ingestPathRules = settings.ingestPathRules;
  }
  if (settings.trackerFeatures !== undefined) {
    payload.trackerFeatures = settings.trackerFeatures;
  }

  if (
    settings.performanceSampleRate !==
    DEFAULT_SITE_SCRIPT_SETTINGS.performanceSampleRate
  ) {
    payload.performanceSampleRate = settings.performanceSampleRate;
  }
  if (
    settings.botProtectionEnabled !==
    DEFAULT_SITE_SCRIPT_SETTINGS.botProtectionEnabled
  ) {
    payload.botProtectionEnabled = settings.botProtectionEnabled;
  }
  if (
    settings.hostingProxyBlockingEnabled !==
    DEFAULT_SITE_SCRIPT_SETTINGS.hostingProxyBlockingEnabled
  ) {
    payload.hostingProxyBlockingEnabled = settings.hostingProxyBlockingEnabled;
  }

  return payload;
}
export async function readSiteScriptSettings(
  env: Env,
  siteId: string,
): Promise<SiteScriptSettings | null> {
  const config = await readSiteTrackingConfig(env, siteId);
  if (!config) return null;
  return normalizeSiteScriptSettings(config);
}
export async function readSiteTrackingConfig(
  env: Env,
  siteId: string,
): Promise<SiteTrackingConfig | null> {
  const normalizedSiteId = normalizeSiteSettingsKey(siteId);
  if (!normalizedSiteId) return null;

  const cached = await readSettingsFromCache(normalizedSiteId);
  if (cached) return cached;

  const normalized = await readSiteTrackingConfigDirect(env, normalizedSiteId);
  if (normalized) await writeSettingsToCache(normalizedSiteId, normalized);
  return normalized;
}

/** Bypass our edge cache; Workers KV itself is still eventually consistent. */
export async function readSiteTrackingConfigDirect(
  env: Env,
  siteId: string,
): Promise<SiteTrackingConfig | null> {
  const normalizedSiteId = normalizeSiteSettingsKey(siteId);
  if (!normalizedSiteId) return null;
  const raw = await siteSettingsBinding(env).get(normalizedSiteId);
  if (raw === null) return null;
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    parsed = {};
  }
  return normalizeSiteTrackingConfig({
    ...(parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {}),
    siteId: normalizedSiteId,
  });
}

function settingsVersion(config: SiteTrackingConfig) {
  return contentVersion([config.siteId, serializeSiteTrackingConfig(config)]);
}

export async function readSiteTrackingConfigVersioned(
  env: Env,
  siteId: string,
) {
  const data = await readSiteTrackingConfigDirect(env, siteId);
  return { data, version: data ? await settingsVersion(data) : null };
}

/** Best-effort version check, not atomic CAS. */
export async function upsertSiteTrackingConfigVersioned(
  env: Env,
  siteId: string,
  input: { siteDomain?: unknown; settings?: unknown; blockingPatch?: unknown },
  expectedVersion: string,
) {
  const data = await upsertSiteTrackingConfig(
    env,
    siteId,
    input,
    expectedVersion,
  );
  return { data, version: await settingsVersion(data) };
}
/** Pure normalization shared by preview and persisted settings writes. */
export function previewSiteTrackingConfig(
  normalizedSiteId: string,
  existing: SiteTrackingConfig | null,
  input: { siteDomain?: unknown; settings?: unknown; blockingPatch?: unknown },
): SiteTrackingConfig {
  const requested = input.settings;
  if (
    requested &&
    typeof requested === "object" &&
    "urlParameterPolicy" in requested &&
    requested.urlParameterPolicy !== undefined &&
    requested.urlParameterPolicy !== false
  )
    throw new UrlParameterPolicyUnavailableError();

  let source: Record<string, unknown> = {
    ...(existing ?? {}),
    ...(input.settings && typeof input.settings === "object"
      ? Object.fromEntries(
          Object.entries(input.settings).filter(
            ([, value]) => value !== undefined,
          ),
        )
      : {}),
    siteId: normalizedSiteId,
    siteDomain: input.siteDomain ?? existing?.siteDomain ?? "",
  };
  if (
    input.settings &&
    typeof input.settings === "object" &&
    "ingestPathRules" in input.settings
  ) {
    const rules = input.settings.ingestPathRules;
    if (rules !== undefined) assertIngestPathRules(rules);
  }
  // Legacy plugin editors write the old object shape as a whole. Omission of a
  // newer plugin is not a request to disable it; explicit false still is.
  const submittedFeatures = source.trackerFeatures;
  if (
    submittedFeatures &&
    typeof submittedFeatures === "object" &&
    !Array.isArray(submittedFeatures)
  ) {
    const preserved = { ...submittedFeatures } as Record<string, unknown>;
    for (const feature of [
      "notFound",
      "commerce",
      "customDom",
      "dataLayer",
      "webMcp",
      "internalLinks",
      "contactLinks",
      "shareTracking",
      "cmp",
      "pwa",
      "printTracking",
      "networkConnectivity",
      "fileSelection",
      "outboundUrlHookTargets",
      "anchorNavigation",
      "uiInteraction",
      "engagement",
      "elementClick",
      "elementImpression",
      "htmlMedia",
      "siteSearch",
      "youtube",
      "vimeo",
    ] as const) {
      const previous = existing?.trackerFeatures?.[feature];
      if (previous !== undefined && !Object.hasOwn(submittedFeatures, feature))
        preserved[feature] = previous;
    }
    source.trackerFeatures = preserved;
  }
  const previousDownloads = existing?.trackerFeatures?.fileDownloads;
  const updated = source.trackerFeatures;
  if (
    previousDownloads !== undefined &&
    updated &&
    typeof updated === "object" &&
    !Array.isArray(updated) &&
    !Object.hasOwn(updated, "fileDownloads")
  ) {
    source.trackerFeatures = { ...updated, fileDownloads: previousDownloads };
  }
  for (const f of ["formInteraction", "clipboard", "formField"] as const) {
    const old = existing?.trackerFeatures?.[f];
    if (
      old !== undefined &&
      source.trackerFeatures &&
      typeof source.trackerFeatures === "object" &&
      !Object.hasOwn(source.trackerFeatures, f)
    )
      source.trackerFeatures = { ...source.trackerFeatures, [f]: old };
  }
  if (input.blockingPatch !== undefined) {
    source = applyBlockingRulesPatch(source, input.blockingPatch);
  }
  // Preserve historic records missing a domain until repaired. Collection and
  // script endpoints retain their fail-closed domain guards.
  const normalized = normalizeSiteTrackingConfig(source);
  if (normalized.ingestEventRules !== undefined)
    compileOrdinaryEventRules(
      normalized.ingestEventRules,
      normalized.trackerFeatures,
    );

  const submitted =
    input.settings && typeof input.settings === "object"
      ? (input.settings as Record<string, unknown>).trackerFeatures
      : undefined;
  if (
    submitted &&
    typeof submitted === "object" &&
    (Object.hasOwn(submitted, "commerce") ||
      Object.hasOwn(submitted, "dataLayer") ||
      Object.hasOwn(submitted, "customDom")) &&
    normalized.trackerFeatures &&
    hasConflictingBridgeMappings(normalized.trackerFeatures)
  )
    throw new ConflictingBridgeMappingsError();
  // Sites already in this state keep collecting and can still save other
  // settings; the settings page tells them which rules have no effect.
  const inert = (config: SiteTrackingConfig | null) =>
    !!config && hasInertQueryRules(config, parseBlockingRules(config));
  if (inert(normalized) && !inert(existing)) throw new InertQueryRulesError();
  return normalized;
}
export async function upsertSiteTrackingConfig(
  env: Env,
  siteId: string,
  input: {
    siteDomain?: unknown;
    settings?: unknown;
    blockingPatch?: unknown;
  },
  expectedVersion?: string,
): Promise<SiteTrackingConfig> {
  const normalizedSiteId = normalizeSiteSettingsKey(siteId);
  if (!normalizedSiteId) {
    throw new Error("siteId is required");
  }

  const existing = await readSiteTrackingConfigDirect(env, normalizedSiteId);
  if (expectedVersion !== undefined) {
    assertExpectedVersion(
      expectedVersion,
      existing ? await settingsVersion(existing) : null,
    );
  }
  const normalized = previewSiteTrackingConfig(
    normalizedSiteId,
    existing,
    input,
  );
  const serialized = JSON.stringify(serializeSiteTrackingConfig(normalized));
  if (
    !existing ||
    serialized !== JSON.stringify(serializeSiteTrackingConfig(existing))
  ) {
    const kv = siteSettingsBinding(env);
    await kv.put(normalizedSiteId, serialized);
  }
  await writeSettingsToCache(normalizedSiteId, normalized).catch(
    () => undefined,
  );
  return normalized;
}
export async function upsertSiteScriptSettings(
  env: Env,
  siteId: string,
  input: {
    siteDomain: unknown;
    settings?: unknown;
    blockingPatch?: unknown;
  },
): Promise<SiteScriptSettings> {
  const normalized = await upsertSiteTrackingConfig(env, siteId, input);
  return normalizeSiteScriptSettings(normalized);
}
export async function deleteSiteScriptSettings(
  env: Env,
  siteId: string,
): Promise<void> {
  const normalizedSiteId = normalizeSiteSettingsKey(siteId);
  if (!normalizedSiteId) return;
  const kv = siteSettingsBinding(env);
  await kv.delete(normalizedSiteId);
  await deleteSettingsFromCache(normalizedSiteId);
}
