// Server-authoritative tracker feature selection and per-request build plan.
//
// `trackerFeatures` is an optional site setting. Sites that never stored it
// keep exactly the collection the v6 script performed. Outbound links and web
// vitals stay governed by the existing `autoTrackOutboundLinks` and
// `performanceSampleRate` settings, so there is a single source of truth.

import type { ParsedBlockingRules } from "@/lib/blocking/contract";
import {
  isElementClickConfig,
  isElementImpressionConfig,
} from "@/lib/events/element-observations";
import {
  DEFAULT_FILE_DOWNLOADS,
  isFileDownloadConfig,
} from "@/lib/events/file-download";
import { isWebMcpConfig, type WebMcpConfig } from "@/lib/events/webmcp";
import type { SiteScriptSettings } from "@/lib/site-settings";
import type {
  DeferredConfig,
  ElementClickConfig,
  ElementImpressionConfig,
  FileDownloadConfig,
  FormCopyConfig,
  QueueConfig,
  RuntimeConfig,
  TrackerFeature,
} from "@/tracker/next/config";

import { FORM_COPY_PLUGINS, validFormCopyConfig } from "./form-copy-settings";

export const TRACKER_404_WITHHELD_PATH = "/__insightflare_path_withheld__";

/** A report without a pathname must never bypass a rule that needed that context. */
export function allowsPathless404(rules: ParsedBlockingRules): boolean {
  return (
    rules.ok &&
    rules.fields.paths.rules.length === 0 &&
    rules.fields.queryParameters.rules.length === 0 &&
    rules.fields.referrers.rules.length === 0
  );
}

/** Exact, site-local routes that itself render a known error page. */
export interface TrackerNotFoundConfig {
  configuredPaths: string[];
}

export interface TrackerFeatureSettings {
  visitor: boolean;
  hints: boolean;
  pageview: boolean;
  spa: boolean;
  lifecycle: boolean;
  click: boolean;
  form: boolean;
  debug: boolean;
  /** Omitted on legacy sites, also disabled. No runtime activation here. */
  webMcp?: false | WebMcpConfig;
  formInteraction?: false | FormCopyConfig;
  clipboard?: false | FormCopyConfig;
  notFound?: boolean | TrackerNotFoundConfig;
  fileDownloads?: boolean | FileDownloadConfig;
  elementClick?: false | ElementClickConfig;
  elementImpression?: false | ElementImpressionConfig;
  deferred: false | { max: number; ttlSeconds: number };
  queue:
    false | { batch: number; waitMs: number; retries: number; max: number };
}

/** What a v6 site collected; also the template for new sites. */
export const DEFAULT_TRACKER_FEATURE_SETTINGS: TrackerFeatureSettings = {
  visitor: true,
  hints: true,
  pageview: true,
  spa: true,
  lifecycle: true,
  click: true,
  form: true,
  debug: true,
  deferred: false,
  queue: false,
};

export const DEFAULT_DEFERRED = { max: 100, ttlSeconds: 30 * 60 } as const;
export const DEFAULT_QUEUE = {
  batch: 10,
  waitMs: 1000,
  retries: 3,
  max: 200,
} as const;

export const TRACKER_BOOLEAN_FEATURES = [
  "visitor",
  "hints",
  "pageview",
  "spa",
  "lifecycle",
  "click",
  "form",
  "debug",
] as const;

function bool(input: unknown, fallback: boolean): boolean {
  return typeof input === "boolean" ? input : fallback;
}

function int(input: unknown, fallback: number, min: number, max: number) {
  return typeof input === "number" && Number.isFinite(input)
    ? Math.max(min, Math.min(max, Math.round(input)))
    : fallback;
}

/** `true` enables with defaults, an object enables with clamped values,
 * `false` / missing / `{ enabled: false }` disables. */
function option<T extends Record<string, number>>(
  input: unknown,
  defaults: T,
  clamp: (source: Record<string, unknown>) => T,
): false | T {
  if (input === true) return { ...defaults };
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const source = input as Record<string, unknown>;
  if (source.enabled === false) return false;
  return clamp(source);
}

function isNotFoundSetting(
  value: unknown,
): value is boolean | TrackerNotFoundConfig {
  if (typeof value === "boolean") return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "configuredPaths") return false;
  const paths = (value as Record<string, unknown>).configuredPaths;
  if (!Array.isArray(paths) || paths.length > 32) return false;
  const seen = new Set<string>();
  for (const path of paths) {
    if (
      typeof path !== "string" ||
      path.length > 512 ||
      !/^\/(?:[A-Za-z0-9._~:-]+\/)*[A-Za-z0-9._~:-]*$/u.test(path) ||
      path !== path.trim() ||
      path.split("/").some((segment) => segment === "." || segment === "..") ||
      path === TRACKER_404_WITHHELD_PATH ||
      seen.has(path)
    )
      return false;
    seen.add(path);
  }
  return true;
}

