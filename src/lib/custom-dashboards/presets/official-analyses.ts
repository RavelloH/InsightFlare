import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { COMMERCE_EVENTS } from "@insightflare/sdk-core/commerce";
import { FORM_OUTCOMES } from "@insightflare/sdk-core/form-events";
import {
  type SystemEventName,
  systemEventRegistry,
} from "@insightflare/sdk-core/registry";

import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type { AppMessages } from "@/lib/i18n/messages";

import { instantiateCardPreset } from "./instantiate";
import {
  asAmount,
  asDuration,
  captioned,
  categories,
  device,
  eventBoxPlot,
  eventBreakdown,
  eventDistribution,
  eventHeatmap,
  eventHistogram,
  eventIdentity,
  eventMetric,
  eventShare,
  eventSummary,
  eventSumTrend,
  eventTable,
  eventTrend,
  knownEnum,
  latencyPercentile,
  type OfficialCardRecipe,
  pagePath,
  payload,
  sized,
} from "./official-analysis-recipes";
import { countOf, property, reduce } from "./recipes";

type SiteSource = Extract<DataSource, { type: "site" }>;

interface OfficialAnalysisDefinition {
  readonly id: string;
  readonly version: number;
  readonly priority: "P0" | "P1";
  readonly route: `events/official/${string}`;
  readonly eventKeys: readonly string[];
  readonly plugins: readonly TrackerFeature[];
  readonly cards: readonly OfficialCardRecipe[];
}

function observation(name: SystemEventName) {
  const definition = systemEventRegistry.get(name);
  if (
    definition?.kind !== "observation" ||
    !definition.browserProducers?.length
  ) {
    throw new Error("Unavailable official observation: " + name);
  }
  return [eventKey(name, true)];
}

function theme<const Id extends string>(
  id: Id,
  priority: OfficialAnalysisDefinition["priority"],
  eventKeys: readonly string[],
  cards: readonly OfficialCardRecipe[],
  extraPlugins: readonly TrackerFeature[] = [],
) {
  const plugins = new Set<string>(extraPlugins);
  for (const key of eventKeys) {
    const target = parseEventKey(key);
    if (!target?.system) continue;
    for (const plugin of systemEventRegistry.get(target.name)
      ?.browserProducers ?? [])
      plugins.add(plugin);
  }
  return {
    id,
    version: 1,
    priority,
    route: `events/official/${id}`,
    eventKeys,
    plugins: [...plugins] as TrackerFeature[],
    cards,
  } as const satisfies OfficialAnalysisDefinition;
}

const outbound = observation("#outbound_click");
const internal = observation("#internal_click");
const download = observation("#file_download");
const contact = observation("#contact_click");
const share = observation("#share");
const anchor = observation("#anchor_navigation");
const links = [
  ...outbound,
  ...internal,
  ...download,
  ...contact,
  ...share,
  ...anchor,
];

const search = observation("#site_search");
const resultCount = payload("resultCount");
const knownResult = resultCount + " gte 0";
const noResults = resultCount + " eq 0";
const withResults = resultCount + " gt 0";
const recordedKeyword = payload("query") + " notEmpty";

const elementClicks = observation("#element_click");
const impressions = observation("#element_impression");
const elements = [...elementClicks, ...impressions];

const formStarts = observation("#form_start");
const formSubmissions = observation("#form_submit");
const formFields = observation("#form_field");
const fileSelection = observation("#file_select");
const forms = [
  ...formStarts,
  ...formSubmissions,
  ...formFields,
  ...fileSelection,
];

const playbackStarts = observation("#media_start");
const playbackSummaries = observation("#media_end");
const playbackErrors = observation("#media_error");
const media = [...playbackStarts, ...playbackSummaries, ...playbackErrors];
const complete = payload("completed") + " eq true";
const knownCompletion = payload("completed") + " in [true, false]";

const copy = observation("#copy");
const print = observation("#print");
const engagement = observation("#engagement");
const ui = observation("#ui_interaction");
const content = [...copy, ...print, ...engagement, ...ui];

const notFound = observation("#404");
const network = observation("#network_change");
const pwaPrompt = observation("#pwa_install_prompt");
const pwaInstall = observation("#pwa_install");
const pwaLaunch = observation("#pwa_launch");
const diagnostics = [
  ...notFound,
  ...network,
  ...pwaPrompt,
  ...pwaInstall,
  ...pwaLaunch,
];

