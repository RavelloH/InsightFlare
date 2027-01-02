import type { PluginSettings } from "@insightflare/sdk-config/plugin-settings";
import {
  readPlugins,
  readUnversionedPlugins,
} from "@insightflare/sdk-config/plugin-settings";
import { isRevenueCurrency } from "@insightflare/sdk-core/currencies";

export type TrackingStrength = "strong" | "smart" | "weak";

export interface SiteScriptSettings {
  trackingStrength: TrackingStrength;
  trackQueryParams: boolean;
  trackHash: boolean;
  domainWhitelist: string[];
  pathBlacklist: string[];
  /** Do Not Track and Global Privacy Control, as one opt-out. */
  respectPrivacySignals: boolean;
  botProtectionEnabled: boolean;
  hostingProxyBlockingEnabled: boolean;
}

export type SiteSettingsJsonValue =
  | string
  | number
  | boolean
  | null
  | SiteSettingsJsonValue[]
  | { [key: string]: SiteSettingsJsonValue };

export interface SiteSettingsConfig extends Omit<
  SiteScriptSettings,
  "botProtectionEnabled" | "hostingProxyBlockingEnabled"
> {
  /** Legacy/raw KV values may omit newly introduced settings. */
  botProtectionEnabled?: boolean;
  /** Legacy/raw KV values may omit newly introduced settings. */
  hostingProxyBlockingEnabled?: boolean;
  /** Raw versioned rules are kept for the shared blocking parser. */
  blockingRules?: SiteSettingsJsonValue;
  /** Server-only exact aliases; never included in script settings. */
  ingestPathRules?: SiteSettingsJsonValue;
  /** Explicit owner opt-in to the precompiled page URL hook. */
  pageUrlHookEnabled?: boolean;
  /** The script runs a page's beforeSend unless this is false. Only new sites
   * start with false: an older one may rely on its hook. */
  beforeSendEnabled?: boolean;
  /** Bounded ordinary-event projection used only by trusted /submit. */
  ingestEventRules?: SiteSettingsJsonValue;
  /** Every plugin with its version, switch and configuration. */
  plugins?: PluginSettings;
  /** Revenue reports convert to this currency unless another one is chosen. */
  revenueReportCurrency?: string;
}

export interface SiteTrackingConfig extends SiteSettingsConfig {
  siteId: string;
  siteDomain: string;
  allowedHostnames: string[];
  plugins: PluginSettings;
}

export const DEFAULT_SITE_SCRIPT_SETTINGS: SiteScriptSettings = {
  trackingStrength: "smart",
  trackQueryParams: true,
  trackHash: true,
  domainWhitelist: [],
  pathBlacklist: [],
  respectPrivacySignals: false,
  botProtectionEnabled: true,
  hostingProxyBlockingEnabled: false,
};

/** What a new site starts with. */
export const DEFAULT_SITE_SETTINGS = {
  ...DEFAULT_SITE_SCRIPT_SETTINGS,
  plugins: readPlugins({}),
};

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);
export const MAX_LIST_ITEMS = 200;
const MAX_LIST_ITEM_LENGTH = 255;

function normalizeBoolean(input: unknown, fallback: boolean): boolean {
  if (typeof input === "boolean") return input;
  if (typeof input === "number") return input !== 0;
  if (typeof input === "string") {
    const normalized = input.trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
  }
  return fallback;
}

function normalizeTrackingStrength(input: unknown): TrackingStrength {
  const normalized = String(input ?? "")
    .trim()
    .toLowerCase();
  if (normalized === "strong") return "strong";
  if (normalized === "weak") return "weak";
  return "smart";
}

function normalizeSampleRate(input: unknown, fallback: number): number {
  const numeric =
    typeof input === "number"
      ? input
      : typeof input === "string"
        ? Number(input.trim())
        : NaN;
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(0, Math.min(100, Math.round(numeric * 100) / 100));
}

function splitListInput(input: unknown): string[] {
  if (Array.isArray(input)) {
    return input
      .map((item) => String(item ?? "").trim())
      .filter((item) => item.length > 0);
  }
  if (typeof input === "string") {
    return input
      .split(/[\n,]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return [];
}

function uniqueNonEmpty(values: string[]): string[] {
  const deduped = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value) continue;
    if (deduped.has(value)) continue;
    deduped.add(value);
    out.push(value);
    if (out.length >= MAX_LIST_ITEMS) break;
  }
  return out;
}

function sanitizeDomainEntry(input: string): string {
  let value = input.trim().toLowerCase();
  if (!value) return "";

  if (value.includes("://")) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return "";
    }
  } else {
    value = value.split("/")[0] ?? value;
  }

  value = value.replace(/^\.+|\.+$/g, "");
  if (!value) return "";
  if (value.includes("*")) return "";
  if (value.length > MAX_LIST_ITEM_LENGTH) return "";
  if (!/^[a-z0-9.-]+$/.test(value)) return "";
  if (!/[a-z0-9]/.test(value)) return "";
  return value;
}

export function normalizeSiteDomain(input: unknown): string {
  return sanitizeDomainEntry(String(input ?? ""));
}

