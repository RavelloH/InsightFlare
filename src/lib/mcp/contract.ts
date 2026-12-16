import { z } from "zod";

import {
  AnalyticsTimeRangeInputDtoSchema,
  FilterScopePreferenceDtoSchema,
  SiteEventFieldValuesQueryDtoSchema,
  SiteQueryFilterDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import { analyticsFilterFieldsForPrincipal } from "@/lib/edge/analytics/contract/filter-access";
import { ExploreParamsSchema } from "@/lib/edge/analytics/contract/operations/explore";
import { aggregateFields } from "@/lib/edge/auth/principal";

import {
  canUse,
  type Extra,
  extra,
  resourceSubject,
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
export const dimension = z.enum(aggregateFields);
export const fields = dimension.options;
export function filterFields(principal: ScopePrincipal) {
  return [...analyticsFilterFieldsForPrincipal(principal)];
}
export const registry = {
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
export const queryTypes = z.enum(
  Object.keys(registry) as [
    keyof typeof registry,
    ...(keyof typeof registry)[],
  ],
);
export function validateQueryHelpParams(type: QueryType, params: unknown) {
  return options[type].safeParse(params).success;
}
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
export const pageLimit = z.number().int().min(1).max(100).default(20);
export const list = {
  limit: pageLimit,
  cursor: z.string().max(12288).optional(),
};
export const interval = z.enum(["hour", "day", "week", "month"]).default("day");
export const resourceId = z.string().min(1).max(120);
export const comparisonParams = z.strictObject({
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
export const performanceMetric = z.enum(["ttfb", "fcp", "lcp", "cls", "inp"]);
export const options = {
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

export const query = z.strictObject({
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
  resultFields: z
    .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/))
    .max(16)
    .refine(
      (fields) => new Set(fields).size === fields.length,
      "duplicate result fields",
    )
    .optional(),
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
      "visualization",
    ]),
    search: z.string().max(96).default(""),
    teamId: resourceId
      .optional()
      .describe(
        "Filter site discovery to this team; required for OAuth project discovery.",
      ),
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
    item: z.string().min(1).max(120).optional(),
    search: z.string().max(120).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().max(120).optional(),
    topic: z.string().max(64).optional(),
    detail: z.enum(["brief", "full", "schema"]).optional(),
  }),
};
export type Tool = keyof typeof schemas;
export type QueryType = keyof typeof registry;
export type ScopePrincipal = Pick<Principal, "kind" | "scopes">;
export function visible(name: Tool, principal: ScopePrincipal) {
  return (
    principal.scopes.includes("analytics:read") &&
    (!Object.hasOwn(extra, name) || canUse(name as Extra, principal))
  );
}
export function allowedQueryTypes(principal: ScopePrincipal) {
  return queryTypes.options.filter(
    (type) =>
      principal.scopes.includes(registry[type].scope) &&
      (type !== "event_field_values" ||
        principal.scopes.includes("analytics_detail:read")) &&
      (registry[type].scope !== "event_schema:read" ||
        principal.kind === "oauth"),
  );
}
