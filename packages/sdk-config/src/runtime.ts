import type { FileSelectionConfig, FormFieldConfig } from "./form-plugins";
import type {
  CommerceConfig,
  CustomDomConfig,
  DataLayerConfig,
} from "./layer-plugins";
import type {
  AnchorConfig,
  ChannelConfig,
  FileDownloadConfig,
  InternalLinksConfig,
  OutboundConfig,
} from "./link-plugins";
import type { HtmlMediaConfig } from "./media";
import type {
  ElementClickConfig,
  ElementImpressionConfig,
  EngagementConfig,
  NetworkConfig,
  NotFoundConfig,
  TextConfig,
} from "./page-plugins";
import type { SiteSearchConfig } from "./site-search";
import type { UrlParameterPolicy } from "./url-parameter-projection";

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

export interface CmpConfig {
  provider: "explicit";
  category: string;
  timeoutMs: number;
}

export interface RuntimeConfig {
  /** Served SDK asset build, for the Vitals diagnostics of the debug plugin. */
  sdkBuild?: string;
  cmp?: CmpConfig;
  clipboard?: TextConfig;
  formField?: FormFieldConfig;
  site: string;
  /** Optional fallback collector submit URL when document.currentScript is unavailable. */
  endpoint?: string;
  query: boolean;
  hash: boolean;
  urlParameterPolicy?: UrlParameterPolicy;
  /** Worker-only selector. The assembler omits this from browser config. */
  allowPageUrlHook?: true;
  /** Worker-only selector: ship the code that runs a page's beforeSend.
   * Only false leaves it out. Then a page that sets one records nothing. */
  beforeSend?: boolean;
  /** visit resume window after the page was hidden (ms) */
  window: number;
  /** Worker-only selector: ship the privacy signal gate. */
  respectPrivacySignals: boolean;
  /** web vitals sample rate, 0..100 */
  vitals?: number;
  queue?: QueueConfig;
  deferred?: DeferredConfig;
  htmlMedia?: HtmlMediaConfig;
  /** `storage` lets the tab remember its last search. Off wherever the visitor
   * must not have an ID stored either. */
  siteSearch?: SiteSearchConfig & { storage?: boolean };
  commerce?: CommerceConfig;
  customDom?: CustomDomConfig;
  dataLayer?: DataLayerConfig;
  networkConnectivity?: NetworkConfig;
  engagement?: EngagementConfig;
  webMcp?: {
    toolKeys: readonly string[];
    maxConcurrent: number;
    maxPerMinute: number;
    recordErrors: boolean;
  };
  notFound?: NotFoundConfig;
  outbound?: OutboundConfig;
  /** `files` are the extensions that count as downloads although that plugin
   * is off, so they never look like pages. */
  internalLinks?: InternalLinksConfig & { files?: string[] };
  contactLinks?: ChannelConfig;
  shareTracking?: ChannelConfig;
  fileSelection?: FileSelectionConfig;
  fileDownloads?: FileDownloadConfig;
  anchorNavigation?: AnchorConfig;
  uiInteraction?: TextConfig;
  /** `forms`: another plugin counts the buttons that send a form. */
  elementClick?: ElementClickConfig & { forms?: boolean };
  elementImpression?: ElementImpressionConfig;
}
