import {
  BLOCKING_FIELD_IDS,
  type BlockingFieldId,
  type BlockingRequestContext,
  matchBlockingRules,
  parseBlockingRules,
} from "@/lib/blocking";
import {
  type RequestAnalyticsInput,
  writeRequestAnalyticsPoint,
} from "@/lib/edge/analytics-engine/request-writer";
import { requestIp, verifyCollectToken } from "@/lib/edge/auth/collect-token";
import { classifyCollectBotTraffic } from "@/lib/edge/collector/bot-protection";
import { normalizeTrackerUaClientHints } from "@/lib/edge/collector/client-hints";
import { expandCustomEventData } from "@/lib/edge/ingest/custom-event-json";
import {
  type CompiledIngestPathRules,
  compileIngestPathRules,
} from "@/lib/edge/ingest/processing/path-rules";
import type { InvocationLogger } from "@/lib/edge/observability/logger";
import {
  normalizeSiteSettingsKey,
  readSiteTrackingConfig,
} from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
import type {
  IngestEnvelopePayload,
  IngestTracePayload,
  SerializedRequestPayload,
  TrackerClientPayload,
} from "@/lib/edge/types";
import type { TrackerPayloadKind } from "@/lib/edge/types";
import { jsonCloneRecord } from "@/lib/edge/utils";
import {
  ANCHOR_NAVIGATION,
  permitsAnchorUi,
  UI_INTERACTION,
} from "@/lib/events/anchor-ui";
import {
  acceptsCommerce,
  type CommerceConfig,
} from "@/lib/events/commerce-bridge";
import {
  acceptsCustomDom,
  type CustomDomConfig,
} from "@/lib/events/custom-dom";
import {
  acceptsDataLayer,
  type DataLayerConfig,
} from "@/lib/events/data-layer";
import {
  ELEMENT_CLICK,
  ELEMENT_IMPRESSION,
  permitsElementObservation,
} from "@/lib/events/element-observations";
import {
  acceptsEngagement,
  ENGAGEMENT_EVENT_NAME,
  type EngagementConfig,
} from "@/lib/events/engagement";
import {
  acceptsFileDownload,
  DEFAULT_FILE_DOWNLOADS,
  DOWNLOAD_WITHHELD_PATH,
  FILE_DOWNLOAD_NAME,
} from "@/lib/events/file-download";
import {
  acceptsFileSelection,
  FILE_SELECTION_NAME,
} from "@/lib/events/file-selection";
import {
  linkFeatureFor,
  permitsLinkEvent,
} from "@/lib/events/link-observations";
import {
  acceptsHtmlMedia,
  acceptsRemoteMedia,
  type HtmlMediaConfig,
  isMediaEventName,
  MEDIA_WITHHELD_PATH,
  type RemoteMediaProvider,
} from "@/lib/events/media";
import { acceptsOutboundUrlTarget } from "@/lib/events/outbound-url-hook";
import {
  acceptsPrintNetwork,
  type NetworkConfig,
  type PrintConfig,
  printNetworkEvent,
} from "@/lib/events/print-network";
import { isPwaEvent } from "@/lib/events/pwa";
import {
  NOT_FOUND_EVENT_NAME,
  OUTBOUND_EVENT_NAME,
} from "@/lib/events/registry";
import {
  acceptsSiteSearch,
  SITE_SEARCH_EVENT_NAME,
  SITE_SEARCH_WITHHELD_PATH,
} from "@/lib/events/site-search";
import { compileUrlParameterProjection } from "@/lib/events/url-parameter-projection";
import { WEBMCP_EVENT_NAME, type WebMcpConfig } from "@/lib/events/webmcp";
import { allowsFormCopyEvent } from "@/lib/form-copy-settings";
import { assertContentSize, BODY_SIZE_LIMITS } from "@/lib/form-helpers";
import { prepareUrlParameterPolicy } from "@/lib/ingest-path-rules";
import {
  compileOrdinaryEventRules,
  type PreparedOrdinaryRules,
} from "@/lib/ordinary-event-rules";
import { jsonResponse } from "@/lib/response";
import {
  normalizeSiteScriptSettings,
  type TrackingStrength,
} from "@/lib/site-settings";
import {
  allowsPathless404,
  TRACKER_404_WITHHELD_PATH,
  type TrackerFeatureSettings,
} from "@/lib/tracker-settings";
import type {
  FileDownloadConfig,
  SiteSearchConfig,
} from "@/tracker/next/config";
const CORS_BASE_HEADERS = {
  "access-control-allow-methods": "GET, POST, PATCH, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};
const SUPPORTED_KINDS = new Set<TrackerPayloadKind>([
  "pageview",
  "leave",
  "visibility",
  "custom_event",
  "identify",
]);
const CUSTOM_BLOCK_REASON_BY_FIELD: Readonly<Record<BlockingFieldId, string>> =
  {
    domains: "blocked_domains",
    paths: "blocked_paths",
    queryParameters: "blocked_query_parameters",
    referrers: "blocked_referrers",
    userAgents: "blocked_user_agents",
    ips: "blocked_ips",
    asns: "blocked_asns",
    countries: "blocked_countries",
    regions: "blocked_regions",
  };
function customBlockReasons(fields: readonly BlockingFieldId[]): string[] {
  const fieldSet = new Set(fields);
  return [
    "custom_block",
    ...BLOCKING_FIELD_IDS.filter((field) => fieldSet.has(field)).map(
      (field) => CUSTOM_BLOCK_REASON_BY_FIELD[field],
    ),
  ];
}
function pickSiteIdFromPayload(
  payload: TrackerClientPayload,
  requestUrl: URL,
): string {
  if (typeof payload.siteId === "string" && payload.siteId.length > 0) {
    return payload.siteId;
  }
  const fromQuery = requestUrl.searchParams.get("siteId");
  if (fromQuery && fromQuery.length > 0) {
    return fromQuery;
  }
  return "default";
}
function sanitizeInputPayload(payload: unknown): TrackerClientPayload | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  return payload as TrackerClientPayload;
}
function collectTokenFromPayload(payload: TrackerClientPayload): string {
  return coerceTrimmedString(payload.collectToken, 4096);
}
function coerceTrimmedString(input: unknown, maxLength: number): string {
  if (typeof input !== "string") return "";
  return input.trim().slice(0, maxLength);
}
function isSupportedKind(
  input: unknown,
  supportedKinds: ReadonlySet<TrackerPayloadKind>,
): input is TrackerPayloadKind {
  return (
    typeof input === "string" && supportedKinds.has(input as TrackerPayloadKind)
  );
}
function normalizeClientHostname(input: unknown): string {
  const value = coerceTrimmedString(input, 255)
    .toLowerCase()
    .replace(/\.+$/, "");
  if (!value || value.includes("/") || value.includes(":")) return "";
  return value;
}
function normalizePayloadPathname(input: unknown): string {
  let value = coerceTrimmedString(input, 4096);
  if (!value) value = "/";

  if (value.includes("://")) {
    try {
      value = new URL(value).pathname || "/";
    } catch {
      return "";
    }
  }

  value = value.split(/[?#]/)[0] ?? value;
  value = value.trim().replace(/\s+/g, "");
  if (!value) value = "/";
  if (!value.startsWith("/")) value = `/${value.replace(/^\/+/, "")}`;
  value = value.replace(/\/{2,}/g, "/");
  return value.slice(0, 2048);
}
function serializeHeaders(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}
function serializeRequestPayload(
  request: Request,
  body: string,
  omitReceivedUrl = false,
): SerializedRequestPayload {
  const headers = serializeHeaders(request);
  let url = request.url;
  if (omitReceivedUrl) {
    delete headers.referer;
    delete headers.referrer;
    const target = new URL(url);
    url = target.origin + target.pathname;
  }
  return {
    method: request.method,
    url,
    headers,
    cf: jsonCloneRecord((request as Request & { cf?: unknown }).cf),
    body,
    receivedAt: Date.now(),
  };
}
function parseOrigin(request: Request): string | null {
  const raw = (request.headers.get("origin") || "").trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}
function parseOriginHostname(origin: string | null): string {
  if (!origin) return "";
  try {
    return new URL(origin).hostname.trim().toLowerCase().replace(/\.+$/, "");
  } catch {
    return "";
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function workerMetadata(request: Request): {
  readonly asn?: number;
  readonly country?: string;
  readonly region?: string;
} {
  const cf = (request as Request & { readonly cf?: unknown }).cf;
  if (!isRecord(cf)) return {};
  const country = typeof cf.country === "string" ? cf.country.trim() : "";
  const regionCode =
    typeof cf.regionCode === "string" ? cf.regionCode.trim() : "";
  return {
    ...(typeof cf.asn === "number" && Number.isSafeInteger(cf.asn)
      ? { asn: cf.asn }
      : {}),
    ...(country ? { country } : {}),
    ...(country && regionCode ? { region: `${country}-${regionCode}` } : {}),
  };
}
function canCheckPath(
  payload: TrackerClientPayload,
  kind: TrackerPayloadKind,
): boolean {
  return (
    kind === "pageview" ||
    kind === "custom_event" ||
    kind === "visibility" ||
    ((kind === "leave" ||
      kind === "performance" ||
      // Only POST /submit sets revision, and every submit record carries its
      // page context, so identify is path-checked there. Legacy /collect
      // identify payloads keep their historical (unchecked) behavior.
      (kind === "identify" && payload.revision !== undefined)) &&
      coerceTrimmedString(payload.pathname, 4096).length > 0)
  );
}
function blockingContext(
  request: Request,
  payload: TrackerClientPayload,
  normalizedPayload: TrackerClientPayload,
  originHostname: string,
  kind: TrackerPayloadKind,
): BlockingRequestContext {
  const metadata = workerMetadata(request);
  const hostname = normalizeClientHostname(
    normalizedPayload.hostname ?? payload.hostname,
  );
  return {
    hostname: hostname || originHostname,
    originHostname,
    pathname: canCheckPath(payload, kind)
      ? normalizedPayload.pathname
      : undefined,
    query: payload.query,
    referrer:
      request.headers.get("referer") ||
      request.headers.get("referrer") ||
      payload.referrerUrl,
    userAgent: request.headers.get("user-agent"),
    ip: requestIp(request),
    ...metadata,
  };
}
function toCorsHeaders(origin: string | null): Record<string, string> {
  if (!origin) {
    return {
      ...CORS_BASE_HEADERS,
      vary: "Origin",
    };
  }
  return {
    ...CORS_BASE_HEADERS,
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    vary: "Origin",
  };
}
type CollectionDecision =
  | {
      shouldForward: false;
      allowOrigin: string | null;
      siteId: string;
      payload: null;
      normalizedPayload?: TrackerClientPayload;
      blockedFields?: readonly BlockingFieldId[];
      reason: string;
      detail?: Record<string, unknown>;
    }
  | {
      shouldForward: true;
      allowOrigin: string | null;
      siteId: string;
      payload: TrackerClientPayload;
      exactPriorVisit?: true;
      omitReceivedUrl?: true;
      scriptSettings: ReturnType<typeof normalizeSiteScriptSettings>;
    };
type CollectionPolicy = {
  readonly fileSelection: TrackerFeatureSettings["fileSelection"];
  readonly links: Pick<
    TrackerFeatureSettings,
    "internalLinks" | "contactLinks" | "shareTracking"
  >;
  readonly fileDownloads?: FileDownloadConfig;
  readonly outboundUrlHookTargets?: string[] | null;
  readonly pageUrlHookEnabled: boolean;
  readonly siteSearch?: false | SiteSearchConfig;
  readonly commerce?: false | CommerceConfig;
  readonly customDom?: false | CustomDomConfig;
  readonly dataLayer?: false | DataLayerConfig;
  readonly pwa?: boolean;
  readonly printTracking?: false | PrintConfig;
  readonly networkConnectivity?: false | NetworkConfig;
  readonly engagement?: false | EngagementConfig;
  readonly webMcp?: false | WebMcpConfig;
  readonly anchorNavigation: TrackerFeatureSettings["anchorNavigation"];
  readonly uiInteraction: TrackerFeatureSettings["uiInteraction"];
  readonly elementClick: TrackerFeatureSettings["elementClick"];
  readonly elementImpression: TrackerFeatureSettings["elementImpression"];
  readonly formCopyFeatures: Pick<
    TrackerFeatureSettings,
    "formInteraction" | "clipboard" | "formField"
  >;
  readonly remoteMedia: Partial<
    Record<RemoteMediaProvider, HtmlMediaConfig | false>
  >;
  readonly htmlMedia?: HtmlMediaConfig | false;
  readonly notFoundEnabled: boolean;
  readonly notFoundPaths: readonly string[];
  readonly pathAliases?: CompiledIngestPathRules;
  /** false marks a malformed or conflicting v7 policy, never defaults. */
  readonly urlParameters?:
    ReturnType<typeof compileUrlParameterProjection> | false;
  readonly ordinaryEventRules?: PreparedOrdinaryRules | false;
  readonly blockingRules: ReturnType<typeof parseBlockingRules>;
  readonly scriptSettings: ReturnType<typeof normalizeSiteScriptSettings>;
};

type ReadCollectionPolicy = (
  siteId: string,
) => Promise<CollectionPolicy | null>;

async function readCollectionPolicy(
  env: Env,
  siteId: string,
  logger?: InvocationLogger,
  enableAliases = false,
): Promise<CollectionPolicy | null> {
  const settings = await readSiteTrackingConfig(env, siteId).catch(() => {
    logger?.warn("collect.settings_read_failed");
    return null;
  });
  if (!settings?.siteDomain) return null;
  const blockingRules = parseBlockingRules(settings);
  if (!blockingRules.ok) logger?.warn("collect.blocking_rules_invalid");
  let urlParameters: CollectionPolicy["urlParameters"];
  if (enableAliases) {
    try {
      const config = prepareUrlParameterPolicy(
        settings.urlParameterPolicy,
        blockingRules,
      );
      if (config) urlParameters = compileUrlParameterProjection(config);
    } catch {
      urlParameters = false;
    }
  }
  let pathAliases: CompiledIngestPathRules | undefined;
  if (enableAliases && settings.ingestPathRules !== undefined) {
    try {
      // An explicit empty rule document disables mapping but retains exact
      // route matching, because earlier Visits may still have aliased paths.
      pathAliases = compileIngestPathRules(settings.ingestPathRules);
    } catch {
      // Optional non-privacy normalization never weakens the raw site rules.
      logger?.warn("submit.ingest_path_rules_invalid");
    }
  }
  let ordinaryEventRules: PreparedOrdinaryRules | false | undefined;
  if (enableAliases && settings.ingestEventRules !== undefined) {
    try {
      // Empty rules disable transformation without dropping retained
      // proof checks for facts accepted under earlier configuration.
      ordinaryEventRules = compileOrdinaryEventRules(
        settings.ingestEventRules,
        settings.trackerFeatures,
      );
    } catch {
      ordinaryEventRules = false;
      logger?.warn("submit.ingest_event_rules_invalid");
    }
  }
  return {
    pathAliases,
    urlParameters,
    ordinaryEventRules,
    blockingRules,
    scriptSettings: normalizeSiteScriptSettings(settings),
    pageUrlHookEnabled: settings.pageUrlHookEnabled === true,
    outboundUrlHookTargets: settings.trackerFeatures?.outboundUrlHookTargets,
    fileDownloads:
      settings.trackerFeatures?.fileDownloads === true
        ? DEFAULT_FILE_DOWNLOADS
        : settings.trackerFeatures?.fileDownloads || undefined,
    commerce: settings.trackerFeatures?.commerce,
    customDom: settings.trackerFeatures?.customDom,
    dataLayer: settings.trackerFeatures?.dataLayer,
    pwa: settings.trackerFeatures?.pwa,
    printTracking: settings.trackerFeatures?.printTracking,
    networkConnectivity: settings.trackerFeatures?.networkConnectivity,
    engagement: settings.trackerFeatures?.engagement,
    webMcp: settings.trackerFeatures?.webMcp,
    anchorNavigation: settings.trackerFeatures?.anchorNavigation,
    uiInteraction: settings.trackerFeatures?.uiInteraction,
    elementClick: settings.trackerFeatures?.elementClick,
    elementImpression: settings.trackerFeatures?.elementImpression,
    fileSelection: settings.trackerFeatures?.fileSelection,
    links: settings.trackerFeatures ?? {},
    formCopyFeatures: settings.trackerFeatures ?? {},
    htmlMedia: settings.trackerFeatures?.htmlMedia,
    siteSearch: settings.trackerFeatures?.siteSearch,
    remoteMedia: {
      youtube: settings.trackerFeatures?.youtube,
      vimeo: settings.trackerFeatures?.vimeo,
    },
    notFoundEnabled: Boolean(settings.trackerFeatures?.notFound),
    notFoundPaths:
      typeof settings.trackerFeatures?.notFound === "object"
        ? settings.trackerFeatures.notFound.configuredPaths
        : [],
  };
}

/** Batch policies are lazy, bound to the verified site and never shared
 * across requests. Block decisions still use each record's own context. */
export function collectRequestPolicy(
  env: Env,
  siteId: string,
  logger?: InvocationLogger,
): ReadCollectionPolicy {
  let policy: Promise<CollectionPolicy | null> | undefined;
  return (requested) =>
    requested === siteId
      ? (policy ??= readCollectionPolicy(env, siteId, logger, true))
      : Promise.resolve(null);
}

async function decideCollectionPolicy(
  request: Request,
  payload: TrackerClientPayload | null,
  requestUrl: URL,
  supportedKinds: ReadonlySet<TrackerPayloadKind>,
  policyFor: ReadCollectionPolicy,
  source: IngestTracePayload["source"],
  attachedEvent: boolean,
  bridge?: "dataLayer" | "commerce" | "customDom",
): Promise<CollectionDecision> {
  const origin = parseOrigin(request);
  const originHostname = parseOriginHostname(origin);
  if (!payload) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId: "",
      payload: null,
      reason: "missing_payload",
    };
  }

  const kind = payload.kind;
  if (!isSupportedKind(kind, supportedKinds)) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId: "",
      payload: null,
      reason: "unsupported_kind",
      detail: { kind: String(kind || "") },
    };
  }

  const siteId = normalizeSiteSettingsKey(
    pickSiteIdFromPayload(payload, requestUrl),
  );
  if (!siteId) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId: "",
      payload: null,
      reason: "missing_site_id",
    };
  }

  const policy = await policyFor(siteId);
  if (!policy) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "missing_site_settings",
    };
  }

  if (policy.urlParameters === false)
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "url_parameter_policy_invalid",
    };

  const normalizedPayloadResult = normalizeForwardPayload(
    payload,
    siteId,
    kind,
  );
  if (!normalizedPayloadResult.payload) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: normalizedPayloadResult.reason,
      detail: normalizedPayloadResult.detail,
    };
  }

  const candidate = normalizedPayloadResult.payload;
  const isFormCopy =
    kind === "custom_event" &&
    typeof candidate.eventName === "string" &&
    ["#form_field", "#copy", "#form_start", "#form_submit"].includes(
      candidate.eventName,
    );
  if (
    isFormCopy &&
    (source !== "submit" ||
      request.headers.get("sec-gpc") === "1" ||
      request.headers.get("dnt") === "1" ||
      !allowsPathless404(policy.blockingRules) ||
      !allowsFormCopyEvent(
        policy.formCopyFeatures,
        candidate.eventName as string,
        candidate.eventData,
      ))
  ) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "observation_not_allowed",
    };
  }
  const isNotFound =
    kind === "custom_event" && candidate.eventName === NOT_FOUND_EVENT_NAME;
  if (
    isNotFound &&
    (source !== "submit" ||
      !policy.notFoundEnabled ||
      request.headers.get("sec-gpc") === "1" ||
      request.headers.get("dnt") === "1")
  ) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "observation_not_allowed",
    };
  }

  const elementName = kind === "custom_event" ? candidate.eventName : undefined;
  if (
    (elementName === ELEMENT_CLICK || elementName === ELEMENT_IMPRESSION) &&
    (source !== "submit" ||
      payload.pathname !== TRACKER_404_WITHHELD_PATH ||
      [
        "query",
        "hash",
        "title",
        "referrerUrl",
        "userId",
        "visitorId",
        "language",
        "timezone",
        "uaClientHints",
        "screenWidth",
        "screenHeight",
      ].some((k) => Object.prototype.hasOwnProperty.call(payload, k)) ||
      request.headers.get("sec-gpc") === "1" ||
      request.headers.get("dnt") === "1" ||
      !allowsPathless404(policy.blockingRules) ||
      !permitsElementObservation(
        elementName,
        candidate.eventData,
        policy.elementClick,
        policy.elementImpression,
      ))
  ) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "observation_not_allowed",
    };
  }
  if (
    (elementName === ANCHOR_NAVIGATION || elementName === UI_INTERACTION) &&
    (source !== "submit" ||
      payload.pathname !== TRACKER_404_WITHHELD_PATH ||
      request.headers.get("sec-gpc") === "1" ||
      request.headers.get("dnt") === "1" ||
      !allowsPathless404(policy.blockingRules) ||
      !permitsAnchorUi(
        elementName,
        candidate.eventData,
        policy.anchorNavigation,
        policy.uiInteraction,
      ))
  )
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "observation_not_allowed",
    };
  const parsedBlockingRules = policy.blockingRules;
  const legacyDomainRules = parsedBlockingRules.fields.domains;
  if (
    legacyDomainRules.sourceVersion === 1 &&
    legacyDomainRules.rules.length > 0 &&
    !originHostname
  ) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      normalizedPayload: normalizedPayloadResult.payload,
      blockedFields: ["domains"],
      reason: "origin_not_allowed",
      detail: { origin, originHostname },
    };
  }
  const requestContext = blockingContext(
    request,
    payload,
    candidate,
    originHostname,
    kind,
  );
  const eventData = candidate.eventData;
  const outbound = policy.outboundUrlHookTargets;
  if (
    kind === "custom_event" &&
    candidate.eventName === OUTBOUND_EVENT_NAME &&
    (outbound === null ||
      (outbound?.length &&
        (source !== "submit" ||
          !policy.scriptSettings.autoTrackOutboundLinks ||
          !policy.pageUrlHookEnabled ||
          !allowsPathless404(parsedBlockingRules) ||
          requestContext.pathname !== DOWNLOAD_WITHHELD_PATH ||
          request.headers.get("sec-gpc") === "1" ||
          request.headers.get("dnt") === "1" ||
          !acceptsOutboundUrlTarget(
            outbound,
            eventData,
            candidate.hostname ?? originHostname,
          ))))
  )
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "observation_not_allowed",
    };
  const link = linkFeatureFor(candidate.eventName);
  if (
    kind === "custom_event" &&
    isMediaEventName(candidate.eventName) &&
    (source !== "submit" ||
      !allowsPathless404(parsedBlockingRules) ||
      requestContext.pathname !== MEDIA_WITHHELD_PATH ||
      request.headers.get("sec-gpc") === "1" ||
      request.headers.get("dnt") === "1" ||
      !(
        acceptsHtmlMedia(policy.htmlMedia, candidate.eventName, eventData) ||
        acceptsRemoteMedia(policy.remoteMedia, candidate.eventName, eventData)
      ))
  )
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "observation_not_allowed",
    };
  if (
    kind === "custom_event" &&
    ((bridge &&
      (source !== "submit" ||
        !allowsPathless404(parsedBlockingRules) ||
        request.headers.get("sec-gpc") === "1" ||
        request.headers.get("dnt") === "1" ||
        !(bridge === "customDom"
          ? acceptsCustomDom(policy.customDom, candidate.eventName, eventData)
          : bridge === "commerce"
            ? acceptsCommerce(policy.commerce, candidate.eventName, eventData)
            : acceptsDataLayer(
                policy.dataLayer,
                candidate.eventName,
                eventData,
              )))) ||
      (link &&
        (source !== "submit" ||
          request.headers.get("sec-gpc") === "1" ||
          request.headers.get("dnt") === "1" ||
          requestContext.pathname !== DOWNLOAD_WITHHELD_PATH ||
          !allowsPathless404(parsedBlockingRules) ||
          !permitsLinkEvent(
            link,
            policy.links[link] || undefined,
            eventData,
          ))) ||
      (candidate.eventName === FILE_SELECTION_NAME &&
        (source !== "submit" ||
          request.headers.get("sec-gpc") === "1" ||
          request.headers.get("dnt") === "1" ||
          requestContext.pathname !== DOWNLOAD_WITHHELD_PATH ||
          !allowsPathless404(parsedBlockingRules) ||
          !acceptsFileSelection(policy.fileSelection, eventData))) ||
      (candidate.eventName === FILE_DOWNLOAD_NAME &&
        (source !== "submit" ||
          request.headers.get("sec-gpc") === "1" ||
          request.headers.get("dnt") === "1" ||
          requestContext.pathname !== DOWNLOAD_WITHHELD_PATH ||
          !allowsPathless404(parsedBlockingRules) ||
          !acceptsFileDownload(
            policy.fileDownloads,
            eventData,
            requestContext.hostname,
          ))) ||
      (candidate.eventName === SITE_SEARCH_EVENT_NAME &&
        (source !== "submit" ||
          !allowsPathless404(parsedBlockingRules) ||
          requestContext.pathname !== SITE_SEARCH_WITHHELD_PATH ||
          request.headers.get("sec-gpc") === "1" ||
          request.headers.get("dnt") === "1" ||
          !acceptsSiteSearch(policy.siteSearch, eventData))) ||
      (isPwaEvent(candidate.eventName) &&
        (source !== "submit" ||
          !policy.pwa ||
          !allowsPathless404(parsedBlockingRules) ||
          requestContext.pathname !== TRACKER_404_WITHHELD_PATH ||
          request.headers.get("sec-gpc") === "1" ||
          request.headers.get("dnt") === "1")) ||
      (printNetworkEvent(candidate.eventName) &&
        (source !== "submit" ||
          !acceptsPrintNetwork(
            candidate.eventName,
            eventData,
            policy.printTracking,
            policy.networkConnectivity,
          ) ||
          !allowsPathless404(parsedBlockingRules) ||
          requestContext.pathname !== TRACKER_404_WITHHELD_PATH ||
          request.headers.get("sec-gpc") === "1" ||
          request.headers.get("dnt") === "1")) ||
      (candidate.eventName === ENGAGEMENT_EVENT_NAME &&
        (source !== "submit" ||
          !acceptsEngagement(policy.engagement, eventData) ||
          !allowsPathless404(parsedBlockingRules) ||
          requestContext.pathname !== TRACKER_404_WITHHELD_PATH ||
          request.headers.get("sec-gpc") === "1" ||
          request.headers.get("dnt") === "1")) ||
      (candidate.eventName === WEBMCP_EVENT_NAME &&
        (source !== "submit" ||
          !policy.webMcp ||
          !allowsPathless404(parsedBlockingRules) ||
          requestContext.pathname !== TRACKER_404_WITHHELD_PATH ||
          request.headers.get("sec-gpc") === "1" ||
          request.headers.get("dnt") === "1" ||
          !eventData ||
          typeof eventData !== "object" ||
          !("toolKey" in eventData) ||
          typeof eventData.toolKey !== "string" ||
          !policy.webMcp.toolKeys.includes(eventData.toolKey) ||
          ("errorCode" in eventData && !policy.webMcp.recordErrors))))
  ) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "observation_not_allowed",
    };
  }
  if (
    isNotFound &&
    requestContext.pathname === TRACKER_404_WITHHELD_PATH &&
    (!allowsPathless404(parsedBlockingRules) ||
      (eventData !== null &&
        typeof eventData === "object" &&
        "requestedPath" in eventData))
  ) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "observation_not_allowed",
    };
  }
  if (
    isNotFound &&
    eventData !== null &&
    typeof eventData === "object" &&
    "detection" in eventData &&
    eventData.detection === "configured_path" &&
    (typeof requestContext.pathname !== "string" ||
      !policy.notFoundPaths.includes(requestContext.pathname))
  ) {
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      reason: "observation_not_allowed",
    };
  }
  const alternatePath =
    isNotFound &&
    eventData !== null &&
    typeof eventData === "object" &&
    "requestedPath" in eventData
      ? eventData.requestedPath
      : undefined;
  let blocking = matchBlockingRules(parsedBlockingRules, requestContext);
  if (blocking.allowed && typeof alternatePath === "string") {
    blocking = matchBlockingRules(parsedBlockingRules, {
      ...requestContext,
      pathname: alternatePath,
    });
  }
  const aliases = source === "submit" ? policy.pathAliases : undefined;
  const canAlias =
    !!aliases &&
    (kind === "pageview" || (attachedEvent && kind === "custom_event"));
  const path = requestContext.pathname;
  if (blocking.allowed && canAlias && typeof path === "string") {
    // Preserve existing exact-rule checks for linked system observations,
    // without applying numeric normalization to their privacy boundary.
    const ordinaryPath =
      kind === "pageview" ||
      (candidate.eventName && !/^[@#]/.test(candidate.eventName));
    const alias = aliases(path, ordinaryPath ? undefined : "exact-only");
    if (alias !== path) {
      blocking = matchBlockingRules(parsedBlockingRules, {
        ...requestContext,
        pathname: alias,
      });
      // A linked system observation must pass both privacy gates, but its
      // own schema and context stay untouched.
      if (blocking.allowed && ordinaryPath) candidate.pathname = alias;
    }
  }
  if (!blocking.allowed) {
    const firstBlock = blocking.blockedBy[0];
    return {
      shouldForward: false,
      allowOrigin: origin,
      siteId,
      payload: null,
      normalizedPayload: normalizedPayloadResult.payload,
      blockedFields: firstBlock
        ? BLOCKING_FIELD_IDS.filter((field) =>
            blocking.blockedBy.some((match) => match.field === field),
          )
        : undefined,
      reason: firstBlock ? `blocked_${firstBlock.field}` : "blocked_by_rule",
      detail: firstBlock ? { match: firstBlock } : undefined,
    };
  }

  if (policy.urlParameters) {
    const { scriptSettings, urlParameters } = policy;
    const project = (query?: string, hash?: string) =>
      urlParameters({
        query: scriptSettings.trackQueryParams ? query : "",
        hash: scriptSettings.trackHash ? hash : "",
      });
    const { query, hash } = project(candidate.query, candidate.hash);
    if (candidate.query !== undefined) candidate.query = query;
    if (candidate.hash !== undefined) candidate.hash = hash;
    if (candidate.referrerUrl) {
      try {
        const previous = new URL(candidate.referrerUrl);
        if (
          normalizeClientHostname(previous.hostname) === requestContext.hostname
        ) {
          const fields = project(previous.search, previous.hash);
          previous.username = previous.password = "";
          previous.search = fields.query ?? "";
          previous.hash = fields.hash ?? "";
          candidate.referrerUrl = previous.href;
        }
      } catch {
        delete candidate.referrerUrl;
      }
    }
  }

  return {
    shouldForward: true,
    allowOrigin: origin,
    siteId,
    payload: candidate,
    ...((aliases || policy.urlParameters) && kind === "pageview"
      ? { exactPriorVisit: true as const }
      : {}),
    ...(policy.urlParameters ? { omitReceivedUrl: true as const } : {}),
    scriptSettings: policy.scriptSettings,
  };
}
function normalizeForwardPayload(
  payload: TrackerClientPayload,
  siteId: string,
  kind: TrackerPayloadKind,
): {
  payload: TrackerClientPayload | null;
  reason: string;
  detail?: Record<string, unknown>;
} {
  const visitId = coerceTrimmedString(payload.visitId, 128);
  if (!visitId) return { payload: null, reason: "missing_visit_id" };

  const normalizedPayload: TrackerClientPayload = {
    ...payload,
    siteId,
    kind,
    visitId,
  };
  delete normalizedPayload.collectToken;
  const uaClientHints = normalizeTrackerUaClientHints(payload.uaClientHints);
  if (uaClientHints) {
    normalizedPayload.uaClientHints = uaClientHints;
  } else {
    delete normalizedPayload.uaClientHints;
  }

  if (canCheckPath(payload, kind)) {
    const pathname = normalizePayloadPathname(payload.pathname);
    if (!pathname) {
      return {
        payload: null,
        reason: "invalid_pathname",
        detail: { pathname: String(payload.pathname || "") },
      };
    }
    normalizedPayload.pathname = pathname;
  }

  if (kind === "pageview") {
    const hostname = normalizeClientHostname(payload.hostname);
    if (!hostname) {
      return {
        payload: null,
        reason: "missing_hostname",
        detail: { hostname: String(payload.hostname || "") },
      };
    }
    normalizedPayload.hostname = hostname;
  }

  if (kind === "custom_event") {
    const eventName = coerceTrimmedString(payload.eventName, 120);
    if (!eventName) return { payload: null, reason: "missing_event_name" };
    normalizedPayload.eventName = eventName;
  }

  if (kind === "visibility") {
    const visibilityState = coerceTrimmedString(payload.visibilityState, 20);
    if (visibilityState !== "hidden" && visibilityState !== "visible") {
      return {
        payload: null,
        reason: "invalid_visibility_state",
        detail: { visibilityState },
      };
    }
    normalizedPayload.visibilityState = visibilityState;
  }

  return { payload: normalizedPayload, reason: "" };
}
function createTraceId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}
export const collectCorsHeaders = toCorsHeaders;
export function collectNoContent(origin: string | null): Response {
  return noContent(origin);
}
function noContent(origin: string | null): Response {
  return new Response(null, { status: 204, headers: toCorsHeaders(origin) });
}
function jsonError(
  origin: string | null,
  message: string,
  status: 400 | 413 | 422 = 400,
): Response {
  return jsonResponse(
    { ok: false, error: message },
    status,
    toCorsHeaders(origin),
  );
}
/**
 * 按站点的跟踪强度决定是否采用客户端上报的访客 ID：
 * - strong：始终采用（包括欧盟访客）；
 * - smart：欧盟访客不采用，即使脚本或客户端仍带了 ID（服务端兜底，脚本本身也不会发送）；
 * - weak：始终不采用。
 * 不采用时清空 visitorId，入库时会改为由 IP、UA 与每日盐派生的标识。
 */
