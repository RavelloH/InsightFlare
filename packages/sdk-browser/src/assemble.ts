// The Worker concatenates trusted, pre-minified fragments. Configuration
// is embedded as escaped JSON; no code is compiled at request time.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import {
  TRACKER_FEATURE_DEPENDENCIES,
  TRACKER_FEATURES,
  TRACKER_MODULES,
  OUTBOUND_URL_HOOK_DEPENDENCIES,
  urlTargetConsumer,
} from "@insightflare/sdk-config/plugins";
import type {
  TrackerFeature,
  TrackerModule,
} from "@insightflare/sdk-config/plugins";

export type TrackerAssemblyError =
  | "unknown_feature"
  | "missing_fragment"
  | "queue_config_mismatch"
  | "deferred_config_mismatch"
  | "file_downloads_config_mismatch"
  | "not_found_config_mismatch"
  | "invalid_config";

export class TrackerAssemblyFailure extends Error {
  constructor(readonly code: TrackerAssemblyError) {
    super(`tracker assembly failed: ${code}`);
  }
}

/** Include each selected feature and its earlier dependencies only once. */
export function trackerModules(
  features: readonly string[],
  respectSignals = false,
  strictOutbound = false,
  urlParameters = false,
): TrackerModule[] {
  const selected = new Set<TrackerModule>(["kernel", "boot"]);
  if (urlParameters) selected.add("urlParameters");
  if (respectSignals) selected.add("privacySignals");
  for (const feature of features) {
    if (!(TRACKER_FEATURES as readonly string[]).includes(feature))
      throw new TrackerAssemblyFailure("unknown_feature");
    selected.add(feature as TrackerFeature);
  }
  // Dependencies point strictly backwards (asserted at build time).
  for (let i = TRACKER_FEATURES.length - 1; i >= 0; i--) {
    const feature = TRACKER_FEATURES[i];
    if (selected.has(feature)) {
      for (const dependency of TRACKER_FEATURE_DEPENDENCIES[feature])
        selected.add(dependency);
    }
  }
  if (strictOutbound && selected.has("outbound"))
    for (const dependency of OUTBOUND_URL_HOOK_DEPENDENCIES)
      selected.add(dependency);
  return TRACKER_MODULES.filter((name) => selected.has(name));
}

/** JSON safe even in an inline classic script. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function shippedUrlPolicy(config: RuntimeConfig) {
  const query = config.query ? config.urlParameterPolicy?.query : undefined;
  const hash = config.hash ? config.urlParameterPolicy?.hash : undefined;
  return query || hash ? { query, hash } : undefined;
}

/** Which compiled fragments a script is made of, in delivery order. */
export function trackerFragmentKeys(
  features: readonly TrackerFeature[],
  config: RuntimeConfig,
): string[] {
  const strictOutbound =
    features.includes("outbound") && !!config.outboundUrlHookTargets?.length;
  const useTargetHook =
    config.allowPageUrlHook === true &&
    (strictOutbound ||
      features.some(
        (feature) => feature !== "outbound" && urlTargetConsumer(feature),
      ));
  const urlParameterPolicy = shippedUrlPolicy(config);
  const modules = trackerModules(
    features,
    config.respectPrivacySignals !== false,
    strictOutbound,
    !!urlParameterPolicy,
  );
  // Only the unparameterized kernel has a plain variant without the gate.
  const kernel =
    config.allowPageUrlHook !== true
      ? urlParameterPolicy || modules.includes("observation")
        ? "kernel"
        : "kernelPlain"
      : strictOutbound
        ? "kernelOutboundUrlHook"
        : useTargetHook
          ? "kernelUrlTargets"
          : "kernelUrlHook";
  return modules.map((name) =>
    name === "kernel"
      ? kernel + (urlParameterPolicy ? "Parameters" : "")
      : useTargetHook &&
          urlTargetConsumer(name) &&
          (name !== "outbound" || strictOutbound)
        ? name + "UrlHook"
        : name === "vitals" && features.includes("cmp")
          ? "vitalsCmp"
          : name,
  );
}

