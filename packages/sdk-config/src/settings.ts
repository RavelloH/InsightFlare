// Server-authoritative tracker feature selection and per-request build plan.
//
// `trackerFeatures` is an optional site setting. Sites that never stored it
// keep exactly the collection the v6 script performed. Outbound links and web
// vitals stay governed by the existing `autoTrackOutboundLinks` and
// `performanceSampleRate` settings, so there is a single source of truth.
import { LINK_PLUGINS } from "@insightflare/sdk-core/link-observations";
import { REMOTE_MEDIA } from "@insightflare/sdk-core/media";

import type { AnchorConfig, UiConfig } from "./anchor-ui";
import { validAnchor, validUi } from "./anchor-ui";
import type { CommerceConfig } from "./commerce-bridge";
import { validCommerce } from "./commerce-bridge";
import type { CustomDomConfig } from "./custom-dom";
import { validCustomDom } from "./custom-dom";
import type { DataLayerConfig } from "./data-layer";
import { validDataLayer } from "./data-layer";
import type {
  ElementClickConfig,
  ElementImpressionConfig,
} from "./element-observations";
import {
  isElementClickConfig,
  isElementImpressionConfig,
} from "./element-observations";
import type { EngagementConfig } from "./engagement";
import { validEngagementConfig } from "./engagement";
import type { FileDownloadConfig } from "./file-download";
import { DEFAULT_FILE_DOWNLOADS, isFileDownloadConfig } from "./file-download";
import { isFileSelectionSetting } from "./file-selection";
import type { FormCopyConfig } from "./form-copy-settings";
import { FORM_COPY_PLUGINS, validFormCopyConfig } from "./form-copy-settings";
import { validLinkSettings } from "./link-observations";
import type { HtmlMediaConfig } from "./media";
import { isHtmlMediaConfig, isRemoteMediaConfig } from "./media";
import { validOutboundUrlTargets } from "./outbound-url-hook";
import type { TrackerFeature } from "./plugins";
import { TRACKER_FEATURE_DEPENDENCIES } from "./plugins";
import type { NetworkConfig, PrintConfig } from "./print-network";
import { validNetworkConfig, validPrintConfig } from "./print-network";
import type {
  CmpConfig,
  DeferredConfig,
  QueueConfig,
  RuntimeConfig,
} from "./runtime";
import type { SiteSearchConfig } from "./site-search";
import { isSiteSearchConfig } from "./site-search";
import type { WebMcpConfig } from "./webmcp";
import { isWebMcpConfig } from "./webmcp";

export const TRACKER_404_WITHHELD_PATH = "/__insightflare_path_withheld__";

/** Installed but not shipped while blocking rules need a withheld URL. Not
 * found keeps running for the paths it was given. */
