// The plugins that run for a site, and the per-request build plan made from
// them. What a site stores is in plugin-settings.ts.
import { LINK_PLUGINS } from "@insightflare/sdk-core/link-observations";
import { REMOTE_MEDIA } from "@insightflare/sdk-core/media";

import type { AnchorConfig, UiConfig } from "./anchor-ui";
import type { CommerceConfig } from "./commerce-bridge";
import type { CustomDomConfig } from "./custom-dom";
import type { DataLayerConfig } from "./data-layer";
import type {
  ElementClickConfig,
  ElementImpressionConfig,
} from "./element-observations";
import type { EngagementConfig } from "./engagement";
import type { FileDownloadConfig } from "./file-download";
import type { FormCopyConfig } from "./form-copy-settings";
import { FORM_COPY_PLUGINS } from "./form-copy-settings";
import type { HtmlMediaConfig } from "./media";
import type { TrackerFeature } from "./plugins";
import { TRACKER_FEATURE_DEPENDENCIES } from "./plugins";
import type { NetworkConfig, PrintConfig } from "./print-network";
import type {
  CmpConfig,
  DeferredConfig,
  QueueConfig,
  RuntimeConfig,
} from "./runtime";
import type { SiteSearchConfig } from "./site-search";
import type { WebMcpConfig } from "./webmcp";

export const TRACKER_404_WITHHELD_PATH = "/__insightflare_path_withheld__";

/** Installed but not shipped while blocking rules need a withheld URL. Not
 * found keeps running for the paths it was given. */
export function pausedByBlockingRules(
  feature: TrackerFeature,
  features: TrackerFeatureSettings,
): boolean {
  if (feature === "notFound")
    return !(features.notFound && features.notFound.configuredPaths.length);
  return TRACKER_FEATURE_DEPENDENCIES[feature].includes("observation");
}

/** Exact, site-local routes that itself render a known error page. */
export interface TrackerNotFoundConfig {
  configuredPaths: string[];
}

/** The plugins that run, with their configuration. Anything else is false. */
export interface TrackerFeatureSettings {
  visitor: boolean;
  hints: boolean;
  pageview: boolean;
  spa: boolean;
  lifecycle: boolean;
  click: boolean;
  form: boolean;
  debug: boolean;
  /** Share of page views that report web vitals, above 0 and up to 100. */
  vitals?: false | { sampleRate: number };
  /** With targets, only those URLs are reported; without, the origin rules of
   * ordinary outbound tracking apply. */
  outbound?: false | { urlHookTargets: string[] };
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
  notFound?: false | TrackerNotFoundConfig;
  internalLinks?: false | NonNullable<RuntimeConfig["internalLinks"]>;
  contactLinks?: false | NonNullable<RuntimeConfig["contactLinks"]>;
  shareTracking?: false | NonNullable<RuntimeConfig["shareTracking"]>;
  fileSelection?: false | NonNullable<RuntimeConfig["fileSelection"]>;
  fileDownloads?: false | FileDownloadConfig;
  anchorNavigation?: false | AnchorConfig;
  uiInteraction?: false | UiConfig;
  elementClick?: false | ElementClickConfig;
  elementImpression?: false | ElementImpressionConfig;
  siteSearch?: false | SiteSearchConfig;
  deferred: false | { max: number; ttlSeconds: number };
  queue:
    false | { batch: number; waitMs: number; retries: number; max: number };
}

export const DEFAULT_DEFERRED = { max: 100, ttlSeconds: 30 * 60 } as const;

export const DEFAULT_QUEUE = {
  batch: 10,
  waitMs: 1000,
  retries: 3,
  max: 200,
} as const;

export const DEFAULT_CMP: CmpConfig = {
  provider: "explicit",
  category: "analytics",
  timeoutMs: 10000,
};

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

/** The site settings a build depends on; the application passes its own record. */
export interface TrackerSiteSettings {
  trackQueryParams: boolean;
  trackHash: boolean;
  respectPrivacySignals: boolean;
}

export interface TrackerBuildPlan {
  features: TrackerFeature[];
  config: RuntimeConfig;
}

/** Decide, per request, which fragments ship and with which configuration. */
export function planTrackerBuild(input: {
  siteId: string;
  endpoint?: string;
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
  const vitals = selected.vitals ? selected.vitals.sampleRate : 0;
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
  let outboundUrlHookTargets: string[] | undefined;
  if (selected.outbound) {
    const targets = selected.outbound.urlHookTargets;
    // Do not fall back to raw collection while configured strict mode is paused.
    if (!targets.length || input.allowPageUrlHook) features.push("outbound");
    if (targets.length && input.allowPageUrlHook)
      outboundUrlHookTargets = targets;
  }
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
  const downloads = input.allowPathlessDownloads && selected.fileDownloads;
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
      ...(input.endpoint ? { endpoint: input.endpoint } : {}),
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