export function assembleTracker(
  fragments: Readonly<Record<string, string>>,
  features: readonly TrackerFeature[],
  config: RuntimeConfig,
): string {
  if (
    typeof config.site !== "string" ||
    typeof config.token !== "string" ||
    !Number.isFinite(config.window) ||
    config.window <= 0
  ) {
    throw new TrackerAssemblyFailure("invalid_config");
  }
  if (features.includes("queue") !== Boolean(config.queue)) {
    throw new TrackerAssemblyFailure("queue_config_mismatch");
  }
  if (features.includes("deferred") !== Boolean(config.deferred)) {
    throw new TrackerAssemblyFailure("deferred_config_mismatch");
  }
  if (features.includes("siteSearch") && !config.siteSearch)
    throw new TrackerAssemblyFailure("invalid_config");
  if (features.includes("fileDownloads") && !config.fileDownloads) {
    throw new TrackerAssemblyFailure("file_downloads_config_mismatch");
  }
  if (
    features.includes("notFound") &&
    !config.notFound?.length &&
    !config.pathless404
  ) {
    throw new TrackerAssemblyFailure("not_found_config_mismatch");
  }
  const strictOutbound =
    features.includes("outbound") && !!config.outboundUrlHookTargets?.length;
  if (strictOutbound && !config.allowPageUrlHook)
    throw new TrackerAssemblyFailure("invalid_config");
  const { urlParameterPolicy: _policy, ...browserConfig } = config;
  const urlParameterPolicy = shippedUrlPolicy(config);
  const body = trackerFragmentKeys(features, config).map((key) => {
    const fragment = fragments[key];
    if (!fragment) throw new TrackerAssemblyFailure("missing_fragment");
    return fragment;
  });
  // Keep Worker-facing settings intact. The browser only needs values used by
  // shipped fragments; undefined properties are omitted by JSON.stringify.
  const payload = {
    ...browserConfig,
    ...(urlParameterPolicy ? { urlParameterPolicy } : {}),
    outboundUrlHookTargets: strictOutbound
      ? config.outboundUrlHookTargets
      : undefined,
    internalLinks: features.includes("internalLinks")
      ? config.internalLinks
      : undefined,
    contactLinks: features.includes("contactLinks")
      ? config.contactLinks
      : undefined,
    shareTracking: features.includes("shareTracking")
      ? config.shareTracking
      : undefined,
    cmp: features.includes("cmp") ? config.cmp : undefined,
    fileSelection: features.includes("fileSelection")
      ? config.fileSelection
      : undefined,
    formInteraction: features.includes("formInteraction")
      ? config.formInteraction
      : undefined,
    formField: features.includes("formField") ? config.formField : undefined,
    clipboard: features.includes("clipboard") ? config.clipboard : undefined,
    // Absent and false mean the same to the browser.
    query: config.query || undefined,
    hash: config.hash || undefined,
    respectPrivacySignals: undefined,
    allowPageUrlHook: undefined,
    anchorNavigation: features.includes("anchorNavigation")
      ? config.anchorNavigation
      : undefined,
    uiInteraction: features.includes("uiInteraction")
      ? config.uiInteraction
      : undefined,
    elementClick: features.includes("elementClick")
      ? config.elementClick
      : undefined,
    elementImpression: features.includes("elementImpression")
      ? config.elementImpression
      : undefined,
    window: features.includes("lifecycle") ? config.window : undefined,
    vitals: features.includes("vitals") ? config.vitals : undefined,
    youtube: features.includes("youtube") ? config.youtube : undefined,
    vimeo: features.includes("vimeo") ? config.vimeo : undefined,
    htmlMedia: features.includes("htmlMedia") ? config.htmlMedia : undefined,
    siteSearch: features.includes("siteSearch") ? config.siteSearch : undefined,
    commerce: features.includes("commerce") ? config.commerce : undefined,
    customDom: features.includes("customDom") ? config.customDom : undefined,
    dataLayer: features.includes("dataLayer") ? config.dataLayer : undefined,
    printTracking: features.includes("printTracking")
      ? config.printTracking
      : undefined,
    networkConnectivity: features.includes("networkConnectivity")
      ? config.networkConnectivity
      : undefined,
    engagement: features.includes("engagement") ? config.engagement : undefined,
    webMcp: features.includes("webMcp") ? config.webMcp : undefined,
    notFound: features.includes("notFound") ? config.notFound : undefined,
    fileDownloads: features.includes("fileDownloads")
      ? config.fileDownloads
      : undefined,
    pathless404: features.includes("notFound") ? config.pathless404 : undefined,
  };
  return `(cfg=>{${body.join("")}})(${scriptJson(payload)});\n`;
}
