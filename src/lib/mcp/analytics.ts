import { z } from "zod";

import { createAnalysisDefinitionReader } from "@/lib/api-v1/analytics/analysis-definition-reader";
import {
  executeAuthorizedExplore,
  explorePrincipalContext,
  explorePrincipalIdentity,
} from "@/lib/api-v1/analytics/explore";
import { resolveApiV1Filter } from "@/lib/api-v1/analytics/overview";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { serializedUtf8ByteLength } from "@/lib/api-v1/application/request-budget";
import { executeBoundedBatch } from "@/lib/api-v1/batch/scheduler";
import {
  AnalyticsTimeRangeInputDtoSchema,
  FilterScopePreferenceDtoSchema,
  SiteEventFieldValuesQueryDtoSchema,
  SiteQueryFilterDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import { SiteExploreQueryDtoSchema } from "@/lib/api-v1/contract/dto/explore";
import { createResourceApplicationService } from "@/lib/api-v1/resources/application-service";
import { createDatabaseRuntime } from "@/lib/db";
import {
  EVENT_EXPLORE_DEADLINE_MS,
  eventExploreProjectionDenied,
  exploreProjectionDenied,
  visitExploreProjectionDenied,
} from "@/lib/edge/analytics/application/event-explore-policy";
import {
  analyticsPageSnapshot,
  wrapAnalyticsPage,
} from "@/lib/edge/analytics/application/page-snapshot";
import {
  createEdgeSiteAnalyticsRuntime,
  createEdgeTeamAnalyticsRuntime,
  runWithDimensionPageBatch,
} from "@/lib/edge/analytics/composition";
import {
  createQueryTime,
  createScopedFilterPlan,
  parseApiV1FilterDocument,
  reconcileFilterScopePreferences,
  savedFilterScopePreferenceFromDocument,
  siteQueryContext,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  analyticsFilterFieldsForPrincipal,
  assertAnalyticsFilterAccess,
} from "@/lib/edge/analytics/contract/filter-access";
import { isReportingTimeZone } from "@/lib/edge/analytics/contract/helpers";
import { EventFieldRefSchema } from "@/lib/edge/analytics/contract/operations/events";
import {
  ExploreParamsSchema,
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
  VISIT_EXPLORE_NUMERIC_FIELDS,
} from "@/lib/edge/analytics/contract/operations/explore";
import type { AnalyticsPrincipal } from "@/lib/edge/auth/principal";
import {
  aggregateFields,
  includesSite,
  siteAccess,
} from "@/lib/edge/auth/principal";
import type { Env } from "@/lib/edge/types";
import { formatFilterDsl } from "@/lib/filter-contract/filter-dsl";

import {
  type DashboardAccess,
  dashboardWriteSchemas,
  runDashboardResource,
} from "./dashboard-resource";
import { mcpErrorCode, throwMcpAnalyticsError } from "./errors";
import {
  canUse,
  type Extra,
  extra,
  goalWriteSchemas,
  requiredScopes,
  resourceOperationScope,
  resourceSubject,
  runExtra,
  subject,
} from "./operations";

export interface Principal {
  kind: "oauth" | "apiKey";
  grantId?: string;
  keyId?: string;
  userId?: string;
  teamId: string;
  siteIds: string[];
  scopes: readonly string[];
}
const dimension = z.enum(aggregateFields);
const fields = dimension.options;
function filterFields(principal: ScopePrincipal) {
  return [...analyticsFilterFieldsForPrincipal(principal)];
}
const registry = {
  team_sites: {
    operation: "team-sites",
    subject: "team",
    scope: "analytics:read",
  },
  comparison: {
    operation: "comparison",
    subject: "both",
    scope: "analytics:read",
  },
  comparison_breakdown: {
    operation: "comparison-breakdown",
    subject: "site",
    scope: "analytics:read",
  },
  performance_breakdown: {
    operation: "performance",
    subject: "site",
    scope: "analytics:read",
  },
  overview: { operation: "overview", subject: "both", scope: "analytics:read" },
  timeseries: { operation: "trend", subject: "both", scope: "analytics:read" },
  pages: { operation: "pages", subject: "site", scope: "analytics:read" },
  referrers: {
    operation: "referrers",
    subject: "site",
    scope: "analytics:read",
  },
  filter_values: {
    operation: "filter-values",
    subject: "site",
    scope: "analytics:read",
  },
  explore: { operation: "explore", subject: "site", scope: "analytics:read" },
  event_trend: {
    operation: "event-trend",
    subject: "site",
    scope: "analytics:read",
  },
  event_detail: {
    operation: "event-type-detail",
    subject: "site",
    scope: "analytics:read",
  },
  event_types: {
    operation: "event-types",
    subject: "site",
    scope: "analytics:read",
  },
  event_fields: {
    operation: "event-fields",
    subject: "site",
    scope: "event_schema:read",
  },
  event_field_values: {
    operation: "event-field-values",
    subject: "site",
    scope: "event_schema:read",
  },
  realtime: { operation: "realtime", subject: "site", scope: "analytics:read" },
  goal_summary: {
    operation: "goal-summary",
    subject: "site",
    scope: "analysis:read",
  },
  goal_timeseries: {
    operation: "goal-timeseries",
    subject: "site",
    scope: "analysis:read",
  },
  funnel: {
    operation: "funnel-analysis",
    subject: "site",
    scope: "analysis:read",
  },
  channels: { operation: "channels", subject: "site", scope: "analytics:read" },
  retention: {
    operation: "retention",
    subject: "site",
    scope: "analytics:read",
  },
  performance: {
    operation: "performance",
    subject: "site",
    scope: "analytics:read",
  },
  events: {
    operation: "event-summary",
    subject: "site",
    scope: "analytics:read",
  },
  breakdown: {
    operation: "dimension",
    subject: "both",
    scope: "analytics:read",
  },
  cross_breakdown: {
    operation: "cross-dimension",
    subject: "site",
    scope: "analytics:read",
  },
} as const;
const queryTypes = z.enum(
  Object.keys(registry) as [
    keyof typeof registry,
    ...(keyof typeof registry)[],
  ],
);
export function queryScopes(value: unknown) {
  const q = value as {
    type?: unknown;
    filter?: { type?: unknown };
    params?: { referenceFilter?: { type?: unknown } };
  } | null;
  const type = queryTypes.safeParse(q?.type);
  return [
    ...(type.success ? [registry[type.data].scope] : []),
    ...(q?.filter?.type === "saved" ||
    q?.params?.referenceFilter?.type === "saved"
      ? ["analysis:read"]
      : []),
    ...(type.success && type.data === "event_field_values"
      ? ["analytics_detail:read"]
      : []),
  ];
}
const pageLimit = z.number().int().min(1).max(100).default(20);
const list = { limit: pageLimit, cursor: z.string().max(12288).optional() };
const interval = z.enum(["hour", "day", "week", "month"]).default("day");
const resourceId = z.string().min(1).max(120);
const comparisonParams = z.strictObject({
  reference: AnalyticsTimeRangeInputDtoSchema,
  referenceFilter: SiteQueryFilterDtoSchema.nullable()
    .optional()
    .describe(
      "Omit to reuse the current filter; null for an unfiltered reference; otherwise supply a separate filter.",
    ),
  metrics: z
    .array(
      z.enum([
        "views",
        "visitors",
        "sessions",
        "events",
        "bounceRate",
        "avgDurationMs",
      ]),
    )
    .min(1)
    .max(6)
    .default(["views", "sessions", "visitors"]),
});
const performanceMetric = z.enum(["ttfb", "fcp", "lcp", "cls", "inp"]);
const options = {
  team_sites: z.strictObject({
    ...list,
    interval: interval
      .removeDefault()
      .optional()
      .describe("Include per-site trend only when an interval is specified."),
  }),
  comparison: comparisonParams.extend({
    interval: interval.removeDefault().optional(),
  }),
  comparison_breakdown: comparisonParams.extend({
    dimension,
    ...list,
  }),
  performance_breakdown: z.strictObject({
    dimension: z.literal("geo.country"),
    metric: performanceMetric,
    ...list,
  }),
  pages: z.strictObject(list),
  referrers: z.strictObject({
    ...list,
    sort: z.enum(["views", "visitors"]).default("views"),
    direction: z.enum(["asc", "desc"]).default("desc"),
    search: z.string().max(96).optional(),
  }),
  filter_values: z.strictObject({
    ...list,
    field: dimension,
    search: z.string().max(96).optional(),
  }),
  explore: ExploreParamsSchema,
  event_trend: z.strictObject({ interval }),
  event_types: z.strictObject(list),
  event_detail: z.strictObject({ eventName: resourceId, interval }),
  event_fields: z.strictObject({ ...list, eventName: resourceId.optional() }),
  event_field_values: SiteEventFieldValuesQueryDtoSchema.pick({
    eventName: true,
    fieldPath: true,
    fieldValueType: true,
    search: true,
  })
    .extend(list)
    .strict(),
  realtime: z.strictObject({}),
  goal_summary: z.strictObject({ goalId: resourceId }),
  goal_timeseries: z.strictObject({ goalId: resourceId, interval }),
  funnel: z.strictObject({ funnelId: resourceId }),
  overview: z.strictObject({}),
  timeseries: z.strictObject({
    interval: z.enum(["hour", "day", "week", "month"]).default("day"),
  }),
  channels: z.strictObject({ limit: pageLimit }),
  retention: z.strictObject({
    granularity: z.enum(["day", "week", "month"]).default("day"),
  }),
  performance: z.strictObject({
    mode: z.enum(["summary", "timeseries"]).default("summary"),
  }),
  events: z.strictObject({}),
  breakdown: z.strictObject({ dimension, ...list }),
  cross_breakdown: z.strictObject({
    primaryDimension: dimension,
    secondaryDimension: dimension,
    primaryLimit: z.number().int().min(1).max(20).default(10),
    secondaryLimit: z.number().int().min(1).max(10).default(5),
  }),
} satisfies Record<keyof typeof registry, z.ZodType>;

const query = z.strictObject({
  type: queryTypes,
  params: z.record(z.string(), z.unknown()).optional(),
  subject: z.union([
    subject,
    z.strictObject({ type: z.literal("team"), id: resourceId }),
  ]),
  mode: z.enum(["execute", "validate", "explain"]).default("execute"),
  timeRange: AnalyticsTimeRangeInputDtoSchema.default({
    kind: "preset",
    preset: "last_7_days",
  }),
  filter: SiteQueryFilterDtoSchema.optional(),
  scope: FilterScopePreferenceDtoSchema,
});
export const schemas = {
  ...(Object.fromEntries(
    Object.entries(extra).map(([key, v]) => [key, v.schema]),
  ) as { [K in Extra]: (typeof extra)[K]["schema"] }),
  get_context: z.strictObject({}),
  discover: z.strictObject({
    type: z.enum([
      "site",
      "project",
      "team",
      "dimension",
      "resource",
      "filter_field",
      "metric",
      "capability",
    ]),
    search: z.string().max(96).default(""),
    teamId: resourceId
      .optional()
      .describe("Filter site discovery to this team."),
    subject: resourceSubject.optional(),
    resourceType: z
      .enum(["goal", "funnel", "saved_filter", "annotation", "dashboard"])
      .optional(),
    cursor: z.string().max(12288).optional(),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  query,
  query_batch: z.strictObject({
    queries: z
      .array(
        query.extend({
          id: z.string().min(1).max(64),
          type: queryTypes.exclude(["explore"]),
        }),
      )
      .min(1)
      .max(8),
  }),
  process_filter: z.strictObject({
    action: z.enum(["validate", "normalize", "convert", "combine", "explain"]),
    other: SiteQueryFilterDtoSchema.optional(),
    operator: z.enum(["and", "or"]).optional(),
    subject,
    filter: SiteQueryFilterDtoSchema,
  }),
  get_help: z.strictObject({
    item: z.union([queryTypes, z.literal("dashboard")]).optional(),
    topic: z.string().max(64).optional(),
    detail: z.enum(["brief", "full", "schema"]).optional(),
  }),
};
export const help = {
  ...(Object.fromEntries(
    Object.entries(extra).map(([key, v]) => [key, v.description]),
  ) as Record<Extra, string>),
  get_context:
    "Read the authorization scope and access mode. OAuth user permissions are resolved per target team.",
  discover:
    "Search permitted sites by name/domain, or projects by name/domain/slug (OAuth requires teamId). Project discovery uses the shared opaque pagination cursor. Discover team, metrics, dimensions, queries and resources. Resource discovery requires subject and resourceType.",
  query:
    "Read aggregate analytics. Use discover capability for site and team queries. Default last_7_days UTC. Use subject {type:'site' or 'team',id}. Get parameters via get_help topic=query and item.",
  query_batch:
    "Run up to eight independent queries with unique IDs and one captured clock.",
  process_filter:
    "Validate, normalize, explain, combine or convert site filters. DSL, inline and accessible saved references are accepted for permitted fields.",
  get_help: "List tools or request a tool schema by topic.",
  create_site:
    "Create a Web project with a required domain in an explicitly authorized whole team. Preview with dryRun, then execute with an idempotencyKey.",
  update_site:
    "Update site metadata with optimistic concurrency using the version from get_resource.",
  update_site_settings:
    "Update tracking, privacy or blocking rules using a best-effort KV version check from get_resource; this is not atomic CAS.",
};
export type Tool = keyof typeof schemas;
type ScopePrincipal = Pick<Principal, "kind" | "scopes">;
export function visible(name: Tool, principal: ScopePrincipal) {
  return (
    principal.scopes.includes("analytics:read") &&
    (!Object.hasOwn(extra, name) || canUse(name as Extra, principal))
  );
}
function allowedQueryTypes(principal: ScopePrincipal) {
  return queryTypes.options.filter(
    (type) =>
      principal.scopes.includes(registry[type].scope) &&
      (type !== "event_field_values" ||
        principal.scopes.includes("analytics_detail:read")) &&
      (registry[type].scope !== "event_schema:read" ||
        principal.kind === "oauth"),
  );
}
export function mcpAuthorizationHints() {
  return {
    method:
      "Ask the owner to edit this connection in InsightFlare authorization management. New business permissions take effect without reconnecting; a deliberately downscoped credential may remain restricted.",
    queryScopes: Object.fromEntries(
      queryTypes.options.map((t) => [
        t,
        [
          ...new Set([
            ...requiredScopes(registry[t].scope),
            ...(t === "event_field_values" ? ["analytics_detail:read"] : []),
          ]),
        ],
      ]),
    ),
    journeyScopes: requiredScopes("journey:read"),
    resourceScopes: {
      "get_resource.site.includeConfig": requiredScopes("site:read"),
      "get_resource.tracking_settings": requiredScopes("tracking:read"),
      create_site: requiredScopes("site:write"),
      update_site: requiredScopes("site:write"),
      update_site_settings: requiredScopes("tracking:write"),
    },
    scopesByTool: Object.fromEntries(
      Object.entries(extra).map(([tool, entry]) => [
        tool,
        requiredScopes(entry.scope),
      ]),
    ),
  };
}
const helpSite = { type: "site", id: "<site id>" };
const helpRange = { kind: "preset", preset: "last_7_days", timeZone: "UTC" };
function describeExplore(principal: ScopePrincipal) {
  const context = siteQueryContext(helpSite.id, "api-v1");
  const allowedFilters = analyticsFilterFieldsForPrincipal(
    principal,
    "explore",
  );
  const supported = {
    ...context,
    policy: { ...context.policy, allowedFilters },
  };
  const eventFields = EventFieldRefSchema.options[0].shape.field.options;
  const linkedVisitFields =
    EventFieldRefSchema.options[1].shape.field.options.filter(
      (field) =>
        !eventExploreProjectionDenied(supported, {
          measures: [],
          dimensions: [{ id: "field", field: { kind: "visit", field } }],
        }),
    );
  return {
    sources: {
      visit: {
        grains: ["visit"],
        metrics: VISIT_EXPLORE_METRICS,
        dimensions: VISIT_EXPLORE_DIMENSIONS.filter(
          (field) =>
            !visitExploreProjectionDenied(supported, {
              measures: [],
              dimensions: [{ id: "field", field: { kind: "visit", field } }],
            }),
        ),
        numericFields: VISIT_EXPLORE_NUMERIC_FIELDS.filter(
          (field) =>
            !visitExploreProjectionDenied(supported, {
              dimensions: [],
              measures: [
                {
                  id: "field",
                  operation: "sum",
                  field: { kind: "visit", field },
                },
              ],
            }),
        ),
      },
      event: {
        grains: ["event", "visit"],
        targetExamples: ["custom:signup", "system:@purchase"],
        aggregates: ["count", "count_distinct", "sum", "avg", "min", "max"],
        countEntities: ["event", "visit", "session", "visitor"],
        dimensions: {
          event: eventFields,
          linkedVisit: linkedVisitFields,
          payloadScalarTypes: allowedFilters.has("event.payload")
            ? ["string", "number", "boolean"]
            : [],
        },
      },
    },
    maxDimensions: 3,
    maxMeasures: 5,
    maxPageSize: 100,
    rawBudget: {
      days: 90,
      candidateRows: 20000,
      groups: 1000,
      fieldBytes: 512,
      payloadBytes: 8 * 1024 * 1024,
      payloadNodes: 200000,
      deadlineMs: EVENT_EXPLORE_DEADLINE_MS,
    },
    savedFilters: principal.scopes.includes("analysis:read"),
    eventFilterFields: ["event.name", "event.key", "event.source"].filter(
      (field) => allowedFilters.has(field),
    ),
    eventPayload: allowedFilters.has("event.payload"),
    notes: [
      "Visit includes visits without events; Event at visit grain counts linked visits only. Standalone events do not create visits or sessions.",
      "Scope chooses the filter's observation grain and is distinct from both source and result grain.",
      "Use only listed field shapes; aggregates are recomputed per group, so distinct counts and rates cannot be added across groups.",
      "Visit bounces are qualifying sessions with exactly one Visit in the entire unfiltered report window. Grouping cannot turn a multi-visit session into a bounce; the rate divides by distinct Visit sessions in the group, and is null with no sessions. The legacy Pages entry metric instead divides entry bounces by entrances.",
      "Visit Explore reads exact Visit facts; existing Visit hourly rollups do not prove those facts are current. Event budgets apply when the plan reads Event evidence, not to proven Visit-only plans.",
      "Execute supports comparison and paged results. Keep the complete query unchanged with the returned cursor. The request time is frozen; contents may change as facts arrive.",
      "OAuth event payload projection/filtering needs analytics_detail:read and event_schema:read. Saved filters require analysis:read.",
      "Exact money amounts are integer minor-unit text and cannot mix currencies. Queries exceeding bounded range, candidate or result limits fail instead of returning truncated totals.",
      "Validate/explain do not read facts and do not promise the query fits a cost budget.",
    ],
  };
}
const queryHelpExample = {
  type: "overview",
  subject: helpSite,
  timeRange: helpRange,
};
const toolGuides: Record<Tool, { example: object; notes: string[] }> = {
  get_context: {
    example: {},
    notes: [
      "OAuth scopes are a ceiling. Discover the effective team and site permissions before querying.",
    ],
  },
  discover: {
    example: { type: "site", teamId: "<team id>", limit: 20 },
    notes: [
      "Use the returned cursor for additional pages. Empty teams are valid.",
      "Use type resource with a site subject and resourceType to find analysis definitions.",
    ],
  },
  query: {
    example: queryHelpExample,
    notes: [
      "Get query-specific parameters with get_help(topic=query,item=...).",
      "Absolute end is exclusive; presets use calendar days in the specified IANA time zone.",
      "Reuse the same time range, subject and filters when continuing a cursor. A frozen time window is not a database snapshot.",
      "UV and sessions are distinct counts and are not additive across breakdown cells.",
    ],
  },
  query_batch: {
    example: { queries: [{ id: "overview", ...queryHelpExample }] },
    notes: [
      "At most 8 queries; unique IDs are required. Results are independent and partial failures contain an error code.",
      "A batch shares a clock, not a database snapshot. Use query directly for Explore. Reduce page sizes or split queries when a response is too large.",
    ],
  },
  process_filter: {
    example: {
      subject: helpSite,
      action: "validate",
      filter: { type: "dsl", expression: 'geo.country eq "US"' },
    },
    notes: [
      "For combine supply other and operator (and/or). Preserve the returned scope when converting.",
      "Saved filters require analysis:read and resource visibility to the current identity. Discover filter_field for the currently supported fields.",
    ],
  },
  get_help: {
    example: { topic: "query", item: "team_sites", detail: "schema" },
    notes: [
      "Use brief for an overview, full for a workflow example, and schema for exact input definitions.",
    ],
  },
  get_resource: {
    example: {
      subject: helpSite,
      type: "goal",
      id: "<goal id>",
      view: "definition",
    },
    notes: [
      "Discover resource IDs first. Use data or both with timeRange to request analysis results.",
      "For site management metadata pass includeConfig=true with view=definition (site:read). For tracking and privacy settings use type=tracking_settings, id=subject.id, view=definition (tracking:read). The result contains tracking, privacy and canonical blocking-rule fields plus a shared version.",
    ],
  },
  save_resource: {
    example: {
      subject: helpSite,
      type: "goal",
      action: "create",
      dryRun: true,
      data: { name: "US visitors", filterDsl: 'geo.country eq "US"' },
    },
    notes: [
      "Dry run validates without writing. Execute create with a unique idempotencyKey. Update requires id and expectedVersion from get_resource.",
    ],
  },
  delete_resource: {
    example: { subject: helpSite, type: "goal", id: "<goal id>" },
    notes: [
      "First request returns a preview. Repeat with confirmId and expectedVersion to delete or archive.",
    ],
  },
  create_site: {
    example: {
      teamId: "<team id>",
      idempotencyKey: "<unique key>",
      dryRun: true,
      data: { name: "Documentation", domain: "docs.example.org" },
    },
    notes: [
      "Only Web is available. Set data.type to web or omit it. A valid domain is required.",
      "Requires a whole-team grant and owner/admin role. Execution requires idempotencyKey; retry with the same key and payload after an interrupted response.",
      "A site-only grant cannot create a site, even when it covers every currently existing site.",
    ],
  },
  update_site: {
    example: {
      subject: helpSite,
      id: helpSite.id,
      expectedVersion: "<version from get_resource>",
      dryRun: true,
      data: { name: "Documentation" },
    },
    notes: [
      "Type is read-only. Omit domain to keep the current value; it cannot be cleared.",
      "Read the site with includeConfig=true first. A stale version returns conflict; fetch the latest version and review before retrying.",
    ],
  },
  update_site_settings: {
    example: {
      subject: helpSite,
      id: helpSite.id,
      type: "tracking",
      expectedVersion: "<version from get_resource>",
      dryRun: true,
      data: { trackHash: false },
    },
    notes: [
      "Read type=tracking_settings first. Tracking, privacy and blocking writes share one content version. The check bypasses Edge Cache but KV is eventually consistent; concurrent writes can still race.",
      "When updating allowedDomains, pass the complete list returned in tracking.allowedDomains, including the primary site domain as the first entry.",
      "For versioned domain/path rules use type=blocking instead of legacy allowedDomains/excludedPaths. Patch only the desired fields; each supplied field replaces its complete rule list. Read blocking.fields for canonical lines and sources. A leading '-' is an allow exception.",
      "Dry runs validate the patch and visible version without changing settings. A dry run does not reserve a version.",
    ],
  },
  get_tracking_setup: {
    example: { subject: helpSite },
    notes: [
      "Returns only installation methods supported by the running server.",
    ],
  },
  verify_tracking: {
    example: { subject: helpSite },
    notes: [
      "Recent aggregate evidence is best-effort and included only with analysis:read. It does not prove the SDK is installed; no synthetic traffic is sent.",
    ],
  },
  search_records: {
    example: {
      subject: helpSite,
      type: "event",
      timeRange: helpRange,
      page: { limit: 20 },
    },
    notes: [
      "Maximum seven days. Visitor/session and related events require journey:read. Pass pagination.nextCursor unchanged for the next page.",
    ],
  },
  get_record: {
    example: {
      subject: helpSite,
      type: "session",
      id: "<session id>",
      timeRange: helpRange,
    },
    notes: [
      "Use the same resolved range as the list. Identity, URLs and payload are excluded.",
    ],
  },
  query_system: {
    example: { type: "task_runs", limit: 20 },
    notes: [
      "Use tasks for aggregated performance or task_runs to list individual run IDs. Instance administrator and system:read required.",
    ],
  },
  get_system_detail: {
    example: { type: "task_run", id: "<run id>" },
    notes: [
      "Get a run ID from query_system(type=task_runs). Logs and error messages are excluded.",
    ],
  },
};
export function describeMcpTool(principal: ScopePrincipal, args: unknown) {
  const allowedTypes = allowedQueryTypes(principal);
  const { topic: requested, detail, item } = schemas.get_help.parse(args);
  if (requested !== undefined && !Object.hasOwn(schemas, requested))
    throw Error("invalid_topic");
  const topic = requested as Tool | undefined;
  if (item === "dashboard") {
    if (topic !== "save_resource" || !visible(topic, principal))
      throw Error("invalid_topic");
    return {
      item,
      dataSchemas: dashboardWriteSchemas(),
      notes: [
        "Use subject {type:personal} or {type:team,id}. The subject fixes teamId. For updates pass the current revision as expectedVersion. All data sources must be covered by the grant.",
      ],
    };
  }
  if (item) {
    if (topic !== "query") throw Error("invalid_topic");
    return {
      item,
      operation: registry[item].operation,
      available: allowedTypes.includes(item),
      subject: registry[item].subject,
      requiredScopes: [
        ...new Set([
          ...requiredScopes(registry[item].scope),
          ...(item === "event_field_values" ? ["analytics_detail:read"] : []),
        ]),
      ],
      params: z.toJSONSchema(options[item], { io: "input" }),
      scope: registry[item].scope,
      ...(item === "explore"
        ? { capabilities: describeExplore(principal) }
        : {}),
      ...(item === "team_sites"
        ? {
            notes: [
              "Trends are omitted unless interval is explicitly provided.",
            ],
          }
        : {}),
      example: {
        type: item,
        subject:
          registry[item].subject === "team"
            ? { type: "team", id: "<team id>" }
            : { type: "site", id: "<site id>" },
        mode: "validate",
        ...(item === "explore"
          ? {
              params: {
                source: "visit",
                measures: [
                  { id: "views", operation: "metric", metric: "views" },
                ],
              },
            }
          : {}),
      },
    };
  }
  if (!topic)
    return {
      tools: Object.fromEntries(
        Object.entries(help).filter(([key]) => visible(key as Tool, principal)),
      ),
    };
  if (!visible(topic, principal)) throw Error("denied");
  return {
    description: help[topic],
    ...(detail === "full" ? toolGuides[topic] : {}),
    ...(topic === "query" || topic === "process_filter"
      ? {
          fields: filterFields(principal),
          savedFilters: principal.scopes.includes("analysis:read"),
        }
      : {}),
    ...(detail === "schema"
      ? {
          schema: z.toJSONSchema(schemas[topic], { io: "input" }),
          ...(topic === "save_resource"
            ? { dataSchemas: goalWriteSchemas() }
            : {}),
          ...(topic === "query"
            ? {
                params: Object.fromEntries(
                  Object.entries(options)
                    .filter(([key]) => allowedTypes.some((t) => t === key))
                    .map(([key, value]) => [
                      key,
                      z.toJSONSchema(value, { io: "input" }),
                    ]),
                ),
              }
            : {}),
        }
      : {}),
  };
}
export function describeMcpDiscovery(type: string, principal: ScopePrincipal) {
  if (type === "dimension") return { dimensions: fields };
  if (type === "metric")
    return {
      comparison: comparisonParams.shape.metrics.unwrap().element.options,
      performance: performanceMetric.options,
    };
  if (type === "filter_field") return { fields: filterFields(principal) };
  if (type === "capability") {
    const allowedTypes = allowedQueryTypes(principal);
    return {
      queries: allowedTypes,
      teamQueries: allowedTypes.filter((t) => registry[t].subject !== "site"),
      ...(allowedTypes.includes("explore")
        ? { explore: describeExplore(principal) }
        : {}),
      siteQueries: allowedTypes.filter((t) => registry[t].subject !== "team"),
    };
  }
  throw Error("invalid_input");
}
type BatchQuery = z.infer<typeof schemas.query_batch>["queries"][number];
export async function executeMcpQueryBatch<T>(
  args: unknown,
  run: (query: BatchQuery, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  now: number,
) {
  const { queries } = schemas.query_batch.parse(args);
  if (new Set(queries.map((q) => q.id)).size !== queries.length)
    throw Error("duplicate_id");
  const results = await runWithDimensionPageBatch(() =>
    executeBoundedBatch(
      queries.map((q) => ({
        id: q.id,
        weight:
          q.type === "overview"
            ? 1
            : [
                  "retention",
                  "cross_breakdown",
                  "funnel",
                  "comparison",
                  "comparison_breakdown",
                  "team_sites",
                ].includes(q.type)
              ? 4
              : 2,
        run: async (abort: AbortSignal) => {
          try {
            return { ok: true as const, value: await run(q, abort) };
          } catch (error) {
            return { ok: false as const, error: mcpErrorCode(error) };
          }
        },
      })),
      {
        maxConcurrency: 2,
        maxWeight: 12,
        signal,
        deadlineMs: now + 15000,
      },
    ),
  );
  const normalized = results.map((r) => (r.ok ? { id: r.id, ...r.value } : r));
  // Account for both the structured object and the JSON escaped in SDK text.
  // Reserve space for every error first, then admit smaller results first.
  const size = (r: unknown) =>
    serializedUtf8ByteLength(r) + serializedUtf8ByteLength(JSON.stringify(r));
  const bounded = normalized.map((r) => ({
    id: r.id,
    ok: false as const,
    error: {
      code: "response_too_large",
      retry: "Reduce page size or query separately.",
    },
  }));
  let remaining = 60000 - bounded.reduce((total, r) => total + size(r), 0);
  const included = new Set<number>();
  for (const { index, cost } of normalized
    .map((r, index) => ({ index, cost: size(r) - size(bounded[index]) }))
    .sort((a, b) => a.cost - b.cost)) {
    if (cost > remaining) break;
    included.add(index);
    remaining -= cost;
  }
  const output = normalized.map((r, index) =>
    included.has(index) ? r : bounded[index],
  );
  return {
    asOf: now,
    results: output,
    partial: output.some((r) => !r.ok),
  };
}
export function toolsFor(
  env: Env,
  principal: Principal,
  signal: AbortSignal,
  capturedAtMs = Date.now(),
) {
  const { teamId, siteIds } = principal;
  const access = siteAccess(principal);
  const all = access.kind === "all";
  const canReadDefinitions = principal.scopes.includes("analysis:read");
  const allowedTypes = allowedQueryTypes(principal);
  const db = createDatabaseRuntime(env.DB);
  const now = capturedAtMs;
  const actorUserId = principal.kind === "oauth" ? principal.userId : undefined;
  const definitions = createAnalysisDefinitionReader(
    env,
    principal,
    actorUserId,
  );
  const fingerprints = new WeakMap<object, string>();
  const sites = new Map<string, Promise<unknown>>();
  async function authorize(id: string) {
    if (!includesSite(access, id)) throw Error("denied");
    if (!sites.has(id))
      sites.set(
        id,
        db.first({
          sql: "SELECT id FROM sites WHERE team_id=? AND id=?",
          bindings: [teamId, id],
        }),
      );
    if (!(await sites.get(id))) throw Error("denied");
  }
  async function filters(
    id: string,
    filter: z.infer<typeof query>["filter"],
    abort: AbortSignal,
    operation?: "explore",
  ) {
    if (id) await authorize(id);
    else if (filter?.type === "saved") throw Error("invalid_filter");
    if (filter?.type === "saved" && !principal.scopes.includes("analysis:read"))
      throw Error("denied");
    if (filter?.type === "saved") {
      const saved = await definitions.resolveTeamVisibleSavedFilter({
        siteId: id,
        id: filter.id,
        signal: abort,
      });
      if (!saved) throw Error("invalid_filter");
      try {
        assertAnalyticsFilterAccess(saved.document, principal, operation);
      } catch {
        throw Error("invalid_filter");
      }
      fingerprints.set(saved.document, saved.fingerprint);
      return saved.document;
    }
    const result = await resolveApiV1Filter(id, filter, definitions, abort);
    if (!result.ok) throw Error("invalid_filter");
    try {
      assertAnalyticsFilterAccess(result.value, principal, operation);
    } catch {
      throw Error("invalid_filter");
    }
    return result.value;
  }
  async function run(input: z.infer<typeof query>, abort: AbortSignal) {
    const exploreDeadline =
      input.type === "explore"
        ? Date.now() + EVENT_EXPLORE_DEADLINE_MS
        : undefined;
    if (!allowedTypes.includes(input.type)) throw Error("denied");
    if (
      input.type === "realtime" &&
      (input.filter || (input.scope && input.scope !== "auto"))
    )
      throw Error("invalid_input");
    const siteId = input.subject.id;
    const team = input.subject.type === "team";
    const entry = registry[input.type];
    if (team && siteId !== teamId) throw Error("denied");
    if (entry.subject !== "both" && entry.subject !== input.subject.type)
      throw Error("unsupported_subject");
    const allowedSiteIds =
      team && all
        ? (
            await db.all<{ id: string }>({
              sql: "SELECT id FROM sites WHERE team_id=? ORDER BY id",
              bindings: [teamId],
            })
          ).results.map((row) => row.id)
        : [...siteIds].sort();
    const document = await filters(
      team ? "" : siteId,
      input.filter,
      abort,
      input.type === "explore" ? "explore" : undefined,
    );
    if (input.type === "explore") {
      if (abort.aborted) throwMcpAnalyticsError({ kind: "request-cancelled" });
      if (exploreDeadline !== undefined && Date.now() >= exploreDeadline)
        throwMcpAnalyticsError({ kind: "deadline-exceeded" });
      const params = ExploreParamsSchema.parse(input.params ?? {});
      const payload = SiteExploreQueryDtoSchema.parse({
        ...params,
        timeRange: input.timeRange,
        filter: input.filter,
        scope: input.scope,
      });
      // MCP has already re-authorized the site and saved filters above.
      const actor: AnalyticsPrincipal =
        principal.kind === "oauth"
          ? {
              kind: "oauth",
              userId: principal.userId ?? "",
              grantId: principal.grantId ?? "",
              teamId,
              siteIds: [...siteIds],
              scopes: [...principal.scopes],
            }
          : {
              keyId: principal.keyId ?? "",
              prefix: "",
              teamId,
              siteIds: [...siteIds],
              scopes: [...principal.scopes] as Extract<
                AnalyticsPrincipal,
                { keyId: string }
              >["scopes"],
            };
      if (
        principal.kind === "oauth"
          ? !principal.grantId || !principal.userId
          : !principal.keyId
      )
        throw Error("denied");
      const trusted = explorePrincipalContext(actor, siteId);
      if (!trusted.ok) throw Error("denied");
      const denied = exploreProjectionDenied(trusted.context, params);
      if (denied)
        throwMcpAnalyticsError({
          kind: "capability-denied",
          capability: denied,
        });
      if (input.mode !== "execute") {
        const range = resolveApiV1TimeRange(input.timeRange, now);
        if (
          !range ||
          (params.comparison &&
            !resolveApiV1TimeRange(
              { kind: "absolute", ...params.comparison.referenceTimeRange },
              now,
            ))
        )
          throw Error("invalid_range");
        const plan = createScopedFilterPlan(
          "explore",
          document,
          reconcileFilterScopePreferences(
            input.scope ?? "auto",
            savedFilterScopePreferenceFromDocument(document) ?? "auto",
          ),
        );
        return {
          operation: "explore",
          validation:
            "site, parameters, time and filter plan only; no facts read",
          range,
          scope: plan?.scope,
          params,
          executed: false,
        };
      }
      const result = await executeAuthorizedExplore({
        input: payload,
        context: trusted.context,
        authorizationIdentity: explorePrincipalIdentity(actor),
        filters: document,
        executor: createEdgeSiteAnalyticsRuntime({ env, siteId }),
        secrets: env,
        nowMs: now,
        signal: abort,
        deadlineMs: exploreDeadline,
      });
      if (!result.ok) throwMcpAnalyticsError(result.error);
      return {
        data: result.data,
        meta: {
          ...result.meta,
          resolvedRange: {
            from: new Date(result.meta.time.range.startMs).toISOString(),
            to: new Date(result.meta.time.range.endExclusiveMs).toISOString(),
            timeZone: result.meta.time.reportingTimeZone,
          },
          savedFilterFingerprint: fingerprints.get(document),
        },
      };
    }
    const validated = options[input.type].parse(input.params ?? {});
    const {
      cursor: suppliedCursor,
      limit: _pageLimit,
      ...pageIdentity
    } = validated as Record<string, unknown>;
    const snapshot = await analyticsPageSnapshot(
      env,
      input.timeRange,
      now,
      typeof suppliedCursor === "string" ? suppliedCursor : undefined,
      [
        input.type,
        input.subject,
        teamId,
        allowedSiteIds,
        principal.grantId ?? principal.keyId ?? principal.kind,
        [...principal.scopes].sort(),
        document,
        input.scope,
        pageIdentity,
      ],
      "mcp-query-page-v2",
      true,
    );
    if (!isReportingTimeZone(input.timeRange.timeZone ?? "UTC"))
      throw Error("invalid_time_zone");
    const range = resolveApiV1TimeRange(input.timeRange, snapshot.capturedAtMs);
    if (
      !range ||
      Date.parse(range.to) - Date.parse(range.from) > 366 * 86400000
    )
      throw Error("invalid_range");
    const time = createQueryTime(
      Date.parse(range.from),
      Date.parse(range.to),
      range.timeZone,
      snapshot.capturedAtMs,
    );
    const op = entry.operation;
    const params =
      suppliedCursor === undefined
        ? (input.params ?? {})
        : { ...input.params, cursor: snapshot.cursor };
    const days = (Date.parse(range.to) - Date.parse(range.from)) / 86400000;
    if (
      (op === "retention" && days > 90) ||
      (params.interval === "hour" && days > 31)
    )
      throw Error("invalid_range");
    if (
      op === "cross-dimension" &&
      params.primaryDimension === params.secondaryDimension
    )
      throw Error("invalid_dimensions");
    const scopePreference = reconcileFilterScopePreferences(
      input.scope ?? "auto",
      savedFilterScopePreferenceFromDocument(document) ?? "auto",
    );
    const comparison =
      op === "comparison-breakdown"
        ? options.comparison_breakdown.parse(params)
        : op === "comparison"
          ? options.comparison.parse(params)
          : null;
    if (
      comparison &&
      !isReportingTimeZone(comparison.reference.timeZone ?? "UTC")
    )
      throw Error("invalid_time_zone");
    const reference = comparison
      ? resolveApiV1TimeRange(comparison.reference, snapshot.capturedAtMs)
      : null;
    if (
      comparison &&
      (!reference ||
        reference.timeZone !== range.timeZone ||
        Date.parse(reference.to) - Date.parse(reference.from) > 366 * 86400000)
    )
      throw Error("invalid_range");
    const referenceDocument =
      comparison?.referenceFilter === undefined
        ? document
        : await filters(
            team ? "" : siteId,
            comparison.referenceFilter ?? undefined,
            abort,
          );
    const plan = createScopedFilterPlan(op, document, scopePreference);
    const referenceScope = reconcileFilterScopePreferences(
      input.scope ?? "auto",
      savedFilterScopePreferenceFromDocument(referenceDocument) ?? "auto",
    );
    if (comparison)
      createScopedFilterPlan(op, referenceDocument, referenceScope);
    if (input.mode !== "execute")
      return {
        operation: op,
        validation: "site, scope, parameters, time and filter plan only",
        requiresRawSource: plan?.requiresRawSource,
        expansion: plan?.expansion,
        range,
        scope: plan?.scope,
        params: validated,
        executed: false,
      };
    const base = team
      ? teamQueryContext(teamId, "api-v1", allowedSiteIds)
      : siteQueryContext(siteId, "api-v1");
    const context = {
      ...base,
      policy: {
        ...base.policy,
        revision: base.policy.revision + ":mcp-read-v2",
        allowedOperations: new Set(
          allowedTypes.map((type) => registry[type].operation),
        ),
        allowedDimensions: new Set(fields),
        allowedDetails: new Set<never>(),
        allowedFilters: analyticsFilterFieldsForPrincipal(principal),
      },
    };
    const runtime = team
      ? createEdgeTeamAnalyticsRuntime({ env, teamId, allowedSiteIds })
      : createEdgeSiteAnalyticsRuntime({ env, siteId });
    const baseQuery = {
      context,
      time,
      filters: document,
      scopePreference,
      ...(team ? { teamId, allowedSiteIds } : {}),
    };
    const execution = { signal: abort, capturedAtMs: snapshot.capturedAtMs };
    async function dispatch() {
      switch (op) {
        case "explore":
          throw Error("unsupported_query"); // handled before generic pagination
        case "comparison-breakdown":
        case "comparison": {
          if (!reference || !comparison) throw Error("invalid_range");
          const baseComparison = {
            context,
            scopePreference: input.scope ?? "auto",
            current: { time, filters: document, scopePreference },
            reference: {
              time: createQueryTime(
                Date.parse(reference.from),
                Date.parse(reference.to),
                reference.timeZone,
                snapshot.capturedAtMs,
              ),
              filters: referenceDocument,
              scopePreference: referenceScope,
            },
            metrics: comparison.metrics,
            ...(op === "comparison" &&
            "interval" in comparison &&
            comparison.interval
              ? {
                  interval: comparison.interval,
                  trendMetrics: comparison.metrics,
                }
              : {}),
          };
          if (op === "comparison-breakdown") {
            const { dimension, limit, cursor } =
              options.comparison_breakdown.parse(params);
            return runtime.execute(
              op,
              {
                ...baseComparison,
                dimension,
                limit,
                sort: { by: "current.views", direction: "desc" },
                page: { limit, cursor },
              },
              execution,
            );
          }
          return runtime.execute(op, baseComparison, execution);
        }
        case "team-sites": {
          const { interval, limit, cursor } = options.team_sites.parse(params);
          return runtime.execute(
            op,
            {
              ...baseQuery,
              teamId,
              allowedSiteIds,
              interval,
              page: { limit, cursor },
            },
            execution,
          );
        }
        case "pages": {
          const page = options.pages.parse(params);
          return runtime.execute(
            op,
            {
              ...baseQuery,
              variant: "list",
              page,
              limit: page.limit,
              includeDetails: false,
            },
            execution,
          );
        }
        case "referrers": {
          const { limit, cursor, ...other } = options.referrers.parse(params);
          return runtime.execute(
            op,
            {
              ...baseQuery,
              ...other,
              variant: "list",
              page: { limit, cursor },
              limit,
              includeFullUrl: false,
            },
            execution,
          );
        }
        case "filter-values": {
          const { limit, cursor, ...other } =
            options.filter_values.parse(params);
          return runtime.execute(
            op,
            { ...baseQuery, ...other, page: { limit, cursor }, limit },
            execution,
          );
        }
        case "event-field-values": {
          const result = await runtime.execute(
            op,
            {
              ...baseQuery,
              siteId,
              ...options.event_field_values.parse(params),
            },
            execution,
          );
          if (!result.ok) return result;
          return { ...result, data: result.data.data };
        }
        case "event-fields": {
          const result = await runtime.execute(
            op,
            { ...baseQuery, siteId, ...options.event_fields.parse(params) },
            execution,
          );
          if (!result.ok) return result;
          const { items, pagination } = result.data.data;
          return {
            ...result,
            data: {
              items: items.map(({ path, valueType, events, occurrences }) => ({
                path,
                valueType,
                events,
                occurrences,
              })),
              pagination,
            },
          };
        }
        case "event-type-detail": {
          const detail = await runtime.execute(
            op,
            {
              ...baseQuery,
              siteId,
              ...options.event_detail.parse(params),
              includeContext: false,
              includeBreakdowns: false,
            },
            execution,
          );
          if (!detail.ok) return detail;
          const { eventName, summary, trend } = detail.data;
          return { ...detail, data: { eventName, summary, trend } };
        }
        case "event-types":
          return runtime.execute(
            op,
            { ...baseQuery, siteId, ...options.event_types.parse(params) },
            execution,
          );
        case "event-trend":
          return runtime.execute(
            op,
            { ...baseQuery, siteId, ...options.event_trend.parse(params) },
            execution,
          );
        case "goal-summary":
          return runtime.execute(
            op,
            { ...baseQuery, ...options.goal_summary.parse(params) },
            execution,
          );
        case "goal-timeseries":
          return runtime.execute(
            op,
            { ...baseQuery, ...options.goal_timeseries.parse(params) },
            execution,
          );
        case "funnel-analysis":
          return runtime.execute(
            op,
            { ...baseQuery, ...options.funnel.parse(params) },
            execution,
          );
        case "realtime": {
          const live = await runtime.execute(
            op,
            { ...baseQuery, siteId, mode: "active-visitors" },
            execution,
          );
          if (!live.ok) throwMcpAnalyticsError(live.error);
          if (!("activeNow" in live.data)) throw Error("query_failed");
          return {
            ...live,
            data: { activeNow: live.data.activeNow, asOf: now },
          };
        }
        case "overview":
          return runtime.execute(op, baseQuery, execution);
        case "trend":
          return runtime.execute(
            op,
            { ...baseQuery, ...options.timeseries.parse(params) },
            execution,
          );
        case "channels":
          return runtime.execute(
            op,
            { ...baseQuery, mode: "list", ...options.channels.parse(params) },
            execution,
          );
        case "retention":
          return runtime.execute(
            op,
            { ...baseQuery, ...options.retention.parse(params) },
            execution,
          );
        case "performance":
          if (input.type === "performance_breakdown") {
            const { limit, cursor, ...other } =
              options.performance_breakdown.parse(params);
            return runtime.execute(
              op,
              {
                ...baseQuery,
                mode: "breakdown",
                ...other,
                limit,
                page: { limit, cursor },
              },
              execution,
            );
          }
          return runtime.execute(
            op,
            params.mode === "timeseries"
              ? { ...baseQuery, mode: "timeseries", interval: "day" }
              : { ...baseQuery, mode: "summary" },
            execution,
          );
        case "dimension": {
          const { limit, cursor, ...other } = options.breakdown.parse(params);
          return runtime.execute(
            op,
            {
              ...baseQuery,
              mode: "breakdown",
              ...other,
              page: { limit, cursor },
              limit,
            },
            execution,
          );
        }
        case "cross-dimension":
          return runtime.execute(
            op,
            { ...baseQuery, ...options.cross_breakdown.parse(params) },
            execution,
          );
        case "event-summary": {
          const event = await runtime.execute(
            op,
            {
              ...baseQuery,
              siteId,
              includeContext: false,
              includeBreakdowns: false,
            },
            execution,
          );
          return event.ok ? { ...event, data: event.data.summary } : event;
        }
      }
    }
    const result = await dispatch();
    if (!result.ok) throwMcpAnalyticsError(result.error);
    const meta =
      op === "realtime"
        ? {
            capturedAtMs: now,
            source: result.meta.source,
            approximateVisitors: result.meta.approximateVisitors,
          }
        : result.meta;
    return {
      data:
        op === "filter-values" &&
        result.data &&
        typeof result.data === "object" &&
        "data" in result.data
          ? {
              ...result.data,
              data: await wrapAnalyticsPage(result.data.data, snapshot),
            }
          : await wrapAnalyticsPage(result.data, snapshot),
      meta: {
        ...meta,
        resolvedRange: op === "realtime" ? undefined : range,
        referenceRange: reference ?? undefined,
        savedFilterFingerprint: fingerprints.get(document),
      },
    };
  }
  const dashboardAccess: DashboardAccess = {
    scopes: principal.scopes,
    allowWholeTeam: all,
    resolveTeam: async (id) => {
      if (id !== teamId) return null;
      const rows = await db.all<{ id: string }>({
        sql: "SELECT id FROM sites WHERE team_id=?",
        bindings: [teamId],
      });
      return {
        scopes: principal.scopes,
        siteIds: rows.results
          .map((row) => row.id)
          .filter((id) => all || siteIds.includes(id)),
      };
    },
  };
  return async (name: Tool, args: unknown) => {
    if (!visible(name, principal)) throw Error("denied");
    if (
      Object.hasOwn(extra, name) &&
      !requiredScopes(resourceOperationScope(name as Extra, args)).every((s) =>
        principal.scopes.includes(s),
      )
    )
      throw Error("denied");
    if (principal.kind === "apiKey") {
      if (name === "get_resource") {
        const input = extra.get_resource.schema.parse(args);
        if (input.type === "dashboard") {
          if (input.subject.type !== "team") throw Error("unsupported_subject");
          return runDashboardResource(env, dashboardAccess, name, {
            ...input,
            subject: input.subject,
          });
        }
      }
      if (name === "discover") {
        const input = schemas.discover.parse(args);
        if (input.type === "resource" && input.resourceType === "dashboard") {
          if (input.subject?.type !== "team")
            throw Error("unsupported_subject");
          return runDashboardResource(env, dashboardAccess, name, {
            ...input,
            subject: input.subject,
          });
        }
      }
    }

    switch (name) {
      case "get_resource": {
        const { subject, type, id, view, timeRange, includeConfig, cardId } =
          extra.get_resource.schema.parse(args);
        if (
          includeConfig !== undefined ||
          cardId !== undefined ||
          (view === "definition" && timeRange) ||
          ((type === "annotation" || type === "project") &&
            view !== "definition")
        )
          throw Error("invalid_input");
        if (subject.type !== "site") throw Error("unsupported_subject");
        const definition = await runExtra(
          name,
          args,
          env,
          teamId,
          authorize,
          signal,
          now,
          principal.grantId,
          principal.scopes,
          actorUserId,
          principal.keyId,
        );
        if (view === "definition") return definition;
        const data = await run(
          query.parse({
            subject,
            timeRange,
            ...(type === "site"
              ? { type: "overview" }
              : type === "goal"
                ? { type: "goal_summary", params: { goalId: id } }
                : type === "funnel"
                  ? { type: "funnel", params: { funnelId: id } }
                  : { type: "overview", filter: { type: "saved", id } }),
          }),
          signal,
        );
        return view === "both" ? { definition, ...data } : data;
      }
      default:
        return runExtra(
          name,
          args,
          env,
          teamId,
          authorize,
          signal,
          now,
          principal.grantId,
          principal.scopes,
          actorUserId,
          principal.keyId,
        );
      case "get_help":
        return describeMcpTool(principal, args);
      case "get_context":
        return {
          teamId,
          authentication: principal.kind,
          ...(principal.kind === "oauth"
            ? {
                reauthorization: mcpAuthorizationHints(),
              }
            : {}),
          siteAccess: all ? "team" : "restricted",
          scopes: principal.scopes,
        };
      case "discover": {
        const {
          type,
          cursor,
          limit,
          search,
          subject: target,
          resourceType,
          teamId: requestedTeamId,
        } = schemas.discover.parse(args);
        if (requestedTeamId && type !== "site" && type !== "project")
          throw Error("invalid_input");
        if (type === "project") {
          if (target || resourceType) throw Error("invalid_input");
          if (
            (requestedTeamId && requestedTeamId !== teamId) ||
            (!all && siteIds.length === 0)
          ) {
            return {
              items: [],
              pagination: {
                limit,
                returned: 0,
                hasMore: false,
                nextCursor: null,
              },
            };
          }
          const result = await createResourceApplicationService(env).execute(
            { teamId, siteIds },
            "projects.list",
            { page: { limit, cursor, search } },
            { signal },
          );
          if (!result.ok)
            throw Error(
              result.error.code === "invalid_cursor"
                ? "invalid_cursor"
                : "unavailable",
            );
          return result.value;
        }
        if (cursor && cursor.length > 120 && type !== "resource")
          throw Error("invalid_input");
        if (type === "team")
          return {
            team: await db.first({
              sql: "SELECT id,name FROM teams WHERE id=?",
              bindings: [teamId],
            }),
          };
        if (type === "dimension") return { dimensions: fields };
        if (type === "resource") {
          if (
            !target ||
            target.type !== "site" ||
            !canReadDefinitions ||
            !resourceType
          )
            throw Error("denied");
          await authorize(target.id);
          if (resourceType === "annotation") {
            const rows = await db.all<{
              id: string;
              title: string;
              occurredAt: number;
            }>({
              sql: "SELECT id,title,occurred_at AS occurredAt FROM annotations WHERE site_id=? AND id>? AND instr(lower(title),lower(?))>0 ORDER BY id LIMIT ?",
              bindings: [target.id, cursor ?? "", search, limit + 1],
            });
            return {
              items: rows.results.slice(0, limit),
              hasMore: rows.results.length > limit,
              cursor:
                rows.results.length > limit ? rows.results[limit - 1].id : null,
            };
          }
          const saved = resourceType === "saved_filter";
          const rows = await db.all<{ id: string; name: string }>({
            sql: saved
              ? "SELECT id,name,visibility,(owner_user_id=?) AS isOwner FROM saved_filters WHERE site_id=? AND (visibility='team' OR owner_user_id=?) AND id>? AND instr(lower(name),lower(?))>0 ORDER BY id LIMIT ?"
              : "SELECT id,name FROM analysis_definitions WHERE site_id=? AND archived_at IS NULL AND kind=? AND id>? AND instr(lower(name),lower(?))>0 ORDER BY id LIMIT ?",
            bindings: [
              ...(saved
                ? [actorUserId ?? "", target.id, actorUserId ?? ""]
                : [target.id, resourceType]),
              cursor ?? "",
              search,
              limit + 1,
            ],
          });
          return {
            items: rows.results.slice(0, limit),
            hasMore: rows.results.length > limit,
            cursor:
              rows.results.length > limit ? rows.results[limit - 1].id : null,
          };
        }
        if (type === "metric")
          return {
            comparison: comparisonParams.shape.metrics.unwrap().element.options,
            performance: performanceMetric.options,
          };
        if (type === "filter_field") return { fields: filterFields(principal) };
        if (type === "capability")
          return {
            queries: allowedTypes,
            teamQueries: allowedTypes.filter(
              (t) => registry[t].subject !== "site",
            ),
            siteQueries: allowedTypes.filter(
              (t) => registry[t].subject !== "team",
            ),
          };
        if (requestedTeamId && requestedTeamId !== teamId)
          return { sites: [], hasMore: false, cursor: null };
        const rows = await db.all<{ id: string }>({
          sql: "SELECT id,name,domain FROM sites WHERE team_id=? AND id>? AND instr(lower(name||' '||domain),lower(?))>0 AND (?=1 OR id IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT ?",
          bindings: [
            teamId,
            cursor ?? "",
            search,
            Number(all),
            JSON.stringify(siteIds),
            limit + 1,
          ],
        });
        return {
          hasMore: rows.results.length > limit,
          sites: rows.results.slice(0, limit),
          cursor:
            rows.results.length > limit ? rows.results[limit - 1].id : null,
        };
      }
      case "process_filter": {
        const input = schemas.process_filter.parse(args);
        let document = await filters(input.subject.id, input.filter, signal);
        let scope = savedFilterScopePreferenceFromDocument(document) ?? "auto";
        if (input.action === "combine") {
          if (!input.other || !input.operator || !document.root)
            throw Error("invalid_input");
          const other = await filters(input.subject.id, input.other, signal);
          if (!other.root) throw Error("invalid_input");
          scope = reconcileFilterScopePreferences(
            scope,
            savedFilterScopePreferenceFromDocument(other) ?? "auto",
          );
          document = parseApiV1FilterDocument({
            version: 1,
            root: {
              kind: input.operator,
              children: [document.root, other.root],
            },
          });
        } else if (input.other || input.operator) throw Error("invalid_input");
        if (input.action === "explain") {
          const plan = createScopedFilterPlan("overview", document, scope);
          return {
            scope: plan?.scope,
            expansion: plan?.expansion,
            requiresRawSource: plan?.requiresRawSource,
            operation: "overview",
            executed: false,
          };
        }
        if (input.action === "validate") {
          const plan = createScopedFilterPlan("overview", document, scope);
          return {
            valid: true,
            validated: "syntax, permitted fields and overview scope plan",
            scope: plan?.scope,
            executed: false,
          };
        }
        return {
          expression: document.root,
          scope,
          fingerprint: fingerprints.get(document),
          dsl:
            input.action === "convert" ? formatFilterDsl(document) : undefined,
        };
      }
      case "query":
        return run(query.parse(args), signal);
      case "query_batch":
        return executeMcpQueryBatch(args, run, signal, now);
    }
  };
}
