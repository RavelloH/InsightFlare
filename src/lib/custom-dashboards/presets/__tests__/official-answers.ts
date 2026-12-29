import type { OfficialAnalysisId } from "@/lib/custom-dashboards/presets/official-analyses";

type Cell = number | string | null;
type Row = readonly Cell[];

export type OfficialAnswer =
  | number
  | {
      readonly kind: "trend";
      readonly counts: Readonly<Record<string, number>>;
    }
  | {
      readonly kind: "table";
      readonly fields: readonly string[];
      readonly rows: readonly Row[];
    }
  | {
      readonly kind: "share";
      readonly matching: number;
      readonly eligible: number;
    };

const trend = (counts: Readonly<Record<string, number>>): OfficialAnswer => ({
  kind: "trend",
  counts,
});
const table = (
  fields: readonly string[],
  ...rows: readonly Row[]
): OfficialAnswer => ({ kind: "table", fields, rows });
const share = (matching: number, eligible: number): OfficialAnswer => ({
  kind: "share",
  matching,
  eligible,
});

// Fixed answers derived from the explicitly inserted observations. These
// values are independent of query definitions, Canvas transforms and SQL.
export const officialAnswers = {
  links: {
    outboundClicks: 2,
    internalClicks: 1,
    downloadIntents: 1,
    outboundVisitors: 1,
    outboundSessions: 1,
    contactClicks: 1,
    linkTrend: trend({
      "system:#outbound_click": 2,
      "system:#internal_click": 1,
      "system:#file_download": 1,
      "system:#contact_click": 1,
      "system:#anchor_navigation": 1,
    }),
    outboundDomains: table(
      ["pathname", "domain", "value"],
      ["/", "docs.example", 1],
      [null, "docs.example", 1],
    ),
    internalTargets: table(["pathname", "path", "value"], ["/", "/pricing", 1]),
    downloadTypes: table(
      ["extension", "host", "value"],
      ["pdf", "docs.example", 1],
    ),
    contactChannels: table(["channel", "value"], ["email", 1]),
    shareOutcomes: table(
      ["channel", "action", "value"],
      ["native", "intent", 1],
      ["native", "completed", 1],
    ),
    anchors: table(["pathname", "anchor", "value"], ["/", "install", 1]),
  },
  "site-search": {
    searches: 5,
    knownSearchResults: 2,
    searchesWithResults: 1,
    searchesWithoutResults: 1,
    noResultShare: share(1, 2),
    keywordCoverage: share(2, 5),
    searchTrend: trend({ total: 5 }),
    searchKeywords: table(
      ["query", "value"],
      ["pricing", 1],
      ["undocumented", 1],
    ),
    searchMethods: table(
      ["method", "value"],
      ["app", 2],
      ["url", 1],
      ["form", 1],
      ["input", 1],
    ),
  },
  elements: {
    elementClicks: 2,
    elementImpressions: 1,
    elementTrends: trend({
      "system:#element_click": 2,
      "system:#element_impression": 1,
    }),
    clickedElements: table(
      ["name", "group", "pathname", "value"],
      ["signup", null, "/", 2],
    ),
    viewedElements: table(
      ["name", "group", "pathname", "value"],
      ["signup", null, "/", 1],
    ),
    elementDevices: table(
      ["key", "deviceType", "value"],
      ["system:#element_click", "desktop", 2],
      ["system:#element_impression", "desktop", 1],
    ),
    elementBrowsers: table(
      ["key", "browser", "value"],
      ["system:#element_click", "Chrome", 2],
      ["system:#element_impression", "Chrome", 1],
    ),
  },
  forms: {
    formStarts: 1,
    submitAttempts: 1,
    fileSelections: 1,
    averageFormTime: (2_000 + 4_000) / 2,
    formTrend: trend({ "system:#form_start": 1, "system:#form_submit": 2 }),
    formOutcomes: table(
      ["form", "outcome", "value"],
      ["signin", "attempt", 1],
      ["signin", "success", 1],
    ),
    formFields: table(
      ["form", "field", "type", "value", "focusMs"],
      ["signin", "company", "text", 1, 2_000],
    ),
    fileCategories: table(
      ["category", "size", "value", "files"],
      ["image", "under_100kb", 1, 2],
    ),
  },
  media: {
    playbackStarts: 2,
    playbackSummaries: 3,
    playbackCompletions: 1,
    playbackErrors: 1,
    completionShare: share(1, 2),
    averagePlayedTime: (8_000 + 2_000 + 5_000) / 3,
    playbackTrend: trend({
      "system:#media_start": 2,
      "system:#media_end": 3,
      "system:#media_error": 1,
    }),
    mediaProviders: table(
      ["provider", "type", "value", "watchedPercent", "playedMs"],
      ["html5", "video", 2, 75, (8_000 + 5_000) / 2],
      ["vimeo", "video", 1, null, 2_000],
    ),
    mediaSources: table(
      ["provider", "name", "pathname", "value"],
      ["html5", "intro", "/", 1],
      ["vimeo", null, "/", 1],
    ),
    htmlMediaAssets: table(
      ["src", "pathname", "value"],
      ["/intro.mp4", "/", 1],
    ),
    remoteMediaVideos: table(
      ["provider", "videoId", "pathname", "value"],
      ["vimeo", "123456", "/", 1],
    ),
    mediaErrors: table(
      ["provider", "error", "value"],
      ["youtube", "network", 1],
    ),
  },
  "content-interactions": {
    copies: 1,
    printDialogs: 1,
    engagementSegments: 1,
    activeTime: 5_000,
    contentTrends: trend({
      "system:#copy": 1,
      "system:#print": 1,
      "system:#ui_interaction": 1,
    }),
    copiedContent: table(
      ["type", "name", "pathname", "value"],
      ["code", "example", "/", 1],
    ),
    uiActions: table(
      ["type", "action", "name", "value"],
      ["accordion", "open", null, 1],
    ),
    engagementByPage: table(
      ["pathname", "activeMs", "segments"],
      ["/", 5_000, 1],
    ),
  },
  "page-diagnostics": {
    notFoundObservations: 1,
    networkReconnects: 1,
    pwaInstalls: 1,
    pwaLaunches: 1,
    averageOfflineTime: 5_000,
    diagnosticTrend: trend({
      "system:#404": 1,
      "system:#network_change": 1,
      "system:#pwa_install_prompt": 1,
      "system:#pwa_install": 1,
      "system:#pwa_launch": 1,
    }),
    notFoundPaths: table(
      ["requestedPath", "pathname", "detection", "value"],
      ["/old", "/", "marker", 1],
    ),
    networkTypes: table(
      ["effectiveType", "deviceType", "value"],
      ["4g", "desktop", 1],
    ),
    pwaPromptOutcomes: table(
      ["outcome", "source", "value"],
      ["shown", "app", 1],
    ),
    pwaLaunchModes: table(
      ["displayMode", "detection", "value"],
      ["standalone", "media_query", 1],
    ),
  },
  webmcp: {
    webmcpCalls: 4,
    webmcpFailures: 1,
    webmcpFailureShare: share(1, 2),
    webmcpP95: 5 + 0.95 * (105 - 5),
    webmcpTrend: trend({ total: 4 }),
    webmcpOutcomes: table(
      ["toolKey", "outcome", "value"],
      ["docs", "success", 1],
      ["docs", "failure", 1],
      ["help", "cancelled", 1],
      ["help", "unknown", 1],
    ),
    webmcpErrors: table(
      ["toolKey", "errorCode", "value"],
      ["docs", "execution", 1],
    ),
  },
  commerce: {
    productViews: 1,
    addToCart: 0,
    checkoutStarts: 0,
    purchaseObservations: 1,
    refundObservations: 1,
    shopTrend: trend({ "custom:view_item": 1, "custom:purchase": 1 }),
    shopEventNames: table(
      ["key", "value"],
      ["custom:view_item", 1],
      ["custom:purchase", 1],
      ["custom:refund", 1],
    ),
    shopPages: table(
      ["pathname", "key", "value"],
      [null, "custom:view_item", 1],
      [null, "custom:purchase", 1],
      [null, "custom:refund", 1],
    ),
  },
} satisfies Record<
  OfficialAnalysisId,
  Readonly<Record<string, OfficialAnswer>>
>;
