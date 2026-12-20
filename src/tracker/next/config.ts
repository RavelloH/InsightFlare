import type { CommerceConfig } from "../../lib/events/commerce-bridge";
import type { DataLayerConfig } from "../../lib/events/data-layer";
// Shared between the browser SDK (types only) and the Worker assembler.
// Pure TypeScript: no DOM or Worker dependency.
import type { HtmlMediaConfig } from "../../lib/events/media";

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
  "dataLayer",
  "webMcp",
  "elementClick",
  "elementImpression",
  "formInteraction",
  "clipboard",
  "htmlMedia",
  "siteSearch",
  "formField",
  "cmp",
] as const;

export type TrackerFeature = (typeof TRACKER_FEATURES)[number];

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
  "elementMarkers",
  "formCopyBinding",
] as const;
export type TrackerShared = (typeof TRACKER_SHARED)[number];

/** The compiler and Worker use exactly the same shared scope order. */
export const TRACKER_MODULES = [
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
  fileDownloads: ["listen", "observation"],
  commerce: ["observation"],
  dataLayer: ["observation"],
  webMcp: ["observation"],
  elementClick: ["listen", "observation", "elementMarkers"],
  elementImpression: ["observation", "elementMarkers"],
  formInteraction: ["listen", "observation", "formCopyBinding"],
  formField: ["listen", "observation", "formCopyBinding"],
  clipboard: ["listen", "observation", "formCopyBinding"],
  htmlMedia: ["observation"],
  siteSearch: ["observation"],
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
  "dataLayer",
  "webMcp",
  "elementClick",
  "elementImpression",
  "formInteraction",
  "clipboard",
  "htmlMedia",
  "siteSearch",
  "formField",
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
  dataLayer?: DataLayerConfig;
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
  fileDownloads?: FileDownloadConfig;
  elementClick?: ElementClickConfig;
  elementImpression?: ElementImpressionConfig;
  /** Reserved report bucket, never an observed URL. */
  pathless404?: string;
}
