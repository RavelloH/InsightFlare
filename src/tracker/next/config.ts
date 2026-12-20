import type { CustomDomConfig } from "../../lib/events/custom-dom";
import type { CommerceConfig } from "../../lib/events/commerce-bridge";
import type { DataLayerConfig } from "../../lib/events/data-layer";
import type {
  PrintConfig,
  NetworkConfig,
} from "../../lib/events/print-network";
import type { AnchorConfig, UiConfig } from "../../lib/events/anchor-ui";
import type { EngagementConfig } from "../../lib/events/engagement";
// Shared between the browser SDK (types only) and the Worker assembler.
// Pure TypeScript: no DOM or Worker dependency.
import type { HtmlMediaConfig } from "../../lib/events/media";
import type { UrlParameterPolicy } from "../../lib/events/url-parameter-projection";

/** Features in canonical assembly order. Dependencies always come first. */
export const TRACKER_FEATURES = [
  "visitor",
  "hints",
  "pageview",
  "spa",
  "lifecycle",
  "vitals",
  "click",
  "form",
  "outbound",
  "debug",
  "deferred",
  "queue",
  "notFound",
  "internalLinks",
  "contactLinks",
  "shareTracking",
  "fileDownloads",
  "commerce",
  "customDom",
  "dataLayer",
  "fileSelection",
  "webMcp",
  "pwa",
  "printTracking",
  "networkConnectivity",
  "anchorNavigation",
  "uiInteraction",
  "engagement",
  "elementClick",
  "elementImpression",
  "formInteraction",
  "clipboard",
  "htmlMedia",
  "siteSearch",
  "formField",
  "cmp",
  "youtube",
  "vimeo",
] as const;

export type TrackerFeature = (typeof TRACKER_FEATURES)[number];

/** Extra compiled target variants only for URL projections with site allowlists. */
export const URL_TARGET_CONSUMERS = [
  "internalLinks",
  "fileDownloads",
  "outbound",
] as const;

// Strict outbound tracking is an opt-in variant of the existing feature. Its
// extra shared scopes must not be shipped with legacy "outbound".
export const OUTBOUND_URL_HOOK_DEPENDENCIES = [
  "observation",
  "linkActivation",
] as const;
export const urlTargetConsumer = (
  name: string,
): name is (typeof URL_TARGET_CONSUMERS)[number] =>
  (URL_TARGET_CONSUMERS as readonly string[]).includes(name);

/**
 * Internal shared modules. They are delivered only when at least one selected
 * feature depends on them, and never selected directly.
 */
export const TRACKER_SHARED = [
  "dnt",
  "hide",
  "delegate",
  "listen",
  "observation",
  "linkActivation",
  "activityObservation",
  "mapFields",
  "elementMarkers",
  "formCopyBinding",
  "remoteMedia",
] as const;
export type TrackerShared = (typeof TRACKER_SHARED)[number];

/** The compiler and Worker use exactly the same shared scope order. */
export const TRACKER_MODULES = [
  "urlParameters",
  "kernel",
  ...TRACKER_SHARED,
  ...TRACKER_FEATURES,
  "boot",
] as const;
export type TrackerModule = (typeof TRACKER_MODULES)[number];

export const TRACKER_FEATURE_DEPENDENCIES: Readonly<
  Record<TrackerFeature, readonly (TrackerFeature | TrackerShared)[]>
> = {
  cmp: [],
  visitor: [],
  hints: [],
  pageview: [],
  spa: [],
  lifecycle: ["hide", "listen"],
  vitals: ["hide"],
  click: ["delegate", "listen"],
  form: ["delegate", "listen"],
  outbound: ["listen"],
  debug: [],
  deferred: [],
  queue: ["hide"],
  notFound: ["observation"],
  internalLinks: ["listen", "observation", "linkActivation"],
  contactLinks: ["listen", "observation", "linkActivation"],
  shareTracking: ["listen", "observation", "linkActivation"],
  fileSelection: ["listen", "observation"],
  fileDownloads: ["listen", "observation", "linkActivation"],
  commerce: ["observation"],
  dataLayer: ["observation", "mapFields"],
  customDom: ["observation", "mapFields"],
  pwa: ["listen", "observation"],
  printTracking: ["listen", "observation", "activityObservation"],
  networkConnectivity: ["listen", "observation", "activityObservation"],
  engagement: ["hide", "listen", "observation"],
  webMcp: ["observation"],
  anchorNavigation: ["elementMarkers", "listen", "observation"],
  uiInteraction: ["elementMarkers", "observation"],
  elementClick: ["listen", "observation", "elementMarkers"],
  elementImpression: ["observation", "elementMarkers"],
  formInteraction: ["listen", "observation", "formCopyBinding"],
  formField: ["listen", "observation", "formCopyBinding"],
  clipboard: ["listen", "observation", "formCopyBinding"],
  htmlMedia: ["observation"],
  siteSearch: ["observation"],
  youtube: ["observation", "remoteMedia"],
  vimeo: ["observation", "remoteMedia"],
};

