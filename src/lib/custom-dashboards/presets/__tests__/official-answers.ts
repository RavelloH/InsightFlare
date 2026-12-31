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
    }
  | {
      /** One figure per dataset of a metric list. */
      readonly kind: "figures";
      readonly values: Readonly<Record<string, number>>;
    }
  | {
      /** How many observations a histogram's bins hold together. */
      readonly kind: "binned";
      readonly total: number;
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
const figures = (values: Readonly<Record<string, number>>): OfficialAnswer => ({
  kind: "figures",
  values,
});
const binned = (total: number): OfficialAnswer => ({ kind: "binned", total });

// Fixed answers derived from the explicitly inserted observations. These
// values are independent of query definitions, Canvas transforms and SQL.
export const officialAnswers = {
  links: {
    downloadedFiles: table(
      ["name", "path", "value"],
      ["guide", "/guide.pdf", 1],
    ),
    outboundTexts: table(
      ["text", "domain", "value"],
      ["Guide", "docs.example", 1],
      [null, "docs.example", 1],
    ),
    contactNames: table(["name", "value"], ["sales", 1]),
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
    outboundDomains: table(["domain", "value"], ["docs.example", 2]),
    internalTargets: table(["pathname", "path", "value"], ["/", "/pricing", 1]),
    downloadTypes: table(
      ["extension", "host", "value"],
      ["pdf", "docs.example", 1],
    ),
    contactChannels: table(["channel", "value"], ["email", 1]),
    shareOutcomes: table(
      ["category", "series", "value"],
      ["native", "intent", 1],
      ["native", "completed", 1],
    ),
    anchors: table(["anchor", "value"], ["install", 1]),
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
    searchResultSpread: binned(2),
    searchKeywordRanking: table(
      ["query", "value"],
      ["pricing", 1],
      ["undocumented", 1],
    ),
  },
  elements: {
    elementClicks: 2,
    elementImpressions: 1,
    elementTrends: trend({
      "system:#element_click": 2,
      "system:#element_impression": 1,
    }),
    clickedElements: table(["name", "value"], ["signup", 2]),
    viewedElements: table(
      ["name", "group", "pathname", "value"],
      ["signup", null, "/", 1],
    ),
    elementDevices: table(
      ["deviceType", "name", "value"],
      ["desktop", "signup", 2],
    ),
    elementBrowsers: table(
      ["category", "series", "value"],
      ["Chrome", "system:#element_click", 2],
      ["Chrome", "system:#element_impression", 1],
    ),
  },
  forms: {
    formSummary: figures({
      "formStarts-metric": 1,
      "submitAttempts-metric": 1,
      "fileSelections-metric": 1,
    }),
    formDuration: binned(2),
    formFieldFocus: table(["field", "value"], ["company", 2_000]),
    formTrend: trend({ "system:#form_start": 1, "system:#form_submit": 4 }),
    formOutcomes: table(
      ["category", "series", "value"],
      ["signin", "attempt", 1],
      ["signin", "success", 1],
      ["signin", "abandon", 1],
      ["signin", "failure", 1],
    ),
    abandonFields: table(["lastField", "value"], ["company", 1]),
    failureReasons: table(["reason", "value"], ["server", 1]),
    fieldHesitation: table(["field", "value"], ["company", 1_500]),
    formFields: table(
      ["form", "field", "type", "value", "focusMs"],
      ["signin", "company", "text", 1, 2_000],
    ),
    fileCategories: table(["category", "value"], ["image", 1]),
    averageFormTime: (2_000 + 4_000) / 2,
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
      ["category", "series", "value"],
      ["youtube", "network", 1],
    ),
    watchedSpread: binned(1),
    mediaShare: table(["provider", "value"], ["html5", 1], ["vimeo", 1]),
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
    engagementByPage: table(["pathname", "value"], ["/", 5_000]),
    copiedTreemap: table(["name", "value"], ["example", 1]),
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
      ["deviceType", "effectiveType", "value"],
      ["desktop", "4g", 1],
    ),
    pwaPromptOutcomes: table(["outcome", "value"], ["shown", 1]),
    pwaLaunchModes: table(["displayMode", "value"], ["standalone", 1]),
    offlineSpread: binned(1),
  },
  webmcp: {
    webmcpFailureCategories: table(["errorCode", "value"], ["execution", 1]),
    webmcpDurationByTool: table(
      [
        "group",
        "spread_lower",
        "spread_q1",
        "spread_median",
        "spread_q3",
        "spread_upper",
      ],
      ["docs", 5, 30, 55, 80, 105],
      ["help", null, null, null, null, null],
    ),
    webmcpDurationSpread: binned(2),
    webmcpTrend: trend({ total: 4 }),
    webmcpOutcomes: table(
      ["category", "series", "value"],
      ["docs", "success", 1],
      ["docs", "failure", 1],
      ["help", "cancelled", 1],
      ["help", "unknown", 1],
    ),
    webmcpErrors: table(
      ["toolKey", "errorCode", "value"],
      ["docs", "execution", 1],
    ),
    webmcpCalls: 4,
    webmcpFailures: 1,
    webmcpFailureShare: share(1, 2),
    webmcpP95: 5 + 0.95 * (105 - 5),
  },
  commerce: {
    purchaseValueTrend: trend({ USD: 190 }),
    shopValues: table(
      ["key", "currency", "amount"],
      ["custom:purchase", "USD", 190],
      ["custom:refund", "USD", 90],
    ),
    purchaseCurrencies: table(["currency", "value"], ["USD", 1]),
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
    shopShare: table(
      ["key", "value"],
      ["custom:view_item", 1],
      ["custom:purchase", 1],
      ["custom:refund", 1],
    ),
  },
} satisfies Record<
  OfficialAnalysisId,
  Readonly<Record<string, OfficialAnswer>>
>;