const webmcp = observation("#webmcp_call");
const outcome = payload("outcome");
const resolvedCall = knownEnum("outcome", ["success", "failure"]);

const recordedCurrency = payload("currency") + " notEmpty";

const shop = COMMERCE_EVENTS.map((name) => eventKey(name, false));
const ordinary = (name: (typeof COMMERCE_EVENTS)[number]) => [
  eventKey(name, false),
];
/** The events whose value is money about to be paid, paid or given back. */
const paid = (
  ["add_to_cart", "begin_checkout", "purchase", "refund"] as const
).flatMap(ordinary);

/** Official views and their editable copies use the same site-local cards.
 * A separate series for each observation prevents overlap from looking like
 * an aggregate of distinct journeys, clicks, or outcomes. */
export const OFFICIAL_ANALYSES = [
  theme("links", "P0", links, [
    sized(
      "bigCube",
      eventTrend("linkTrend", [
        ...outbound,
        ...internal,
        ...download,
        ...contact,
        ...anchor,
      ]),
    ),
    eventMetric("outboundClicks", outbound),
    eventMetric("internalClicks", internal),
    eventMetric("downloadIntents", download),
    eventMetric("contactClicks", contact),
    eventMetric("outboundVisitors", outbound, countOf("visitor")),
    eventMetric("outboundSessions", outbound, countOf("session")),
    sized(
      "cube",
      eventDistribution("contactChannels", contact, "channel", "donut"),
    ),
    sized("cube", eventDistribution("anchors", anchor, "anchor", "lollipop")),
    sized(
      "bigCube",
      eventDistribution("outboundDomains", outbound, "domain", "category-bar"),
    ),
    sized(
      "bigCube",
      eventTable("internalTargets", internal, categories(pagePath, "path")),
    ),
    eventTable("downloadTypes", download, categories("extension", "host")),
    sized("fat", eventBreakdown("shareOutcomes", share, "channel", "action")),
    sized(
      "bigCube",
      eventTable("downloadedFiles", download, categories("name", "path")),
    ),
    sized(
      "bigCube",
      eventTable("outboundTexts", outbound, categories("text", "domain")),
    ),
    sized(
      "bigCube",
      eventDistribution("contactNames", contact, "name", "lollipop"),
    ),
  ]),
  theme("site-search", "P0", search, [
    eventTrend("searchTrend", search, "bigCube"),
    eventMetric("searches", search),
    eventMetric("knownSearchResults", search, countOf("event"), knownResult),
    eventMetric("searchesWithResults", search, countOf("event"), withResults),
    eventMetric("searchesWithoutResults", search, countOf("event"), noResults),
    captioned(
      eventShare("noResultShare", search, noResults, knownResult),
      "share",
    ),
    captioned(
      eventShare(
        "keywordCoverage",
        search,
        recordedKeyword,
        'event.key eq "system:#site_search"',
      ),
      "share",
    ),
    eventDistribution("searchMethods", search, "method", "donut"),
    eventHistogram("searchResultSpread", search, "resultCount", knownResult),
    sized(
      "bigCube",
      eventDistribution("searchKeywordRanking", search, "query", "lollipop", {
        filterDsl: recordedKeyword,
      }),
    ),
    sized(
      "bigCube",
      eventTable("searchKeywords", search, categories("query"), {
        filterDsl: recordedKeyword,
      }),
    ),
  ]),
  theme("elements", "P0", elements, [
    eventTrend("elementTrends", elements, "bigCube"),
    sized(
      "bigCube",
      eventDistribution(
        "clickedElements",
        elementClicks,
        "name",
        "category-bar",
      ),
    ),
    sized("fat", eventMetric("elementClicks", elementClicks)),
    sized("fat", eventMetric("elementImpressions", impressions)),
    sized(
      "bigCube",
      eventTable(
        "viewedElements",
        impressions,
        categories("name", "group", pagePath),
      ),
    ),
    eventHeatmap("elementDevices", elementClicks, device, "name"),
    eventBreakdown("elementBrowsers", elements, "browser", eventIdentity),
  ]),
  theme("forms", "P0", forms, [
    eventSummary("formSummary", [
      eventMetric("formStarts", formStarts),
      eventMetric(
        "submitAttempts",
        formSubmissions,
        countOf("event"),
        outcome + ' eq "attempt"',
      ),
      eventMetric("fileSelections", fileSelection),
    ]),
    eventTrend("formTrend", [...formStarts, ...formSubmissions], "bigCube"),
    eventBreakdown(
      "formOutcomes",
      formSubmissions,
      "form",
      "outcome",
      knownEnum("outcome", FORM_OUTCOMES),
    ),
    sized(
      "cube",
      eventDistribution("fileCategories", fileSelection, "category", "donut"),
    ),
    asDuration(
      captioned(
        eventMetric(
          "averageFormTime",
          formSubmissions,
          reduce("avg", property("/durationMs", "number")),
        ),
        "durationMs",
      ),
      "value",
    ),
    asDuration(
      eventHistogram("formDuration", formSubmissions, "durationMs"),
      "spread_bin",
    ),
    asDuration(
      sized(
        "bigCube",
        eventDistribution("formFieldFocus", formFields, "field", "lollipop", {
          measure: reduce("avg", property("/focusMs", "number")),
          column: "focusMs",
        }),
      ),
      "value",
    ),
    asDuration(
      sized(
        "bigCube",
        eventTable(
          "formFields",
          formFields,
          categories("form", "field", "type"),
          {
            measures: {
              value: countOf("event"),
              focusMs: reduce("avg", property("/focusMs", "number")),
            },
          },
        ),
      ),
      "focusMs",
    ),
    sized(
      "bigCube",
      eventDistribution(
        "abandonFields",
        formSubmissions,
        "lastField",
        "lollipop",
        { filterDsl: outcome + ' eq "abandon"' },
      ),
    ),
    sized(
      "bigCube",
      eventDistribution("failureReasons", formSubmissions, "reason", "donut", {
        filterDsl: outcome + ' eq "failure"',
      }),
    ),
    asDuration(
      sized(
        "bigCube",
        eventDistribution("fieldHesitation", formFields, "field", "lollipop", {
          measure: reduce("avg", property("/hesitationMs", "number")),
          column: "hesitationMs",
        }),
      ),
      "value",
    ),
  ]),
  theme("media", "P0", media, [
    eventTrend("playbackTrend", media, "bigCube"),
    eventMetric("playbackStarts", playbackStarts),
    eventMetric("playbackSummaries", playbackSummaries),
    eventMetric(
      "playbackCompletions",
      playbackSummaries,
      countOf("event"),
      complete,
    ),
    eventMetric("playbackErrors", playbackErrors),
    captioned(
      eventShare(
        "completionShare",
        playbackSummaries,
        complete,
        knownCompletion,
      ),
      "share",
    ),
    asDuration(
      captioned(
        eventMetric(
          "averagePlayedTime",
          playbackSummaries,
          reduce("avg", property("/playedMs", "number")),
        ),
        "playedTime",
      ),
      "value",
    ),
    sized(
      "fat",
      eventBreakdown("mediaErrors", playbackErrors, "provider", "error"),
    ),
    eventHistogram(
      "watchedSpread",
      playbackSummaries,
      "watchedPercent",
      undefined,
      "watchedPercentBin",
    ),
    asDuration(
      sized(
        "bigCube",
        eventTable(
          "mediaProviders",
          playbackSummaries,
          categories("provider", "type"),
          {
            measures: {
              value: countOf("event"),
              watchedPercent: reduce(
                "avg",
                property("/watchedPercent", "number"),
              ),
              playedMs: reduce("avg", property("/playedMs", "number")),
            },
          },
        ),
      ),
      "playedMs",
    ),
    sized(
      "bigCube",
      eventTable(
        "mediaSources",
        playbackStarts,
        categories("provider", "name", pagePath),
      ),
    ),
    sized(
      "bigCube",
      eventDistribution("mediaShare", playbackStarts, "provider", "donut"),
    ),
    sized(
      "bigCube",
      eventTable(
        "htmlMediaAssets",
        playbackStarts,
        categories("src", pagePath),
        {
          filterDsl: payload("src") + " notEmpty",
        },
      ),
    ),
    sized(
      "bigCube",
      eventTable(
        "remoteMediaVideos",
        playbackStarts,
        categories("provider", "videoId", pagePath),
        {
          filterDsl: payload("videoId") + " notEmpty",
        },
      ),
    ),
  ]),
  theme("content-interactions", "P1", content, [
    eventMetric("copies", copy),
    eventMetric("printDialogs", print),
    eventTrend("contentTrends", [...copy, ...print, ...ui], "bigCube"),
    sized(
      "bigCube",
      eventDistribution("copiedTreemap", copy, "name", "treemap"),
    ),
    eventMetric("engagementSegments", engagement),
    asDuration(
      captioned(
        eventMetric(
          "activeTime",
          engagement,
          reduce("sum", property("/activeMs", "number")),
        ),
        "activeTime",
      ),
      "value",
    ),
    asDuration(
      sized(
        "bigCube",
        eventDistribution(
          "engagementByPage",
          engagement,
          pagePath,
          "category-bar",
          {
            measure: reduce("sum", property("/activeMs", "number")),
            column: "activeMs",
          },
        ),
      ),
      "value",
    ),
    sized(
      "bigCube",
      eventTable("copiedContent", copy, categories("type", "name", pagePath)),
    ),
    sized(
      "bigCube",
      eventTable("uiActions", ui, categories("type", "action", "name")),
    ),
  ]),
  theme("page-diagnostics", "P1", diagnostics, [
    eventTrend("diagnosticTrend", diagnostics, "bigCube"),
    eventMetric("notFoundObservations", notFound),
    eventMetric("networkReconnects", network),
    eventMetric("pwaInstalls", pwaInstall),
    eventMetric("pwaLaunches", pwaLaunch),
    asDuration(
      captioned(
        eventMetric(
          "averageOfflineTime",
          network,
          reduce("avg", property("/offlineMs", "number")),
        ),
        "offlineMs",
      ),
      "value",
    ),
    sized(
      "cube",
      eventDistribution("pwaPromptOutcomes", pwaPrompt, "outcome", "donut"),
    ),
    eventDistribution("pwaLaunchModes", pwaLaunch, "displayMode", "ratio-bar"),
    sized(
      "bigCube",
      eventTable(
        "notFoundPaths",
        notFound,
        categories("requestedPath", pagePath, "detection"),
      ),
    ),
    eventHeatmap("networkTypes", network, device, "effectiveType"),
    asDuration(
      eventHistogram("offlineSpread", network, "offlineMs"),
      "spread_bin",
    ),
  ]),
  theme("webmcp", "P1", webmcp, [
    eventTrend("webmcpTrend", webmcp, "bigCube"),
    eventMetric("webmcpCalls", webmcp),
    eventMetric(
      "webmcpFailures",
      webmcp,
      countOf("event"),
      outcome + ' eq "failure"',
    ),
    eventBreakdown("webmcpOutcomes", webmcp, "toolKey", "outcome"),
    captioned(
      eventShare(
        "webmcpFailureShare",
        webmcp,
        outcome + ' eq "failure"',
        resolvedCall,
      ),
      "share",
    ),
    asDuration(
      captioned(
        latencyPercentile("webmcpP95", webmcp, "durationMs"),
        "durationMs",
      ),
      "value",
    ),
    asDuration(
      eventBoxPlot("webmcpDurationByTool", webmcp, "toolKey", "durationMs"),
      "spread_lower",
      "spread_q1",
      "spread_median",
      "spread_q3",
      "spread_upper",
    ),
    asDuration(
      sized(
        "fat",
        eventHistogram("webmcpDurationSpread", webmcp, "durationMs"),
      ),
      "spread_bin",
    ),
    sized(
      "bigCube",
      eventTable("webmcpErrors", webmcp, categories("toolKey", "errorCode"), {
        filterDsl: outcome + ' eq "failure"',
      }),
    ),
    eventDistribution("webmcpFailureCategories", webmcp, "errorCode", "donut", {
      filterDsl: outcome + ' eq "failure"',
    }),
  ]),
  theme(
    "commerce",
    "P1",
    shop,
    [
      eventMetric("productViews", ordinary("view_item")),
      eventMetric("addToCart", ordinary("add_to_cart")),
      eventMetric("checkoutStarts", ordinary("begin_checkout")),
      eventMetric("purchaseObservations", ordinary("purchase")),
      eventMetric("refundObservations", ordinary("refund")),
      sized(
        "cube",
        eventDistribution("shopShare", shop, eventIdentity, "donut"),
      ),
      eventTrend(
        "shopTrend",
        [
          ...ordinary("view_item"),
          ...ordinary("add_to_cart"),
          ...ordinary("begin_checkout"),
          ...ordinary("purchase"),
        ],
        "bigCube",
      ),
      sized(
        "bigCube",
        eventDistribution(
          "shopEventNames",
          shop,
          eventIdentity,
          "category-bar",
        ),
      ),
      sized(
        "bigCube",
        eventTable("shopPages", shop, categories(pagePath, eventIdentity)),
      ),
      asAmount(
        eventSumTrend(
          "purchaseValueTrend",
          ordinary("purchase"),
          "value",
          "currency",
          recordedCurrency,
        ),
        "value",
      ),
      asAmount(
        sized(
          "bigCube",
          eventTable(
            "shopValues",
            paid,
            categories(eventIdentity, "currency"),
            {
              filterDsl: recordedCurrency,
              measures: {
                amount: reduce("sum", property("/value", "number")),
              },
            },
          ),
        ),
        "amount",
      ),
      sized(
        "bigCube",
        eventDistribution(
          "purchaseCurrencies",
          ordinary("purchase"),
          "currency",
          "donut",
          { filterDsl: recordedCurrency },
        ),
      ),
    ],
    ["commerce", "dataLayer"],
  ),
] as const satisfies readonly OfficialAnalysisDefinition[];

