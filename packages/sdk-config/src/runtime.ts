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
import type { FileSelectionConfig } from "./file-selection";
import type { FormCopyConfig } from "./form-copy-settings";
import type { HtmlMediaConfig } from "./media";
import type { NetworkConfig, PrintConfig } from "./print-network";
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
  cmp?: CmpConfig;
  formInteraction?: FormCopyConfig;
  clipboard?: FormCopyConfig;
  formField?: FormCopyConfig;
  site: string;
  query: boolean;
  hash: boolean;
  urlParameterPolicy?: UrlParameterPolicy;
  /** Worker-only selector. The assembler omits this from browser config. */
  allowPageUrlHook?: true;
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