/**
 * Features a browser may switch off through insightflareOptions.disable.
 * Delivery and privacy features are deliberately excluded: the page cannot
 * remove a consent buffer or change how eligible data is delivered.
 */
export const TRACKER_RUNTIME_DISABLEABLE: readonly TrackerFeature[] = [
  "visitor",
  "hints",
  "pageview",
  "spa",
  "lifecycle",
  "vitals",
  "click",
  "form",
  "outbound",
  "notFound",
  "internalLinks",
  "contactLinks",
  "shareTracking",
  "fileDownloads",
  "commerce",
  "customDom",
  "dataLayer",
  "fileSelection",
  "webMcp",
  "pwa",
  "printTracking",
  "networkConnectivity",
  "anchorNavigation",
  "uiInteraction",
  "engagement",
  "elementClick",
  "elementImpression",
  "formInteraction",
  "clipboard",
  "htmlMedia",
  "siteSearch",
  "formField",
  "youtube",
  "vimeo",
];

export interface SiteSearchConfig {
  searchKeys: string[];
  routes: {
    path: string;
    queryKeys: string[];
    mode: "url" | "app";
    searchKey?: string;
  }[];
  /** Opt-in, exact public vocabulary mapped to fixed labels; empty by default. */
  terms: { term: string; alias: string }[];
}

export interface FileSelectionConfig {
  rules: {
    key: string;
    formKey?: string;
    drop?: boolean;
    sizeBucket?: boolean;
  }[];
}
export interface FileDownloadConfig {
  extensions: string[];
  allowedPaths: string[];
  excludedPaths: string[];
  fileKeys: string[];
}
export interface ElementMarker {
  key: string;
  group?: string;
  selector?: string;
}
export interface ElementClickConfig {
  markers: ElementMarker[];
}
export interface ElementImpressionConfig extends ElementClickConfig {
  threshold: number;
  minVisibleMs: number;
  maxObserved: number;
}

export interface QueueConfig {
  /** records per request, 1..20 (CollectBatch V1 maxRecords) */
  batch: number;
  /** max wait before a partial batch is sent (ms) */
  wait: number;
  /** retry attempts after the first try for 429/503/network failures */
  retries: number;
  /** max eligible records held in memory */
  max: number;
}

export interface DeferredConfig {
  /** max records held while consent is pending */
  max: number;
  /** max age of a pending record when consent arrives (ms) */
  ttl: number;
}

/** Runtime configuration injected by the script endpoint. */
export interface FormCopyRule {
  formKey?: string;
  valid?: boolean;
  key: string;
  type?: string;
  selector?: string;
}
export interface FormCopyConfig {
  rules: FormCopyRule[];
  startOn?: ("input" | "change" | "focus")[];
}
export interface CmpConfig {
  provider: "explicit";
  category: string;
  timeoutMs: number;
}
export interface RuntimeConfig {
  cmp?: CmpConfig;
  formInteraction?: FormCopyConfig;
  clipboard?: FormCopyConfig;
  formField?: FormCopyConfig;
  site: string;
  token: string;
  /** Opaque collection policy fingerprint for passive credential refresh. */
  policy?: string;
  query: boolean;
  hash: boolean;
  urlParameterPolicy?: UrlParameterPolicy;
  /** Worker-only selector. The assembler omits this from browser config. */
  allowPageUrlHook?: true;
  /** visit resume window after the page was hidden (ms) */
  window: number;
  ignoreDnt: boolean;
  /** web vitals sample rate, 0..100 */
  vitals?: number;
  queue?: QueueConfig;
  deferred?: DeferredConfig;
  htmlMedia?: HtmlMediaConfig;
  siteSearch?: SiteSearchConfig;
  commerce?: CommerceConfig;
  customDom?: CustomDomConfig;
  dataLayer?: DataLayerConfig;
  printTracking?: PrintConfig;
  networkConnectivity?: NetworkConfig;
  youtube?: HtmlMediaConfig;
  vimeo?: HtmlMediaConfig;
  engagement?: EngagementConfig;
  webMcp?: {
    toolKeys: readonly string[];
    maxConcurrent: number;
    maxPerMinute: number;
    recordErrors: boolean;
  };
  notFound?: readonly string[];
  internalLinks?: { paths: string[]; hosts: string[]; keys: string[] };
  contactLinks?: { channels: string[]; keys: string[] };
  shareTracking?: { channels: string[]; keys: string[] };
  fileSelection?: FileSelectionConfig;
  fileDownloads?: FileDownloadConfig;
  /** Canonical exact absolute targets, only with the strict outbound variant. */
  outboundUrlHookTargets?: string[];
  anchorNavigation?: AnchorConfig;
  uiInteraction?: UiConfig;
  elementClick?: ElementClickConfig;
  elementImpression?: ElementImpressionConfig;
  /** Reserved report bucket, never an observed URL. */
  pathless404?: string;
}