export function applyTrackingStrength(
  payload: TrackerClientPayload,
  trackingStrength: TrackingStrength,
  isEUCountry: boolean,
): TrackerClientPayload {
  const keepClientVisitorId =
    trackingStrength === "strong" ||
    (trackingStrength === "smart" && !isEUCountry);
  if (keepClientVisitorId || !payload.visitorId) return payload;
  return { ...payload, visitorId: "" };
}

export type PreparedCollectForward =
  | { forward: false; allowOrigin: string | null }
  | {
      forward: true;
      allowOrigin: string | null;
      siteId: string;
      envelope: IngestEnvelopePayload;
    };
/**
 * Private collection stage shared by /collect and /submit: site settings,
 * blocking rules, bot protection and visitor-identity policy. The caller has
 * already authenticated the request and owns delivery to the Ingest DO.
 */
export async function prepareCollectForward(
  requestWithCf: Request,
  env: Env,
  payload: TrackerClientPayload | null,
  url: URL,
  trace: IngestTracePayload,
  logger?: InvocationLogger,
  supportedKinds: ReadonlySet<TrackerPayloadKind> = SUPPORTED_KINDS,
  options: {
    policyFor?: ReadCollectionPolicy;
    diagnostics?: "transport-only";
    attachedEvent?: boolean;
    bridge?: "dataLayer" | "commerce" | "customDom";
  } = {},
): Promise<PreparedCollectForward> {
  const origin = parseOrigin(requestWithCf);
  const policyFor =
    options.policyFor ??
    ((siteId) => readCollectionPolicy(env, siteId, logger));
  const writeDiagnostic = (
    input: Omit<RequestAnalyticsInput, "projection">,
  ) => {
    writeRequestAnalyticsPoint(
      env,
      { ...input, projection: options.diagnostics },
      logger,
    );
  };
  const decide = () =>
    decideCollectionPolicy(
      requestWithCf,
      payload,
      url,
      supportedKinds,
      policyFor,
      trace.source,
      options.attachedEvent === true,
      options.bridge,
    );
  const decision = logger
    ? await logger.measure("collect.policy", decide)
    : await decide();
  if (!decision.shouldForward) {
    if (
      decision.normalizedPayload &&
      decision.blockedFields &&
      decision.blockedFields.length > 0
    ) {
      logger?.info("collect.custom_blocked");
      writeDiagnostic({
        request: requestWithCf,
        payload: decision.normalizedPayload,
        siteId: decision.siteId,
        origin: decision.allowOrigin,
        traceId: trace.id,
        receivedAt: trace.acceptedAt,
        category: "custom_block",
        disposition: "blocked",
        reasons: customBlockReasons(decision.blockedFields),
      });
    }
    logger?.warn(`collect.rejected.${decision.reason}`);
    return { forward: false, allowOrigin: decision.allowOrigin };
  }

  const classification = classifyCollectBotTraffic({
    request: requestWithCf,
    payload: decision.payload,
    origin,
  });

  if (
    classification.category === "bot" &&
    decision.scriptSettings.botProtectionEnabled !== false
  ) {
    logger?.info("collect.bot_diverted");
    writeDiagnostic({
      request: requestWithCf,
      payload: decision.payload,
      siteId: decision.siteId,
      origin: decision.allowOrigin,
      traceId: trace.id,
      receivedAt: trace.acceptedAt,
      category: "bot",
      disposition: "blocked",
      reasons: classification.reasons,
    });
    return { forward: false, allowOrigin: decision.allowOrigin };
  }

  if (
    classification.category === "suspected_bot" &&
    decision.scriptSettings.hostingProxyBlockingEnabled === true &&
    (classification.reasons.includes("hosting_asn") ||
      classification.reasons.includes("network_service_asn"))
  ) {
    logger?.info("collect.bot_diverted");
    writeDiagnostic({
      request: requestWithCf,
      payload: decision.payload,
      siteId: decision.siteId,
      origin: decision.allowOrigin,
      traceId: trace.id,
      receivedAt: trace.acceptedAt,
      category: "suspected_bot",
      disposition: "blocked",
      reasons: classification.reasons,
    });
    return { forward: false, allowOrigin: decision.allowOrigin };
  }

  const clientPayload = applyTrackingStrength(
    decision.payload,
    decision.scriptSettings.trackingStrength,
    Boolean(
      (requestWithCf as Request & { cf?: { isEUCountry?: boolean } }).cf
        ?.isEUCountry,
    ),
  );
  const envelope: IngestEnvelopePayload = {
    request: serializeRequestPayload(
      requestWithCf,
      JSON.stringify(clientPayload),
      decision.omitReceivedUrl,
    ),
    client: clientPayload,
    trace,
    ...(decision.exactPriorVisit ? { exactPriorVisit: true as const } : {}),
  };

  writeDiagnostic({
    request: requestWithCf,
    payload: decision.payload,
    siteId: decision.siteId,
    origin: decision.allowOrigin,
    traceId: trace.id,
    receivedAt: trace.acceptedAt,
    category: classification.category,
    disposition: "included",
    reasons: classification.reasons,
  });

  return {
    forward: true,
    allowOrigin: decision.allowOrigin,
    siteId: decision.siteId,
    envelope,
  };
}