export function normalizeTrackerFeatureSettings(
  input: unknown,
): TrackerFeatureSettings {
  const source =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const result = { ...DEFAULT_TRACKER_FEATURE_SETTINGS };
  for (const feature of TRACKER_BOOLEAN_FEATURES) {
    result[feature] = bool(source[feature], result[feature]);
  }
  if (Object.hasOwn(source, "notFound") && isNotFoundSetting(source.notFound)) {
    result.notFound =
      typeof source.notFound === "boolean"
        ? source.notFound
        : { configuredPaths: [...source.notFound.configuredPaths] };
  }
  if (
    typeof source.fileDownloads === "boolean" ||
    isFileDownloadConfig(source.fileDownloads)
  )
    result.fileDownloads = source.fileDownloads;
  if (source.webMcp === false) result.webMcp = false;
  if (isWebMcpConfig(source.webMcp))
    result.webMcp = { ...source.webMcp, toolKeys: [...source.webMcp.toolKeys] };
  if (
    source.elementClick === false ||
    isElementClickConfig(source.elementClick)
  )
    result.elementClick = source.elementClick;
  if (
    source.elementImpression === false ||
    isElementImpressionConfig(source.elementImpression)
  )
    result.elementImpression = source.elementImpression;
  for (const f of FORM_COPY_PLUGINS) {
    const v = source[f];
    if (validFormCopyConfig(v, f)) result[f] = v;
  }
  result.deferred = option(source.deferred, DEFAULT_DEFERRED, (value) => ({
    max: int(value.max, DEFAULT_DEFERRED.max, 1, 500),
    ttlSeconds: int(
      value.ttlSeconds,
      DEFAULT_DEFERRED.ttlSeconds,
      1,
      23 * 3600,
    ),
  }));
  result.queue = option(source.queue, DEFAULT_QUEUE, (value) => {
    const batch = int(value.batch, DEFAULT_QUEUE.batch, 1, 20);
    return {
      batch,
      waitMs: int(value.waitMs, DEFAULT_QUEUE.waitMs, 0, 30_000),
      retries: int(value.retries, DEFAULT_QUEUE.retries, 0, 5),
      max: int(value.max, DEFAULT_QUEUE.max, batch, 1000),
    };
  });
  return result;
}

/** Strict writes, tolerant reads for historical settings. */
export function isTrackerFeatureSettings(
  input: unknown,
): input is TrackerFeatureSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const source = input as Record<string, unknown>;
  const normalized = normalizeTrackerFeatureSettings(source);
  const hasNotFound = Object.hasOwn(source, "notFound");
  if (hasNotFound && !isNotFoundSetting(source.notFound)) return false;
  for (const f of FORM_COPY_PLUGINS)
    if (Object.hasOwn(source, f) && !validFormCopyConfig(source[f], f))
      return false;
  const hasDownloads = Object.hasOwn(source, "fileDownloads");
  if (
    hasDownloads &&
    typeof source.fileDownloads !== "boolean" &&
    !isFileDownloadConfig(source.fileDownloads)
  )
    return false;
  const hasWebMcp = Object.hasOwn(source, "webMcp");
  if (hasWebMcp && source.webMcp !== false && !isWebMcpConfig(source.webMcp))
    return false;
  for (const field of ["elementClick", "elementImpression"] as const)
    if (Object.hasOwn(source, field) && !Object.hasOwn(normalized, field))
      return false;
  const fieldCount =
    FORM_COPY_PLUGINS.filter((f) => Object.hasOwn(source, f)).length +
    TRACKER_BOOLEAN_FEATURES.length +
    2 +
    Number(hasNotFound) +
    Number(hasDownloads) +
    Number(hasWebMcp) +
    Number(Object.hasOwn(normalized, "elementClick")) +
    Number(Object.hasOwn(normalized, "elementImpression"));
  if (Object.keys(source).length !== fieldCount) return false;
  if (
    !TRACKER_BOOLEAN_FEATURES.every(
      (feature) => typeof source[feature] === "boolean",
    )
  )
    return false;
  for (const key of ["deferred", "queue"] as const) {
    const candidate = source[key];
    const expected = normalized[key];
    if (candidate === false) continue;
    if (
      !candidate ||
      typeof candidate !== "object" ||
      Array.isArray(candidate) ||
      !expected
    )
      return false;
    const fields = Object.entries(expected);
    const record = candidate as Record<string, unknown>;
    if (
      Object.keys(record).length !== fields.length ||
      !fields.every(([field, value]) => record[field] === value)
    )
      return false;
  }
  return true;
}