export function pausedByBlockingRules(
  feature: TrackerFeature,
  features: TrackerFeatureSettings,
): boolean {
  const { notFound } = features;
  if (feature === "notFound")
    return !(typeof notFound === "object" && notFound.configuredPaths.length);
  return TRACKER_FEATURE_DEPENDENCIES[feature].includes("observation");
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
  htmlMedia?: false | HtmlMediaConfig;
  cmp?: false | CmpConfig;
  commerce?: false | CommerceConfig;
  customDom?: false | CustomDomConfig;
  dataLayer?: false | DataLayerConfig;
  pwa?: boolean;
  printTracking?: false | PrintConfig;
  networkConnectivity?: false | NetworkConfig;
  youtube?: false | HtmlMediaConfig;
  vimeo?: false | HtmlMediaConfig;
  engagement?: false | EngagementConfig;
  webMcp?: false | WebMcpConfig;
  formInteraction?: false | FormCopyConfig;
  clipboard?: false | FormCopyConfig;
  formField?: false | FormCopyConfig;
  notFound?: boolean | TrackerNotFoundConfig;
  internalLinks?: false | NonNullable<RuntimeConfig["internalLinks"]>;
  contactLinks?: false | NonNullable<RuntimeConfig["contactLinks"]>;
  shareTracking?: false | NonNullable<RuntimeConfig["shareTracking"]>;
  fileSelection?: false | NonNullable<RuntimeConfig["fileSelection"]>;
  fileDownloads?: boolean | FileDownloadConfig;
  /** Independent of the plugin switch; null marks invalid stored policy. */
  outboundUrlHookTargets?: string[] | null;
  anchorNavigation?: false | AnchorConfig;
  uiInteraction?: false | UiConfig;
  elementClick?: false | ElementClickConfig;
  elementImpression?: false | ElementImpressionConfig;
  siteSearch?: false | SiteSearchConfig;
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

export const DEFAULT_CMP: CmpConfig = {
  provider: "explicit",
  category: "analytics",
  timeoutMs: 10000,
};

function isCmp(value: unknown): value is CmpConfig {
  const c = value as Partial<CmpConfig> | null;
  return (
    !!c &&
    Object.keys(c).length === 3 &&
    c.provider === "explicit" &&
    typeof c.category === "string" &&
    /^[a-z][a-z0-9_-]{0,39}$/.test(c.category) &&
    typeof c.timeoutMs === "number" &&
    Number.isInteger(c.timeoutMs) &&
    c.timeoutMs >= 0 &&
    c.timeoutMs <= 300000
  );
}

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
  for (const f of LINK_PLUGINS)
    if (source[f] === false || validLinkSettings(f, source[f]))
      Object.assign(result, { [f]: source[f] });
  if (isFileSelectionSetting(source.fileSelection))
    result.fileSelection = source.fileSelection;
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
  if (Object.hasOwn(source, "outboundUrlHookTargets"))
    result.outboundUrlHookTargets = validOutboundUrlTargets(
      source.outboundUrlHookTargets,
    )
      ? [...source.outboundUrlHookTargets]
      : null;
  for (const provider of REMOTE_MEDIA) {
    const c = source[provider];
    if (c === false) result[provider] = false;
    if (isRemoteMediaConfig(c))
      result[provider] = {
        ...c,
        mediaKeys: [...c.mediaKeys],
        mediaTypes: ["video"],
        milestones: [...c.milestones],
      };
  }
  if (source.htmlMedia === false) result.htmlMedia = false;
  if (isHtmlMediaConfig(source.htmlMedia)) {
    const c = source.htmlMedia;
    result.htmlMedia = {
      mediaKeys: [...c.mediaKeys],
      mediaTypes: [...c.mediaTypes],
      milestones: [...c.milestones],
      reportPause: c.reportPause,
    };
  }
  if (source.cmp === false || isCmp(source.cmp)) result.cmp = source.cmp;
  if (source.commerce === false || validCommerce(source.commerce))
    result.commerce = source.commerce;
  if (source.customDom === false || validCustomDom(source.customDom))
    result.customDom = source.customDom;
  if (source.dataLayer === false || validDataLayer(source.dataLayer))
    result.dataLayer = source.dataLayer;
  if (typeof source.pwa === "boolean") result.pwa = source.pwa;
  if (source.printTracking === false || validPrintConfig(source.printTracking))
    result.printTracking = source.printTracking;
  if (
    source.networkConnectivity === false ||
    validNetworkConfig(source.networkConnectivity)
  )
    result.networkConnectivity = source.networkConnectivity;
  if (source.anchorNavigation === false || validAnchor(source.anchorNavigation))
    result.anchorNavigation = source.anchorNavigation;
  if (source.uiInteraction === false || validUi(source.uiInteraction))
    result.uiInteraction = source.uiInteraction;
  if (source.engagement === false || validEngagementConfig(source.engagement))
    result.engagement = source.engagement;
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
  if (source.siteSearch === false || isSiteSearchConfig(source.siteSearch))
    result.siteSearch = source.siteSearch;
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

/** Explicit adapters must not map overlapping source actions or ordinary destinations. */
export function hasConflictingBridgeMappings(
  features: Pick<
    TrackerFeatureSettings,
    "commerce" | "dataLayer" | "customDom"
  >,
): boolean {
  const c = features.commerce,
    d = features.dataLayer;
  const destinations = c ? Object.values(c.targets) : [];
  if (
    c &&
    d &&
    d.rules.some(
      (r) =>
        Object.prototype.hasOwnProperty.call(c.targets, r.source) ||
        destinations.includes(r.target),
    )
  )
    return true;
  if (!features.customDom) return false;
  const targets = new Set([
    ...destinations,
    ...(d ? d.rules.map((r) => r.target) : []),
  ]);
  return features.customDom.rules.some((r) => targets.has(r.target));
}

/** Strict writes, tolerant reads for historical settings. */
export function isTrackerFeatureSettings(
  input: unknown,
): input is TrackerFeatureSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const source = input as Record<string, unknown>;
  const normalized = normalizeTrackerFeatureSettings(source);
  if (
    Object.hasOwn(source, "commerce") &&
    !Object.hasOwn(normalized, "commerce")
  )
    return false;
  if (hasConflictingBridgeMappings(normalized)) return false;
  if (
    Object.hasOwn(source, "customDom") &&
    !Object.hasOwn(normalized, "customDom")
  )
    return false;
  const hasNotFound = Object.hasOwn(source, "notFound");
  if (hasNotFound && !isNotFoundSetting(source.notFound)) return false;
  for (const f of FORM_COPY_PLUGINS)
    if (Object.hasOwn(source, f) && !validFormCopyConfig(source[f], f))
      return false;
  for (const f of LINK_PLUGINS)
    if (Object.hasOwn(source, f) && !Object.hasOwn(normalized, f)) return false;
  const hasFileSelection = Object.hasOwn(source, "fileSelection");
  if (hasFileSelection && !isFileSelectionSetting(source.fileSelection))
    return false;
  const hasOutboundTargets = Object.hasOwn(source, "outboundUrlHookTargets");
  if (
    hasOutboundTargets &&
    !validOutboundUrlTargets(source.outboundUrlHookTargets)
  )
    return false;
  const hasDownloads = Object.hasOwn(source, "fileDownloads");
  if (
    hasDownloads &&
    typeof source.fileDownloads !== "boolean" &&
    !isFileDownloadConfig(source.fileDownloads)
  )
    return false;
  const hasHtmlMedia = Object.hasOwn(source, "htmlMedia");
  if (
    hasHtmlMedia &&
    source.htmlMedia !== false &&
    !isHtmlMediaConfig(source.htmlMedia)
  )
    return false;
  if (
    Object.hasOwn(source, "dataLayer") &&
    !Object.hasOwn(normalized, "dataLayer")
  )
    return false;
  for (const f of ["printTracking", "networkConnectivity"] as const)
    if (Object.hasOwn(source, f) && !Object.hasOwn(normalized, f)) return false;
  if (
    Object.hasOwn(source, "engagement") &&
    !Object.hasOwn(normalized, "engagement")
  )
    return false;
  const hasWebMcp = Object.hasOwn(source, "webMcp");
  if (hasWebMcp && source.webMcp !== false && !isWebMcpConfig(source.webMcp))
    return false;
  for (const field of [
    "elementClick",
    "elementImpression",
    "anchorNavigation",
    "uiInteraction",
  ] as const)
    if (Object.hasOwn(source, field) && !Object.hasOwn(normalized, field))
      return false;
  const hasSiteSearch = Object.hasOwn(source, "siteSearch");
  if (
    hasSiteSearch &&
    source.siteSearch !== false &&
    !isSiteSearchConfig(source.siteSearch)
  )
    return false;
  for (const provider of REMOTE_MEDIA)
    if (
      Object.hasOwn(source, provider) &&
      source[provider] !== false &&
      !isRemoteMediaConfig(source[provider])
    )
      return false;
  const fieldCount =
    REMOTE_MEDIA.filter((p) => Object.hasOwn(source, p)).length +
    FORM_COPY_PLUGINS.filter((f) => Object.hasOwn(source, f)).length +
    TRACKER_BOOLEAN_FEATURES.length +
    2 +
    Number(hasNotFound) +
    LINK_PLUGINS.filter((f) => Object.hasOwn(source, f)).length +
    Number(hasFileSelection) +
    Number(hasDownloads) +
    Number(hasOutboundTargets) +
    Number(Object.hasOwn(normalized, "cmp")) +
    Number(hasWebMcp) +
    Number(hasHtmlMedia) +
    Number(Object.hasOwn(normalized, "commerce")) +
    Number(Object.hasOwn(normalized, "customDom")) +
    Number(Object.hasOwn(normalized, "dataLayer")) +
    Number(typeof source.pwa === "boolean") +
    Number(Object.hasOwn(normalized, "printTracking")) +
    Number(Object.hasOwn(normalized, "networkConnectivity")) +
    Number(Object.hasOwn(normalized, "anchorNavigation")) +
    Number(Object.hasOwn(normalized, "uiInteraction")) +
    Number(Object.hasOwn(normalized, "engagement")) +
    Number(Object.hasOwn(normalized, "elementClick")) +
    Number(Object.hasOwn(normalized, "elementImpression")) +
    Number(hasSiteSearch);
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

/** The site settings a build depends on; the application passes its own record. */
export interface TrackerSiteSettings {
  trackQueryParams: boolean;
  trackHash: boolean;
  respectPrivacySignals: boolean;
  autoTrackOutboundLinks: boolean;
  performanceSampleRate: number;
}

export interface TrackerBuildPlan {
  features: TrackerFeature[];
  config: RuntimeConfig;
}

/** Decide, per request, which fragments ship and with which configuration. */
export function planTrackerBuild(input: {
  siteId: string;
  collectToken: string;
  settings: TrackerSiteSettings;
  features: TrackerFeatureSettings;
  /** tracking strength forbids a client visitor id for this request */
  euMode: boolean;
  sessionWindowMs: number;
  /** Site-local 404 paths already checked against the authoritative path rules. */
  allowed404Paths?: readonly string[];
  pathless404?: boolean;
  allowPageUrlHook?: boolean;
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
  const requestedOutbound = selected.outboundUrlHookTargets;
  const outboundUrlHookTargets =
    settings.autoTrackOutboundLinks &&
    input.allowPageUrlHook &&
    requestedOutbound?.length
      ? requestedOutbound
      : undefined;
  // Do not fall back to raw collection while configured strict mode is paused.
  if (
    settings.autoTrackOutboundLinks &&
    (outboundUrlHookTargets ||
      (requestedOutbound !== null && !requestedOutbound?.length))
  )
    features.push("outbound");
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
  if (selected.cmp) features.push("cmp");
  const commerce = input.pathless404 && selected.commerce;
  if (commerce) features.push("commerce");
  const customDom = input.pathless404 && selected.customDom;
  if (customDom) features.push("customDom");
  const dataLayer = input.pathless404 && selected.dataLayer;
  if (dataLayer) features.push("dataLayer");
  const webMcp =
    selected.webMcp && input.pathless404 ? selected.webMcp : undefined;
  if (selected.pwa && input.pathless404) features.push("pwa");
  const printTracking = input.pathless404 && selected.printTracking;
  const networkConnectivity = input.pathless404 && selected.networkConnectivity;
  if (printTracking) features.push("printTracking");
  if (networkConnectivity) features.push("networkConnectivity");
  const engagement = input.pathless404 && selected.engagement;
  if (engagement) features.push("engagement");
  if (webMcp) features.push("webMcp");
  const anchorNavigation = input.pathless404 && selected.anchorNavigation,
    uiInteraction = input.pathless404 && selected.uiInteraction;
  if (anchorNavigation) features.push("anchorNavigation");
  if (uiInteraction) features.push("uiInteraction");
  const click = input.pathless404 && selected.elementClick;
  const impression = input.pathless404 && selected.elementImpression;
  if (click && click.markers.length) features.push("elementClick");
  if (impression && impression.markers.length)
    features.push("elementImpression");
  const bindings: Partial<RuntimeConfig> = {};
  for (const f of LINK_PLUGINS)
    if (input.pathless404 && selected[f]) {
      features.push(f);
      Object.assign(bindings, { [f]: selected[f] });
    }
  if (
    input.pathless404 &&
    selected.fileSelection &&
    selected.fileSelection.rules.length
  ) {
    features.push("fileSelection");
    bindings.fileSelection = selected.fileSelection;
  }
  for (const f of FORM_COPY_PLUGINS) {
    const v = selected[f];
    if (input.pathless404 && v && v.rules.length) {
      features.push(f);
      bindings[f] = v;
    }
  }
  const htmlMedia =
    selected.htmlMedia && input.pathless404 ? selected.htmlMedia : undefined;
  if (htmlMedia) features.push("htmlMedia");
  const remote: Partial<RuntimeConfig> = {};
  for (const provider of REMOTE_MEDIA) {
    const c = selected[provider];
    if (c && input.pathless404) {
      remote[provider] = c;
      features.push(provider);
    }
  }
  const siteSearch = input.pathless404 && selected.siteSearch;
  if (siteSearch) features.push("siteSearch");
  return {
    features,
    config: {
      ...bindings,
      ...(selected.cmp ? { cmp: selected.cmp } : {}),
      ...remote,
      site: input.siteId,
      token: input.collectToken,
      query: settings.trackQueryParams,
      hash: settings.trackHash,
      ...(input.allowPageUrlHook ? { allowPageUrlHook: true } : {}),
      window: input.sessionWindowMs,
      respectPrivacySignals: settings.respectPrivacySignals,
      ...(vitals > 0 ? { vitals } : {}),
      ...(queue ? { queue } : {}),
      ...(deferred ? { deferred } : {}),
      ...(downloads ? { fileDownloads: downloads } : {}),
      ...(outboundUrlHookTargets ? { outboundUrlHookTargets } : {}),
      ...(notFound ? { notFound } : {}),
      ...(commerce ? { commerce } : {}),
      ...(customDom ? { customDom } : {}),
      ...(dataLayer ? { dataLayer } : {}),
      ...(printTracking ? { printTracking } : {}),
      ...(networkConnectivity ? { networkConnectivity } : {}),
      ...(anchorNavigation ? { anchorNavigation } : {}),
      ...(uiInteraction ? { uiInteraction } : {}),
      ...(engagement ? { engagement } : {}),
      ...(webMcp ? { webMcp } : {}),
      ...(click && click.markers.length ? { elementClick: click } : {}),
      ...(impression && impression.markers.length
        ? { elementImpression: impression }
        : {}),
      ...(htmlMedia ? { htmlMedia } : {}),
      ...(siteSearch ? { siteSearch } : {}),
      ...(notFound && input.pathless404
        ? { pathless404: TRACKER_404_WITHHELD_PATH }
        : {}),
    },
  };
}
