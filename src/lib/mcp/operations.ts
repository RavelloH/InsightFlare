import { z } from "zod";

import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { AnalyticsTimeRangeInputDtoSchema } from "@/lib/api-v1/contract/dto/analytics";
import {
  CreateGoalBodySchema,
  UpdateGoalBodySchema,
} from "@/lib/api-v1/contract/resources";
import {
  createResourceApplicationService,
  goalVersion,
} from "@/lib/api-v1/resources/application-service";
import { createDatabaseRuntime } from "@/lib/db";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import {
  createQueryTime,
  siteQueryContext,
  validateGoalConfigForWrite,
} from "@/lib/edge/analytics/contract";
import { collectScheduledTaskPerformance } from "@/lib/edge/performance-report/tasks";
import type { Env } from "@/lib/edge/types";

const id = z.string().min(1).max(120);
export const subject = z.strictObject({ type: z.literal("site"), id });
const goal = { subject, type: z.literal("goal") };
const event = {
  subject,
  type: z.enum(["event", "visitor", "session"]),
  timeRange: AnalyticsTimeRangeInputDtoSchema,
};
export const extra = {
  get_resource: {
    scope: "analysis:read",
    description:
      "Read a definition, data or both. Use a site ID matching subject.id for site overview. Data returns goal summary, funnel analysis or overview with the shared filter applied.",
    schema: z.strictObject({
      subject,
      type: z.enum(["site", "goal", "funnel", "saved_filter"]),
      id,
      view: z.enum(["definition", "data", "both"]).default("definition"),
      timeRange: AnalyticsTimeRangeInputDtoSchema.optional(),
    }),
  },
  save_resource: {
    scope: "analysis:write",
    description:
      "Create or update a goal. Use dryRun to validate first. A create requires a unique idempotencyKey on execution. An update requires the current version.",
    schema: z.strictObject({
      ...goal,
      action: z.enum(["create", "update"]),
      id: id.optional(),
      idempotencyKey: z.string().min(8).max(128).optional(),
      expectedVersion: id.optional(),
      dryRun: z.boolean().default(true),
      data: z.record(z.string(), z.unknown()),
    }),
  },
  delete_resource: {
    scope: "analysis:delete",
    description:
      "Preview archiving one goal. Repeat with confirmId matching the goal ID and expectedVersion to archive.",
    schema: z.strictObject({
      ...goal,
      id,
      confirmId: id.optional(),
      expectedVersion: id.optional(),
    }),
  },
  search_records: {
    scope: "analytics_detail:read",
    description:
      "List events for up to seven days. With journey:read list visitors, sessions or related events using relatedTo.",
    schema: z.strictObject({
      ...event,
      relatedTo: z
        .strictObject({ type: z.enum(["visitor", "session"]), id })
        .optional(),
      page: z
        .strictObject({
          limit: z.number().int().min(1).max(100),
          cursor: z.string().max(12288).optional(),
        })
        .optional(),
    }),
  },
  get_record: {
    scope: "analytics_detail:read",
    description:
      "Read one event, or a visitor or session summary with journey:read. Excludes location, name, URLs and payload.",
    schema: z.strictObject({ ...event, id }),
  },
  query_system: {
    scope: "system:read",
    description: "Summarize system task performance for the reporting window.",
    schema: z.strictObject({ type: z.literal("tasks") }),
  },
  get_system_detail: {
    scope: "system:read",
    description:
      "Read the status and duration of a system task run. Excludes logs and error messages.",
    schema: z.strictObject({ type: z.literal("task_run"), id }),
  },
};
export function requiredScopes(scope: string) {
  return [
    "analytics:read",
    ...(scope === "journey:read" ? ["analytics_detail:read"] : []),
    ...(["analysis:write", "analysis:delete"].includes(scope)
      ? ["analysis:read"]
      : []),
    scope,
  ];
}
export type Extra = keyof typeof extra;
export function canUse(
  name: Extra,
  principal: { kind: string; scopes: readonly string[] },
) {
  return (
    (principal.kind === "oauth" || name === "get_resource") &&
    principal.scopes.includes(extra[name].scope)
  );
}
export async function runExtra(
  name: Extra,
  args: unknown,
  env: Env,
  teamId: string,
  authorize: (id: string) => Promise<void>,
  signal: AbortSignal,
  now: number,
  grantId?: string,
  scopes: readonly string[] = [],
) {
  if (name === "query_system") {
    extra.query_system.schema.parse(args);
    const data = await collectScheduledTaskPerformance(env, now);
    if (data.status === "failed") throw Error("unavailable");
    return { data };
  }
  if (name === "get_system_detail") {
    const { id } = extra.get_system_detail.schema.parse(args);
    const data = await createDatabaseRuntime(env.DB).first({
      sql: "SELECT id,task_key,status,started_at_ms,finished_at_ms,duration_ms FROM scheduled_task_runs WHERE id=? AND scope_type='system'",
      bindings: [id],
    });
    if (!data) throw Error("unavailable");
    return { data };
  }
  const parsed = extra[name].schema.parse(args);
  const siteId = parsed.subject.id;
  await authorize(siteId);
  if ("timeRange" in parsed && !("view" in parsed)) {
    const range = resolveApiV1TimeRange(parsed.timeRange, now);
    if (!range || Date.parse(range.to) - Date.parse(range.from) > 7 * 86400000)
      throw Error("invalid_range");
    const time = createQueryTime(
      Date.parse(range.from),
      Date.parse(range.to),
      range.timeZone,
      now,
    );
    const related = "relatedTo" in parsed ? parsed.relatedTo : undefined;
    const journey = parsed.type !== "event" || !!related;
    if (journey && !scopes.includes("journey:read")) throw Error("denied");
    const base = siteQueryContext(siteId, "api-v1");
    const context = {
      ...base,
      policy: {
        ...base.policy,
        revision: base.policy.revision + ":mcp-event-v1",
        allowedOperations: new Set([
          ...(journey
            ? ([
                "visitors",
                "sessions",
                "visitor-detail",
                "session-detail",
                "visitor-events",
                "session-events",
                "visitor-sessions",
              ] as const)
            : []),
          "event-records",
          "event-record-detail",
        ] as const),
        allowedDetails: new Set<never>(),
      },
    };
    const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId });
    const execution = { signal, capturedAtMs: now };
    if (journey) {
      const visitor = ({
        visitorId,
        firstSeenAt,
        lastSeenAt,
        sessions,
        views,
      }: {
        visitorId: string;
        firstSeenAt: number;
        lastSeenAt: number;
        sessions: number;
        views: number;
      }) => ({ visitorId, firstSeenAt, lastSeenAt, sessions, views });
      const session = ({
        sessionId,
        startedAt,
        endedAt,
        durationMs,
        views,
        events,
      }: {
        sessionId: string;
        startedAt: number;
        endedAt: number;
        durationMs: number;
        views: number;
        events: number;
      }) => ({ sessionId, startedAt, endedAt, durationMs, views, events });
      if ("id" in parsed) {
        if (parsed.type === "visitor") {
          const r = await runtime.execute(
            "visitor-detail",
            { context, time, visitorId: parsed.id },
            execution,
          );
          if (!r.ok || !r.data) throw Error("unavailable");
          return { data: visitor(r.data.visitor), range };
        }
        const r = await runtime.execute(
          "session-detail",
          { context, time, sessionId: parsed.id },
          execution,
        );
        if (!r.ok || !r.data) throw Error("unavailable");
        return { data: session(r.data.session), range };
      }
      const query = { context, time, page: parsed.page ?? { limit: 20 } };
      if (parsed.type === "visitor" && !related) {
        const r = await runtime.execute("visitors", query, execution);
        if (!r.ok) throw Error("unavailable");
        return {
          data: r.data.items.map(visitor),
          pagination: r.data.pagination,
          range,
        };
      }
      if (parsed.type === "session" && related?.type !== "session") {
        const r = related
          ? await runtime.execute(
              "visitor-sessions",
              { ...query, visitorId: related.id },
              execution,
            )
          : await runtime.execute("sessions", query, execution);
        if (!r.ok) throw Error("unavailable");
        return {
          data: r.data.items.map(session),
          pagination: r.data.pagination,
          range,
        };
      }
      if (parsed.type !== "event" || !related) throw Error("invalid_input");
      const r =
        related.type === "visitor"
          ? await runtime.execute(
              "visitor-events",
              { ...query, visitorId: related.id },
              execution,
            )
          : await runtime.execute(
              "session-events",
              { ...query, sessionId: related.id },
              execution,
            );
      if (!r.ok) throw Error("unavailable");
      return {
        data: r.data.items.map(({ id, kind, occurredAt }) => ({
          id,
          kind,
          occurredAt,
        })),
        pagination: r.data.pagination,
        range,
      };
    }
    const redact = ({
      eventId,
      eventName,
      occurredAt,
    }: {
      eventId: string;
      eventName: string;
      occurredAt: number;
    }) => ({ eventId, eventName, occurredAt });
    if ("id" in parsed) {
      const detail = await runtime.execute(
        "event-record-detail",
        { context, time, eventId: parsed.id },
        execution,
      );
      if (!detail.ok || !detail.data) throw Error("unavailable");
      return { data: redact(detail.data.event), range };
    }
    const page = await runtime.execute(
      "event-records",
      { context, time, page: parsed.page ?? { limit: 20 } },
      execution,
    );
    if (!page.ok) throw Error("unavailable");
    return {
      data: page.data.items.map(redact),
      pagination: page.data.pagination,
      range,
    };
  }
  const context = { teamId, siteIds: [siteId] };
  const service = createResourceApplicationService(env);
  const execution = { signal };
  if (parsed.type === "site") {
    if (parsed.id !== siteId) throw Error("denied");
    const site = await service.execute(
      context,
      "sites.get",
      { siteId },
      execution,
    );
    if (!site.ok) throw Error("unavailable");
    const { id, name, domain, createdAt, updatedAt } = site.value;
    return { data: { id, name, domain, createdAt, updatedAt } };
  }
  if (parsed.type === "funnel") {
    const value = await service.execute(
      context,
      "funnels.get",
      { siteId, funnelId: parsed.id },
      execution,
    );
    if (!value.ok) throw Error("unavailable");
    return { data: value.value };
  }
  if (parsed.type === "saved_filter") {
    const data = await createDatabaseRuntime(env.DB).first({
      sql: "SELECT f.id,f.name,f.filter_dsl,f.filter_dsl_version,f.scope_preference FROM saved_filters f JOIN sites s ON f.site_id=s.id WHERE f.site_id=? AND s.team_id=? AND f.id=? AND f.visibility='team'",
      bindings: [siteId, teamId, parsed.id],
    });
    if (!data) throw Error("unavailable");
    return { data };
  }
  if ("action" in parsed && parsed.action === "create") {
    if (parsed.id || parsed.expectedVersion) throw Error("invalid_input");
    const data = CreateGoalBodySchema.parse(parsed.data);
    validateGoalConfigForWrite({
      filterDslVersion: 1,
      filterDsl: data.filterDsl,
    });
    if (parsed.dryRun) return { valid: true, executed: false };
    if (!parsed.idempotencyKey || !grantId) throw Error("invalid_input");
    const result = await service.execute(
      {
        ...context,
        goalCreateKey: JSON.stringify([grantId, parsed.idempotencyKey]),
      },
      "goals.create",
      { ...data, siteId },
      execution,
    );
    if (!result.ok) throw Error("unavailable");
    return { data: result.value };
  }
  if (!parsed.id) throw Error("missing_id");
  const key = { siteId, goalId: parsed.id };
  const current = await service.execute(context, "goals.get", key, execution);
  if (!current.ok) throw Error("unavailable");
  const version = await goalVersion(current.value);
  if (name === "get_resource") return { data: current.value, version };
  if (name === "delete_resource") {
    const input = extra.delete_resource.schema.parse(args);
    if (!input.confirmId)
      return { preview: true, id: input.id, name: current.value.name, version };
    if (input.confirmId !== input.id || input.expectedVersion !== version)
      throw Error("conflict");
    const result = await service.execute(
      { ...context, expectedGoalVersion: version },
      "goals.delete",
      key,
      execution,
    );
    if (!result.ok) throw Error("conflict");
    return { archived: true, id: input.id };
  }
  const input = extra.save_resource.schema.parse(args);
  if (input.expectedVersion !== version) throw Error("conflict");
  const data = UpdateGoalBodySchema.parse(input.data);
  validateGoalConfigForWrite({
    filterDslVersion: 1,
    filterDsl: data.filterDsl ?? current.value.filterDsl,
  });
  if (input.dryRun) return { valid: true, executed: false };
  const result = await service.execute(
    { ...context, expectedGoalVersion: version },
    "goals.update",
    { ...key, ...data },
    execution,
  );
  if (!result.ok) throw Error("conflict");
  return { data: result.value };
}
