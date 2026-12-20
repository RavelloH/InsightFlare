// Shared between the browser SDK (types only) and the Worker assembler.
// Pure TypeScript: no DOM or Worker dependency.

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
  "fileDownloads",
  "webMcp",
  "elementClick",
  "elementImpression",
  "formInteraction",
  "clipboard",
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
  fileDownloads: ["listen", "observation"],
  webMcp: ["observation"],
  elementClick: ["listen", "observation", "elementMarkers"],
  elementImpression: ["observation", "elementMarkers"],
  formInteraction: ["listen", "observation", "formCopyBinding"],
  clipboard: ["listen", "observation", "formCopyBinding"],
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
  "fileDownloads",
  "webMcp",
  "elementClick",
  "elementImpression",
  "formInteraction",
  "clipboard",
];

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
  key: string;
  type?: string;
  selector?: string;
}
export interface FormCopyConfig {
  rules: FormCopyRule[];
  startOn?: ("input" | "change" | "focus")[];
}
export interface RuntimeConfig {
  formInteraction?: FormCopyConfig;
  clipboard?: FormCopyConfig;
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
  webMcp?: {
    toolKeys: readonly string[];
    maxConcurrent: number;
    maxPerMinute: number;
    recordErrors: boolean;
  };
  notFound?: readonly string[];
  fileDownloads?: FileDownloadConfig;
  elementClick?: ElementClickConfig;
  elementImpression?: ElementImpressionConfig;
  /** Reserved report bucket, never an observed URL. */
  pathless404?: string;
}
