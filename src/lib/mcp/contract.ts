import { z } from "zod";

import {
  AnalyticsTimeRangeInputDtoSchema,
  FilterScopePreferenceDtoSchema,
  SiteComparisonBreakdownV2QueryDtoSchema,
  SiteEventFieldValuesQueryDtoSchema,
  SiteQueryFilterDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import {
  ScopedExploreExecutionRequestSchema,
  type ScopedExploreRequest,
  ScopedExploreSubjectSchema,
} from "@/lib/api-v1/contract/dto/explore";
import { publicRule } from "@/lib/api-v1/contract/dto/public-rule";
import {
  checkSessionPathInput,
  sessionPathShape,
} from "@/lib/api-v1/contract/dto/session-path-options";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import { analyticsFilterFieldsForPrincipal } from "@/lib/edge/analytics/contract/filter-access";
import {
  EXPLORE_SOURCES,
  ExploreParamsSchema,
} from "@/lib/edge/analytics/contract/operations/explore";
import { SitePerformanceBreakdownDimensionSchema } from "@/lib/edge/analytics/contract/performance-dimensions";
import { aggregateFields } from "@/lib/edge/auth/principal";
import { INSIGHT_CATEGORIES, INSIGHT_STATUSES } from "@/lib/insights/api";

import { attributionOptions } from "./attribution";
import { MCP_BATCH_POLICY } from "./batch-policy";
import {
  canUse,
  type Extra,
  extra,
  resourceSubject,
  subject,
} from "./operations";
import type { ArgumentSchema } from "./parameter-hint";
import {
  queryTopics,
  type QueryType,
  queryTypes,
  queryViewNames,
  readQueryType,
  registry,
  renamedQuery,
} from "./query-registry";
import { revenueOptions } from "./revenue";
export {
  type QueryType,
  queryTypeOf,
  queryTypes,
  registry,
} from "./query-registry";

export interface Principal {
  kind: "oauth" | "apiKey";
  grantId?: string;
  keyId?: string;
  userId?: string;
  teamId: string;
  siteIds: string[];
  scopes: readonly string[];
}
export const dimension = z.enum(aggregateFields);
export const fields = dimension.options;
export function filterFields(principal: ScopePrincipal) {
  return [...analyticsFilterFieldsForPrincipal(principal)];
}
function parseParams<T extends z.ZodType>(
  schema: T,
  params: unknown,
): z.output<T> {
  const parsed = schema.safeParse(params);
  if (!parsed.success) {
    throw new z.ZodError(
      parsed.error.issues.map((issue) => ({
        ...issue,
        path: ["params", ...issue.path],
      })),
    );
  }
  return parsed.data;
}
export const parseQueryParams = <T extends QueryType>(
  type: T,
  params: unknown,
) => parseParams(options[type], params) as z.output<(typeof options)[T]>;
export const parseCompareParams = <T extends keyof typeof compareOptions>(
  type: T,
  params: unknown,
) =>
  parseParams(compareOptions[type], params) as z.output<
    (typeof compareOptions)[T]
  >;
/** The parameters of a query, which can be others with compareTo. */
export const paramsSchema = (type: QueryType, compare = false) =>
  compare && Object.hasOwn(compareOptions, type)
    ? compareOptions[type as keyof typeof compareOptions]
    : options[type];
export const validateQueryHelpParams = (
  type: QueryType,
  params: unknown,
  compare?: boolean,
) => paramsSchema(type, compare).safeParse(params).success;
/** What a query always needs, whatever its parameters are. */
export const typeScopes = (type: QueryType): string[] => [
  registry[type].scope,
  ...(type === "events.field_values" ||
  type === "realtime.sessions" ||
  type === "realtime.visitors"
    ? ["analytics_detail:read"]
    : []),
];
/** A saved goal is a definition; a condition in the query is not. */
export const usesSavedGoal = (type: QueryType) =>
  type.startsWith("goal.") || type.startsWith("attribution.");
export function queryScopes(value: unknown) {
  const q = value as {
    filter?: { type?: unknown };
    compareTo?: { filter?: { type?: unknown } | null };
    params?: { goalId?: unknown; conversion?: { kind?: unknown } };
  } | null;
  const type = readQueryType(value);
  return [
    ...(type ? typeScopes(type) : []),
    ...(q?.filter?.type === "saved" ||
    q?.compareTo?.filter?.type === "saved" ||
    (type &&
      usesSavedGoal(type) &&
      (q?.params?.goalId !== undefined ||
        q?.params?.conversion?.kind === "goal"))
      ? ["analysis:read"]
      : []),
  ];
}
export const pageLimit = z.number().int().min(1).max(100).default(20);
export const list = {
  limit: pageLimit,
  cursor: z.string().max(12288).optional(),
};
const search = z.string().max(96).optional();
export const interval = z.enum(["hour", "day", "week", "month"]).default("day");
export const resourceId = z.string().min(1).max(120);
export const comparisonMetric = z.enum([
  "views",
  "visitors",
  "sessions",
  "events",
  "bounceRate",
  "avgDurationMs",
]);
const comparisonMetrics = z
  .array(comparisonMetric)
  .min(1)
  .max(6)
  .default(["views", "sessions", "visitors"]);
// The breakdown provider computes only these three counts, not overview ratios.
export const comparisonBreakdownMetric = z.enum([
  "views",
  "sessions",
  "visitors",
]);
export const performanceMetric = z.enum(["ttfb", "fcp", "lcp", "cls", "inp"]);
const goal = {
  goalId: resourceId.optional(),
  expression: z
    .string()
    .trim()
    .min(1)
    .max(16_384)
    .optional()
    .describe(
      'Instead of goalId: a condition in filter DSL that is not saved, such as event.name eq "signup".',
    ),
};
const retentionEventKey = z
  .string()
  .max(512)
  .refine((key) => parseEventKey(key) !== null, "Invalid event key");

export const options = {
  "traffic.summary": z.strictObject({}),
  "traffic.timeseries": z.strictObject({ interval }),
  "traffic.breakdown": z.strictObject({ dimension, ...list }),
  "traffic.cross_breakdown": z.strictObject({
    primaryDimension: dimension,
    secondaryDimension: dimension,
    primaryLimit: z.number().int().min(1).max(20).default(10),
    secondaryLimit: z.number().int().min(1).max(10).default(5),
  }),
  "traffic.pages": z.strictObject(list),
  "traffic.referrers": z.strictObject({
    ...list,
    sort: z.enum(["views", "visitors"]).default("views"),
    direction: z.enum(["asc", "desc"]).default("desc"),
    search,
  }),
  "traffic.channels": z.strictObject({ limit: pageLimit }),
  "traffic.patterns": z.strictObject({
    basis: z.enum(["report", "visitor"]).default("report"),
  }),
  "traffic.sites": z.strictObject({
    ...list,
    interval: interval
      .removeDefault()
      .optional()
      .describe("Include per-site trend only when an interval is specified."),
  }),
  "events.summary": z.strictObject({}),
  "events.timeseries": z.strictObject({ interval }),
  "events.types": z.strictObject(list),
  "events.detail": z.strictObject({ eventName: resourceId, interval }),
  "events.fields": z.strictObject({
    ...list,
    eventName: resourceId.optional(),
  }),
  "events.field_values": SiteEventFieldValuesQueryDtoSchema.pick({
    eventName: true,
    fieldPath: true,
    fieldValueType: true,
    search: true,
  })
    .extend(list)
    .strict(),
  "performance.summary": z.strictObject({}),
  "performance.timeseries": z.strictObject({ interval }),
  "performance.breakdown": z.strictObject({
    dimension: SitePerformanceBreakdownDimensionSchema,
    metric: performanceMetric,
    ...list,
  }),
  "goal.summary": z.strictObject(goal),
  "goal.timeseries": z.strictObject({ ...goal, interval }),
  ...revenueOptions,
  ...attributionOptions,
  session_paths: z
    .strictObject({
      ...sessionPathShape,
      limit: z.number().int().min(1).max(100).default(20),
      includeFlows: z.boolean().default(false),
    })
    .superRefine(checkSessionPathInput),
  funnel: z.strictObject({ funnelId: resourceId }),
  retention: z.strictObject({
    granularity: z.enum(["day", "week", "month"]).default("day"),
    startEvent: retentionEventKey.optional(),
    returnEvent: retentionEventKey.optional(),
    calculation: z.enum(["exact", "onOrAfter"]).default("exact"),
  }),
  realtime: z.strictObject({}),
  "realtime.events": z.strictObject({ limit: pageLimit }),
  "realtime.sessions": z.strictObject({ limit: pageLimit }),
  "realtime.visitors": z.strictObject({ limit: pageLimit }),
  explore: ExploreParamsSchema,
  filter_values: z.strictObject({
    ...list,
    field: dimension,
    search: z.string().max(96).optional(),
  }),
} satisfies Record<QueryType, z.ZodType>;
const comparisonBreakdownMetrics = z
  .array(comparisonBreakdownMetric)
  .min(1)
  .max(3)
  .default(["views", "sessions", "visitors"]);
const comparisonBreakdownSort =
  SiteComparisonBreakdownV2QueryDtoSchema.shape.sort;
/** The rows of a list are compared to find what changed, so that comes first. */
const comparedList = {
  metrics: comparisonBreakdownMetrics,
  sort: comparisonBreakdownSort
    .removeDefault()
    .default({ by: "change.views.absolute", direction: "desc" })
    .describe(
      "Sort by current/reference counts, absolute/relative change, or key (the name of the row). Use direction asc for the largest losses. Keep the same sort when continuing a cursor.",
    ),
  ...list,
};
/** The parameters with compareTo, where they are not the same. */
export const compareOptions = {
  "traffic.summary": z.strictObject({ metrics: comparisonMetrics }),
  "traffic.timeseries": z.strictObject({
    metrics: comparisonMetrics,
    interval,
  }),
  "traffic.breakdown": z.strictObject({
    metrics: comparisonBreakdownMetrics,
    dimension,
    sort: comparisonBreakdownSort.describe(
      "Sort by current/reference counts, absolute/relative change, or key. Keep the same sort when continuing a cursor.",
    ),
    ...list,
  }),
  "traffic.pages": z.strictObject(comparedList),
  "traffic.referrers": z.strictObject({ ...comparedList, search }),
  "traffic.channels": z.strictObject(comparedList),
} satisfies Partial<Record<QueryType, z.ZodType>>;

export const compareTo = z
  .strictObject({
    timeRange: z.discriminatedUnion("kind", [
      ...AnalyticsTimeRangeInputDtoSchema.options,
      z
        .strictObject({ kind: z.literal("previous") })
        .describe("The same length just before timeRange of the query."),
    ]),
    filter: SiteQueryFilterDtoSchema.nullable()
      .optional()
      .describe("Omit to use the same filter; null for none."),
  })
  .describe(
    "Answer with current, reference and change. params.sort is like {by:change.views.absolute,direction:asc}.",
  );
export const query = z.strictObject({
  type: queryTopics,
  view: queryViewNames.optional().describe("Default is the first of the type."),
  params: z.record(z.string(), z.unknown()).optional(),
  subject: z.strictObject({ type: z.enum(["site", "team"]), id: resourceId }),
  mode: z.enum(["execute", "validate", "explain"]).default("execute"),
  timeRange: AnalyticsTimeRangeInputDtoSchema.default({
    kind: "preset",
    preset: "last_7_days",
  }),
  filter: SiteQueryFilterDtoSchema.optional(),
  scope: FilterScopePreferenceDtoSchema,
  compareTo: compareTo.optional(),
  resultFields: z
    .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/))
    .max(16)
    .refine(
      (fields) => new Set(fields).size === fields.length,
      publicRule("Use each field once", "duplicate result fields"),
    )
    .optional(),
});
const scopedExploreDiscovery = z.strictObject({
  subject: ScopedExploreSubjectSchema,
  teamId: resourceId.optional(),
});
const scopedExploreTool = z.strictObject({
  request: ScopedExploreExecutionRequestSchema,
  teamId: resourceId.optional(),
});
const insightFilters = z
  .strictObject({
    siteIds: z
      .array(resourceId)
      .min(1)
      .max(50)
      .refine(
        (ids) => new Set(ids).size === ids.length,
        publicRule("Select distinct site IDs"),
      )
      .optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    category: z.enum(INSIGHT_CATEGORIES).optional(),
    status: z.enum(INSIGHT_STATUSES).optional(),
    importantOnly: z.boolean().optional(),
  })
  .refine(({ from, to }) => !from || !to || from < to, {
    path: ["to"],
    ...publicRule("Use an exclusive end date after the start date"),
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
      "dashboard_definition",
      "system_event",
      "visualization",
    ]),
    search: z.string().max(96).default(""),
    teamId: resourceId
      .optional()
      .describe(
        "Filter site discovery to this team; required for OAuth project discovery.",
      ),
    subject: resourceSubject.optional(),
    insightFilters: insightFilters.optional(),
    scopedExplore: scopedExploreDiscovery.optional(),
    includeConfiguration: z
      .boolean()
      .optional()
      .describe(
        "system_event only. Include browser producer selection; requires site OAuth analytics:read and tracking:read.",
      ),
    queryType: queryTypes
      .optional()
      .describe(
        "Scope metric, dimension or capability discovery to one query.",
      ),
    source: z
      .enum(EXPLORE_SOURCES)
      .optional()
      .describe("Explore metric/dimension discovery only."),
    resourceType: z
      .enum([
        "goal",
        "funnel",
        "saved_filter",
        "annotation",
        "dashboard",
        "custom_analysis",
        "analysis_preset",
        "insight",
        "notification_rule",
      ])
      .optional(),
    cursor: z.string().max(12288).optional(),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  query,
  query_scoped_explore: scopedExploreTool,
  query_batch: z.strictObject({
    queries: z
      .array(
        query.extend({
          id: z.string().min(1).max(64),
          params: z
            .record(z.string(), z.unknown())
            .optional()
            .describe("As in the query tool."),
          type: queryTopics.exclude(["explore"], {
            error: ({ input }) => renamedQuery(input),
          }),
        }),
      )
      .min(1)
      .max(MCP_BATCH_POLICY.maxQueries),
  }),
  process_filter: z.strictObject({
    action: z.enum(["validate", "normalize", "convert", "combine", "explain"]),
    other: SiteQueryFilterDtoSchema.optional(),
    operator: z.enum(["and", "or"]).optional(),
    scope: FilterScopePreferenceDtoSchema,
    subject,
    filter: SiteQueryFilterDtoSchema,
  }),
  get_help: z.strictObject({
    item: z.string().min(1).max(120).optional(),
    search: z.string().max(120).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().max(120).optional(),
    topic: z.string().max(64).optional(),
    detail: z.enum(["brief", "full", "schema"]).optional(),
  }),
};
export type Tool = keyof typeof schemas;

