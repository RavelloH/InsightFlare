import { z } from "zod";

import { createAnalysisDefinitionReader } from "@/lib/api-v1/analytics/analysis-definition-reader";
import { resolveApiV1Filter } from "@/lib/api-v1/analytics/overview";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { executeBoundedBatch } from "@/lib/api-v1/batch/scheduler";
import {
  AnalyticsTimeRangeInputDtoSchema,
  FilterScopePreferenceDtoSchema,
  SiteQueryFilterDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import { createDatabaseRuntime } from "@/lib/db";
import {
  createEdgeSiteAnalyticsRuntime,
  runWithDimensionPageBatch,
} from "@/lib/edge/analytics/composition";
import {
  createQueryTime,
  createScopedFilterPlan,
  type FilterExpression,
  reconcileFilterScopePreferences,
  savedFilterScopePreferenceFromDocument,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";
import { formatFilterDsl } from "@/lib/filter-contract/filter-dsl";

export interface Principal {
  kind: "oauth" | "apiKey";
  teamId: string;
  siteIds: string[];
  scopes: readonly string[];
}
const fields = ["geo.country", "client.browser", "client.deviceType"];
function safe(node: FilterExpression): boolean {
  if (node.kind === "not") return safe(node.child);
  if (node.kind !== "condition") return node.children.every(safe);
  return (
    node.target.kind === "field" &&
    fields.includes(node.target.field) &&
    (node.value === null ||
      typeof node.value !== "object" ||
      (Array.isArray(node.value) &&
        node.value.every((v) => typeof v !== "object")))
  );
}
const subject = z.strictObject({
  type: z.literal("site"),
  id: z.string().min(1).max(120),
});
const query = z.strictObject({
  type: z.enum(["overview", "timeseries"]),
  subject,
  mode: z.enum(["execute", "validate", "explain"]).default("execute"),
  timeRange: AnalyticsTimeRangeInputDtoSchema.default({
    kind: "preset",
    preset: "last_7_days",
  }),
  filter: SiteQueryFilterDtoSchema.optional(),
  scope: FilterScopePreferenceDtoSchema,
});
export const schemas = {
  get_context: z.strictObject({}),
  discover: z.strictObject({
    type: z.enum(["site", "filter_field", "capability"]),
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
    action: z.enum(["validate", "normalize", "convert"]),
    subject,
    filter: SiteQueryFilterDtoSchema,
  }),
  get_help: z.strictObject({
    topic: z
      .enum([
        "query",
        "query_batch",
        "process_filter",
        "discover",
        "get_context",
        "get_help",
      ])
      .optional(),
    detail: z.enum(["brief", "full", "schema"]).optional(),
  }),
};
export const help = {
  get_context: "Read the current team and access mode.",
  discover:
    "List permitted site IDs, available queries or aggregate filter fields.",
  query:
    "Read site overview or daily timeseries. Default last_7_days UTC. Use subject {type:'site',id}. Validate or explain before execution.",
  query_batch:
    "Run up to eight independent queries with unique IDs and one captured clock.",
  process_filter:
    "Validate, normalize or convert site filters. DSL, inline and team-visible saved references are accepted for permitted fields.",
  get_help: "List tools or request a tool schema by topic.",
};
export type Tool = keyof typeof schemas;
export function toolsFor(env: Env, principal: Principal, signal: AbortSignal) {
  const { teamId, siteIds } = principal;
  const all = principal.kind === "apiKey" && siteIds.length === 0;
  const db = createDatabaseRuntime(env.DB);
  const now = Date.now();
  const definitions = createAnalysisDefinitionReader(env, principal);
  const sites = new Map<string, Promise<unknown>>();
  async function authorize(id: string) {
    if (!all && !siteIds.includes(id)) throw Error("denied");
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
    await authorize(id);
    if (filter?.type === "saved" && !principal.scopes.includes("analysis:read"))
      throw Error("denied");
    const result = await resolveApiV1Filter(id, filter, definitions, abort);
    if (!result.ok || (result.value.root && !safe(result.value.root)))
      throw Error("invalid_filter");
    return result.value;
  }
  async function run(input: z.infer<typeof query>, abort: AbortSignal) {
    const siteId = input.subject.id;
    const document = await filters(siteId, input.filter, abort);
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
    const op = input.type === "overview" ? "overview" : "trend";
    const scopePreference = reconcileFilterScopePreferences(
      input.scope ?? "auto",
      savedFilterScopePreferenceFromDocument(document) ?? "auto",
    );
    const plan = createScopedFilterPlan(op, document, scopePreference);
    if (input.mode !== "execute")
      return { operation: op, range, scope: plan?.scope, executed: false };
    const base = siteQueryContext(siteId, "api-v1");
    const context = {
      ...base,
      policy: {
        ...base.policy,
        revision: base.policy.revision + ":mcp-read-v1",
        allowedOperations: new Set(["overview", "trend"] as const),
        allowedDetails: new Set<never>(),
        allowedFilters: new Set(fields),
      },
    };
    const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId });
    const result = await runtime.execute(
      op,
      { context, time, filters: document, scopePreference, interval: "day" },
      { signal: abort, capturedAtMs: now },
    );
    if (!result.ok) throw Error("query_failed");
    return {
      data: result.data,
      meta: { ...result.meta, resolvedRange: range },
    };
  }
  return async (name: Tool, args: unknown) => {
    switch (name) {
      case "get_help": {
        const { topic, detail } = schemas.get_help.parse(args);
        if (!topic) return { tools: help };
        return {
          description: help[topic],
          fields,
          savedFilters: principal.scopes.includes("analysis:read"),
          ...(detail === "schema"
            ? { schema: z.toJSONSchema(schemas[topic], { io: "input" }) }
            : {}),
        };
      }
      case "get_context":
        return {
          teamId,
          authentication: principal.kind,
          siteAccess: all ? "team" : "restricted",
          scope: "analytics:read",
        };
      case "discover": {
        const { type, cursor, limit } = schemas.discover.parse(args);
        if (type === "filter_field") return { fields };
        if (type === "capability")
          return { queries: ["overview", "timeseries"] };
        const rows = await db.all<{ id: string }>({
          sql: "SELECT id FROM sites WHERE team_id=? AND id>? AND (?=1 OR id IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT ?",
          bindings: [
            teamId,
            cursor ?? "",
            Number(all),
            JSON.stringify(siteIds),
            limit + 1,
          ],
        });
        return {
          sites: rows.results.slice(0, limit),
          cursor:
            rows.results.length > limit ? rows.results[limit - 1].id : null,
        };
      }
      case "process_filter": {
        const input = schemas.process_filter.parse(args);
        const document = await filters(input.subject.id, input.filter, signal);
        if (input.action === "validate") return { valid: true };
        return {
          expression: document.root,
          scope: savedFilterScopePreferenceFromDocument(document) ?? "auto",
          dsl:
            input.action === "convert" ? formatFilterDsl(document) : undefined,
        };
      }
      case "query":
        return run(query.parse(args), signal);
      case "query_batch": {
        const { queries } = schemas.query_batch.parse(args);
        if (new Set(queries.map((q) => q.id)).size !== queries.length)
          throw Error("duplicate_id");
        const results = await runWithDimensionPageBatch(() =>
          executeBoundedBatch(
            queries.map((q) => ({
              id: q.id,
              weight: q.type === "timeseries" ? 2 : 1,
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
        return { asOf: now, results, partial: results.some((r) => !r.ok) };
      }
    }
  };
}
