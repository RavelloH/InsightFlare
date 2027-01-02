/**
 * Human-written documentation for the public API v1 operations.
 *
 * The route registry owns the wire contract (paths, schemas, scopes); this file
 * owns the prose that the OpenAPI generator publishes next to it: operation
 * summaries and descriptions, tag descriptions, descriptions for common request
 * fields and path parameters, and realistic request examples.
 *
 * Entries are keyed by operationId. Every exposed operation must have one, and every request example must
 * parse with the route's request schema (see api-v1-docs.test.ts).
 */
import { instantiateAnalysisPreset } from "@/lib/custom-dashboards/presets/analyses";
import { ANALYTICS_DIMENSIONS } from "@/lib/edge/analytics/contract/catalog";

export type ApiV1PathParameterDoc = {
  description: string;
  enum?: readonly string[];
};

export type ApiV1OperationDoc = {
  /** Short imperative title, e.g. "Get site analytics overview". */
  summary: string;
  /** What the operation returns or changes, and how to use it. */
  description: string;
  /** Descriptions for request fields that differ from the shared defaults. */
  fields?: Record<string, string>;
  /** Overrides for path parameters (description or allowed values). */
  pathParameters?: Record<string, Partial<ApiV1PathParameterDoc>>;
  /** A realistic request body. Path parameters are not included. */
  requestExample?: Record<string, unknown>;
  /**
   * A hand-written successful response body (`{ data, meta }`) with
   * self-consistent numbers. Used instead of the generated example.
   */
  responseExample?: Record<string, unknown>;
  responseExamplesByStatus?: Record<string, Record<string, unknown>>;
};

/** Tag order and descriptions, as published in the OpenAPI `tags` list. */
export const apiV1TagDocs = [
  {
    name: "Custom Analyses",
    description:
      "Project-scoped editable Canvas definitions, presets, previews, and card data.",
  },
  {
    name: "Discovery",
    description:
      "Find out what this instance supports: the API root, runtime capabilities, the OpenAPI document, and the Agent skills manifest.",
  },
  {
    name: "Token",
    description:
      "Inspect the API key used for the request and check which scopes and sites it can access.",
  },
  {
    name: "Team",
    description: "Read the team that owns the API key and its usage.",
  },
  {
    name: "Sites",
    description: "List, create, update, and delete the sites of the team.",
  },
  {
    name: "Settings",
    description:
      "Read and update a site's tracking, privacy, and sharing settings, and get its tracking script.",
  },
  {
    name: "Analytics",
    description:
      "Aggregate queries for a site or across the team: overview metrics, time series, breakdowns, comparisons, pages, referrers, channels, retention, and filter discovery.",
  },
  {
    name: "Events",
    description:
      "Custom events: summaries, time series, search, event types, and the fields and values in event payloads.",
  },
  {
    name: "Visitors",
    description:
      "Search visitors and read one visitor's profile, sessions, and events.",
  },
  {
    name: "Sessions",
    description:
      "Search sessions and read one session's details and the events in its journey.",
  },
  {
    name: "Funnels",
    description: "Manage saved funnels and analyze their conversion.",
  },
  {
    name: "Goals",
    description: "Manage goals and read their conversion summary and trend.",
  },
  {
    name: "Saved Filters",
    description: "Read the filters that team members saved in the dashboard.",
  },
  {
    name: "Performance",
    description:
      "Core Web Vitals (TTFB, FCP, LCP, CLS, INP) as a summary, a time series, or a breakdown by page or country.",
  },
  {
    name: "Realtime",
    description:
      "Activity from the last few minutes: active visitors, recent events, and live sessions.",
  },
  {
    name: "Batch",
    description: "Run several read operations in one request.",
  },
  {
    name: "Health",
    description: "Check that the instance is up.",
  },
  {
    name: "Ingestion",
    description:
      "Send events. `events.ingest` is for your own servers and needs an API key. The other endpoints are used by the tracking script and are not meant for API clients.",
  },
] as const;

/** Descriptions shared by every operation that has a field with this name. */
export const apiV1CommonFieldDocs: Record<string, string> = {
  timeRange:
    'Reporting window. Use `{ "kind": "preset", "preset": "last_7_days" }` or an absolute range `{ "kind": "absolute", "from": "…", "to": "…" }` with RFC 3339 timestamps. `timeZone` (IANA name) sets calendar boundaries for presets and buckets.',
  filter:
    'Optional filter: `{ "type": "dsl", "expression": "page.path startsWith \\"/blog\\"" }` uses the filter language, `{ "type": "inline", "expression": … }` passes a structured expression, and `{ "type": "saved", "id": "…" }` references a saved filter (requires `analysis:read`). Team queries accept `dsl` and `inline` only. Use null or omit the field for no filter.',
  scope:
    "Which entity a filter condition selects. `auto` (default) picks the narrowest scope that fits the expression; `event`, `session`, and `visitor` force one.",
  metrics:
    "Metrics to return. Omit to return the default set (views, sessions, visitors, bounces, bounce rate, average duration, views per session).",
  interval:
    "Bucket size of the time series: `minute`, `hour`, `day`, `week`, or `month`. Keep the number of buckets reasonable for the time range.",
  granularity:
    "Cohort size: visitors are grouped by the `minute`, `hour`, `day`, `week`, or `month` of their first visit.",
  limit: "Maximum number of rows to return.",
  page: "Cursor pagination. Pass `limit`, then send `cursor` from the previous response's `pagination.nextCursor` to fetch the next page.",
  search: "Case-insensitive text search.",
  sort: "Sort field and direction.",
  direction: "Sort direction: `asc` or `desc`.",
  version: "Comparison contract version. Always `2`.",
  timeZone:
    "IANA time zone used for both datasets, so presets and trend buckets use the same calendar boundaries.",
  current:
    "The dataset being measured: a time range (absolute or preset) and an optional filter.",
  reference:
    'The dataset to compare against. Besides absolute and preset ranges, `{ "kind": "previous_period" }` uses the period of equal length right before `current`.',
  select:
    "Which metrics to compare, and optionally a trend with an interval and its own metric list.",
  eventName: "Custom event name, as sent by the tracking script.",
  visitorId: "Visitor ID from a visitors, sessions, or events response.",
  sessionId: "Session ID from a sessions, visitors, or events response.",
  eventId: "Event ID from an events or journey response.",
  funnelId: "ID of a saved funnel (see List funnels).",
  goalId: "ID of a goal (see List goals).",
};

/** Descriptions for path parameters. */
export const apiV1PathParameterDocs: Record<string, ApiV1PathParameterDoc> = {
  siteId: { description: "ID of the site (see List sites)." },
  funnelId: { description: "ID of the funnel." },
  goalId: { description: "ID of the goal." },
  annotationId: { description: "ID of the site annotation." },
  savedFilterId: { description: "ID of the saved filter." },
  dimension: {
    description:
      "Dimension to group by. The analytics schema operation lists the dimensions available on this instance.",
    enum: ANALYTICS_DIMENSIONS,
  },
};

/**
 * Request-schema fields that are filled from a differently named path
 * parameter by the dispatcher. They must not be published as query parameters.
 */
export const apiV1PathParameterAliases: Record<
  string,
  Record<string, string>
> = {
  "savedFilters.get": { id: "savedFilterId" },
};

/* ---------- Shared example fragments ---------- */

const last7Days = { kind: "preset", preset: "last_7_days", timeZone: "UTC" };
const november = {
  kind: "absolute",
  from: "2026-11-01T00:00:00Z",
  to: "2026-11-08T00:00:00Z",
  timeZone: "UTC",
};
const lastThirtyMinutes = {
  kind: "absolute",
  from: "2026-11-22T09:30:00Z",
  to: "2026-11-22T10:00:00Z",
};
const blogFilter = { type: "dsl", expression: 'page.path startsWith "/blog"' };

/** Matches the range of `last7Days` in the other examples. */
const last7DaysExampleMeta = (
  currencyConversion?: Record<string, unknown>,
) => ({
  requestId: "req_01J7EXAMPLE",
  generatedAt: "2026-11-22T08:30:12Z",
  timeRange: {
    from: "2026-11-15T00:00:00Z",
    to: "2026-11-22T00:00:00Z",
    timeZone: "UTC",
  },
  source: "raw",
  accuracy: "exact",
  filterScope: { requested: "auto", resolved: "event" },
  ...(currencyConversion && { currencyConversion }),
});

/* ---------- Operations ---------- */

