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
  "observation",
  "record",
  "elements",
  "messengerLinks",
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

export const TRACKER_DEPENDENCIES: Readonly<
  Record<TrackerFeature, readonly TrackerShared[]> &
    Partial<Record<TrackerShared, readonly TrackerShared[]>>
> = {
  elements: ["privacy"],
  linkActivation: ["listen", "privacy", "record", "elements"],
  cmp: [],
  visitor: [],
  hints: [],
  pageview: [],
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
  fileSelection: ["listen", "observation"],
  fileDownloads: ["linkActivation"],
  commerce: ["observation"],
  dataLayer: ["observation", "mapFields"],
  customDom: ["observation", "mapFields"],
  pwa: ["listen", "observation"],
  printTracking: ["listen", "observation", "activityObservation"],
  networkConnectivity: ["listen", "observation", "activityObservation"],
  engagement: ["hide", "listen", "record"],
  webMcp: ["observation"],
  anchorNavigation: ["linkActivation"],
  uiInteraction: ["elementMarkers", "observation"],
  elementClick: ["listen", "record", "elements"],
  elementImpression: ["listen", "record", "elements"],
  formInteraction: ["listen", "observation", "formCopyBinding"],
  formField: ["listen", "observation", "formCopyBinding"],
  clipboard: ["listen", "observation", "formCopyBinding"],
  htmlMedia: ["observation"],
  siteSearch: ["hide", "listen", "privacy", "record"],
  youtube: ["observation", "remoteMedia"],
  vimeo: ["observation", "remoteMedia"],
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
