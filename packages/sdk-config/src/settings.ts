// The plugins that run for a site, and the per-request build plan made from
// them. What a site stores is in plugin-settings.ts.
import type { CommerceConfig } from "./commerce-bridge";
import type { CustomDomConfig } from "./custom-dom";
import type { DataLayerConfig } from "./data-layer";
import type { FileSelectionConfig, FormFieldConfig } from "./form-plugins";
import type {
  AnchorConfig,
  ChannelConfig,
  FileDownloadConfig,
  InternalLinksConfig,
  OutboundConfig,
} from "./link-plugins";
import { DEFAULT_FILE_DOWNLOADS } from "./link-plugins";
import type { HtmlMediaConfig } from "./media";
import type {
  ElementClickConfig,
  ElementImpressionConfig,
  EngagementConfig,
  NetworkConfig,
  NotFoundConfig,
  TextConfig,
} from "./page-plugins";
import type { TrackerFeature } from "./plugins";
import { TRACKER_DEPENDENCIES, TRACKER_FEATURES } from "./plugins";
import type { CmpConfig, RuntimeConfig } from "./runtime";
import type { SiteSearchConfig } from "./site-search";
import type { WebMcpConfig } from "./webmcp";

export const TRACKER_404_WITHHELD_PATH = "/__insightflare_path_withheld__";

/** Installed but not shipped while blocking rules need a withheld URL. */
export const pausedByBlockingRules = (feature: TrackerFeature): boolean =>
  TRACKER_DEPENDENCIES[feature].includes("observation");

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
  outbound?: false | OutboundConfig;
  htmlMedia?: false | HtmlMediaConfig;
  cmp?: false | CmpConfig;
  commerce?: false | CommerceConfig;
  customDom?: false | CustomDomConfig;
  dataLayer?: false | DataLayerConfig;
  pwa?: boolean;
  printTracking?: boolean;
  networkConnectivity?: false | NetworkConfig;
  youtube?: false | HtmlMediaConfig;
  vimeo?: false | HtmlMediaConfig;
  engagement?: false | EngagementConfig;
  webMcp?: false | WebMcpConfig;
  formInteraction?: boolean;
  clipboard?: false | TextConfig;
  formField?: false | FormFieldConfig;
  notFound?: false | NotFoundConfig;
  internalLinks?: false | InternalLinksConfig;
  contactLinks?: false | ChannelConfig;
  shareTracking?: false | ChannelConfig;
  fileSelection?: false | FileSelectionConfig;
  fileDownloads?: false | FileDownloadConfig;
  anchorNavigation?: false | AnchorConfig;
  uiInteraction?: false | TextConfig;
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
  settings: TrackerSiteSettings;
  features: TrackerFeatureSettings;
  /** tracking strength forbids a client visitor id for this request */
  euMode: boolean;
  sessionWindowMs: number;
  /** Blocking rules do not need the address that some plugins withhold. */
  allowWithheldUrl?: boolean;
  allowPageUrlHook?: boolean;
}): TrackerBuildPlan {
  const { settings, features: selected } = input;
  const features = TRACKER_FEATURES.filter((feature) => {
    const config = selected[feature];
    return (
      config &&
      // EU mode: the visitor module would never store an ID.
      !(feature === "visitor" && input.euMode) &&
      (input.allowWithheldUrl || !pausedByBlockingRules(feature)) &&
      // Nothing to look for.
      !(typeof config === "object" && "rules" in config && !config.rules.length)
    );
  });
  const { vitals, queue, deferred, internalLinks, siteSearch, elementClick } =
    selected;
  return {
    features,
    config: {
      ...Object.fromEntries(
        features.flatMap((feature) =>
          typeof selected[feature] === "object"
            ? [[feature, selected[feature]]]
            : [],
        ),
      ),
      site: input.siteId,
      query: settings.trackQueryParams,
      hash: settings.trackHash,
      ...(input.allowPageUrlHook ? { allowPageUrlHook: true } : {}),
      window: input.sessionWindowMs,
      respectPrivacySignals: settings.respectPrivacySignals,
      ...(vitals ? { vitals: vitals.sampleRate } : {}),
      ...(queue
        ? {
            queue: {
              batch: queue.batch,
              wait: queue.waitMs,
              retries: queue.retries,
              max: queue.max,
            },
          }
        : {}),
      ...(deferred
        ? { deferred: { max: deferred.max, ttl: deferred.ttlSeconds * 1000 } }
        : {}),
      ...(internalLinks && !selected.fileDownloads
        ? {
            internalLinks: {
              ...internalLinks,
              files: DEFAULT_FILE_DOWNLOADS.extensions,
            },
          }
        : {}),
      ...(elementClick && selected.formInteraction
        ? { elementClick: { ...elementClick, forms: true } }
        : {}),
      ...(siteSearch
        ? { siteSearch: { ...siteSearch, storage: !input.euMode } }
        : {}),
    },
  };
}