export async function handleCollectOptionsRequest(
  request: Request,
): Promise<Response> {
  return noContent(parseOrigin(request));
}
export async function handleCollectRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url = new URL(request.url),
  logger?: InvocationLogger,
): Promise<Response> {
  // Body 大小限制检查
  const sizeError = assertContentSize(request, BODY_SIZE_LIMITS.COLLECT);
  if (sizeError) return sizeError;

  const requestWithCf = request;
  const origin = parseOrigin(requestWithCf);
  const trace: IngestTracePayload = {
    id: createTraceId(),
    source: "collect",
    acceptedAt: Date.now(),
  };

  const body = logger
    ? await logger.measure("collect.request_body_read", () =>
        requestWithCf.text(),
      )
    : await requestWithCf.text();
  let payload: TrackerClientPayload | null = null;
  if (body) {
    try {
      payload = sanitizeInputPayload(JSON.parse(body));
      // Revision and identity-clearing are server-set fields of POST /submit.
      if (payload) {
        delete payload.revision;
        delete payload.clearUser;
      }
    } catch {
      logger?.warn("collect.rejected.invalid_json");
      return jsonError(origin, "Invalid JSON payload", 400);
    }
  }

  if (payload) {
    const siteId = normalizeSiteSettingsKey(
      pickSiteIdFromPayload(payload, url),
    );
    const verify = () =>
      verifyCollectToken({
        env,
        token: collectTokenFromPayload(payload),
        siteId,
        ip: requestIp(requestWithCf),
      });
    const verification = logger
      ? await logger.measure("collect.token_verify", verify)
      : await verify();
    if (!verification.ok) {
      logger?.warn(`collect.rejected.${verification.reason}`);
      return noContent(origin);
    }
  }

  if (payload?.kind === "custom_event") {
    const eventDataResult = expandCustomEventData(payload.eventData);
    if (!eventDataResult.ok) {
      logger?.warn("collect.rejected.invalid_custom_event_data");
      return jsonError(origin, eventDataResult.error, eventDataResult.status);
    }
  }

  const prepared = await prepareCollectForward(
    requestWithCf,
    env,
    payload,
    url,
    trace,
    logger,
  );
  if (!prepared.forward) return noContent(prepared.allowOrigin);
  const decision = prepared;
  const envelope = prepared.envelope;
  const doId = env.INGEST_DO.idFromName(decision.siteId);
  const stub = env.INGEST_DO.get(doId);
  logger?.info("collect.forward_queued");

  const forward = stub
    .fetch("https://ingest.internal/ingest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(envelope),
    })
    .then((response) => {
      void response;
    })
    .catch(() => undefined);
  ctx.waitUntil(logger ? logger.track(forward) : forward);

  return noContent(decision.allowOrigin);
}