const writeTools = new Set<string>([
  "save_resource",
  "delete_resource",
  "create_site",
  "update_site",
  "update_site_settings",
]);
/**
 * The schema behind an error, which is public in get_help. Only the property
 * with the error is needed. A write checks its data with other schemas, whose
 * paths look the same, so it has none here.
 */
export const argumentSchema: ArgumentSchema = (tool, args, path) => {
  const type = tool === "query" ? readQueryType(args) : undefined;
  const ofParams = type && path[0] === "params";
  if (!ofParams && (!Object.hasOwn(schemas, tool) || writeTools.has(tool)))
    return undefined;
  const depth = ofParams ? 1 : 0;
  const schema = ofParams
    ? paramsSchema(type, Boolean((args as { compareTo?: unknown }).compareTo))
    : schemas[tool as Tool];
  const key = path[depth];
  const property =
    schema instanceof z.ZodObject && typeof key === "string"
      ? (schema.shape as Record<string, z.ZodType | undefined>)[key]
      : undefined;
  return property ? { schema: property, depth: depth + 1 } : { schema, depth };
};
export type ScopePrincipal = Pick<Principal, "kind" | "scopes">;

/** This opt-in branch must not widen the previously published query and
 * resource subject schemas or make their existing discovery claims broader. */
export function readScopedMcpExplore(
  name: Tool,
  args: unknown,
): { request: ScopedExploreRequest; teamId?: string } | null {
  if (name === "query_scoped_explore")
    return schemas.query_scoped_explore.parse(args);
  if (
    name !== "discover" ||
    !args ||
    typeof args !== "object" ||
    !Object.hasOwn(args, "scopedExplore")
  )
    return null;
  const input = schemas.discover.parse(args);
  const target = input.scopedExplore;
  if (
    input.type !== "capability" ||
    !target ||
    input.subject ||
    input.teamId ||
    input.queryType ||
    input.source ||
    input.resourceType ||
    input.insightFilters ||
    input.cursor ||
    input.search
  )
    throw Error("invalid_input");
  return {
    request: { mode: "discover", subject: target.subject },
    teamId: target.teamId,
  };
}
export function visible(name: Tool, principal: ScopePrincipal) {
  return (
    principal.scopes.includes("analytics:read") &&
    (!Object.hasOwn(extra, name) || canUse(name as Extra, principal))
  );
}
export function allowedQueryTypes(principal: ScopePrincipal) {
  return queryTypes.options.filter(
    (type) =>
      typeScopes(type).every((scope) => principal.scopes.includes(scope)) &&
      (registry[type].scope !== "event_schema:read" ||
        principal.kind === "oauth"),
  );
}
