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
  browser,
  categories,
  device,
  eventIdentity,
  eventMetric,
  eventShare,
  eventTable,
  eventTrend,
  knownEnum,
  latencyPercentile,
  type OfficialCardRecipe,
  pagePath,
  payload,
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

const shop = COMMERCE_EVENTS.map((name) => eventKey(name, false));
const ordinary = (name: (typeof COMMERCE_EVENTS)[number]) => [
  eventKey(name, false),
];

/** Official views and their editable copies use the same site-local cards.
 * A separate series for each observation prevents overlap from looking like
 * an aggregate of distinct journeys, clicks, or outcomes. */
export const OFFICIAL_ANALYSES = [
  theme("links", "P0", links, [
    eventMetric("outboundClicks", outbound),
    eventMetric("internalClicks", internal),
    eventMetric("downloadIntents", download),
    eventMetric("outboundVisitors", outbound, countOf("visitor")),
    eventMetric("outboundSessions", outbound, countOf("session")),
    eventMetric("contactClicks", contact),
    eventTrend("linkTrend", [
      ...outbound,
      ...internal,
      ...download,
      ...contact,
      ...anchor,
    ]),
    eventTable("outboundDomains", outbound, categories(pagePath, "domain")),
    eventTable("internalTargets", internal, categories(pagePath, "path")),
    eventTable("downloadTypes", download, categories("extension", "host")),
    eventTable("contactChannels", contact, categories("channel")),
    eventTable("shareOutcomes", share, categories("channel", "action")),
    eventTable("anchors", anchor, categories(pagePath, "anchor")),
  ]),
  theme("site-search", "P0", search, [
    eventMetric("searches", search),
    eventMetric("knownSearchResults", search, countOf("event"), knownResult),
    eventMetric("searchesWithResults", search, countOf("event"), withResults),
    eventMetric("searchesWithoutResults", search, countOf("event"), noResults),
    eventShare("noResultShare", search, noResults, knownResult),
    eventShare(
      "keywordCoverage",
      search,
      recordedKeyword,
      'event.key eq "system:#site_search"',
    ),
    eventTrend("searchTrend", search),
    eventTable("searchKeywords", search, categories("query"), {
      filterDsl: recordedKeyword,
    }),
    eventTable("searchMethods", search, categories("method")),
  ]),
  theme("elements", "P0", elements, [
    eventMetric("elementClicks", elementClicks),
    eventMetric("elementImpressions", impressions),
    eventTrend("elementTrends", elements),
    eventTable(
      "clickedElements",
      elementClicks,
      categories("name", "group", pagePath),
    ),
    eventTable(
      "viewedElements",
      impressions,
      categories("name", "group", pagePath),
    ),
    eventTable("elementDevices", elements, categories(eventIdentity, device)),
    eventTable("elementBrowsers", elements, categories(eventIdentity, browser)),
  ]),
  theme("forms", "P0", forms, [
    eventMetric("formStarts", formStarts),
    eventMetric(
      "submitAttempts",
      formSubmissions,
      countOf("event"),
      outcome + ' eq "attempt"',
    ),
    eventMetric("fileSelections", fileSelection),
    eventMetric(
      "averageFormTime",
      formSubmissions,
      reduce("avg", property("/durationMs", "number")),
    ),
    eventTrend("formTrend", [...formStarts, ...formSubmissions]),
    eventTable("formOutcomes", formSubmissions, categories("form", "outcome"), {
      filterDsl: knownEnum("outcome", FORM_OUTCOMES),
    }),
    eventTable("formFields", formFields, categories("form", "field", "type"), {
      measures: {
        value: countOf("event"),
        focusMs: reduce("avg", property("/focusMs", "number")),
      },
    }),
    eventTable(
      "fileCategories",
      fileSelection,
      categories("category", "size"),
      {
        measures: {
          value: countOf("event"),
          files: reduce("sum", property("/count", "number")),
        },
      },
    ),
  ]),
  theme("media", "P0", media, [
    eventMetric("playbackStarts", playbackStarts),
    eventMetric("playbackSummaries", playbackSummaries),
    eventMetric(
      "playbackCompletions",
      playbackSummaries,
      countOf("event"),
      complete,
    ),
    eventMetric("playbackErrors", playbackErrors),
    eventShare("completionShare", playbackSummaries, complete, knownCompletion),
    eventMetric(
      "averagePlayedTime",
      playbackSummaries,
      reduce("avg", property("/playedMs", "number")),
    ),
    eventTrend("playbackTrend", media),
    eventTable(
      "mediaProviders",
      playbackSummaries,
      categories("provider", "type"),
      {
        measures: {
          value: countOf("event"),
          watchedPercent: reduce("avg", property("/watchedPercent", "number")),
          playedMs: reduce("avg", property("/playedMs", "number")),
        },
      },
    ),
    eventTable(
      "mediaSources",
      playbackStarts,
      categories("provider", "name", pagePath),
    ),
    eventTable("htmlMediaAssets", playbackStarts, categories("src", pagePath), {
      filterDsl: payload("src") + " notEmpty",
    }),
    eventTable(
      "remoteMediaVideos",
      playbackStarts,
      categories("provider", "videoId", pagePath),
      {
        filterDsl: payload("videoId") + " notEmpty",
      },
    ),
    eventTable("mediaErrors", playbackErrors, categories("provider", "error")),
  ]),
  theme("content-interactions", "P1", content, [
    eventMetric("copies", copy),
    eventMetric("printDialogs", print),
    eventMetric("engagementSegments", engagement),
    eventMetric(
      "activeTime",
      engagement,
      reduce("sum", property("/activeMs", "number")),
    ),
    eventTrend("contentTrends", [...copy, ...print, ...ui]),
    eventTable("copiedContent", copy, categories("type", "name", pagePath)),
    eventTable("uiActions", ui, categories("type", "action", "name")),
    eventTable("engagementByPage", engagement, categories(pagePath), {
      measures: {
        activeMs: reduce("sum", property("/activeMs", "number")),
        segments: countOf("event"),
      },
    }),
  ]),
  theme("page-diagnostics", "P1", diagnostics, [
    eventMetric("notFoundObservations", notFound),
    eventMetric("networkReconnects", network),
    eventMetric("pwaInstalls", pwaInstall),
    eventMetric("pwaLaunches", pwaLaunch),
    eventMetric(
      "averageOfflineTime",
      network,
      reduce("avg", property("/offlineMs", "number")),
    ),
    eventTrend("diagnosticTrend", diagnostics),
    eventTable(
      "notFoundPaths",
      notFound,
      categories("requestedPath", pagePath, "detection"),
    ),
    eventTable("networkTypes", network, categories("effectiveType", device)),
    eventTable("pwaPromptOutcomes", pwaPrompt, categories("outcome", "source")),
    eventTable(
      "pwaLaunchModes",
      pwaLaunch,
      categories("displayMode", "detection"),
    ),
  ]),
  theme("webmcp", "P1", webmcp, [
    eventMetric("webmcpCalls", webmcp),
    eventMetric(
      "webmcpFailures",
      webmcp,
      countOf("event"),
      outcome + ' eq "failure"',
    ),
    eventShare(
      "webmcpFailureShare",
      webmcp,
      outcome + ' eq "failure"',
      resolvedCall,
    ),
    latencyPercentile("webmcpP95", webmcp, "durationMs"),
    eventTrend("webmcpTrend", webmcp),
    eventTable("webmcpOutcomes", webmcp, categories("toolKey", "outcome")),
    eventTable("webmcpErrors", webmcp, categories("toolKey", "errorCode"), {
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
      eventTrend("shopTrend", [
        ...ordinary("view_item"),
        ...ordinary("add_to_cart"),
        ...ordinary("begin_checkout"),
        ...ordinary("purchase"),
      ]),
      eventTable("shopEventNames", shop, categories(eventIdentity)),
      eventTable("shopPages", shop, categories(pagePath, eventIdentity)),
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
        build: ({ source }) => build(source(), column),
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