function sanitizePathEntry(input: string): string {
  let value = input.trim();
  if (!value) return "";

  if (value.includes("://")) {
    try {
      value = new URL(value).pathname || "/";
    } catch {
      return "";
    }
  }

  value = value.split(/[?#]/)[0] ?? value;
  value = value.trim().replace(/\s+/g, "");
  if (!value) return "";
  if (!value.startsWith("/")) value = `/${value.replace(/^\/+/, "")}`;
  value = value.replace(/\/{2,}/g, "/");

  if (value.length > MAX_LIST_ITEM_LENGTH) return "";
  if (!/^\/[A-Za-z0-9\-._~%!$&'()+,;=:@/]*$/.test(value)) return "";
  return value;
}

export function parseDomainWhitelist(input: unknown): string[] {
  return uniqueNonEmpty(
    splitListInput(input)
      .map(sanitizeDomainEntry)
      .filter((item) => item.length > 0),
  );
}

export function parsePathBlacklist(input: unknown): string[] {
  return uniqueNonEmpty(
    splitListInput(input)
      .map(sanitizePathEntry)
      .filter((item) => item.length > 0),
  );
}

export function formatListInput(values: string[]): string {
  return values.join("\n");
}

function settingsRecord(input: unknown): Record<string, unknown> {
  const source =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  return source.tracking && typeof source.tracking === "object"
    ? { ...source, ...(source.tracking as Record<string, unknown>) }
    : source;
}

/** Stored plugins win over the older fields, which are only written so that
 * v0.8 can still read them after a rollback. */
function sitePlugins(input: unknown): PluginSettings {
  const record = settingsRecord(input);
  const { plugins } = record;
  if (plugins && typeof plugins === "object" && !Array.isArray(plugins))
    return readPlugins(plugins);
  return readUnversionedPlugins({
    trackerFeatures: record.trackerFeatures,
    outbound: normalizeBoolean(record.autoTrackOutboundLinks, false),
    sampleRate: normalizeBoolean(
      record.performanceTrackingEnabled ?? record.trackPerformance,
      true,
    )
      ? normalizeSampleRate(
          record.performanceSampleRate ?? record.performanceSamplingRate,
          100,
        )
      : 0,
  });
}

export function normalizeSiteScriptSettings(
  input: unknown,
): SiteScriptSettings {
  const record = settingsRecord(input);

  return {
    trackingStrength: normalizeTrackingStrength(
      record.trackingStrength ?? record.trackingMode,
    ),
    trackQueryParams: normalizeBoolean(
      record.trackQueryParams,
      DEFAULT_SITE_SCRIPT_SETTINGS.trackQueryParams,
    ),
    trackHash: normalizeBoolean(
      record.trackHash,
      DEFAULT_SITE_SCRIPT_SETTINGS.trackHash,
    ),
    domainWhitelist: parseDomainWhitelist(record.domainWhitelist),
    pathBlacklist: parsePathBlacklist(record.pathBlacklist),
    // Ignoring was also the former default, so a stored ignoreDoNotTrack of
    // false is a site's own choice to respect the signals. Keep it.
    respectPrivacySignals: normalizeBoolean(
      record.respectPrivacySignals,
      !normalizeBoolean(
        record.ignoreDoNotTrack ?? record.ignoreDnt,
        !DEFAULT_SITE_SCRIPT_SETTINGS.respectPrivacySignals,
      ),
    ),
    botProtectionEnabled: normalizeBoolean(
      record.botProtectionEnabled,
      DEFAULT_SITE_SCRIPT_SETTINGS.botProtectionEnabled,
    ),
    hostingProxyBlockingEnabled: normalizeBoolean(
      record.hostingProxyBlockingEnabled,
      DEFAULT_SITE_SCRIPT_SETTINGS.hostingProxyBlockingEnabled,
    ),
  };
}

export function buildAllowedHostnames(
  siteDomain: string,
  domainWhitelist: string[],
): string[] {
  return uniqueNonEmpty(
    domainWhitelist
      .map((value) => normalizeSiteDomain(value))
      .filter((value) => value.length > 0),
  );
}

export function normalizeSiteTrackingConfig(
  input: unknown,
): SiteTrackingConfig {
  const source =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  const settings = normalizeSiteScriptSettings(source);
  const siteId = String(source.siteId ?? "")
    .trim()
    .slice(0, 120);
  const siteDomain = normalizeSiteDomain(
    source.siteDomain ?? source.domain ?? source.primaryDomain,
  );

  return {
    siteId,
    siteDomain,
    allowedHostnames: buildAllowedHostnames(
      siteDomain,
      settings.domainWhitelist,
    ),
    ...settings,
    ...(source.blockingRules !== undefined
      ? { blockingRules: source.blockingRules as SiteSettingsJsonValue }
      : {}),
    ...(source.ingestEventRules !== undefined
      ? { ingestEventRules: source.ingestEventRules as SiteSettingsJsonValue }
      : {}),
    ...(source.ingestPathRules !== undefined
      ? { ingestPathRules: source.ingestPathRules as SiteSettingsJsonValue }
      : {}),
    ...(typeof source.pageUrlHookEnabled === "boolean"
      ? { pageUrlHookEnabled: source.pageUrlHookEnabled }
      : {}),
    ...(typeof source.beforeSendEnabled === "boolean"
      ? { beforeSendEnabled: source.beforeSendEnabled }
      : {}),
    ...(isRevenueCurrency(source.revenueReportCurrency)
      ? { revenueReportCurrency: source.revenueReportCurrency }
      : {}),
    plugins: sitePlugins(source),
  };
}
