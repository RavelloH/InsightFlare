import { z } from "zod";

import { createAnalysisDefinitionReader } from "@/lib/api-v1/analytics/analysis-definition-reader";
import { resolveApiV1Filter } from "@/lib/api-v1/analytics/overview";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { serializedUtf8ByteLength } from "@/lib/api-v1/application/request-budget";
import { executeBoundedBatch } from "@/lib/api-v1/batch/scheduler";
import {
  AnalyticsTimeRangeInputDtoSchema,
  FilterScopePreferenceDtoSchema,
  SiteQueryFilterDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import { createDatabaseRuntime } from "@/lib/db";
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
  aggregateFields,
  aggregateFilter,
  includesSite,
  siteAccess,
} from "@/lib/edge/auth/principal";
import type { Env } from "@/lib/edge/types";
import { formatFilterDsl } from "@/lib/filter-contract/filter-dsl";

import {
  canUse,
  type Extra,
  extra,
  requiredScopes,
  runExtra,
  subject,
} from "./operations";

export interface Principal {
  kind: "oauth" | "apiKey";
  grantId?: string;
  teamId: string;
  siteIds: string[];
  scopes: readonly string[];
}
const dimension = z.enum(aggregateFields);
const fields = dimension.options;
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
  const q = value as { type?: unknown; filter?: { type?: unknown } } | null;
  const type = queryTypes.safeParse(q?.type);
  return [
    ...(type.success ? [registry[type.data].scope] : []),
    ...(q?.filter?.type === "saved" ? ["analysis:read"] : []),
  ];
}
const pageLimit = z.number().int().min(1).max(100).default(20);
const list = { limit: pageLimit, cursor: z.string().max(12288).optional() };
const interval = z.enum(["hour", "day", "week", "month"]).default("day");
const resourceId = z.string().min(1).max(120);
const comparisonParams = z.strictObject({
  reference: AnalyticsTimeRangeInputDtoSchema,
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
  team_sites: z.strictObject({ ...list, interval }),
  comparison: comparisonParams,
  comparison_breakdown: comparisonParams.extend({
    dimension,
    limit: pageLimit,
  }),
  performance_breakdown: z.strictObject({
    dimension: z.literal("geo.country"),
    metric: performanceMetric,
    limit: pageLimit,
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
  event_trend: z.strictObject({ interval }),
  event_types: z.strictObject(list),
  event_detail: z.strictObject({ eventName: resourceId, interval }),
  event_fields: z.strictObject({ ...list, eventName: resourceId.optional() }),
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
  breakdown: z.strictObject({ dimension, limit: pageLimit }),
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
      "team",
      "dimension",
      "resource",
      "filter_field",
      "metric",
      "capability",
    ]),
    search: z.string().max(96).default(""),
    subject: subject.optional(),
    resourceType: z.enum(["goal", "funnel", "saved_filter"]).optional(),
    cursor: z.string().max(120).optional(),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  query,
  query_batch: z.strictObject({
    queries: z
      .array(query.extend({ id: z.string().min(1).max(64) }))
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
    item: queryTypes.optional(),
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
    "Search permitted sites by name/domain or discover team, metrics, dimensions, queries and resources. Resource discovery requires subject and resourceType.",
  query:
    "Read aggregate analytics. Use discover capability for site and team queries. Default last_7_days UTC. Use subject {type:'site' or 'team',id}. Get parameters via get_help topic=query and item.",
  query_batch:
    "Run up to eight independent queries with unique IDs and one captured clock.",
  process_filter:
    "Validate, normalize, explain, combine or convert site filters. DSL, inline and team-visible saved references are accepted for permitted fields.",
  get_help: "List tools or request a tool schema by topic.",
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
      (registry[type].scope !== "event_schema:read" ||
        principal.kind === "oauth"),
  );
}
export function mcpAuthorizationHints() {
  return {
    method:
      "Register requested scopes if necessary, then start a new PKCE authorization with explicit consent.",
    queryScopes: Object.fromEntries(
      queryTypes.options.map((t) => [t, requiredScopes(registry[t].scope)]),
    ),
    journeyScopes: requiredScopes("journey:read"),
    scopesByTool: Object.fromEntries(
      Object.entries(extra).map(([tool, entry]) => [
        tool,
        requiredScopes(entry.scope),
      ]),
    ),
  };
}
export function describeMcpTool(principal: ScopePrincipal, args: unknown) {
  const allowedTypes = allowedQueryTypes(principal);
  const { topic: requested, detail, item } = schemas.get_help.parse(args);
  if (requested !== undefined && !Object.hasOwn(schemas, requested))
    throw Error("invalid_topic");
  const topic = requested as Tool | undefined;
  if (item) {
    if (topic !== "query") throw Error("invalid_topic");
    return {
      item,
      operation: registry[item].operation,
      available: allowedTypes.includes(item),
      subject: registry[item].subject,
      requiredScopes: requiredScopes(registry[item].scope),
      params: z.toJSONSchema(options[item], { io: "input" }),
      scope: registry[item].scope,
      example: {
        type: item,
        subject:
          registry[item].subject === "team"
            ? { type: "team", id: "<team id>" }
            : { type: "site", id: "<site id>" },
        mode: "validate",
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
    ...(detail === "full"
      ? {
          limits: {
            queries: 8,
            rangeDays: 366,
            retentionDays: 90,
            hourlyDays: 31,
            responseBytes: 65536,
          },
          workflow: [
            "Discover site IDs",
            "Validate the scope and filter",
            "Execute with an explicit reporting time zone",
          ],
          example: {
            type: "overview",
            subject: { type: "site", id: "<site id>" },
            timeRange: {
              kind: "preset",
              preset: "last_7_days",
              timeZone: "UTC",
            },
            filter: { type: "dsl", expression: 'geo.country eq "US"' },
          },
          time: "Absolute end is exclusive. A batch shares a clock, not a database snapshot.",
          filter:
            "Combine two filters with other and operator (and/or). Keep scope with converted expressions. Saved filters require analysis:read and team visibility.",
        }
      : {}),
    fields,
    savedFilters: principal.scopes.includes("analysis:read"),
    ...(detail === "schema"
      ? {
          schema: z.toJSONSchema(schemas[topic], { io: "input" }),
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
  if (type === "filter_field") return { fields };
  if (type === "capability") {
    const allowedTypes = allowedQueryTypes(principal);
    return {
      queries: allowedTypes,
      teamQueries: allowedTypes.filter((t) => registry[t].subject !== "site"),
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
        run: (abort: AbortSignal) => run(q, abort),
      })),
      {
        maxConcurrency: 2,
        maxWeight: 12,
        signal,
        deadlineMs: now + 15000,
      },
    ),
  );
  // Account for both the structured object and the JSON escaped in SDK text.
  // Reserve space for every error first, then admit smaller results first.
  const size = (r: unknown) =>
    serializedUtf8ByteLength(r) + serializedUtf8ByteLength(JSON.stringify(r));
  const bounded = results.map((r) => ({
    id: r.id,
    ok: false as const,
    error: {
      code: "response_too_large",
      retry: "Reduce page size or query separately.",
    },
  }));
  let remaining = 60000 - bounded.reduce((total, r) => total + size(r), 0);
  const included = new Set<number>();
  for (const { index, cost } of results
    .map((r, index) => ({ index, cost: size(r) - size(bounded[index]) }))
    .sort((a, b) => a.cost - b.cost)) {
    if (cost > remaining) break;
    included.add(index);
    remaining -= cost;
  }
  const output = results.map((r, index) =>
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
  const definitions = createAnalysisDefinitionReader(env, principal);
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
      if (
        !saved ||
        (saved.document.root && !aggregateFilter(saved.document.root))
      )
        throw Error("invalid_filter");
      fingerprints.set(saved.document, saved.fingerprint);
      return saved.document;
    }
    const result = await resolveApiV1Filter(id, filter, definitions, abort);
    if (
      !result.ok ||
      (result.value.root && !aggregateFilter(result.value.root))
    )
      throw Error("invalid_filter");
    return result.value;
  }
  async function run(input: z.infer<typeof query>, abort: AbortSignal) {
    if (!allowedTypes.includes(input.type)) throw Error("denied");
    if (
      input.type === "realtime" &&
      (input.filter || (input.scope && input.scope !== "auto"))
    )
      throw Error("invalid_input");
    const siteId = input.subject.id;
    const team = input.subject.type === "team";
    const entry = registry[input.type];
    if (
      (team && (siteId !== teamId || access.kind === "none")) ||
      (entry.subject !== "both" && entry.subject !== input.subject.type)
    )
      throw Error("denied");
    const document = await filters(team ? "" : siteId, input.filter, abort);
    const range = resolveApiV1TimeRange(input.timeRange, now);
    if (
      !range ||
      Date.parse(range.to) - Date.parse(range.from) > 366 * 86400000
    )
      throw Error("invalid_range");
    const time = createQueryTime(
      Date.parse(range.from),
      Date.parse(range.to),
      range.timeZone,
      now,
    );
    const op = entry.operation;
    const params = input.params ?? {};
    const validated = options[input.type].parse(params);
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
    const reference = comparison
      ? resolveApiV1TimeRange(comparison.reference, now)
      : null;
    if (
      comparison &&
      (!reference ||
        reference.timeZone !== range.timeZone ||
        Date.parse(reference.to) - Date.parse(reference.from) > 366 * 86400000)
    )
      throw Error("invalid_range");
    const plan = createScopedFilterPlan(op, document, scopePreference);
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
    const allowedSiteIds = [...siteIds].sort();
    const base = team
      ? teamQueryContext(teamId, "api-v1", allowedSiteIds)
      : siteQueryContext(siteId, "api-v1");
    const context = {
      ...base,
      policy: {
        ...base.policy,
        revision: base.policy.revision + ":mcp-read-v1",
        allowedOperations: new Set(
          allowedTypes.map((type) => registry[type].operation),
        ),
        allowedDimensions: new Set(fields),
        allowedDetails: new Set<never>(),
        allowedFilters: new Set(fields),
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
    const execution = { signal: abort, capturedAtMs: now };
    async function dispatch() {
      switch (op) {
        case "comparison-breakdown":
        case "comparison": {
          if (!reference || !comparison) throw Error("invalid_range");
          const baseComparison = {
            context,
            scopePreference,
            current: { time, filters: document },
            reference: {
              time: createQueryTime(
                Date.parse(reference.from),
                Date.parse(reference.to),
                reference.timeZone,
                now,
              ),
              filters: document,
            },
            metrics: comparison.metrics,
          };
          if (op === "comparison-breakdown") {
            const { dimension, limit } =
              options.comparison_breakdown.parse(params);
            return runtime.execute(
              op,
              {
                ...baseComparison,
                dimension,
                limit,
                sort: { by: "current.views", direction: "desc" },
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
          if (!live.ok || !("activeNow" in live.data))
            throw Error("query_failed");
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
          if (input.type === "performance_breakdown")
            return runtime.execute(
              op,
              {
                ...baseQuery,
                mode: "breakdown",
                ...options.performance_breakdown.parse(params),
              },
              execution,
            );
          return runtime.execute(
            op,
            params.mode === "timeseries"
              ? { ...baseQuery, mode: "timeseries", interval: "day" }
              : { ...baseQuery, mode: "summary" },
            execution,
          );
        case "dimension":
          return runtime.execute(
            op,
            {
              ...baseQuery,
              mode: "breakdown",
              ...options.breakdown.parse(params),
            },
            execution,
          );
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
    if (!result.ok) throw Error("query_failed");
    return {
      data: result.data,
      meta: {
        ...result.meta,
        resolvedRange: op === "realtime" ? undefined : range,
        referenceRange: reference ?? undefined,
        savedFilterFingerprint: fingerprints.get(document),
      },
    };
  }
  return async (name: Tool, args: unknown) => {
    if (!visible(name, principal)) throw Error("denied");
    switch (name) {
      case "get_resource": {
        const { subject, type, id, view, timeRange } =
          extra.get_resource.schema.parse(args);
        if (view === "definition" && timeRange) throw Error("invalid_input");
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
        } = schemas.discover.parse(args);
        if (type === "team")
          return {
            team: await db.first({
              sql: "SELECT id,name FROM teams WHERE id=?",
              bindings: [teamId],
            }),
          };
        if (type === "dimension") return { dimensions: fields };
        if (type === "resource") {
          if (!target || !canReadDefinitions || !resourceType)
            throw Error("denied");
          await authorize(target.id);
          const saved = resourceType === "saved_filter";
          const rows = await db.all<{ id: string; name: string }>({
            sql: `SELECT id,name FROM ${saved ? "saved_filters" : "analysis_definitions"} WHERE site_id=? AND ${saved ? "visibility='team'" : "archived_at IS NULL AND kind=?"} AND id>? AND instr(lower(name),lower(?))>0 ORDER BY id LIMIT ?`,
            bindings: [
              target.id,
              ...(saved ? [] : [resourceType]),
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
        if (type === "filter_field") return { fields };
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