export type OfficialAnalysis = (typeof OFFICIAL_ANALYSES)[number];
export type OfficialAnalysisId = OfficialAnalysis["id"];

export function getOfficialAnalysis(id: string): OfficialAnalysis | undefined {
  return OFFICIAL_ANALYSES.find((analysis) => analysis.id === id);
}

/** Fixed screens use stable card ids. A copy gets fresh ids via the shared
 * preset instantiator, which also rewrites every query and DAG reference. */
export function instantiateOfficialAnalysis({
  id,
  siteId,
  label,
  column = (id) => id,
  description = "",
  copy = false,
}: {
  readonly id: OfficialAnalysisId;
  readonly siteId: string;
  readonly label: (cardId: string) => string;
  readonly column?: (columnId: string) => string;
  readonly description?: string;
  readonly copy?: boolean;
}): DashboardConfigV2 {
  const analysis = getOfficialAnalysis(id);
  if (!analysis) throw new Error("Unknown official analysis: " + id);
  const source: SiteSource = { type: "site", siteId };
  const cards = analysis.cards.map(({ id: cardId, size, chart, build }) => {
    const result = instantiateCardPreset(
      {
        id: cardId,
        version: analysis.version,
        category: "events",
        chart,
        size,
        params: [{ id: "source", kind: "source", accepts: ["site"] }],
        build: ({ source }) => build(source(), column, label),
      },
      { source },
      {
        title: label(cardId),
        ...(copy ? {} : { cardId: id + "-" + cardId }),
      },
    );
    if (!result.ok)
      throw new Error(
        "Invalid official analysis card " +
          id +
          "/" +
          cardId +
          ": " +
          result.issues.map((issue) => issue.detail ?? issue.code).join("; "),
      );
    return { ...result, card: { ...result.card, description } };
  });
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: {},
    cards: cards.map(({ card }) => card),
    layout: {
      baseColumns: BASE_LAYOUT_COLUMNS,
      items: cards.map(({ card, size }) => ({ cardId: card.id, size })),
    },
  });
}

export function officialAnalysisText(
  messages: Pick<AppMessages, "officialAnalyses">,
  id: OfficialAnalysisId,
) {
  return messages.officialAnalyses.themes[id];
}

/** A translated snapshot preserves the report's observation definitions even
 * when copied out of the official host. */
export function instantiateLocalizedOfficialAnalysis(
  input: {
    readonly id: OfficialAnalysisId;
    readonly siteId: string;
    readonly copy?: boolean;
  },
  messages: Pick<AppMessages, "officialAnalyses">,
) {
  const copy = messages.officialAnalyses;
  return instantiateOfficialAnalysis({
    ...input,
    label: (id) => copy.cards[id as keyof typeof copy.cards],
    column: (id) => copy.columns[id as keyof typeof copy.columns],
    description: officialAnalysisText(messages, input.id).description,
  });
}
