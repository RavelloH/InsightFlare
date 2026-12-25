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

/**
 * Internal shared modules. They are delivered only when at least one selected
 * feature depends on them, and never selected directly.
 */
export const TRACKER_SHARED = [
  "privacySignals",
  "hide",
  "delegate",
  "listen",
  "privacy",
  "sensitiveFields",
  "external",
  "commerceItems",
  "record",
  "elements",
  "targets",
  "messengerLinks",
  "linkActivation",
  "leave",
  "forms",
  "playback",
  "embeds",
  "layer",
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

export const TRACKER_DEPENDENCIES: Readonly<
  Record<TrackerFeature, readonly TrackerShared[]> &
    Partial<Record<TrackerShared, readonly TrackerShared[]>>
> = {
  elements: ["privacy"],
  external: ["privacy"],
  commerceItems: ["privacy"],
  targets: ["privacy"],
  linkActivation: ["listen", "record", "elements", "targets"],
  leave: ["hide"],
  forms: ["listen", "record", "elements", "targets", "leave"],
  playback: ["record", "leave"],
  embeds: ["listen", "elements", "playback"],
  cmp: [],
  visitor: [],
  hints: [],
  pageview: ["hide"],
  spa: [],
  lifecycle: ["hide", "listen"],
  vitals: ["hide"],
  click: ["delegate", "listen"],
  form: ["delegate", "listen"],
  outbound: ["linkActivation"],
  debug: [],
  deferred: [],
  queue: ["hide"],
  notFound: ["hide", "privacy", "record"],
  internalLinks: ["linkActivation"],
  contactLinks: ["linkActivation", "messengerLinks"],
  shareTracking: ["linkActivation", "messengerLinks"],
  fileSelection: ["forms"],
  fileDownloads: ["linkActivation"],
  commerce: ["commerceItems", "record", "layer"],
  dataLayer: ["external", "record", "layer"],
  customDom: ["external", "listen", "record"],
  pwa: ["listen", "record"],
  printTracking: ["listen", "privacy", "record"],
  networkConnectivity: ["listen", "record"],
  engagement: ["hide", "listen", "record"],
  webMcp: ["record"],
  anchorNavigation: ["linkActivation"],
  uiInteraction: ["listen", "privacy", "record", "elements"],
  elementClick: ["listen", "record", "elements"],
  elementImpression: ["listen", "record", "elements"],
  formInteraction: ["forms"],
  formField: ["forms", "sensitiveFields"],
  clipboard: ["listen", "privacy", "record", "elements"],
  htmlMedia: ["listen", "elements", "targets", "playback"],
  siteSearch: ["hide", "listen", "privacy", "record"],
  youtube: ["embeds"],
  vimeo: ["embeds"],
};

/**
 * Features a browser may switch off through insightflareOptions.disable.
 * Delivery and privacy features are deliberately excluded: the page cannot
 * remove a consent buffer or change how eligible data is delivered.
 */
export const TRACKER_RUNTIME_DISABLEABLE = [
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
] as const satisfies readonly TrackerFeature[];

export type CapturePluginId = (typeof TRACKER_RUNTIME_DISABLEABLE)[number];