export interface TrackerBuildPlan {
  features: TrackerFeature[];
  config: RuntimeConfig;
}

/** Decide, per request, which fragments ship and with which configuration. */
export function planTrackerBuild(input: {
  siteId: string;
  collectToken: string;
  settings: Pick<
    SiteScriptSettings,
    | "trackQueryParams"
    | "trackHash"
    | "ignoreDoNotTrack"
    | "autoTrackOutboundLinks"
    | "performanceSampleRate"
  >;
  features: TrackerFeatureSettings;
  /** tracking strength forbids a client visitor id for this request */
  euMode: boolean;
  sessionWindowMs: number;
  /** Site-local 404 paths already checked against the authoritative path rules. */
  allowed404Paths?: readonly string[];
  pathless404?: boolean;
  allowPathlessDownloads?: boolean;
}): TrackerBuildPlan {
  const { settings, features: selected } = input;
  const vitals = Math.max(0, Math.min(100, settings.performanceSampleRate));
  const features: TrackerFeature[] = [];
  // EU mode: the visitor module would never store an id, so it is not shipped.
  if (selected.visitor && !input.euMode) features.push("visitor");
  if (selected.hints) features.push("hints");
  if (selected.pageview) features.push("pageview");
  if (selected.spa) features.push("spa");
  if (selected.lifecycle) features.push("lifecycle");
  if (vitals > 0) features.push("vitals");
  if (selected.click) features.push("click");
  if (selected.form) features.push("form");
  if (settings.autoTrackOutboundLinks) features.push("outbound");
  if (selected.debug) features.push("debug");
  let deferred: DeferredConfig | undefined;
  if (selected.deferred) {
    features.push("deferred");
    deferred = {
      max: selected.deferred.max,
      ttl: selected.deferred.ttlSeconds * 1000,
    };
  }
  let queue: QueueConfig | undefined;
  if (selected.queue) {
    features.push("queue");
    queue = {
      batch: selected.queue.batch,
      wait: selected.queue.waitMs,
      retries: selected.queue.retries,
      max: selected.queue.max,
    };
  }
  const notFound =
    selected.notFound && (input.allowed404Paths?.length || input.pathless404)
      ? (input.allowed404Paths ?? [])
      : undefined;
  if (notFound) features.push("notFound");
  const downloads =
    selected.fileDownloads &&
    input.allowPathlessDownloads &&
    (selected.fileDownloads === true
      ? DEFAULT_FILE_DOWNLOADS
      : selected.fileDownloads);
  if (downloads) features.push("fileDownloads");
  const webMcp =
    selected.webMcp && input.pathless404 ? selected.webMcp : undefined;
  if (webMcp) features.push("webMcp");
  const click = input.pathless404 && selected.elementClick;
  const impression = input.pathless404 && selected.elementImpression;
  if (click && click.markers.length) features.push("elementClick");
  if (impression && impression.markers.length)
    features.push("elementImpression");
  const bindings: Partial<RuntimeConfig> = {};
  for (const f of FORM_COPY_PLUGINS) {
    const v = selected[f];
    if (input.pathless404 && v && v.rules.length) {
      features.push(f);
      bindings[f] = v;
    }
  }
  return {
    features,
    config: {
      ...bindings,
      site: input.siteId,
      token: input.collectToken,
      query: settings.trackQueryParams,
      hash: settings.trackHash,
      window: input.sessionWindowMs,
      ignoreDnt: settings.ignoreDoNotTrack,
      ...(vitals > 0 ? { vitals } : {}),
      ...(queue ? { queue } : {}),
      ...(deferred ? { deferred } : {}),
      ...(downloads ? { fileDownloads: downloads } : {}),
      ...(notFound ? { notFound } : {}),
      ...(webMcp ? { webMcp } : {}),
      ...(click && click.markers.length ? { elementClick: click } : {}),
      ...(impression && impression.markers.length
        ? { elementImpression: impression }
        : {}),
      ...(notFound && input.pathless404
        ? { pathless404: TRACKER_404_WITHHELD_PATH }
        : {}),
    },
  };
}