const goalTargetFields = {
  goalId: "ID of a saved goal (see List goals).",
  expression:
    'A condition that is not saved, written like the filter of a goal, e.g. `event.name eq "signup"`. `goal` is null in the response.',
};

const analysisPresetExample = {
  kind: "preset",
  preset: "event-overview",
  eventKeys: ["custom:signup"],
};
const exampleAnalysis = instantiateAnalysisPreset(
  analysisPresetExample.preset,
  {
    siteId: "site_123",
    eventKeys: analysisPresetExample.eventKeys,
  },
);
if (!exampleAnalysis.ok) throw Error("Invalid custom analysis OpenAPI example");
const { config: preparedConfig, omittedFields } = exampleAnalysis;
const analysisConfig = {
  ...preparedConfig,
  cards: preparedConfig.cards.slice(0, 1),
  layout: {
    ...preparedConfig.layout,
    items: preparedConfig.layout.items.slice(0, 1),
  },
};
const analysisCreation = {
  name: "Signup activity",
  description: "Weekly signup observations for the product team.",
  config: analysisConfig,
};
const analysisDetail = {
  ...analysisCreation,
  id: "8aa322be-5567-492e-8ff8-3315438e993d",
  siteId: "site_123",
  createdAt: 1_795_336_200,
  updatedAt: 1_795_336_200,
  configVersion: 2,
  version: "a".repeat(64),
  canEdit: true,
};
function analysisResponse(data: object) {
  return {
    data,
    meta: { requestId: "req_01J7EXAMPLE", generatedAt: "2026-11-22T08:30:12Z" },
  };
}

