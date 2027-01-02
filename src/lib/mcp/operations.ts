import { z } from "zod";

import {
  type AgentIssue,
  AgentValidationError,
} from "@/lib/agent/validation/issues";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import {
  AnalyticsTimeRangeInputDtoSchema,
  revenueCurrencyShape,
  revenueOrderShape,
  SiteQueryFilterDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import { publicRule } from "@/lib/api-v1/contract/dto/public-rule";
import { SessionPathSearchDtoSchema } from "@/lib/api-v1/contract/dto/session-path-options";
import {
  CreateAnnotationBodySchema,
  CreateFunnelBodySchema,
  CreateGoalBodySchema,
  CreateSiteInputSchema,
  UpdateAnnotationBodySchema,
  UpdateFunnelBodySchema,
  UpdateGoalBodySchema,
  UpdatePrivacySettingsBodySchema,
  UpdateSiteBodySchema,
  UpdateTrackingSettingsBodySchema,
} from "@/lib/api-v1/contract/resources";
import {
  createResourceApplicationService,
  funnelVersion,
  goalVersion,
} from "@/lib/api-v1/resources/application-service";
import { BLOCKING_FIELD_IDS } from "@/lib/blocking";
import { createDatabaseRuntime } from "@/lib/db";
import {
  analyticsPageSnapshot,
  wrapAnalyticsPage,
} from "@/lib/edge/analytics/application/page-snapshot";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import { validateD1FunnelConfigForWrite } from "@/lib/edge/analytics/composition/d1";
import {
  createQueryTime,
  funnelSemanticFingerprint,
  type JourneyAnalysisContext,
  parseFunnelStepFilter,
  siteQueryContext,
  validateGoalConfigForWrite,
} from "@/lib/edge/analytics/contract";
import { eventTargetFromKey } from "@/lib/edge/analytics/contract/event-identity";
import { assertAnalyticsFilterAccess } from "@/lib/edge/analytics/contract/filter-access";
import { isReportingTimeZone } from "@/lib/edge/analytics/contract/helpers";
import type {
  CanonicalSession,
  CanonicalVisitor,
} from "@/lib/edge/analytics/contract/operation-results";
import {
  readInsight,
  readInsightChanges,
} from "@/lib/edge/insights/insight-store";
import { reportWindow } from "@/lib/edge/performance-report/ae";
import { collectScheduledTaskPerformance } from "@/lib/edge/performance-report/tasks";
import { SCHEDULED_TASKS } from "@/lib/edge/scheduled-tasks/registry";
import type { Env } from "@/lib/edge/types";
import type { FilterDocument } from "@/lib/filter-contract/filters";
import {
  decodePageCursor,
  encodePageCursor,
  paginationBinding,
} from "@/lib/pagination";
import {
  previewResourceCreate,
  previewResourceUpdate,
} from "@/lib/resources/mutation/preview";
import { assertExpectedVersion } from "@/lib/resources/mutation/version";
import { projectRevenueOrders } from "@/lib/revenue/results";
import { sessionPathContext } from "@/lib/session-paths/results";

import { runAnnotation } from "./annotation-resource";
import { dashboardCardReadIds } from "./dashboard-resource";
import {
  McpFilterError,
  mcpResourceNotFoundError,
  throwMcpAnalyticsError,
} from "./errors";
import { filterIssueOf } from "./filter-issue";
import {
  assertOneRevenueCurrency,
  orderRecord,
  revenueResult,
} from "./revenue";
import {
  createSavedFilterSchema,
  runSavedFilter,
  updateSavedFilterSchema,
} from "./saved-filter-resource";

const id = z.string().min(1).max(120);
export const subject = z.strictObject({ type: z.literal("site"), id });
export const resourceSubject = z.discriminatedUnion("type", [
  subject,
  z.strictObject({ type: z.literal("team"), id }),
  z.strictObject({ type: z.literal("personal") }),
]);

const writableResource = {
  subject: resourceSubject,
  type: z.enum([
    "goal",
    "funnel",
    "saved_filter",
    "annotation",
    "dashboard",
    "custom_analysis",
  ]),
};
const siteSettingsBase = {
  subject,
  id,
  expectedVersion: id,
  dryRun: z.boolean().default(true),
};
const siteSettingsDataSchemas = {
  tracking: UpdateTrackingSettingsBodySchema,
  privacy: UpdatePrivacySettingsBodySchema,
  blocking: z
    .partialRecord(
      z.enum(BLOCKING_FIELD_IDS),
      z.array(z.string().max(1024)).max(200),
    )
    .refine((value) => Object.keys(value).length > 0),
} as const;
const siteSettingsNonEmptySchemas = new Set<unknown>(
  Object.values(siteSettingsDataSchemas),
);
const siteSettingsJsonSchemaOptions = {
  io: "input" as const,
  override({
    zodSchema,
    jsonSchema,
  }: {
    zodSchema: unknown;
    jsonSchema: Record<string, unknown>;
  }) {
    if (siteSettingsNonEmptySchemas.has(zodSchema)) {
      jsonSchema.minProperties = 1;
    }
  },
};
const event = {
  subject,
  type: z.enum(["event", "visitor", "session"]),
  timeRange: AnalyticsTimeRangeInputDtoSchema,
};
const orderFields = { ...revenueCurrencyShape, ...revenueOrderShape };
/** The parameters that only a search for orders has. */
function orderSearch(input: object) {
  const search = z.object(orderFields).parse(input);
  assertOneRevenueCurrency(search, [], { topic: "search_records" });
  return search;
}
/** Arguments of a record search that do not go together. */
function recordSearchConflicts(input: { type: string }): AgentIssue[] {
  const given = (key: string) =>
    (input as Record<string, unknown>)[key] !== undefined;
  const { type } = input;
  const conflict = (key: string, reason: string, suggestion: string) =>
    given(key) ? [{ path: [key], reason, suggestion }] : [];
  const related = given("relatedTo");
  return [
    ...(type === "order"
      ? conflict(
          "relatedTo",
          "not_supported_for_type",
          "Use relatedTo with type=event, or omit it.",
        )
      : Object.keys(orderFields).flatMap((key) =>
          conflict(key, "not_supported_for_type", "Only for type=order."),
        )),
    ...(type === "event" && !related
      ? []
      : conflict(
          "eventKey",
          related ? "not_supported_with_relatedTo" : "not_supported_for_type",
          "Use eventKey with type=event and without relatedTo.",
        )),
    ...(type === "session" && !related
      ? []
      : conflict(
          "sessionPath",
          related ? "not_supported_with_relatedTo" : "not_supported_for_type",
          "Use sessionPath with type=session and without relatedTo.",
        )),
    ...(type === "order" ||
    (type === "event" && !related) ||
    (type === "session" && !related && given("sessionPath"))
      ? []
      : conflict(
          "filter",
          related ? "not_supported_with_relatedTo" : "not_supported_for_type",
          related
            ? "relatedTo already selects one visitor or session. Omit filter."
            : type === "session"
              ? "Add sessionPath={} to filter sessions, or filter with type=event."
              : "Filter with type=event, or with type=session and sessionPath={}.",
        )),
  ];
}
export const extra = {
  get_resource: {
    scope: "analysis:read",
    description:
      "Read a definition, data or both. For dashboards, cardId selects one card for data/both; Canvas V2 is returned by default, including for historical V1 rows, without writing. Use a matching site ID for a site overview (view=data) or a site or Project definition (site:read), includeConfig=true for site management metadata, or tracking_settings for the current tracking configuration.",
    schema: z
      .strictObject({
        subject: resourceSubject,
        type: z.enum([
          "site",
          "project",
          "tracking_settings",
          "goal",
          "funnel",
          "saved_filter",
          "annotation",
          "dashboard",
          "custom_analysis",
          "insight",
          "notification_rule",
        ]),
        id,
        view: z.enum(["definition", "data", "both"]).default("definition"),
        timeRange: AnalyticsTimeRangeInputDtoSchema.optional(),
        includeConfig: z.boolean().optional(),
        configVersion: z.literal(2).optional(),
        includeReferences: z.boolean().optional(),
        cardId: id.optional(),
        cardIds: dashboardCardReadIds.optional(),
      })
      .refine(
        ({ type, view, cardId, cardIds, includeConfig }) =>
          cardIds === undefined ||
          ((type === "dashboard" || type === "custom_analysis") &&
            view === "data" &&
            !cardId &&
            !includeConfig),
        {
          path: ["cardIds"],
          ...publicRule("Use cardIds by itself for Canvas view=data"),
        },
      )
      .refine(
        ({ type, configVersion }) =>
          configVersion === undefined || type === "dashboard",
        {
          path: ["configVersion"],
          ...publicRule("Canvas configVersion is dashboard-only"),
        },
      ),
  },
  save_resource: {
    scope: "analysis:write",
    description:
      "Create or update a goal, funnel, saved filter, annotation, dashboard or project custom analysis. Use dryRun to validate first. A create requires a unique idempotencyKey on execution. An update requires the current version.",
    schema: z.strictObject({
      ...writableResource,
      action: z.enum(["create", "update"]),
      id: id.optional(),
      idempotencyKey: z.string().min(8).max(128).optional(),
      expectedVersion: id.optional(),
      dryRun: z.boolean().default(true),
      data: z.record(z.string(), z.unknown()),
    }),
  },
  delete_resource: {
    scope: "analysis:write",
    description:
      "Preview deleting one goal, funnel, saved filter, annotation, dashboard or project custom analysis. Repeat with confirmId matching the resource ID and expectedVersion to delete or archive.",
    schema: z.strictObject({
      ...writableResource,
      id,
      confirmId: id.optional(),
      expectedVersion: id.optional(),
    }),
  },
  create_site: {
    scope: "site:write",
    description:
      "Create a Web project with a required domain in a fully authorized team. Use dryRun first; execution requires a stable idempotencyKey.",
    schema: z.strictObject({
      teamId: id,
      idempotencyKey: z.string().min(8).max(128).optional(),
      dryRun: z.boolean().default(true),
      data: CreateSiteInputSchema,
    }),
  },
  update_site: {
    scope: "site:write",
    description:
      "Update site metadata using the version returned by get_resource(type=site, includeConfig=true).",
    schema: z.strictObject({
      subject,
      id,
      expectedVersion: id,
      dryRun: z.boolean().default(true),
      data: UpdateSiteBodySchema,
    }),
  },
  update_site_settings: {
    scope: "tracking:write",
    description:
      "Update tracking, privacy or blocking rules with the current version returned by get_resource(type=tracking_settings). KV version checks are best-effort, not atomic CAS.",
    schema: z.discriminatedUnion("type", [
      z.strictObject({
        ...siteSettingsBase,
        type: z.literal("tracking"),
        data: siteSettingsDataSchemas.tracking,
      }),
      z.strictObject({
        ...siteSettingsBase,
        type: z.literal("privacy"),
        data: siteSettingsDataSchemas.privacy,
      }),
      z.strictObject({
        ...siteSettingsBase,
        type: z.literal("blocking"),
        data: siteSettingsDataSchemas.blocking,
      }),
    ]),
  },
  get_tracking_setup: {
    scope: "tracking:read",
    description:
      "Get the supported tracking script and installation information for an authorized site.",
    schema: z.strictObject({ subject }),
  },
  verify_tracking: {
    scope: "tracking:read",
    description:
      "Read tracking configuration status and recent aggregate evidence. Does not send test traffic or verify client code.",
    schema: z.strictObject({ subject }),
  },
  search_records: {
    scope: "analytics_detail:read",
    description:
      "List events for up to seven days, or orders for up to a year. With journey:read list visitors, sessions or related events using relatedTo, or the sessions behind session_paths with sessionPath for up to a year.",
    schema: z.strictObject({
      ...event,
      type: z.enum(["event", "order", "visitor", "session"]),
      ...orderFields,
      filter: SiteQueryFilterDtoSchema.optional(),
      eventKey: z
        .string()
        .min(1)
        .max(132)
        .refine(
          (key) => eventTargetFromKey(key) !== null,
          publicRule("Use custom:<name> or system:<registered name>"),
        )
        .optional(),
      includeRelated: z.boolean().optional(),
      funnelStage: z
        .strictObject({
          funnelId: id,
          stepId: z.string().min(1).max(128),
          outcome: z.enum(["reached", "unconverted_in_range"]),
        })
        .optional(),
      sessionPath: SessionPathSearchDtoSchema.optional(),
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
      "Read one event, or with journey:read one page view or a visitor or session summary. Excludes city, name, query strings, full referrer addresses and payload.",
    schema: z.strictObject({
      ...event,
      // As long as a stored visit ID may be.
      id: z.string().min(1).max(128),
      includeRelated: z.boolean().optional(),
    }),
  },
  query_system: {
    scope: "system:read",
    description:
      "Summarize system task performance, or list recent system task runs to discover IDs for get_system_detail.",
    schema: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("tasks") }),
      z.strictObject({
        type: z.literal("task_runs"),
        taskKey: id.optional(),
        status: z
          .enum(["running", "success", "partial", "failed", "skipped"])
          .optional(),
        limit: z.number().int().min(1).max(100).default(20),
        cursor: z.string().max(12288).optional(),
      }),
    ]),
  },
  get_system_detail: {
    scope: "system:read",
    description:
      "Read the status and duration of a system task run. Excludes logs and error messages.",
    schema: z.strictObject({ type: z.literal("task_run"), id }),
  },
};
export function goalWriteSchemas() {
  return {
    create: z.toJSONSchema(CreateGoalBodySchema, { io: "input" }),
    update: z.toJSONSchema(UpdateGoalBodySchema, { io: "input" }),
    annotation: {
      create: z.toJSONSchema(CreateAnnotationBodySchema, { io: "input" }),
      update: z.toJSONSchema(UpdateAnnotationBodySchema, { io: "input" }),
    },
    saved_filter: {
      create: z.toJSONSchema(createSavedFilterSchema, { io: "input" }),
      update: z.toJSONSchema(updateSavedFilterSchema, { io: "input" }),
    },
    funnel: {
      create: z.toJSONSchema(CreateFunnelBodySchema, { io: "input" }),
      update: z.toJSONSchema(UpdateFunnelBodySchema, { io: "input" }),
    },
  };
}
export function siteSettingsWriteSchemas() {
  return {
    tracking: z.toJSONSchema(
      siteSettingsDataSchemas.tracking,
      siteSettingsJsonSchemaOptions,
    ),
    privacy: z.toJSONSchema(
      siteSettingsDataSchemas.privacy,
      siteSettingsJsonSchemaOptions,
    ),
    blocking: z.toJSONSchema(
      siteSettingsDataSchemas.blocking,
      siteSettingsJsonSchemaOptions,
    ),
  };
}
export function updateSiteSettingsHelpSchema() {
  return z.toJSONSchema(
    extra.update_site_settings.schema,
    siteSettingsJsonSchemaOptions,
  );
}
export function requiredScopes(scope: string) {
  return [
    ...new Set([
      "analytics:read",
      ...(scope === "journey:read" ? ["analytics_detail:read"] : []),
      ...(scope === "analysis:write" ? ["analysis:read"] : []),
      ...(scope === "site:write" ? ["site:read"] : []),
      ...(scope === "tracking:write" ? ["tracking:read"] : []),
      scope,
    ]),
  ];
}
export type Extra = keyof typeof extra;
/** A page path as records give it out, never with a query string or fragment. */
const recordPath = (pathname: string) => pathname.split(/[?#]/, 1)[0] || null;
export function resourceOperationScope(name: Extra, args: unknown): string {
  const input = args as {
    type?: unknown;
    view?: unknown;
    includeConfig?: unknown;
    funnelStage?: unknown;
  } | null;
  if (name === "search_records" && input?.funnelStage !== undefined)
    return "analysis:read";
  if (name === "get_resource") {
    if (input?.type === "tracking_settings") return "tracking:read";
    // A definition is what the REST API gives out for site:read. The data of a
    // site is its overview, which any connection can query.
    if (input?.type === "project") return "site:read";
    if (input?.type === "site")
      return input.view === "data" && !input.includeConfig
        ? "analytics:read"
        : "site:read";
  }
  return extra[name].scope;
}
/** What discover needs beyond analytics:read. Listing sites needs nothing
 * more: every query starts from a site ID. */
export function discoveryScopes(type: unknown): string[] {
  if (type === "resource") return ["analysis:read"];
  return type === "project" ? ["site:read"] : [];
}

export function canUse(
  name: Extra,
  principal: { kind: string; scopes: readonly string[] },
) {
  return (
    (principal.kind === "oauth" || name === "get_resource") &&
    (principal.scopes.includes(extra[name].scope) ||
      (name === "get_resource" &&
        (principal.scopes.includes("site:read") ||
          (principal.kind === "oauth" &&
            principal.scopes.includes("tracking:read")))))
  );
}
// Scope is checked by the OAuth dispatcher before these reads. The projection
// omits recipient metadata, message bodies and internal evaluation state.
const notificationRuleSummary = `id, site_id AS siteId, name, description, type, enabled,
  last_checked_at AS lastCheckedAt, last_triggered_at AS lastTriggeredAt, next_run_at AS nextRunAt`;

export async function discoverMcpNotificationRules(
  env: Env,
  teamId: string,
  grantId: string,
  input: { cursor?: string; limit: number; search: string },
) {
  const { limit, search } = input;
  const binding = await paginationBinding([
    "mcp-notification-rules-v1",
    teamId,
    grantId,
    search,
  ]);
  const cursor = await decodePageCursor(
    env,
    binding,
    input.cursor,
    "notification-rules",
    (value) => (typeof value === "string" && value ? value : null),
  );
  const { results } = await createDatabaseRuntime(env.DB).all<{ id: string }>({
    sql: `SELECT ${notificationRuleSummary} FROM notification_rules
          WHERE team_id=? AND id>? AND instr(lower(name),lower(?))>0 ORDER BY id LIMIT ?`,
    bindings: [teamId, cursor ?? "", search, limit + 1],
    tag: "mcp.notification_rules.all",
  });
  const items = results.slice(0, limit);
  const hasMore = results.length > limit;
  return {
    items,
    hasMore,
    cursor: hasMore
      ? await encodePageCursor(env, binding, items.at(-1)!.id)
      : null,
  };
}

export async function readMcpNotificationRule(
  env: Env,
  teamId: string,
  id: string,
  now: number,
) {
  const db = createDatabaseRuntime(env.DB);
  const rule = await db.first({
    sql: `SELECT ${notificationRuleSummary} FROM notification_rules WHERE team_id=? AND id=?`,
    bindings: [teamId, id],
    tag: "mcp.notification_rules.first",
  });
  if (!rule) throw mcpResourceNotFoundError();
  const to = Math.floor(now / 1000);
  const from = to - 7 * 86_400;
  const { results } = await db.all({
    sql: `SELECT delivery_status AS status, COUNT(*) AS count FROM notification_messages
          WHERE rule_id=? AND team_id=? AND created_at>=? AND created_at<? GROUP BY delivery_status ORDER BY delivery_status`,
    bindings: [id, teamId, from, to],
    tag: "mcp.notification_messages.delivery",
  });
  return { data: { ...rule, delivery: { from, to, statuses: results } } };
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
  actorUserId?: string,
  keyId?: string,
  resolveRecordFilters?: (
    siteId: string,
    filter: z.infer<typeof SiteQueryFilterDtoSchema>,
    signal: AbortSignal,
  ) => Promise<FilterDocument>,
) {
  if (name === "query_system") {
    const input = extra.query_system.schema.parse(args);
    if (input.type === "task_runs") {
      const binding = await paginationBinding([
        "mcp-system-runs-v1",
        grantId,
        input.taskKey,
        input.status,
      ]);
      const cursor = await decodePageCursor(
        env,
        binding,
        input.cursor,
        "task-runs",
        (value) => {
          if (!value || typeof value !== "object") return null;
          const key = value as Record<string, unknown>;
          return typeof key.id === "string" &&
            typeof key.startedAt === "number" &&
            Number.isSafeInteger(key.startedAt)
            ? { id: key.id, startedAt: key.startedAt }
            : null;
        },
      );
      const { results } = await createDatabaseRuntime(env.DB).all<{
        id: string;
        started_at_ms: number;
      }>({
        sql: "SELECT id,task_key,status,started_at_ms,finished_at_ms,duration_ms FROM scheduled_task_runs WHERE scope_type='system' AND (? IS NULL OR task_key=?) AND (? IS NULL OR status=?) AND (? IS NULL OR started_at_ms<? OR (started_at_ms=? AND id>?)) ORDER BY started_at_ms DESC,id ASC LIMIT ?",
        bindings: [
          input.taskKey ?? null,
          input.taskKey ?? null,
          input.status ?? null,
          input.status ?? null,
          cursor?.startedAt ?? null,
          cursor?.startedAt ?? null,
          cursor?.startedAt ?? null,
          cursor?.id ?? "",
          input.limit + 1,
        ],
        tag: "mcp.scheduled_task_runs.all",
      });
      const items = results.slice(0, input.limit);
      const last = items.at(-1);
      const hasMore = results.length > input.limit;
      return {
        data: items,
        pagination: {
          limit: input.limit,
          returned: items.length,
          hasMore,
          nextCursor:
            hasMore && last
              ? await encodePageCursor(env, binding, {
                  id: last.id,
                  startedAt: last.started_at_ms,
                })
              : null,
        },
      };
    }
    const data = await collectScheduledTaskPerformance(env, now);
    if (data.status === "failed") throw Error("unavailable");
    const { from, to } = reportWindow(now);
    const { results } = await createDatabaseRuntime(env.DB).all<{
      taskKey: string;
      status: string;
      runs: number;
    }>({
      sql: "SELECT task_key AS taskKey,status,COUNT(*) AS runs FROM scheduled_task_runs WHERE scope_type='system' AND started_at_ms >= ? AND started_at_ms < ? GROUP BY task_key,status",
      bindings: [from, to],
      tag: "mcp.scheduled_task_runs.summary",
    });
    return {
      data: {
        ...data,
        window: { fromMs: from, toExclusiveMs: to, timeZone: "UTC" },
        configuredTasks: SCHEDULED_TASKS.map((task) => {
          const runs = results
            .filter((row) => row.taskKey === task.key)
            .map(({ status, runs }) => ({ status, runs }));
          return {
            taskKey: task.key,
            schedule: task.schedule,
            observations: runs.length ? "recorded" : "no_runs_in_window",
            runs,
          };
        }),
      },
    };
  }
  if (name === "get_system_detail") {
    const { id } = extra.get_system_detail.schema.parse(args);
    const data = await createDatabaseRuntime(env.DB).first({
      sql: `SELECT id,task_key,status,started_at_ms,finished_at_ms,duration_ms,
        CASE WHEN status NOT IN ('failed','partial','skipped') THEN NULL
          WHEN error_name = 'StaleRun' THEN 'stale_run'
          WHEN error_name = 'TimeoutError' THEN 'timeout'
          ELSE 'not_reported'
        END AS reason_category
        FROM scheduled_task_runs WHERE id=? AND scope_type='system'`,
      bindings: [id],
      tag: "mcp.scheduled_task_runs.first",
    });
    if (!data) throw mcpResourceNotFoundError();
    return { data };
  }
  // Management reads require the user-scoped dispatcher and a resolved site.
  if (
    name === "get_tracking_setup" ||
    name === "verify_tracking" ||
    name === "create_site" ||
    name === "update_site" ||
    name === "update_site_settings"
  )
    throw Error("denied");
  const parsed = extra[name].schema.parse(args);
  if (
    parsed.type === "tracking_settings" ||
    parsed.type === "notification_rule" ||
    (name === "get_resource" &&
      parsed.type === "site" &&
      "includeConfig" in parsed &&
      parsed.includeConfig === true)
  )
    throw Error("denied");
  if (parsed.subject.type !== "site") throw Error("unsupported_subject");
  const siteId = parsed.subject.id;
  await authorize(siteId);
  if ("timeRange" in parsed && !("view" in parsed)) {
    const related = "relatedTo" in parsed ? parsed.relatedTo : undefined;
    const filter = "filter" in parsed ? parsed.filter : undefined;
    const eventKey = "eventKey" in parsed ? parsed.eventKey : undefined;
    const includeRelated =
      "includeRelated" in parsed && parsed.includeRelated === true;
    if (includeRelated && !scopes.includes("journey:read"))
      throw Error("denied");
    const order = parsed.type === "order" ? orderSearch(parsed) : undefined;
    const sessionPath =
      "sessionPath" in parsed ? parsed.sessionPath : undefined;
    const conflicts = recordSearchConflicts(parsed);
    if (conflicts.length)
      throw new AgentValidationError(conflicts, {
        topic: name,
      });
    const recordFilter =
      filter && resolveRecordFilters
        ? await resolveRecordFilters(siteId, filter, signal)
        : undefined;
    if (filter && !recordFilter) throw Error("invalid_filter");
    const funnelStage =
      "funnelStage" in parsed ? parsed.funnelStage : undefined;
    let analysisContext: JourneyAnalysisContext | undefined =
      (sessionPath && sessionPathContext(sessionPath)) || undefined;
    if (funnelStage) {
      if (
        parsed.type === "event" ||
        order ||
        related ||
        includeRelated ||
        sessionPath
      )
        throw Error("invalid_input");
      if (
        !["analysis:read", "journey:read", "analytics_detail:read"].every(
          (scope) => scopes.includes(scope),
        )
      )
        throw Error("denied");
      const service = createResourceApplicationService(env, {
        validateFunnelConfigForStorage: validateD1FunnelConfigForWrite,
      });
      const result = await service.execute(
        { teamId, siteIds: [siteId] },
        "funnels.get",
        { siteId, funnelId: funnelStage.funnelId },
        { signal },
      );
      if (!result.ok)
        throw result.error.code === "not_found"
          ? mcpResourceNotFoundError()
          : Error("unavailable");
      const funnel = result.value;
      const index = funnel.steps.findIndex(
        ({ id }) => id === funnelStage.stepId,
      );
      if (index < 0 || funnel.progressionScope !== parsed.type)
        throw Error("invalid_input");
      if (index === 0 && funnelStage.outcome === "unconverted_in_range")
        throw Error("invalid_input");
      try {
        for (const step of funnel.steps) {
          assertAnalyticsFilterAccess(parseFunnelStepFilter(step), {
            kind: actorUserId ? "oauth" : "apiKey",
            scopes,
          });
        }
      } catch {
        throw Error("denied");
      }
      analysisContext = {
        type: "funnel",
        funnelId: funnelStage.funnelId,
        stepId: funnelStage.stepId,
        outcome: funnelStage.outcome === "reached" ? "converted" : "dropoff",
        expectedSemanticFingerprint: await funnelSemanticFingerprint(funnel),
      };
    }
    const requestedPage = "page" in parsed ? parsed.page : undefined;
    const snapshot = await analyticsPageSnapshot(
      env,
      parsed.timeRange,
      now,
      requestedPage?.cursor,
      [
        "records",
        teamId,
        siteId,
        parsed.type,
        related,
        grantId ?? keyId ?? "apiKey",
        [...scopes].sort(),
        ...(analysisContext ? [analysisContext] : []),
        ...(order ? [order] : []),
        ...(filter || eventKey || includeRelated
          ? [filter, recordFilter, eventKey, includeRelated]
          : []),
      ],
      "mcp-record-page-v2",
      true,
    );
    if (!isReportingTimeZone(parsed.timeRange.timeZone ?? "UTC"))
      throw Error("invalid_time_zone");
    const range = resolveApiV1TimeRange(
      parsed.timeRange,
      snapshot.capturedAtMs,
    );
    if (
      !range ||
      Date.parse(range.to) - Date.parse(range.from) >
        (order || sessionPath ? 366 : 7) * 86400000
    )
      throw Error("invalid_range");
    const time = createQueryTime(
      Date.parse(range.from),
      Date.parse(range.to),
      range.timeZone,
      snapshot.capturedAtMs,
    );
    const pageRequest = {
      limit: requestedPage?.limit ?? 20,
      cursor: snapshot.cursor,
    };
    const journey = (parsed.type !== "event" && !order) || !!related;
    const paths = scopes.includes("journey:read");
    if (journey && !paths) throw Error("denied");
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
          ...(paths ? (["journey-event-detail"] as const) : []),
          ...(order ? (["revenue-orders"] as const) : []),
          "event-records",
          "event-record-detail",
        ] as const),
        allowedDetails: new Set<never>(),
      },
    };
    const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId });
    const execution = { signal, capturedAtMs: now };
    if (order) {
      const { currency, convertTo, refundStatus, link, search } = order;
      const result = revenueResult(
        await runtime.execute(
          "revenue-orders",
          {
            context,
            time,
            page: pageRequest,
            currency: convertTo ?? currency,
            convert: convertTo !== undefined,
            refund: refundStatus,
            link,
            search,
            ...(recordFilter ? { filters: recordFilter } : {}),
          },
          execution,
        ),
        convertTo,
        (page) => projectRevenueOrders(page, convertTo),
      );
      if (!result.ok) throwMcpAnalyticsError(result.error);
      const page = await wrapAnalyticsPage(result.data, snapshot);
      return {
        data: page.items.map((item) =>
          orderRecord(item, convertTo, includeRelated),
        ),
        pagination: page.pagination,
        range,
        currencyConversion: result.meta.currencyConversion,
      };
    }
    if (journey) {
      const visitor = ({
        visitorId,
        firstSeenAt,
        lastSeenAt,
        sessions,
        views,
        referrerHost,
        country,
        deviceType,
      }: CanonicalVisitor) => ({
        visitorId,
        firstSeenAt,
        lastSeenAt,
        sessions,
        views,
        referrerHost: referrerHost || null,
        country: country || null,
        deviceType: deviceType || null,
      });
      const session = ({
        sessionId,
        visitorId,
        startedAt,
        endedAt,
        durationMs,
        views,
        events,
        entryPath,
        referrerHost,
        country,
        deviceType,
      }: CanonicalSession) => ({
        sessionId,
        startedAt,
        endedAt,
        durationMs,
        views,
        events,
        entryPath: recordPath(entryPath),
        referrerHost: referrerHost || null,
        country: country || null,
        deviceType: deviceType || null,
        ...(includeRelated ? { visitorId: visitorId || null } : {}),
      });
      if ("id" in parsed) {
        if (parsed.type === "visitor") {
          const r = await runtime.execute(
            "visitor-detail",
            { context, time, visitorId: parsed.id, withinWindow: true },
            execution,
          );
          if (!r.ok) throwMcpAnalyticsError(r.error);
          if (!r.data) throw Error("record_not_found");
          return { data: visitor(r.data.visitor), range };
        }
        const r = await runtime.execute(
          "session-detail",
          { context, time, sessionId: parsed.id, withinWindow: true },
          execution,
        );
        if (!r.ok) throwMcpAnalyticsError(r.error);
        if (!r.data) throw Error("record_not_found");
        return { data: session(r.data.session), range };
      }
      const query = {
        context,
        time,
        page: pageRequest,
        ...(analysisContext ? { analysisContext } : {}),
        ...(recordFilter ? { filters: recordFilter } : {}),
      };
      if (parsed.type === "visitor" && !related) {
        const r = await runtime.execute("visitors", query, execution);
        if (!r.ok) throwMcpAnalyticsError(r.error);
        return {
          data: r.data.items.map(visitor),
          pagination: (await wrapAnalyticsPage(r.data, snapshot)).pagination,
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
        if (!r.ok) throwMcpAnalyticsError(r.error);
        return {
          data: r.data.items.map(session),
          pagination: (await wrapAnalyticsPage(r.data, snapshot)).pagination,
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
      if (!r.ok) throwMcpAnalyticsError(r.error);
      return {
        data: r.data.items.map(
          ({
            id,
            kind,
            occurredAt,
            eventType,
            pathname,
            visitId,
            sessionId,
            visitorId,
          }) => ({
            id,
            kind,
            eventName: eventType,
            occurredAt,
            pathname: recordPath(pathname),
            ...(includeRelated
              ? {
                  visitId: visitId || null,
                  sessionId: sessionId || null,
                  visitorId: visitorId || null,
                }
              : {}),
          }),
        ),
        pagination: (await wrapAnalyticsPage(r.data, snapshot)).pagination,
        range,
      };
    }
    const redact = ({
      eventId,
      eventName,
      occurredAt,
      eventKey: key,
      sessionId,
      visitorId,
      visitId,
    }: {
      eventId: string;
      eventName: string;
      occurredAt: number;
      eventKey: string;
      sessionId: string;
      visitorId: string;
      visitId: string | null;
    }) => ({
      eventId,
      eventName,
      occurredAt,
      ...(includeRelated
        ? {
            eventKey: key,
            sessionId: sessionId || null,
            visitorId: visitorId || null,
            visitId: visitId || null,
          }
        : {}),
    });
    if ("id" in parsed) {
      const detail = await runtime.execute(
        "event-record-detail",
        { context, time, eventId: parsed.id },
        execution,
      );
      if (!detail.ok) throwMcpAnalyticsError(detail.error);
      if (detail.data) {
        const { event } = detail.data;
        return {
          data: {
            ...redact(event),
            ...(paths ? { pathname: recordPath(event.pathname) } : {}),
          },
          range,
        };
      }
      // A timeline also lists page views, which are stored as visits.
      const view = paths
        ? await runtime.execute(
            "journey-event-detail",
            { context, time, eventId: parsed.id, eventKind: "pageview" },
            execution,
          )
        : undefined;
      if (view && !view.ok) throwMcpAnalyticsError(view.error);
      if (!view?.data) throw Error("record_not_found");
      const { event } = view.data;
      return {
        data: {
          eventId: event.eventId,
          kind: event.eventKind,
          eventName: event.eventName,
          occurredAt: event.occurredAt,
          pathname: recordPath(event.pathname),
          ...(includeRelated
            ? {
                sessionId: event.sessionId || null,
                visitorId: event.visitorId || null,
                visitId: event.visitId,
              }
            : {}),
        },
        range,
      };
    }
    const page = await runtime.execute(
      "event-records",
      {
        context,
        time,
        page: pageRequest,
        ...(eventKey ? { eventKey } : {}),
        ...(recordFilter ? { filters: recordFilter } : {}),
      },
      execution,
    );
    if (!page.ok) throwMcpAnalyticsError(page.error);
    return {
      data: page.data.items.map(redact),
      pagination: (await wrapAnalyticsPage(page.data, snapshot)).pagination,
      range,
    };
  }
  if (
    name === "get_resource" &&
    "view" in parsed &&
    parsed.type === "insight"
  ) {
    if (
      parsed.view !== "definition" ||
      parsed.timeRange ||
      parsed.includeConfig ||
      parsed.cardId
    )
      throw Error("invalid_input");
    const insight = await readInsight(env, siteId, parsed.id);
    if (!insight) throw mcpResourceNotFoundError();
    const {
      id,
      family,
      direction,
      status,
      important,
      startDay,
      lastDay,
      timeZone,
      signals,
      series,
      handling,
    } = insight;
    return {
      data: {
        id,
        family,
        direction,
        status,
        important,
        startDay,
        lastDay,
        timeZone,
        signals,
        series,
        handling,
        changes: await readInsightChanges(env, id),
      },
    };
  }
  const context = { teamId, siteIds: [siteId] };
  const service = createResourceApplicationService(env, {
    validateFunnelConfigForStorage: validateD1FunnelConfigForWrite,
  });
  const execution = { signal };
  if (parsed.type === "site") {
    if (parsed.id !== siteId) throw Error("denied");
    const site = await service.execute(
      context,
      "sites.get",
      { siteId },
      execution,
    );
    if (!site.ok)
      throw site.error.code === "not_found"
        ? mcpResourceNotFoundError()
        : Error("unavailable");
    const { id, name, domain, createdAt, updatedAt } = site.value;
    return { data: { id, name, domain, createdAt, updatedAt } };
  }
  if (parsed.type === "project") {
    if (parsed.id !== siteId) throw Error("denied");
    const project = await service.execute(
      context,
      "projects.get",
      { projectId: siteId },
      execution,
    );
    if (!project.ok)
      throw project.error.code === "not_found"
        ? mcpResourceNotFoundError()
        : Error("unavailable");
    return { data: project.value };
  }
  if (parsed.type === "funnel") {
    if ("action" in parsed && parsed.action === "create") {
      if (parsed.id || parsed.expectedVersion) throw Error("invalid_input");
      const data = CreateFunnelBodySchema.parse(parsed.data);
      try {
        validateD1FunnelConfigForWrite(data);
      } catch {
        throw Error("invalid_input");
      }
      if (parsed.dryRun) return previewResourceCreate("funnel", data);
      if (!parsed.idempotencyKey || !grantId) throw Error("invalid_input");
      const result = await service.execute(
        {
          ...context,
          funnelCreateKey: JSON.stringify([grantId, parsed.idempotencyKey]),
          creationPrincipal: { grantId },
        },
        "funnels.create",
        { ...data, siteId },
        execution,
      );
      if (!result.ok) {
        if (result.error.code === "invalid_input") throw Error("invalid_input");
        if (result.error.code === "not_found") throw mcpResourceNotFoundError();
        throw Error("unavailable");
      }
      return { data: result.value, version: await funnelVersion(result.value) };
    }
    if (!parsed.id) throw Error("missing_id");
    const key = { siteId, funnelId: parsed.id };
    const current = await service.execute(
      context,
      "funnels.get",
      key,
      execution,
    );
    if (!current.ok)
      throw current.error.code === "not_found"
        ? mcpResourceNotFoundError()
        : Error("unavailable");
    const version = await funnelVersion(current.value);
    if (name === "get_resource") return { data: current.value, version };
    if (name === "delete_resource") {
      const input = extra.delete_resource.schema.parse(args);
      if (!input.confirmId)
        return {
          preview: true,
          id: input.id,
          name: current.value.name,
          version,
        };
      if (input.confirmId !== input.id || input.expectedVersion !== version)
        throw Error("conflict");
      const result = await service.execute(
        { ...context, expectedFunnelVersion: version },
        "funnels.delete",
        key,
        execution,
      );
      if (!result.ok) throw Error("conflict");
      return { archived: true, id: input.id };
    }
    const input = extra.save_resource.schema.parse(args);
    assertExpectedVersion(input.expectedVersion, version);
    const data = UpdateFunnelBodySchema.parse(input.data);
    try {
      validateD1FunnelConfigForWrite({
        filterDslVersion:
          data.filterDslVersion ?? current.value.filterDslVersion,
        progressionScope:
          data.progressionScope ?? current.value.progressionScope,
        conversionWindowMs:
          data.conversionWindowMs !== undefined
            ? data.conversionWindowMs
            : current.value.conversionWindowMs,
        steps: data.steps ?? current.value.steps,
      });
    } catch {
      throw Error("invalid_input");
    }
    if (input.dryRun)
      return previewResourceUpdate("funnel", current.value, data, version);
    const result = await service.execute(
      { ...context, expectedFunnelVersion: version },
      "funnels.update",
      { ...key, ...data },
      execution,
    );
    if (!result.ok)
      throw Error(
        result.error.code === "invalid_input" ? "invalid_input" : "conflict",
      );
    return { data: result.value, version: await funnelVersion(result.value) };
  }
  if (parsed.type === "annotation") {
    if (
      name !== "get_resource" &&
      name !== "save_resource" &&
      name !== "delete_resource"
    )
      throw Error("invalid_input");
    return runAnnotation(env, name, parsed, {
      siteId,
      actorUserId,
      grantId,
      canManage: scopes.includes("analysis:write"),
    });
  }
  if (parsed.type === "saved_filter") {
    if (
      name !== "get_resource" &&
      name !== "save_resource" &&
      name !== "delete_resource"
    )
      throw Error("invalid_input");
    return runSavedFilter(env, name, parsed, {
      siteId,
      teamId,
      actorUserId,
      grantId,
      canManage: scopes.includes("analysis:write"),
      scopes,
    });
  }
  const checkGoalFilter = (filterDsl: string) => {
    try {
      validateGoalConfigForWrite({ filterDslVersion: 1, filterDsl });
    } catch (error) {
      const issue = filterIssueOf(error, {
        path: ["data", "filterDsl"],
        principal: { kind: actorUserId ? "oauth" : "apiKey", scopes },
      });
      throw issue ? new McpFilterError([issue]) : error;
    }
  };
  if ("action" in parsed && parsed.action === "create") {
    if (parsed.id || parsed.expectedVersion) throw Error("invalid_input");
    const data = CreateGoalBodySchema.parse(parsed.data);
    checkGoalFilter(data.filterDsl);
    if (parsed.dryRun)
      return previewResourceCreate("goal", { ...data, name: data.name.trim() });
    if (!parsed.idempotencyKey || !grantId) throw Error("invalid_input");
    const result = await service.execute(
      {
        ...context,
        goalCreateKey: JSON.stringify([grantId, parsed.idempotencyKey]),
        creationPrincipal: { grantId },
      },
      "goals.create",
      { ...data, siteId },
      execution,
    );
    if (!result.ok) {
      if (result.error.code === "not_found") throw mcpResourceNotFoundError();
      throw Error("unavailable");
    }
    return { data: result.value, version: await goalVersion(result.value) };
  }
  if (!parsed.id) throw Error("missing_id");
  const key = { siteId, goalId: parsed.id };
  const current = await service.execute(context, "goals.get", key, execution);
  if (!current.ok)
    throw current.error.code === "not_found"
      ? mcpResourceNotFoundError()
      : Error("unavailable");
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
  assertExpectedVersion(input.expectedVersion, version);
  const data = UpdateGoalBodySchema.parse(input.data);
  checkGoalFilter(data.filterDsl ?? current.value.filterDsl);
  if (input.dryRun)
    return previewResourceUpdate(
      "goal",
      current.value,
      {
        ...data,
        ...(data.name !== undefined
          ? { name: data.name.trim() || current.value.name }
          : {}),
      },
      version,
    );
  const result = await service.execute(
    { ...context, expectedGoalVersion: version },
    "goals.update",
    { ...key, ...data },
    execution,
  );
  if (!result.ok) throw Error("conflict");
  return { data: result.value, version: await goalVersion(result.value) };
}