export const apiV1OperationDocs: Record<string, ApiV1OperationDoc> = {
  "customAnalyses.list": {
    summary: "List custom analyses",
    description:
      "Page through active custom analyses in this project. A cursor belongs to the project, credential and search that issued it.",
    fields: { sort: "Order by recent updates or name. Defaults to recent." },
  },
  "customAnalyses.read": {
    summary: "Get a custom analysis",
    description:
      "Read its editable Canvas V2 configuration and current version. The authorization boundary is the project.",
    responseExample: analysisResponse(analysisDetail),
  },
  "customAnalyses.create": {
    summary: "Create a custom analysis",
    description:
      "Save an editable Canvas V2 configuration. Every query source must name this project. A repeated Idempotency-Key acknowledges a matching active snapshot and preserves the original resource ID.",
    requestExample: analysisCreation,
    responseExample: analysisResponse(analysisDetail),
  },
  "customAnalyses.update": {
    summary: "Update a custom analysis",
    description:
      "Update metadata or replace the editable configuration using the current quoted ETag.",
    requestExample: { name: "Signup activity in November" },
    responseExample: analysisResponse({
      ...analysisDetail,
      name: "Signup activity in November",
      version: "b".repeat(64),
      updatedAt: 1_795_336_212,
    }),
  },
  "customAnalyses.archive": {
    summary: "Archive a custom analysis",
    description:
      "Archive the analysis with its current quoted ETag. Its ID is no longer available through active analysis reads.",
  },
  "customAnalyses.copy": {
    summary: "Copy a custom analysis",
    description:
      "Save an independent analysis from the indicated source version in the same project.",
    requestExample: { name: "Signup activity copy" },
    responseExample: analysisResponse({
      ...analysisDetail,
      id: "dd11b9a1-349d-4fbd-9272-66416875b981",
      name: "Signup activity copy",
      version: "c".repeat(64),
      createdAt: 1_795_336_212,
      updatedAt: 1_795_336_212,
    }),
  },
  "customAnalyses.presets": {
    summary: "List analysis presets",
    description:
      "Read the stable preset IDs, versions, event counts, and parameter requirements. No project data is queried.",
  },
  "customAnalyses.prepare": {
    summary: "Prepare an analysis draft",
    description:
      "Compile a preset or generate an analysis from up to four stable event keys. Generation reads a bounded catalog per event for up to 31 days and reports when only the overview can be prepared. Review the editable configuration before explicitly saving.",
    requestExample: analysisPresetExample,
    responseExample: analysisResponse({
      config: preparedConfig,
      omittedFields,
    }),
  },
  "customAnalyses.preview": {
    summary: "Preview draft analysis cards",
    description:
      "Read up to four cards from an unsaved Canvas configuration with the same project authority and query limits as saved cards.",
    requestExample: {
      config: analysisConfig,
      cardIds: ["activity-1"],
      timeRange: last7Days,
    },
  },
  "customAnalyses.data": {
    summary: "Read custom analysis card data",
    description:
      "Read up to four saved cards with date, comparison, and filter selections. Card status and datasets are returned individually.",
    requestExample: { cardIds: ["activity-1"] },
  },
  /* Discovery, token, team */
  "core.root": {
    summary: "Get API root",
    description:
      "Returns the API version and links to the discovery documents. Use it as the entry point when exploring an instance.",
  },
  "core.capabilities": {
    summary: "Get runtime capabilities",
    description:
      "Returns the API version, the optional features enabled on this instance, and request limits. Check it before relying on an optional feature.",
  },
  "core.token.get": {
    summary: "Inspect current token",
    description:
      "Returns the API key used for this request: its team, scopes, and site restrictions.",
  },
  "core.token.check": {
    summary: "Check token permissions",
    description:
      "Checks whether the API key may use each scope, optionally for a specific site, and explains every denial. Use it to fail early before running a set of queries.",
    fields: {
      checks:
        "Scopes to check. Add `siteId` to also check the key's site restriction.",
    },
    requestExample: {
      checks: [
        { scope: "analytics:read", siteId: "site_123" },
        { scope: "site_config:write", siteId: "site_123" },
      ],
    },
  },
  "core.team.get": {
    summary: "Get current team",
    description: "Returns the team that owns the API key.",
  },
  "core.team.dashboards.list": {
    summary: "List shared team dashboards",
    description:
      "Lists team-visible dashboards whose data sources are covered by the API key. Personal and private dashboards are excluded.",
  },
  "core.team.dashboards.get": {
    summary: "Get shared team dashboard",
    description:
      "Returns a shared dashboard and card summaries, or explicitly selected configuration or card. Does not execute dashboard analytics.",
    responseExample: {
      data: {
        id: "dashboard_123",
        teamId: "team_123",
        visibility: "team",
        name: "Traffic overview",
        description: "Weekly website traffic",
        icon: "dashboard",
        isOwner: false,
        canEdit: false,
        canDelete: false,
        revision: 3,
        createdAt: 1797250000,
        updatedAt: 1797250300,
        configVersion: 2,
        cardCount: 1,
        config: {
          version: 2,
          defaults: {},
          cards: [
            {
              id: "views",
              title: "Views",
              queries: [
                {
                  id: "views",
                  kind: "fixed",
                  definitionId: "traffic.views",
                  shape: "scalar",
                  source: { type: "site", siteId: "site_123" },
                  context: { filterMode: "inherit" },
                },
              ],
              transforms: [],
              visualization: {
                mode: "preset",
                presetId: "metric",
                presetVersion: 1,
                bindings: { value: [{ datasetId: "views", fieldId: "value" }] },
                options: {},
              },
            },
          ],
          layout: {
            baseColumns: 6,
            items: [{ cardId: "views", size: "cube" }],
            overrides: {},
          },
        },
      },
      meta: { requestId: "req_dashboard_123" },
    },
  },
  "core.team.usage": {
    summary: "Get team usage",
    description: "Returns the team's usage, such as the number of sites.",
  },

  /* Sites */
  "sites.list": {
    summary: "List sites",
    description:
      "Lists the team's sites that the API key can access, in pages of up to 200.",
  },
  "sites.create": {
    summary: "Create site",
    description:
      "Creates a Web project in the team with a required domain. Omit type or specify web. Install the tracking script from Get tracking script to start collecting data.",
    fields: {
      name: "Display name of the site.",
      domain: "Domain of the website, without protocol, e.g. `example.com`.",
      publicEnabled: "Whether the public shared dashboard is enabled.",
      publicSlug:
        "Slug of the public dashboard URL. Omit it to have one generated.",
    },
    requestExample: {
      name: "Example Docs",
      domain: "docs.example.com",
      publicEnabled: false,
    },
  },
  "sites.get": {
    summary: "Get site",
    description: "Returns one site.",
  },
  "sites.update": {
    summary: "Update site",
    description:
      "Updates a site's name, domain, or public sharing. Send only the fields to change; at least one is required.",
    requestExample: { name: "Example Documentation" },
  },
  "sites.delete": {
    summary: "Delete site",
    description:
      "Deletes the site and all of its analytics data. This cannot be undone.",
  },

  /* Projects */
  "projects.list": {
    summary: "List projects",
    description:
      "Lists all accessible projects within the API key's team, including their type and stable private slug. Supports cursor pagination and name, domain or private slug search.",
  },
  "projects.create": {
    summary: "Create project",
    description:
      "Creates a Web project with a required domain. Omit type or specify web. App and Server cannot be created. The returned ID is the existing site identity.",
    requestExample: {
      name: "Documentation",
      type: "web",
      domain: "docs.example.com",
    },
  },
  "projects.get": {
    summary: "Get project",
    description:
      "Returns an accessible project by its existing site ID. A null domain indicates a historical record that needs repair.",
  },
  "projects.update": {
    summary: "Update project",
    description:
      "Updates a project. Supply the latest ETag in If-Match to protect against concurrent edits. The private slug is stable unless explicitly changed. Type is read-only. Omit domain to preserve it; an explicit domain must be valid and nonempty.",
    requestExample: { name: "Documentation", slug: "docs" },
  },
  "projects.delete": {
    summary: "Delete project",
    description:
      "Deletes the project and its analytics data. This cannot be undone.",
  },

  /* Settings */
  "settings.tracking.get": {
    summary: "Get tracking settings",
    description:
      "Returns what the tracking script records for the site: query strings, hashes, Web Vitals, outbound links, tracking strength, and normalized legacy allowedDomains and excludedPaths projections (empty when governed by versioned blocking rules, v1 or v2). For legacy allowedDomains, GET returns the normalized legacy list without adding the site's primary domain; domain restriction applies only when entries compile into executable collector allow rules, whereas an empty list or a legacy list with zero compiled rules imposes no domain allowlist restriction.",
  },
  "settings.tracking.update": {
    summary: "Update tracking settings",
    description:
      "Updates the tracking settings. Send only the fields to change. The tracking script picks up the change on its next load. Updating `allowedDomains` or `excludedPaths` is rejected when versioned blocking rules (v1 or v2) govern that field, and `allowedDomains` is rejected with a validation error (`validation_failed`) if it contains more than 200 distinct normalized entries or if a non-empty list compiles no executable collector allow rule.",
    fields: {
      trackingStrength:
        "How visitors are identified: `strong`, `smart` (default), or `weak`. See the tracking settings guide.",
      allowedDomains:
        "Legacy domain allowlist (up to 200 distinct normalized hostnames). When non-empty, domain restriction applies to entries that compile into executable collector allow rules (include the site's primary domain if it should remain allowed); an empty list clears the legacy allowlist. Rejected with a validation error if versioned blocking rules (v1 or v2) govern domains, if the normalized list exceeds 200 distinct entries, or if a non-empty list compiles no executable collector allow rule.",
      excludedPaths:
        "Legacy path patterns that are never recorded. Rejected if versioned blocking rules (v1 or v2) govern paths.",
    },
    requestExample: {
      trackQuery: true,
      trackWebVitals: true,
      excludedPaths: ["/admin/*"],
    },
  },
  "settings.privacy.get": {
    summary: "Get privacy settings",
    description:
      "Returns the site's privacy settings. By default the response preserves the released v1 5-field shape (`respectDoNotTrack`, `anonymizeIp`, `euMode`, and deprecated legacy `visitorTokenMode` / `dataRetentionDays`) for strict v1 client compatibility. Pass `includeDetails=true` to opt into additive fields: effective `trackingStrength`, derived `visitorIdentificationMode`, and `trafficRetentionPolicy` (`indefinite`, because built-in scheduled maintenance never deletes D1 visit or event tables). When `respectDoNotTrack` is true, visitors whose browser sends Do Not Track or Global Privacy Control are not recorded.",
    fields: {
      includeDetails:
        "When true, include additive privacy metadata (`trackingStrength`, `visitorIdentificationMode`, and `trafficRetentionPolicy`) in the response. Omit or set false to preserve the default released v1 response shape.",
    },
  },
  "settings.privacy.update": {
    summary: "Update privacy settings",
    description:
      'Updates `respectDoNotTrack`, `euMode`, and/or `trackingStrength`. `respectDoNotTrack` covers both Do Not Track and Global Privacy Control. Setting `euMode: true` selects `trackingStrength: "weak"` (daily server-side hashing for all visitors). Setting `euMode: false` transitions `weak` to `smart` (preserving `smart` or `strong` if already set). Combining conflicting `euMode` and `trackingStrength` values (for example `euMode: true` with `smart`/`strong`, or `euMode: false` with `weak`) is rejected with a validation error. Send only the fields to change. Pass `includeDetails=true` as a query parameter to include additive privacy metadata in the response; omit it to preserve the default released v1 5-field response shape.',
    fields: {
      includeDetails:
        "When true, include additive privacy metadata (`trackingStrength`, `visitorIdentificationMode`, and `trafficRetentionPolicy`) in the response. Omit or set false to preserve the default released v1 response shape.",
      respectDoNotTrack:
        "When true, visitors whose browser sends Do Not Track or Global Privacy Control are not recorded.",
      euMode:
        "Strict EU mode toggle. `true` sets `trackingStrength` to `weak`; `false` transitions `weak` to `smart` and leaves `smart` or `strong` unchanged.",
      trackingStrength:
        "Explicit visitor identification strength: `strong` (`persistent_local_storage`), `smart` (`eu_daily_hash_non_eu_local_storage`, default), or `weak` (`daily_server_hash`). Must not conflict with `euMode` when both are supplied.",
    },
    requestExample: { respectDoNotTrack: true },
  },
  "settings.sharing.get": {
    summary: "Get sharing settings",
    description:
      "Returns whether the site's public dashboard is enabled and its slug.",
  },
  "settings.sharing.update": {
    summary: "Update sharing settings",
    description:
      "Enables or disables the public dashboard, or changes its slug. Send only the fields to change.",
    requestExample: { publicEnabled: true, publicSlug: "example-docs" },
  },
  "settings.trackingScript.get": {
    summary: "Get tracking script",
    description:
      "Returns the tracking script URL and an HTML snippet to paste into the site's pages.",
  },

  /* Site analytics */
  "site.analytics.schema": {
    summary: "Get site analytics schema",
    description:
      "Lists the fields, operators, dimensions, and metrics available for this site's queries. Call it first to discover valid filter fields and breakdown dimensions.",
  },
  "site.analytics.overview": {
    summary: "Get site analytics overview",
    description:
      "Returns aggregate metrics for the time range. Views, sessions, visitors, bounces, bounce rate and durations are always included.",
    fields: {
      metrics:
        "Add `viewsPerSession` or `events` (the number of custom events) to include them. The other metrics are always returned.",
    },
    requestExample: {
      timeRange: last7Days,
      filter: blogFilter,
      metrics: ["viewsPerSession", "events"],
    },
  },
  "site.analytics.timeseries": {
    summary: "Get site analytics time series",
    description:
      "Returns views, sessions, and visitors for each time bucket in the range.",
    requestExample: { timeRange: last7Days, interval: "day" },
  },
  "site.analytics.breakdown": {
    summary: "Get site analytics breakdown",
    description:
      "Groups traffic by one dimension (the path parameter), such as pages, countries, or browsers, and returns the top rows with their metrics.",
    fields: {
      limit: "Legacy maximum rows, 1–200. Use page for pagination.",
      page: "Page limit (1–200) and opaque continuation cursor.",
    },
    requestExample: { timeRange: last7Days, page: { limit: 10 } },
  },
  "site.analytics.crossBreakdown": {
    summary: "Get site analytics cross breakdown",
    description:
      "Groups traffic by two dimensions: the top values of the primary dimension, each split by the top values of the secondary dimension.",
    fields: {
      primaryDimension: "First dimension, e.g. `geo.country`.",
      secondaryDimension: "Dimension used to split each primary row.",
      primaryLimit: "Number of primary rows, 1–12.",
      secondaryLimit: "Number of secondary rows per primary row, 1–8.",
    },
    requestExample: {
      timeRange: last7Days,
      primaryDimension: "geo.country",
      secondaryDimension: "client.deviceType",
      primaryLimit: 5,
      secondaryLimit: 3,
    },
  },
  "site.analytics.pages": {
    summary: "List site pages",
    description:
      "Lists the site's pages with their views and sessions, sorted by views.",
    fields: {
      includeDetails:
        "Split rows by query string and hash instead of grouping them by path.",
    },
    requestExample: {
      timeRange: last7Days,
      page: { limit: 20 },
      includeDetails: true,
    },
  },
  "site.analytics.referrers": {
    summary: "List site referrers",
    description:
      "Lists the referring domains (or full URLs) that send traffic.",
    fields: {
      sort: "Sort by `views` or `visitors`.",
      includeFullUrl: "Group by full referrer URL instead of domain.",
      search: "Only referrers containing this text.",
    },
    requestExample: {
      timeRange: last7Days,
      sort: "visitors",
      direction: "desc",
      page: { limit: 20 },
    },
  },
  "site.analytics.channels": {
    summary: "List site channels",
    description:
      "Groups traffic into acquisition channels such as direct, organic search, social, and referral.",
    requestExample: { timeRange: last7Days, limit: 10 },
  },
  "site.analytics.filterValues": {
    summary: "Search filter values",
    description:
      "Returns the values seen for a filter field in the time range, with counts. Use it to build a filter or to suggest values.",
    fields: {
      field:
        "A filter field from the analytics schema, e.g. `geo.country`. Event payload fields are not enumerable here; use Search event field values instead.",
    },
    requestExample: {
      timeRange: last7Days,
      field: "referrer.domain",
      search: "goo",
      page: { limit: 20 },
    },
  },
  "site.analytics.retentionCohorts": {
    summary: "Get retention cohorts",
    description:
      "Groups visitors by the period of their first visit and returns the share that came back in each later period.",
    requestExample: { timeRange: november, granularity: "day" },
  },
  "site.analytics.comparison": {
    summary: "Compare site datasets",
    description:
      "Compares metrics between two datasets, each with its own time range and filter, and returns current values, reference values, and their absolute and relative change. Optionally returns a trend for both.",
    requestExample: {
      version: 2,
      timeZone: "UTC",
      current: { timeRange: { kind: "preset", preset: "last_7_days" } },
      reference: { timeRange: { kind: "previous_period" } },
      select: {
        metrics: ["views", "visitors", "bounceRate"],
        trend: { interval: "day", metrics: ["views"] },
      },
    },
  },
  "site.analytics.comparisonBreakdown": {
    summary: "Compare site datasets by dimension",
    description:
      "Compares two datasets row by row for one dimension (the path parameter), e.g. which pages gained or lost the most visitors.",
    fields: {
      limit: "Legacy maximum rows, 1–200.",
      page: "Page limit (1–200) and opaque continuation cursor. Both dataset time windows are frozen across pages.",
      sort: "Sort by a current, reference, or change metric, or by `key`.",
    },
    requestExample: {
      version: 2,
      timeZone: "UTC",
      current: { timeRange: { kind: "preset", preset: "this_month" } },
      reference: { timeRange: { kind: "preset", preset: "last_month" } },
      page: { limit: 10 },
      sort: { by: "change.visitors.absolute", direction: "desc" },
    },
  },

  /* Team analytics */
  "team.analytics.schema": {
    summary: "Get team analytics schema",
    description:
      "Lists the fields, operators, dimensions, and metrics available for team-wide queries.",
  },
  "team.analytics.overview": {
    summary: "Get team analytics overview",
    description:
      "Returns aggregate metrics across all sites the API key can access. Views, sessions, visitors, bounces, bounce rate and durations are always included.",
    fields: {
      metrics:
        "Add `viewsPerSession` or `events` (the number of custom events) to include them. The other metrics are always returned.",
    },
    requestExample: {
      timeRange: last7Days,
      metrics: ["viewsPerSession", "events"],
    },
  },
  "team.analytics.timeseries": {
    summary: "Get team analytics time series",
    description:
      "Returns views, sessions, and visitors per time bucket across all accessible sites.",
    requestExample: { timeRange: last7Days, interval: "day" },
  },
  "team.analytics.sites": {
    summary: "List team analytics by site",
    description:
      "Returns metrics for each accessible site, optionally with a small trend per site. Use it to build a sites overview.",
    fields: { interval: "Add a trend per site with this bucket size." },
    requestExample: {
      timeRange: last7Days,
      interval: "day",
      page: { limit: 20 },
    },
  },
  "team.analytics.breakdown": {
    summary: "Get team analytics breakdown",
    description:
      "Groups traffic across all accessible sites by one dimension (the path parameter). Results are aggregated across authorized sites before pagination.",
    fields: {
      limit: "Legacy maximum rows, 1–200. Use page for pagination.",
      page: "Page limit (1–200) and opaque continuation cursor.",
    },
    requestExample: { timeRange: last7Days, page: { limit: 10 } },
  },
  "team.analytics.comparison": {
    summary: "Compare team datasets",
    description:
      "Compares metrics between two team-wide datasets, each with its own time range and filter.",
    requestExample: {
      version: 2,
      timeZone: "UTC",
      current: { timeRange: { kind: "preset", preset: "last_30_days" } },
      reference: { timeRange: { kind: "previous_period" } },
      select: { metrics: ["views", "visitors"] },
    },
  },
  "team.analytics.comparisonBreakdown": {
    summary: "Compare team datasets by dimension",
    description:
      "Compares two team-wide datasets row by row for one dimension (the path parameter).",
    fields: {
      limit: "Legacy maximum rows, 1–200.",
      page: "Page limit (1–200) and opaque continuation cursor. Both datasets are aggregated before pagination.",
    },
    requestExample: {
      version: 2,
      timeZone: "UTC",
      current: { timeRange: { kind: "preset", preset: "this_week" } },
      reference: { timeRange: { kind: "preset", preset: "last_week" } },
      page: { limit: 10 },
      sort: { by: "change.views.relative", direction: "desc" },
    },
  },

  "team.analytics.explore": {
    summary: "Explore exact analytics for authorized sites",
    description:
      "Runs only nine raw capabilities for one authorized site, an all-or-nothing set of 2–50 distinct sites, or the credential's team: visit.views, visit.sessions, visit.site_local_visitors, visit.views_by_site, visit.views_by_hour, event.count, event.count_by_site, event.count_by_hour, session.observed_views_histogram, and visitor.observed_sessions_histogram. Named Event counts and rankings require one custom: or system: event key. Site rankings need 1–50 authorized sites; hourly Visit and Event counts need a half-open absolute range of at most 100 complete reporting-hour buckets and an explicit IANA time zone. Use discover, then validate or explain to check the same static plan without reading facts; explain reports planned fact statements, not authorization reads. Execute enforces actual fact limits. Both histograms use only observed Pages in the half-open report window (up to 90 days; outside is unknown). Session view bands are 1, 2, 3–5, and 6+; Visitor bands count distinct observed nonblank Session keys per site-local Visitor: 0, 1, 2, and 3+. Only histograms accept an optional pageObservations object: one case-sensitive page.path eq value after trimming, applied before entity grouping. All report Pages still count against the 20,000-Page execution budget. No general filter DSL, arbitrary grouping, comparison, or whole-session inference. An empty histogram has null buckets and a reason; a Visitor's zero-session band is a measured value. General single-site Explore remains available.",
    requestExample: {
      mode: "execute",
      subject: { type: "team" },
      query: { capability: "visit.views", timeRange: last7Days },
    },
  },

  /* Events */
  "site.analytics.explore": {
    summary: "Explore visits or events",
    description:
      "Runs bounded, site-scoped aggregates on either the complete visit population or selected events. Event visit grain only includes visits linked to selected events. Grain and filter scope are independent. Visits without events are included by source=visit; standalone events never create visits. Send the original request and the returned nextCursor for subsequent pages (the clock is frozen, not the database). Payload filters and projections need both analytics_detail:read and event_schema:read for OAuth; saved filters require analysis:read. Monetary values are integer minor-unit strings where available; different currencies are never combined.",
    requestExample: {
      timeRange: last7Days,
      source: "visit",
      measures: [{ id: "views", operation: "metric", metric: "views" }],
      dimensions: [{ id: "page", field: { kind: "visit", field: "pathname" } }],
    },
  },
  "site.analytics.eventsSummary": {
    summary: "Get events summary",
    description:
      "Returns totals for custom events in the range (events, event types, sessions, visitors, and events per session) and the top event and page.",
    requestExample: { timeRange: last7Days },
  },
  "aiRequests.ingest": {
    summary: "Send AI crawler requests from a server",
    description:
      "Report up to 500 requests in a 256 KiB JSON batch for one site using the ai_requests:write scope. HTTP 202 confirms that new requests were stored durably. HTTP 200 returns results when nothing new was stored. Accepted and duplicate results confirm durable receipt. Retry a transport failure, 429, or 503 with the same request IDs. This dataset measures crawler requests separately from traffic analytics.",
    fields: {
      version: "Optional request format version. When supplied, use 1.",
    },
    responseExamplesByStatus: {
      "202": {
        data: {
          durability: "accepted",
          accepted: 1,
          duplicate: 0,
          ignored: 0,
          rejected: 0,
          results: [{ index: 0, requestId: "origin-123", status: "accepted" }],
        },
        meta: {
          requestId: "req_01J7EXAMPLE",
          generatedAt: "2026-11-22T08:30:12Z",
        },
      },
      "200": {
        data: {
          durability: "accepted",
          accepted: 0,
          duplicate: 1,
          ignored: 0,
          rejected: 0,
          results: [{ index: 0, requestId: "origin-123", status: "duplicate" }],
        },
        meta: {
          requestId: "req_01J7EXAMPLE",
          generatedAt: "2026-11-22T08:30:13Z",
        },
      },
    },
    requestExample: {
      siteId: "site_8f2c41a9",
      requests: [
        {
          requestId: "origin-123",
          hostname: "docs.example.com",
          path: "/guide",
          method: "GET",
          status: 200,
          userAgent: "GPTBot/1.2",
        },
      ],
    },
  },
  "events.ingest": {
    summary: "Send events from a server",
    description:
      "Stores up to 50 events from your server, including confirmed purchases and refunds. For a purchase, read `insightflare.getVisitId()` in the browser when the order is created, save it with the order, and send it as visitId once the payment is confirmed; without an identity the purchase counts as revenue but cannot be attributed. Purchases and refunds need the `events:system:write` scope and all other events `events:write`; a key may have only one of them. Each event is checked on its own, so read `results` even after a 202. If no event is accepted, the response is 400 with the same results in `error.details.results`. After a 503 or a network error, retry with the same event IDs; nothing is counted twice. If an orderId or refundId is sent again with a different amount or currency, the later event is accepted here but left out of revenue.",
    requestExample: {
      siteId: "site_8f2c41a9",
      events: [
        {
          eventId: "purchase:1001",
          name: "@purchase",
          occurredAt: "2026-11-21T08:00:00Z",
          visitId: "0b9f6c1e-4a57-4a52-9d0e-7c1d2f3a4b5c",
          properties: {
            orderId: "1001",
            amountMinor: 1999,
            currency: "USD",
            kind: "one_time",
          },
        },
        {
          eventId: "refund:2001",
          name: "@refund",
          occurredAt: "2026-11-21T09:30:00Z",
          properties: {
            refundId: "2001",
            orderId: "1001",
            amountMinor: 500,
            currency: "USD",
          },
        },
      ],
    },
    responseExample: {
      data: {
        durability: "accepted",
        accepted: 2,
        rejected: 0,
        results: [
          { index: 0, eventId: "purchase:1001", status: "accepted" },
          { index: 1, eventId: "refund:2001", status: "accepted" },
        ],
      },
      meta: {
        requestId: "req_01J7EXAMPLE",
        generatedAt: "2026-11-22T08:30:12Z",
      },
    },
  },
  "site.analytics.revenueSummary": {
    summary: "Get revenue summary",
    description:
      "Returns revenue from trusted server-side @purchase and @refund system events for each currency. Amounts are exact decimal strings in integer minor units; `exponent` is the number of minor-unit digits of the currency. Without `convertTo`, each currency is reported on its own and never converted, whatever currency the site reports in; `meta.currencyConversion` states what was done. After a conversion, orders without an exchange rate stay in their own currency. grossMinor and refundsMinor are the purchases and refunds in the range, and netMinor is their difference (analytic net, not accounting revenue). refundRate divides refunds by purchases of the same range and can exceed 1. buyers are visitors with an order. conversionBuyers are those with an order that is not a renewal, and conversionRate divides them by `visitors`, which is null if the filter selects single events. ordersWithoutVisitor counts the orders without a visitor ID, which no buyer count includes. orderLinks counts orders by their link to a visitor: a recorded visit, only another ID (direct), a visit that was never recorded (missing), or none. A filter selects orders, and refunds follow their order; diagnostics is null with a filter.",
    fields: {
      currency:
        "Only orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Convert every order to this ISO 4217 currency with the exchange rate of its day. Not together with currency.",
    },
    requestExample: { timeRange: last7Days, convertTo: "USD" },
    responseExample: {
      data: {
        visitors: 3980,
        currencies: [
          {
            currency: "USD",
            exponent: 2,
            grossMinor: "1299000",
            refundsMinor: "45900",
            netMinor: "1253100",
            orders: 150,
            refunds: 5,
            averageOrderValueMinor: "8660",
            refundRate: 0.03533487297921478,
            buyers: 139,
            conversionBuyers: 131,
            conversionRate: 0.0329145728643216,
            ordersWithoutVisitor: 9,
            orderLinks: { visit: 141, direct: 6, missing: 1, none: 2 },
          },
        ],
        diagnostics: {
          unmatchedRefunds: 0,
          currencyMismatchedRefunds: 0,
          overRefundedOrders: 0,
          conflictingReports: 0,
          issues: [],
        },
      },
      meta: last7DaysExampleMeta({
        convertedTo: "USD",
        originalCurrencies: ["EUR", "USD"],
        provisionalRates: false,
      }),
    },
  },
  "site.analytics.revenueTimeseries": {
    summary: "Get revenue time series",
    description:
      "Returns purchases, refunds and orders over time for each currency, with the totals of the range. Buckets without orders are included. Each point also has the buyers of the bucket, those with an order that is not a renewal (conversionBuyers) and the visitors, which is null if the filter selects single events; people are counted once per bucket, so these do not add up over buckets. Amounts are exact decimal strings in integer minor units; `exponent` is the number of minor-unit digits of the currency. Without `convertTo`, each currency is reported on its own and never converted, whatever currency the site reports in; `meta.currencyConversion` states what was done.",
    fields: {
      currency:
        "Only orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Convert every order to this ISO 4217 currency with the exchange rate of its day. Not together with currency.",
    },
    requestExample: { timeRange: last7Days, interval: "day", convertTo: "USD" },
    responseExample: {
      data: {
        interval: "day",
        currencies: [
          {
            currency: "USD",
            exponent: 2,
            grossMinor: "1299000",
            refundsMinor: "45900",
            netMinor: "1253100",
            orders: 150,
            points: [
              {
                timestamp: "2026-11-15T00:00:00Z",
                grossMinor: "171000",
                refundsMinor: "0",
                netMinor: "171000",
                orders: 20,
                buyers: 18,
                conversionBuyers: 17,
                visitors: 560,
              },
              {
                timestamp: "2026-11-16T00:00:00Z",
                grossMinor: "194500",
                refundsMinor: "12900",
                netMinor: "181600",
                orders: 23,
                buyers: 22,
                conversionBuyers: 20,
                visitors: 610,
              },
            ],
          },
        ],
      },
      meta: last7DaysExampleMeta({
        convertedTo: "USD",
        originalCurrencies: ["EUR", "USD"],
        provisionalRates: false,
      }),
    },
  },
  "site.analytics.revenueBreakdown": {
    summary: "Break down revenue by a dimension",
    description:
      "Returns the values with the highest gross revenue for each currency. channel, referrer, campaign, utmSource, utmMedium, utmContent, utmTerm and entryPage are those of the session that ordered (entryPage is its first path), purchasePage, hostname, country and device those of its visit, and kind is the order type sent with the purchase. An empty value means that the session or order has none; `unknown` has the orders without a recorded session or visit and refunds without a purchase, and `other` adds up the values beyond `limit`. Amounts are exact decimal strings in integer minor units; `exponent` is the number of minor-unit digits of the currency. Without `convertTo`, each currency is reported on its own and never converted, whatever currency the site reports in; `meta.currencyConversion` states what was done.",
    fields: {
      limit: "Values to list for each currency, 1–200.",
      currency:
        "Only orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Convert every order to this ISO 4217 currency with the exchange rate of its day. Not together with currency.",
    },
    pathParameters: {
      dimension: { description: "What to group the orders by." },
    },
    requestExample: { timeRange: last7Days, limit: 10, convertTo: "USD" },
    responseExample: {
      data: {
        dimension: "channel",
        currencies: [
          {
            currency: "USD",
            exponent: 2,
            items: [
              {
                value: "organic_search",
                grossMinor: "612000",
                refundsMinor: "21900",
                netMinor: "590100",
                orders: 71,
                visitors: 1672,
              },
              {
                value: "direct",
                grossMinor: "451000",
                refundsMinor: "24000",
                netMinor: "427000",
                orders: 52,
                visitors: 1075,
              },
            ],
            other: {
              values: 3,
              grossMinor: "218500",
              refundsMinor: "0",
              netMinor: "218500",
              orders: 25,
            },
            unknown: {
              grossMinor: "17500",
              refundsMinor: "0",
              netMinor: "17500",
              orders: 2,
            },
          },
        ],
      },
      meta: last7DaysExampleMeta({
        convertedTo: "USD",
        originalCurrencies: ["EUR", "USD"],
        provisionalRates: false,
      }),
    },
  },
  "site.analytics.revenueOrdersSearch": {
    summary: "Search orders",
    description:
      "Lists orders in the range, newest first. refundedMinor has all refunds of the order so far, also those outside the range. With `convertTo`, `converted` has the same amounts in that currency, or null without an exchange rate; the original amounts stay. Amounts are exact decimal strings in integer minor units; `exponent` is the number of minor-unit digits of the currency. Without `convertTo`, each currency is reported on its own and never converted, whatever currency the site reports in; `meta.currencyConversion` states what was done.",
    fields: {
      search: "Only orders whose order ID contains this text.",
      refundStatus: "Only orders that were not, partly, or fully refunded.",
      link: "Only orders connected to a visitor through a visit, an ID alone, a visit ID that was never recorded, or not at all.",
      currency:
        "Only orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Convert every order to this ISO 4217 currency with the exchange rate of its day. Not together with currency.",
    },
    requestExample: {
      timeRange: last7Days,
      refundStatus: "none",
      page: { limit: 50 },
    },
    responseExample: {
      data: {
        items: [
          {
            eventId: "purchase:1042",
            orderId: "1042",
            occurredAt: "2026-11-22T08:04:27Z",
            currency: "EUR",
            exponent: 2,
            amountMinor: "4900",
            refundedMinor: "0",
            converted: null,
            kind: "subscription",
            link: "visit",
            sessionId: "ses_71c49127",
            visitorId: "vis_5a9618f1",
            userId: null,
            channel: "organic_search",
            referrer: "google.com",
            campaign: "",
            pathname: "/pricing",
            country: "DE",
            region: "Berlin",
            device: "desktop",
            browser: "Chrome",
            os: "Windows",
          },
        ],
        pagination: {
          limit: 50,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
      meta: last7DaysExampleMeta({ convertedTo: null }),
    },
  },
  "site.analytics.sessionPaths": {
    summary: "List the paths of sessions",
    description:
      'Returns the most common sequences of pages and events within a session, from a start to an end. Steps are written as `page:/path` or `event:<event key>`, such as `event:custom:signup`, in the request and in the result. Only what happened in the range counts, and a step that repeats the one before it is not a new step. A filter selects whole sessions by default. `sessions` has the sessions with a path; divided by `startedSessions` it is the rate that gets from the start to the end, or with `missed` the rate that does not. `flows` counts how sessions go from each step to the next one in the direction of the report, over all paths: `next` is null if the path is over, "other" adds up what a step does not name, and "more" stands for steps left out before the end.',
    fields: {
      nodes: "What the steps are: pages (default), events or both.",
      direction:
        "Which side steps are counted and long paths are kept from: forward (default) from the start, or backward from the end.",
      start:
        "Paths start at the first occurrence of this page or event in the session. Without it, at the first step.",
      end: "Paths end at its first occurrence after the start, and sessions without it have no path. Without it, at the last step.",
      missed:
        "Return the sessions that do not get from the start to the end instead, up to their last step. Needs end.",
      steps: "Steps to show: 3, 5 (default) or 7.",
      mergeIds:
        "Count paths that only differ in numbers and UUIDs as one page, /orders/:id. Default true.",
      directories:
        "1 or 2 to count all pages below the same directories of this depth as one, such as /blog/*. Default 0 for none.",
      exclude:
        "Pages and events that are no steps. What is before and after them follows each other.",
      through:
        "Only sessions at all of these places, at most one for each step. Steps count from 1 in the direction of the report; a null node stands for a path that is over before the step.",
      limit:
        "Paths to list, 1–200. The rest is added up in `other`; flows and counts include it.",
    },
    requestExample: {
      timeRange: last7Days,
      start: "page:/pricing",
      steps: 3,
      limit: 10,
    },
    responseExample: {
      data: {
        totalSessions: 5230,
        startedSessions: 1000,
        sessions: 1000,
        averageSteps: 2.1,
        singleStepSessions: 320,
        twoStepSessions: 410,
        paths: [
          { steps: ["page:/pricing"], more: false, sessions: 320 },
          {
            steps: ["page:/pricing", "page:/signup"],
            more: false,
            sessions: 410,
          },
          {
            steps: ["page:/pricing", "page:/docs", "page:/signup"],
            more: false,
            sessions: 150,
          },
        ],
        other: { paths: 14, sessions: 120 },
        flows: [
          {
            step: 1,
            node: "page:/pricing",
            next: "page:/signup",
            sessions: 410,
          },
          { step: 1, node: "page:/pricing", next: null, sessions: 320 },
          { step: 1, node: "page:/pricing", next: "page:/docs", sessions: 270 },
          { step: 2, node: "page:/signup", next: null, sessions: 410 },
          { step: 2, node: "page:/docs", next: "page:/signup", sessions: 150 },
          { step: 2, node: "page:/docs", next: "other", sessions: 120 },
        ],
      },
      meta: {
        ...last7DaysExampleMeta(),
        filterScope: { requested: "auto", resolved: "session" },
      },
    },
  },
  "site.analytics.attributionReport": {
    summary: "Credit conversions to their sources",
    description:
      "Credits conversions to the sessions before them, by one or more models. Every model hands out each conversion exactly once: last_non_direct to the last session that was not direct, last and first to that session, and linear in equal parts to all. Conversions are orders, an event, views of a page, a saved goal or an unsaved condition in filter DSL. The filter and the range select conversions; the sessions of the same visitor in the `lookbackDays` before them count even if they do not match or began earlier. `dimension` is a property of the first visit of a session; an empty value means that it has none. `unattributed` has conversions without a known session. conversionRate is convertedVisitors / visitors; visitors is null if the filter selects single events. Purchases have one group for each currency, with amounts as exact decimal strings in integer minor units; other conversions have a single group without amounts. All refunds of an order so far count for it. Without `convertTo`, each currency is reported on its own, whatever currency the site reports in; for purchases, `meta.currencyConversion` states what was done.",
    fields: {
      conversion:
        'What to count: {kind:"purchase",includeRenewals?}, {kind:"event",eventKey}, such as custom:signup, {kind:"page",path}, {kind:"goal",goalId}, which also requires analysis:read, or {kind:"filter",expression} for single visits or events.',
      dimension:
        "channel (default), referrer_site (the domains of a known site in one), referrer (host), platform (ad platform), landing (path), source, medium, campaign, term, content (UTM values), country or device.",
      counting:
        "Count a visitor once (default), once per session, or every time. Orders always count one by one.",
      lookbackDays: "7, 30 (default) or 90 days before each conversion.",
      currency:
        "Purchases only: orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Purchases only: convert every order to this ISO 4217 currency with the exchange rate of its day. Not together with currency.",
      models:
        "last_non_direct (default), last, first and linear. The first one orders the items.",
      creditedTo:
        "Only what the models credit to sessions with this value, to combine two dimensions. The totals of a group still cover all conversions.",
      limit:
        "Largest values to keep, 1–200; for purchases by conversions, gross and net each. The rest is added up in `other`.",
    },
    requestExample: {
      timeRange: last7Days,
      conversion: { kind: "purchase" },
      dimension: "channel",
      models: ["last_non_direct", "first"],
      convertTo: "USD",
    },
    responseExample: {
      data: {
        visitors: 3980,
        groups: [
          {
            currency: "USD",
            exponent: 2,
            conversions: 150,
            convertedVisitors: 139,
            conversionRate: 0.03492462311557789,
            attributed: 148,
            grossMinor: "1299000",
            refundsMinor: "45900",
            netMinor: "1253100",
            averageSessions: 2.4,
            averageDelayMs: 302400000,
            items: [
              {
                value: "organic_search",
                credits: {
                  last_non_direct: {
                    conversions: 88,
                    grossMinor: "760000",
                    refundsMinor: "24900",
                    netMinor: "735100",
                  },
                  first: {
                    conversions: 93,
                    grossMinor: "801500",
                    refundsMinor: "24900",
                    netMinor: "776600",
                  },
                },
              },
              {
                value: "email",
                credits: {
                  last_non_direct: {
                    conversions: 60,
                    grossMinor: "521500",
                    refundsMinor: "21000",
                    netMinor: "500500",
                  },
                  first: {
                    conversions: 55,
                    grossMinor: "480000",
                    refundsMinor: "21000",
                    netMinor: "459000",
                  },
                },
              },
            ],
            other: null,
            unattributed: {
              credits: {
                last_non_direct: {
                  conversions: 2,
                  grossMinor: "17500",
                  refundsMinor: "0",
                  netMinor: "17500",
                },
                first: {
                  conversions: 2,
                  grossMinor: "17500",
                  refundsMinor: "0",
                  netMinor: "17500",
                },
              },
            },
          },
        ],
      },
      meta: last7DaysExampleMeta({
        convertedTo: "USD",
        originalCurrencies: ["EUR", "USD"],
        provisionalRates: false,
      }),
    },
  },
  "site.analytics.attributionPaths": {
    summary: "List the sessions before conversions",
    description:
      "Lists the most common sequences of sessions that led to a conversion, and how conversions are distributed over the number of sessions and the time since the first one. A path names up to four sessions, oldest first and the converting one last; `earlier` marks more sessions before them, and empty `steps` that no session is known. Conversions are orders, an event, views of a page, a saved goal or an unsaved condition in filter DSL. The filter and the range select conversions; the sessions of the same visitor in the `lookbackDays` before them count even if they do not match or began earlier. `dimension` is a property of the first visit of a session; an empty value means that it has none. In `sessions` and `delays`, the upper bounds are exclusive, and null means that there is none. Purchases have one group for each currency, with amounts as exact decimal strings in integer minor units; other conversions have a single group without amounts. All refunds of an order so far count for it. Without `convertTo`, each currency is reported on its own, whatever currency the site reports in; for purchases, `meta.currencyConversion` states what was done.",
    fields: {
      conversion:
        'What to count: {kind:"purchase",includeRenewals?}, {kind:"event",eventKey}, such as custom:signup, {kind:"page",path}, {kind:"goal",goalId}, which also requires analysis:read, or {kind:"filter",expression} for single visits or events.',
      dimension:
        "channel (default), referrer_site (the domains of a known site in one), referrer (host), platform (ad platform), landing (path), source, medium, campaign, term, content (UTM values), country or device.",
      counting:
        "Count a visitor once (default), once per session, or every time. Orders always count one by one.",
      lookbackDays: "7, 30 (default) or 90 days before each conversion.",
      currency:
        "Purchases only: orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Purchases only: convert every order to this ISO 4217 currency with the exchange rate of its day. Not together with currency.",
      limit:
        "Largest paths to keep, 1–200; for purchases by conversions, gross and net each. The rest is added up in `other`.",
    },
    requestExample: {
      timeRange: last7Days,
      conversion: { kind: "event", eventKey: "custom:signup" },
      dimension: "channel",
      limit: 10,
    },
    responseExample: {
      data: {
        groups: [
          {
            conversions: 210,
            attributed: 210,
            paths: [
              {
                steps: ["organic_search"],
                earlier: false,
                conversions: 121,
                averageDelayMs: 540000,
              },
              {
                steps: ["organic_search", "direct"],
                earlier: false,
                conversions: 64,
                averageDelayMs: 172800000,
              },
            ],
            other: { paths: 9, conversions: 25, averageDelayMs: 432000000 },
            sessions: [
              { from: 1, to: 2, conversions: 130 },
              { from: 2, to: 3, conversions: 66 },
              { from: 3, to: 4, conversions: 9 },
              { from: 4, to: 5, conversions: 3 },
              { from: 5, to: 10, conversions: 2 },
              { from: 10, to: null, conversions: 0 },
            ],
            delays: [
              { fromMs: 0, toMs: 3600000, conversions: 126 },
              { fromMs: 3600000, toMs: 86400000, conversions: 21 },
              { fromMs: 86400000, toMs: 259200000, conversions: 38 },
              { fromMs: 259200000, toMs: 604800000, conversions: 16 },
              { fromMs: 604800000, toMs: 2592000000, conversions: 9 },
            ],
          },
        ],
      },
      meta: last7DaysExampleMeta(),
    },
  },
  "site.analytics.eventsTimeseries": {
    summary: "Get events time series",
    description:
      "Returns event counts at time points. series contains top-N event-type aggregates for the whole window; points contains the time buckets. The request limit controls top-N event types, not the number of points.",
    fields: { limit: "Number of top event types in `series`, 1–12." },
    requestExample: { timeRange: last7Days, interval: "day", limit: 5 },
  },
  "site.analytics.eventsSearch": {
    summary: "Search events",
    description:
      "Searches event records. Use page.limit for page size; it supports values from 1 through 200 and is independent of the events timeseries top-N limit.",
    fields: {
      eventName: "Only events with this name.",
    },
    requestExample: {
      timeRange: last7Days,
      eventName: "signup",
      sort: { field: "occurredAt", direction: "desc" },
      page: { limit: 50 },
    },
  },
  "site.analytics.eventDetail": {
    summary: "Get event",
    description:
      "Returns one event with its payload, page, session, and visitor context.",
    requestExample: { timeRange: last7Days, eventId: "evt_123" },
  },
  "site.analytics.eventTypes": {
    summary: "List event types",
    description:
      "Lists the custom event names seen in the range with their counts.",
    requestExample: { timeRange: last7Days, page: { limit: 20 } },
  },
  "site.analytics.eventTypeDetail": {
    summary: "Get event type",
    description:
      "Returns totals, a trend, and breakdowns by page, country, device, and browser for one event name.",
    fields: { interval: "Bucket size of the trend. Defaults to `day`." },
    requestExample: { timeRange: last7Days, eventName: "signup" },
  },
  "site.analytics.eventFields": {
    summary: "List event fields",
    description:
      "Lists the payload fields of one event name, with their value types and how often they appear.",
    requestExample: { timeRange: last7Days, eventName: "signup" },
  },
  "site.analytics.eventFieldValues": {
    summary: "Search event field values",
    description:
      "Returns the values of one payload field of an event name, with counts.",
    fields: {
      fieldPath: "JSON Pointer to the field, e.g. `/plan`.",
      fieldValueType: "Value type to list, as returned by List event fields.",
    },
    requestExample: {
      timeRange: last7Days,
      eventName: "signup",
      fieldPath: "/plan",
      fieldValueType: "string",
      page: { limit: 25 },
    },
  },

  /* Visitors */
  "site.analytics.visitorsSearch": {
    summary: "Search visitors",
    description:
      "Lists visitors in the range with their first and last visit, sessions, and views.",
    requestExample: {
      timeRange: last7Days,
      sort: { field: "lastSeenAt", direction: "desc" },
      page: { limit: 50 },
    },
  },
  "site.analytics.visitorDetail": {
    summary: "Get visitor",
    description:
      "Returns one visitor's profile: identity (if identified), first and last visit, location, device, and totals.",
    requestExample: { timeRange: last7Days, visitorId: "vis_123" },
  },
  "site.analytics.visitorSessions": {
    summary: "List visitor sessions",
    description: "Lists one visitor's sessions in the range, newest first.",
    requestExample: {
      timeRange: last7Days,
      visitorId: "vis_123",
      page: { limit: 20 },
    },
  },
  "site.analytics.visitorEvents": {
    summary: "List visitor events",
    description:
      "Lists one visitor's page views and custom events in the range, newest first.",
    requestExample: {
      timeRange: last7Days,
      visitorId: "vis_123",
      page: { limit: 100 },
    },
  },

  /* Sessions */
  "site.analytics.sessionsSearch": {
    summary: "Search sessions",
    description:
      "Lists sessions in the range with their entry page, duration, and views. With `sessionPath`, only the sessions behind a report of session paths: use the time range, filter and options of that report to get the sessions it counts.",
    fields: {
      sessionPath:
        "The options of the session path report, without `limit`. Lists all its sessions, or those at the place `at`, or those with exactly the path in `path`; not both.",
      "sessionPath.at":
        "A step and node as in `flows`. A null node stands for paths that are over before the step.",
      "sessionPath.path": "`steps` and `more` of an item of `paths`.",
    },
    requestExample: {
      timeRange: last7Days,
      sessionPath: {
        start: "page:/pricing",
        at: { step: 2, node: "page:/signup" },
      },
      sort: { field: "durationMs", direction: "desc" },
      page: { limit: 50 },
    },
  },
  "site.analytics.sessionDetail": {
    summary: "Get session",
    description:
      "Returns one session: its visitor, entry and exit pages, source, device, and duration.",
    requestExample: { timeRange: last7Days, sessionId: "ses_123" },
  },
  "site.analytics.sessionEvents": {
    summary: "List session events",
    description:
      "Lists the page views and custom events of one session in order.",
    requestExample: {
      timeRange: last7Days,
      sessionId: "ses_123",
      page: { limit: 100 },
    },
  },
  "site.analytics.journeyEventDetail": {
    summary: "Get journey event",
    description:
      "Returns one item of a session journey, such as a page view, the session start, or the leave event, with its context.",
    fields: {
      eventKind:
        "Kind of journey item, when the ID alone is ambiguous: `pageview`, `session_start`, or `leave`.",
    },
    requestExample: {
      timeRange: last7Days,
      eventId: "evt_123",
      eventKind: "pageview",
    },
  },

  /* Funnels */
  "funnels.list": {
    summary: "List funnels",
    description: "Lists the site's saved funnels.",
  },
  "funnels.create": {
    summary: "Create funnel",
    description:
      "Creates a funnel. Each step is a filter expression; a visitor or session converts by matching the steps in order within the conversion window.",
    fields: {
      name: "Display name.",
      filterDslVersion: "Filter language version. Always `1`.",
      progressionScope:
        "Whether steps must happen within one `session` or may span a `visitor`'s sessions.",
      conversionWindowMs:
        "For visitor funnels, the maximum time from the first to the last step, in milliseconds, or null for no limit. Session funnels must use null: the session already bounds them.",
      steps: "Ordered steps. Each has an ID, an optional name, and a filter.",
    },
    requestExample: {
      name: "Signup",
      filterDslVersion: 1,
      progressionScope: "visitor",
      conversionWindowMs: 604_800_000,
      steps: [
        {
          id: "pricing",
          name: "Pricing",
          filterDsl: 'page.path eq "/pricing"',
        },
        {
          id: "signup",
          name: "Sign up",
          filterDsl: 'event.name eq "signup"',
        },
      ],
    },
  },
  "funnels.get": {
    summary: "Get funnel",
    description: "Returns one funnel with its steps.",
  },
  "funnels.update": {
    summary: "Update funnel",
    description:
      "Updates a funnel. Send only the fields to change; `steps` replaces the whole list.",
    requestExample: { name: "Signup flow" },
  },
  "funnels.delete": {
    summary: "Delete funnel",
    description: "Deletes a funnel. Collected data is not affected.",
  },
  "site.analytics.funnelAnalysis": {
    summary: "Analyze funnel",
    description:
      "Returns the number of sessions or visitors that reached each step of a saved funnel, and the conversion and drop-off between steps.",
    requestExample: { timeRange: last7Days, funnelId: "fnl_123" },
  },

  /* Annotations */
  "annotations.list": {
    summary: "List site annotations",
    description:
      "Lists site annotations in descending occurrence time and ID order.",
    fields: {
      from: "Inclusive Unix timestamp in milliseconds.",
      to: "Exclusive Unix timestamp in milliseconds.",
    },
  },
  "annotations.create": {
    summary: "Create site annotation",
    description:
      "Records historical context without changing collected analytics.",
    requestExample: { title: "Release", occurredAt: 1700000000000 },
  },
  "annotations.get": {
    summary: "Get site annotation",
    description: "Returns one annotation for the authorized site.",
  },
  "annotations.update": {
    summary: "Update site annotation",
    description: "Updates only supplied annotation fields.",
    requestExample: { title: "Release v2" },
  },
  "annotations.delete": {
    summary: "Delete site annotation",
    description: "Deletes an annotation without changing collected data.",
  },

  /* Goals */
  "goals.list": {
    summary: "List goals",
    description: "Lists the site's goals.",
  },
  "goals.create": {
    summary: "Create goal",
    description:
      "Creates a goal. A goal converts when an event, page view, session, or visitor matches its filter.",
    fields: {
      name: "Display name.",
      filterDsl: "Filter expression that defines a conversion.",
      filterDslVersion: "Filter language version. Always `1`.",
    },
    requestExample: {
      name: "Newsletter signup",
      filterDslVersion: 1,
      filterDsl: 'event.name eq "newsletter_signup"',
    },
  },
  "goals.get": {
    summary: "Get goal",
    description: "Returns one goal.",
  },
  "goals.update": {
    summary: "Update goal",
    description: "Updates a goal. Send only the fields to change.",
    requestExample: { name: "Newsletter subscription" },
  },
  "goals.delete": {
    summary: "Delete goal",
    description: "Deletes a goal. Collected data is not affected.",
  },
  "site.analytics.goalSummary": {
    summary: "Get goal summary",
    description:
      "Returns the conversions and conversion rate of a goal, or of a condition that is not saved, by sessions and by visitors. Send either goalId or expression.",
    fields: goalTargetFields,
    requestExample: { timeRange: last7Days, goalId: "gol_123" },
  },
  "site.analytics.goalTimeseries": {
    summary: "Get goal time series",
    description:
      "Returns the conversions of a goal, or of a condition that is not saved, for each time bucket (maximum 512 buckets). Send either goalId or expression.",
    fields: goalTargetFields,
    requestExample: {
      timeRange: last7Days,
      goalId: "gol_123",
      interval: "day",
    },
  },

  /* Saved filters */
  "savedFilters.list": {
    summary: "List saved filters",
    description:
      "Lists the filters shared with the team for this site. Pass a saved filter's ID as `filter` in analytics queries.",
  },
  "savedFilters.get": {
    summary: "Get saved filter",
    description: "Returns one saved filter with its expression.",
  },

  /* Performance */
  "site.analytics.performanceSummary": {
    summary: "Get performance summary",
    description:
      "Returns Core Web Vitals for the range: average and percentile values of TTFB, FCP, LCP, CLS, and INP, with sample counts.",
    requestExample: { timeRange: last7Days },
  },
  "site.analytics.performanceTimeseries": {
    summary: "Get performance time series",
    description: "Returns Core Web Vitals for each time bucket.",
    requestExample: { timeRange: last7Days, interval: "day" },
  },
  "site.analytics.performanceBreakdown": {
    summary: "Get performance breakdown",
    description:
      "Breaks down Core Web Vitals by page.path or geo.country. Other dimensions are not supported and return validation_failed.",
    fields: {
      metric:
        "Performance metric to calculate; rows are ordered by views. Defaults to `lcp`.",
      limit: "Legacy maximum rows, 1–200.",
      page: "Page limit (1–200) and opaque continuation cursor.",
    },
    pathParameters: {
      dimension: {
        description: "Dimension to group by: `page.path` or `geo.country`.",
      },
    },
    requestExample: {
      timeRange: last7Days,
      metric: "lcp",
      page: { limit: 20 },
    },
  },

  /* Realtime */
  "site.analytics.realtimeSnapshot": {
    summary: "Get realtime snapshot",
    description:
      "Returns the active visitor count, recent events, and live visits in one response. Use a short time range ending now, such as the last 30 minutes.",
    fields: { limit: "Maximum number of events and sessions, 1–500." },
    requestExample: { timeRange: lastThirtyMinutes, limit: 50 },
  },
  "site.analytics.realtimeActiveVisitors": {
    summary: "Get active visitors",
    description: "Returns the number of visitors active in the time range.",
    requestExample: { timeRange: lastThirtyMinutes },
  },
  "site.analytics.realtimeEvents": {
    summary: "List realtime events",
    description: "Lists the most recent page views and events, newest first.",
    requestExample: { timeRange: lastThirtyMinutes, limit: 50 },
  },
  "site.analytics.realtimeSessions": {
    summary: "List live sessions",
    description: "Lists sessions that were active in the time range.",
    requestExample: { timeRange: lastThirtyMinutes, limit: 50 },
  },

  /* Batch */
  batch: {
    summary: "Run batch",
    description:
      "Runs up to 50 read operations in one request and returns each result under its `id`. Only operations marked as batch-eligible can be included. Each item needs the same scopes as calling it directly.",
    fields: {
      requests:
        "Operations to run. Each has a unique `id`, a `method`, an `/api/v1/…` `path`, and an optional JSON `body`.",
      deadlineMs: "Time budget for the whole batch, up to 30,000 ms.",
    },
    requestExample: {
      requests: [
        {
          id: "overview",
          method: "POST",
          path: "/api/v1/sites/site_123/analytics/overview",
          body: { timeRange: last7Days },
        },
        {
          id: "countries",
          method: "POST",
          path: "/api/v1/sites/site_123/analytics/breakdowns/geo.country",
          body: { timeRange: last7Days, limit: 5 },
        },
      ],
      deadlineMs: 10_000,
    },
  },
};
