import { systemEventRegistry } from "@insightflare/sdk-core/registry";
import type { z } from "zod";

import { AgentValidationError } from "@/lib/agent/validation/issues";
import { createAnalysisDefinitionReader } from "@/lib/api-v1/analytics/analysis-definition-reader";
import {
  executeAuthorizedExplore,
  explorePrincipalContext,
  explorePrincipalIdentity,
  runScopedExplore,
} from "@/lib/api-v1/analytics/explore";
import { parseApiV1FilterDsl } from "@/lib/api-v1/analytics/overview";
import {
  resolveApiV1PreviousPeriod,
  resolveApiV1TimeRange,
  type ResolvedApiV1TimeRange,
} from "@/lib/api-v1/analytics/time-range";
import { serializedUtf8ByteLength } from "@/lib/api-v1/application/request-budget";
import { executeBoundedBatch } from "@/lib/api-v1/batch/scheduler";
import {
  type ScopedExploreRequest,
  SiteExploreQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/explore";
import { createResourceApplicationService } from "@/lib/api-v1/resources/application-service";
import {
  projectAttributionPaths,
  projectAttributionReport,
} from "@/lib/attribution/results";
import {
  principalCanvasExploreExecutor,
  principalCanvasFixedExecutor,
  principalCanvasScopedExploreResolver,
} from "@/lib/custom-dashboards/server/canvas-principal";
import { createDatabaseRuntime } from "@/lib/db";
import {
  EVENT_EXPLORE_DEADLINE_MS,
  exploreProjectionDenied,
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
  type FilterDocument,
  parseApiV1FilterDocument,
  prepareScopedQuery,
  reconcileFilterScopePreferences,
  savedFilterScopePreferenceFromDocument,
  scopedFilterMetadata,
  siteQueryContext,
  teamQueryContext,
  validateScopedFilterSemantics,
} from "@/lib/edge/analytics/contract";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import {
  analyticsFilterFieldsForPrincipal,
  assertAnalyticsFilterAccess,
} from "@/lib/edge/analytics/contract/filter-access";
import { isReportingTimeZone } from "@/lib/edge/analytics/contract/helpers";
import {
  type AnalyticsPrincipal,
  includesSite,
  siteAccess,
} from "@/lib/edge/auth/principal";
import { ACTIVE_NOW_WINDOW_MS } from "@/lib/edge/ingest/constants";
import {
  listInsights,
  readInsightSitesOfTeams,
} from "@/lib/edge/insights/insight-store";
import { repeatRefusedReads } from "@/lib/edge/runtime/d1-overload";
import type { readEventProducerSelection } from "@/lib/edge/sites/event-producer-selection";
import type { Env } from "@/lib/edge/types";
import { formatFilterDsl } from "@/lib/filter-contract/filter-dsl";
import {
  decodePageCursor,
  encodePageCursor,
  paginationBinding,
} from "@/lib/pagination";
import {
  projectRevenueBreakdown,
  projectRevenueSummary,
  projectRevenueTimeseries,
  type RevenueResult,
} from "@/lib/revenue/results";
import {
  projectSessionPaths,
  sessionPathOptions,
} from "@/lib/session-paths/results";

import { checkedAttributionQuery, goalTarget } from "./attribution";
import { MCP_BATCH_POLICY, mcpBatchWeight } from "./batch-policy";
import {
  allowedQueryTypes,
  argumentSchema,
  fields,
  options,
  parseCompareParams,
  parseQueryParams,
  type Principal,
  query,
  type QueryType,
  queryTypeOf,
  readScopedMcpExplore,
  registry,
  schemas,
  type Tool,
  visible,
} from "./contract";
import {
  readMcpCustomAnalysisOperation,
  runMcpCustomAnalysis,
} from "./custom-analysis-resource";
import {
  type DashboardAccess,
  runDashboardResource,
} from "./dashboard-resource";
import {
  describeMcpDiscovery,
  staticDiscoveryTypes,
  validateDiscoveryContext,
} from "./discovery";
import {
  classifyMcpFailure,
  describeMcpError,
  type McpFailureReporter,
  McpFilterError,
  McpQueryLimitError,
  mcpResourceNotFoundError,
  referenceQueryError,
  throwMcpAnalyticsError,
} from "./errors";
import { filterIssueOf } from "./filter-issue";
import { describeMcpTool, mcpAuthorizationHints } from "./help";
import {
  discoveryScopes,
  type Extra,
  extra,
  requiredScopes,
  resourceOperationScope,
  runExtra,
} from "./operations";
import { compareSeparateResults } from "./query-comparison";
import { compareMode, isComparable, readQueryType } from "./query-registry";
import {
  projectComparisonBreakdown,
  projectComparisonTrendBounds,
  projectQueryMeta,
  projectQueryResult,
  projectRetentionObservation,
} from "./query-result";
import {
  assertOneRevenueCurrency,
  type RevenueCurrencies,
  revenueResult,
} from "./revenue";

export {
  type Principal,
  queryScopes,
  type QueryType,
  schemas,
  type Tool,
  validateQueryHelpParams,
  visible,
} from "./contract";
export { describeMcpDiscovery } from "./discovery";
export { describeMcpTool, mcpAuthorizationHints } from "./help";

export function canvasAnalyticsActor(
  principal: Principal,
): AnalyticsPrincipal | null {
  const { kind, userId, grantId, keyId, teamId, siteIds, scopes } = principal;
  if (kind === "oauth") {
    return userId && grantId
      ? {
          kind,
          userId,
          grantId,
          teamId,
          siteIds: [...siteIds],
          scopes: [...scopes],
        }
      : null;
  }
  return keyId
    ? {
        keyId,
        prefix: "",
        teamId,
        siteIds: [...siteIds],
        scopes: [...scopes] as Extract<
          AnalyticsPrincipal,
          { keyId: string }
        >["scopes"],
      }
    : null;
}
/** Shared execution and capability truth for live MCP keys and OAuth grants. */
export async function executeScopedMcpExplore(
  env: Env,
  actor: AnalyticsPrincipal,
  request: ScopedExploreRequest,
  signal: AbortSignal,
  capturedAtMs: number,
) {
  const result = await runScopedExplore(env, actor, request, {
    signal,
    capturedAtMs,
    deadlineMs: Date.now() + EVENT_EXPLORE_DEADLINE_MS,
  });
  if (!result.ok) {
    if (result.code === "validation_failed" && result.issues?.length)
      throw new AgentValidationError(
        result.issues.map(({ path, code, message }) => ({
          path: ["request", ...path.split("/").slice(1)],
          reason: code,
          suggestion: message,
        })),
        { topic: "query_scoped_explore" },
      );
    throw result.exceeded
      ? new McpQueryLimitError(result.exceeded)
      : Error(result.code);
  }
  const { data } = result;
  return data.mode === "discover"
    ? {
        items: data.capabilities.map((capability) => ({
          ...capability,
          subjectType: data.subjectType,
          operation: "query_scoped_explore",
          requiredScopes: ["analytics:read"],
          help: { topic: "query_scoped_explore", detail: "schema" },
        })),
        hasMore: false,
        cursor: null,
      }
    : { data };
}
/** The range that a resolved one is compared with. */
function resolveReferenceRange(
  { timeRange }: NonNullable<z.infer<typeof query>["compareTo"]>,
  current: ResolvedApiV1TimeRange,
  capturedAtMs: number,
) {
  return timeRange.kind === "previous"
    ? (resolveApiV1PreviousPeriod(current)?.b ?? null)
    : resolveApiV1TimeRange(timeRange, capturedAtMs);
}
/** What the rows of a list are, and how a row names it. */
const comparedLists = {
  "traffic.pages": { dimension: "page.path", name: "pathname" },
  "traffic.referrers": { dimension: "referrer.domain", name: "referrer" },
  "traffic.channels": { dimension: "traffic.channel", name: "channel" },
} as const;
type ComparedList = keyof typeof comparedLists;
type ComparedGroups = ComparedList | "traffic.breakdown";
type BatchQuery = z.infer<typeof schemas.query_batch>["queries"][number];
export async function executeMcpQueryBatch<T>(
  args: unknown,
  run: (query: BatchQuery, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  now: number,
  reportFailure?: McpFailureReporter,
) {
  const { queries } = schemas.query_batch.parse(args);
  if (new Set(queries.map((q) => q.id)).size !== queries.length)
    throw Error("duplicate_id");
  const caughtIndices = new Set<number>();
  let deadlineReported = false;
  const results = await runWithDimensionPageBatch(() =>
    executeBoundedBatch(
      queries.map((q, index) => ({
        id: q.id,
        // An unknown view fails before anything is read.
        weight: mcpBatchWeight(
          readQueryType(q) ?? "traffic.summary",
          Boolean(q.compareTo),
        ),
        run: async (abort: AbortSignal) => {
          try {
            return { ok: true as const, value: await run(q, abort) };
          } catch (error) {
            caughtIndices.add(index);
            const { code, ...diagnostics } = describeMcpError(
              error,
              "query",
              q,
              argumentSchema,
            );
            const classification = classifyMcpFailure(error, code);
            if (classification.severity === "error") {
              if (classification.errorCode === "deadline_exceeded") {
                deadlineReported = true;
              }
              reportFailure?.({
                tool: "query_batch",
                errorCode: classification.errorCode,
                stage: classification.stage,
                severity: "error",
                error,
              });
            }
            return { ok: false as const, error: code, ...diagnostics };
          }
        },
      })),
      {
        maxConcurrency: MCP_BATCH_POLICY.maxConcurrency,
        maxWeight: MCP_BATCH_POLICY.maxWeight,
        signal,
        deadlineMs: now + MCP_BATCH_POLICY.deadlineMs,
      },
    ),
  );
  const normalized = results.map((r, index) => {
    if (r.ok) return { id: r.id, ...r.value };
    if (
      !caughtIndices.has(index) &&
      r.error === "deadline_exceeded" &&
      !deadlineReported
    ) {
      deadlineReported = true;
      reportFailure?.({
        tool: "query_batch",
        errorCode: "deadline_exceeded",
        stage: "tool_execution",
        severity: "error",
      });
    }
    const { code: _code, ...diagnostics } = describeMcpError(
      Error(r.error),
      "query_batch",
    );
    return { ...r, ...diagnostics };
  });
  // Count the JSON as it is escaped in the text of the response.
  // Reserve space for every error first, then admit smaller results first.
  const size = (r: unknown) => serializedUtf8ByteLength(JSON.stringify(r));
  const bounded = normalized.map((r) => ({
    id: r.id,
    ok: false as const,
    error: {
      code: "response_too_large",
      retry:
        "Reduce page size, select fewer resultFields, or query separately.",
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
  readEventSelection?: typeof readEventProducerSelection,
  reportFailure?: McpFailureReporter,
) {
  const { teamId, siteIds } = principal;
  const access = siteAccess(principal);
  const all = access.kind === "all";
  const canReadDefinitions = principal.scopes.includes("analysis:read");
  const allowedTypes = allowedQueryTypes(principal);
  const db = createDatabaseRuntime(env.DB);
  const accessDb = repeatRefusedReads(db);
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
        accessDb.first({
          sql: "SELECT id FROM sites WHERE team_id=? AND id=?",
          bindings: [teamId, id],
          tag: "mcp.sites.first",
        }),
      );
    if (!(await sites.get(id))) throw Error("denied");
  }
  async function filters(
    id: string,
    filter: z.infer<typeof query>["filter"],
    abort: AbortSignal,
    operation?: "explore",
    path: (string | number)[] = ["filter"],
  ) {
    const refuse = (error: unknown, document?: FilterDocument): never => {
      const issue = filterIssueOf(error, {
        path: filter?.type === "saved" ? path : [...path, "expression"],
        principal,
        operation,
        document,
        ...(filter?.type === "inline" ? { tree: filter.expression } : {}),
      });
      throw issue ? new McpFilterError([issue]) : Error("invalid_filter");
    };
    if (id) await authorize(id);
    else if (filter?.type === "saved")
      throw new McpFilterError([
        {
          path: [...path, "type"],
          reason: "saved_filter_needs_site",
          suggestion:
            "A saved filter belongs to one site. Use subject.type=site, or write the condition with type=dsl.",
        },
      ]);
    if (filter?.type === "saved" && !principal.scopes.includes("analysis:read"))
      throw Error("denied");
    if (filter?.type === "saved") {
      const saved = await definitions.resolveTeamVisibleSavedFilter({
        siteId: id,
        id: filter.id,
        signal: abort,
      });
      if (!saved)
        throw new McpFilterError([
          {
            path: [...path, "id"],
            reason: "saved_filter_not_available",
            suggestion:
              "discover(type=resource, resourceType=saved_filter) lists the saved filters of a site.",
          },
        ]);
      try {
        assertAnalyticsFilterAccess(saved.document, principal, operation);
      } catch (error) {
        refuse(error, saved.document);
      }
      fingerprints.set(saved.document, saved.fingerprint);
      return saved.document;
    }
    let document: FilterDocument = { version: 1, root: null };
    try {
      if (filter)
        document =
          filter.type === "dsl"
            ? parseApiV1FilterDsl(filter.expression)
            : parseApiV1FilterDocument({
                version: 1,
                root: filter.expression,
              });
      assertAnalyticsFilterAccess(document, principal, operation);
    } catch (error) {
      refuse(error, document);
    }
    return document;
  }
  async function run(input: z.infer<typeof query>, abort: AbortSignal) {
    const target = queryTypeOf(input);
    if ("issue" in target)
      throw new AgentValidationError([target.issue], {
        topic: "query",
        item: input.type,
      });
    const { type } = target;
    const { compareTo } = input;
    if (compareTo && !isComparable(type))
      throw new AgentValidationError(
        [
          {
            path: ["compareTo"],
            reason: "comparison_not_supported",
            suggestion:
              type === "explore"
                ? "Explore compares with params.comparison."
                : `Run this query once for each range instead. compareTo works with ${allowedTypes.filter(isComparable).join(", ")}.`,
          },
        ],
        { topic: "query", item: type },
      );
    if (!compareTo || compareMode(type) !== "separate")
      return runOne(type, input, abort);
    // The same query, once for each range.
    const { compareTo: _compareTo, resultFields, ...current } = input;
    let { timeRange } = compareTo;
    if (timeRange.kind === "previous") {
      const range = resolveApiV1TimeRange(current.timeRange, now);
      // Fails with the reason of the range itself.
      if (!range) return runOne(type, current, abort);
      const previous = resolveReferenceRange(compareTo, range, now);
      if (!previous) throw Error("invalid_range");
      timeRange = { kind: "absolute", ...previous };
    }
    if ((current.timeRange.timeZone ?? "UTC") !== (timeRange.timeZone ?? "UTC"))
      throw Error("invalid_range");
    const [result, reference] = await Promise.all([
      runOne(type, current, abort),
      runOne(
        type,
        {
          ...current,
          timeRange,
          filter:
            compareTo.filter === undefined
              ? current.filter
              : (compareTo.filter ?? undefined),
        },
        abort,
      ).catch((error: unknown) => {
        throw referenceQueryError(error);
      }),
    ]);
    if (!result.meta || !reference.meta) return { ...result, reference };
    const { resolvedRange, filterApplied, plannedScope } = reference.meta;
    const { currencyConversion } = reference.meta as {
      currencyConversion?: unknown;
    };
    return {
      data: projectQueryResult(
        compareSeparateResults(result.data, reference.data),
        resultFields,
      ),
      meta: {
        ...result.meta,
        ...(resultFields === undefined ? {} : { resultFields }),
        referenceRange: resolvedRange,
        reference: {
          filterApplied,
          plannedScope,
          ...(currencyConversion ? { currencyConversion } : {}),
        },
      },
    };
  }
  async function runOne(
    type: QueryType,
    input: z.infer<typeof query>,
    abort: AbortSignal,
  ) {
    const exploreDeadline =
      type === "explore" ? Date.now() + EVENT_EXPLORE_DEADLINE_MS : undefined;
    if (!allowedTypes.includes(type)) throw Error("denied");
    const siteId = input.subject.id;
    const team = input.subject.type === "team";
    const entry = registry[type];
    const { compareTo } = input;
    const op =
      compareTo && "compare" in entry && entry.compare !== "separate"
        ? entry.compare
        : entry.operation;
    if (
      op === "realtime" &&
      (input.filter || (input.scope && input.scope !== "auto"))
    )
      throw Error("invalid_input");
    if (team && siteId !== teamId) throw Error("denied");
    if (
      (entry.subject !== "both" && entry.subject !== input.subject.type) ||
      (team && op === "comparison-breakdown")
    )
      throw Error("unsupported_subject");
    const allowedSiteIds =
      team && all
        ? (
            await accessDb.all<{ id: string }>({
              sql: "SELECT id FROM sites WHERE team_id=? ORDER BY id",
              bindings: [teamId],
              tag: "mcp.sites.all",
            })
          ).results.map((row) => row.id)
        : [...siteIds].sort();
    const document = await filters(
      team ? "" : siteId,
      input.filter,
      abort,
      type === "explore" ? "explore" : undefined,
    );
    if (type === "explore") {
      if (abort.aborted) throwMcpAnalyticsError({ kind: "request-cancelled" });
      if (exploreDeadline !== undefined && Date.now() >= exploreDeadline)
        throwMcpAnalyticsError({ kind: "deadline-exceeded" });
      const params = parseQueryParams("explore", input.params ?? {});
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
        const { scopePlan: plan } = prepareScopedQuery("explore", {
          context: trusted.context,
          filters: document,
          scopePreference: input.scope,
          time: createQueryTime(
            Date.parse(range.from),
            Date.parse(range.to),
            range.timeZone,
            now,
          ),
        });
        return {
          operation: "explore",
          validation:
            "site, parameters, time and filter plan only; no facts read",
          range,
          scope: plan?.scope,
          params,
          executed: false,
          ...(input.mode === "explain"
            ? {
                explanation: {
                  source: params.source,
                  grain: "grain" in params ? params.grain : undefined,
                  effectiveScope: plan?.scope ?? input.scope ?? "auto",
                  sourceRequirement: "raw_required",
                  queryExecution: "not_run",
                },
              }
            : {}),
          ...(input.resultFields !== undefined
            ? {
                resultFields: input.resultFields,
                resultFieldValidation: "deferred_until_execution",
              }
            : {}),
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
        data: projectQueryResult(result.data, input.resultFields),
        meta: {
          ...projectQueryMeta(result.meta),
          queryType: type,
          operation: "explore",
          subject: input.subject,
          requestedScope: input.scope ?? "auto",
          plannedScope: result.meta.filterScope?.resolved,
          filterApplied: Boolean(document.root),
          ...(input.resultFields !== undefined
            ? { resultFields: input.resultFields }
            : {}),
          resolvedRange: {
            from: new Date(result.meta.time.range.startMs).toISOString(),
            to: new Date(result.meta.time.range.endExclusiveMs).toISOString(),
            timeZone: result.meta.time.reportingTimeZone,
          },
          savedFilterFingerprint: fingerprints.get(document),
        },
      };
    }
    const comparison =
      op === "comparison-breakdown"
        ? parseCompareParams(type as ComparedGroups, input.params ?? {})
        : op === "comparison"
          ? type === "traffic.timeseries"
            ? parseCompareParams(type, input.params ?? {})
            : parseCompareParams("traffic.summary", input.params ?? {})
          : null;
    if (
      (type === "traffic.breakdown" &&
        input.params?.dimension === "traffic.channel") ||
      (type === "traffic.cross_breakdown" &&
        (input.params?.primaryDimension === "traffic.channel" ||
          input.params?.secondaryDimension === "traffic.channel"))
    ) {
      const field =
        type === "traffic.breakdown"
          ? "dimension"
          : input.params?.primaryDimension === "traffic.channel"
            ? "primaryDimension"
            : "secondaryDimension";
      throw new AgentValidationError(
        [
          {
            path: ["params", field],
            reason: "unsupported_dimension",
            suggestion:
              "Use type=traffic, view=channels to group by channel, or use traffic.channel in a filter.",
          },
        ],
        { topic: "query", item: "traffic.channels" },
      );
    }
    const validated = comparison ?? parseQueryParams(type, input.params ?? {});
    if (
      (type === "events.detail" ||
        type === "events.fields" ||
        type === "events.field_values") &&
      "eventName" in validated &&
      typeof validated.eventName === "string" &&
      (parseEventKey(validated.eventName)?.system ||
        systemEventRegistry.get(validated.eventName))
    ) {
      // An old custom event may genuinely have this name. Preserve that lookup
      // before telling callers how to select a system identity explicitly.
      await authorize(siteId);
      const ordinary = await db.first({
        sql: "SELECT id FROM event_names WHERE owner_scope=(SELECT site_pk FROM site_identities WHERE site_id=?) AND name=?",
        bindings: [siteId, validated.eventName],
        tag: "mcp.ordinary-event-name",
      });
      if (!ordinary)
        throw new AgentValidationError(
          [
            {
              path: ["params", "eventName"],
              reason: "unsupported_event_identity",
              suggestion:
                "For a system event use query(type=explore), params.source=event and params.eventTargets with the system:<name> key from events.types.",
            },
          ],
          { topic: "query", item: "explore" },
        );
    }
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
        type,
        input.compareTo,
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
    const requestedRange =
      op === "realtime"
        ? query.shape.timeRange.parse(undefined)
        : input.timeRange;
    if (!isReportingTimeZone(requestedRange.timeZone ?? "UTC"))
      throw Error("invalid_time_zone");
    const range = resolveApiV1TimeRange(requestedRange, snapshot.capturedAtMs);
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
    const params =
      suppliedCursor === undefined
        ? (input.params ?? {})
        : { ...input.params, cursor: snapshot.cursor };
    const days = (Date.parse(range.to) - Date.parse(range.from)) / 86400000;
    if (
      (op === "retention" && days > 90) ||
      ((op === "traffic-patterns" || params.interval === "hour") && days > 31)
    )
      throw Error("invalid_range");
    if (
      op === "cross-dimension" &&
      params.primaryDimension === params.secondaryDimension
    )
      throw Error("invalid_dimensions");
    if (
      compareTo &&
      compareTo.timeRange.kind !== "previous" &&
      !isReportingTimeZone(compareTo.timeRange.timeZone ?? "UTC")
    )
      throw Error("invalid_time_zone");
    const reference = compareTo
      ? resolveReferenceRange(compareTo, range, snapshot.capturedAtMs)
      : null;
    if (
      compareTo &&
      (!reference ||
        reference.timeZone !== range.timeZone ||
        Date.parse(reference.to) - Date.parse(reference.from) > 366 * 86400000)
    )
      throw Error("invalid_range");
    const referenceDocument =
      compareTo?.filter === undefined
        ? document
        : await filters(
            team ? "" : siteId,
            compareTo.filter ?? undefined,
            abort,
            undefined,
            ["compareTo", "filter"],
          );
    // Checked before a validation succeeds, not only before an execution.
    const attribution =
      type === "attribution.report" || type === "attribution.paths"
        ? checkedAttributionQuery(parseQueryParams(type, params), principal)
        : null;
    const goal =
      type === "goal.summary" || type === "goal.timeseries"
        ? goalTarget(parseQueryParams(type, params), principal)
        : null;
    if (type.startsWith("revenue."))
      assertOneRevenueCurrency(validated as RevenueCurrencies, ["params"], {
        topic: "query",
        item: type,
      });
    const base = team
      ? teamQueryContext(teamId, "api-v1", allowedSiteIds)
      : siteQueryContext(siteId, "api-v1");
    const context = {
      ...base,
      policy: {
        ...base.policy,
        revision: base.policy.revision + ":mcp-read-v2",
        allowedOperations: new Set(
          allowedTypes.flatMap((type) => {
            const compare = compareMode(type);
            return [
              registry[type].operation,
              ...(compare && compare !== "separate" ? [compare] : []),
            ];
          }),
        ),
        allowedDimensions: new Set(fields),
        allowedDetails: new Set<never>(),
        allowedFilters: analyticsFilterFieldsForPrincipal(principal),
      },
    };
    const requestedScope = input.scope ?? "auto";
    const scopePreference = comparison
      ? requestedScope
      : reconcileFilterScopePreferences(
          requestedScope,
          savedFilterScopePreferenceFromDocument(document) ?? "auto",
        );
    const plan = comparison
      ? undefined
      : createScopedFilterPlan(op, document, scopePreference);
    const comparisonInput =
      comparison && reference
        ? {
            context,
            scopePreference: requestedScope,
            current: { time, filters: document },
            reference: {
              time: createQueryTime(
                Date.parse(reference.from),
                Date.parse(reference.to),
                reference.timeZone,
                snapshot.capturedAtMs,
              ),
              filters: referenceDocument,
            },
            metrics: comparison.metrics,
          }
        : null;
    if (input.mode !== "execute") {
      const prepared = comparisonInput
        ? prepareScopedQuery(op, comparisonInput)
        : undefined;
      const currentPlan = prepared?.scopePlan ?? plan;
      const referencePlan = scopedFilterMetadata(
        prepared?.reference.filters,
      )?.plan;
      if (plan) validateScopedFilterSemantics(document, plan.scope);
      const requiresRawSource =
        currentPlan &&
        (currentPlan.requiresRawSource ||
          (referencePlan?.requiresRawSource ?? false));
      return {
        operation: op,
        validation: "site, scope, parameters, time and filter plan only",
        requiresRawSource,
        expansion: currentPlan?.expansion,
        ...(op === "realtime"
          ? {
              ignoredParameters: ["timeRange"],
              observationWindowMs: ACTIVE_NOW_WINDOW_MS,
            }
          : { range }),
        scope: currentPlan?.scope,
        params: validated,
        ...(input.resultFields !== undefined
          ? {
              resultFields: input.resultFields,
              resultFieldValidation: "deferred_until_execution",
            }
          : {}),
        executed: false,
        ...(input.mode === "explain"
          ? {
              explanation: {
                subject: input.subject.type,
                queryType: type,
                effectiveScope: currentPlan?.scope ?? scopePreference,
                sourceRequirement: requiresRawSource
                  ? "raw_required"
                  : "runtime_selected",
                referenceRange: reference,
                queryExecution: "not_run",
                limits: [
                  "Physical source selection, actual cost and data availability are determined at execution time.",
                  "Validation does not prove an analysis resource exists or that data is available.",
                ],
              },
            }
          : {
              checked: ["subject", "parameters", "time_range", "filter_plan"],
              dataExecution: "not_run",
            }),
      };
    }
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
          if (!comparisonInput || !comparison) throw Error("invalid_range");
          const baseComparison = {
            ...comparisonInput,
            ...(type === "traffic.timeseries"
              ? {
                  interval: parseCompareParams(type, params).interval,
                  trendMetrics: comparison.metrics,
                }
              : {}),
          };
          if (op === "comparison-breakdown") {
            const { limit, cursor, metrics, ...groups } = parseCompareParams(
              type as ComparedGroups,
              params,
            );
            const list =
              type === "traffic.breakdown"
                ? null
                : comparedLists[type as ComparedList];
            const result = await runtime.execute(
              op,
              {
                ...baseComparison,
                ...("dimension" in groups
                  ? groups
                  : { ...groups, dimension: list!.dimension, list: true }),
                limit,
                page: { limit, cursor },
              },
              execution,
            );
            if (!result.ok) return result;
            const data = projectComparisonBreakdown(result.data, metrics);
            return {
              ...result,
              data: list
                ? {
                    ...data,
                    items: data.items.map(
                      ({ key, label: _label, ...item }) => ({
                        [list.name]: key,
                        ...item,
                      }),
                    ),
                  }
                : data,
            };
          }
          const result = await runtime.execute(op, baseComparison, execution);
          return result.ok
            ? {
                ...result,
                data: projectComparisonTrendBounds(
                  result.data,
                  time.range,
                  baseComparison.reference.time.range,
                ),
              }
            : result;
        }
        case "team-sites": {
          const { interval, limit, cursor } =
            options["traffic.sites"].parse(params);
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
          const page = options["traffic.pages"].parse(params);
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
          const { limit, cursor, ...other } =
            options["traffic.referrers"].parse(params);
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
              ...options["events.field_values"].parse(params),
            },
            execution,
          );
          if (!result.ok) return result;
          return { ...result, data: result.data.data };
        }
        case "event-fields": {
          const result = await runtime.execute(
            op,
            {
              ...baseQuery,
              siteId,
              ...options["events.fields"].parse(params),
            },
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
              ...options["events.detail"].parse(params),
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
            { ...baseQuery, siteId, ...options["events.types"].parse(params) },
            execution,
          );
        case "event-trend":
          return runtime.execute(
            op,
            {
              ...baseQuery,
              siteId,
              ...options["events.timeseries"].parse(params),
            },
            execution,
          );
        case "goal-summary":
          return runtime.execute(op, { ...baseQuery, ...goal }, execution);
        case "goal-timeseries":
          return runtime.execute(
            op,
            {
              ...baseQuery,
              ...goal,
              interval: options["goal.timeseries"].parse(params).interval,
            },
            execution,
          );
        case "session-paths": {
          const { includeFlows, limit, ...request } =
            options.session_paths.parse(params);
          const result = await runtime.execute(
            op,
            { ...baseQuery, ...sessionPathOptions(request), limit },
            execution,
          );
          if (!result.ok) return result;
          const { flows, ...data } = projectSessionPaths(result.data, request);
          return {
            ...result,
            data: includeFlows ? { ...data, flows } : data,
          };
        }
        case "funnel-analysis":
          return runtime.execute(
            op,
            { ...baseQuery, ...options.funnel.parse(params) },
            execution,
          );
        case "revenue-report": {
          const { currency, convertTo, interval } =
            type === "revenue.timeseries"
              ? parseQueryParams(type, params)
              : {
                  ...parseQueryParams("revenue.summary", params),
                  interval: undefined,
                };
          return revenueResult(
            await runtime.execute(
              op,
              { ...baseQuery, interval, currency, convert: convertTo ?? null },
              execution,
            ),
            convertTo,
            (report): RevenueResult<unknown> =>
              interval
                ? projectRevenueTimeseries(report, interval)
                : projectRevenueSummary(report),
          );
        }
        case "revenue-currency-breakdown": {
          const { convertTo, ...breakdown } = parseQueryParams(
            "revenue.breakdown",
            params,
          );
          return revenueResult(
            await runtime.execute(
              op,
              { ...baseQuery, ...breakdown, convert: convertTo },
              execution,
            ),
            convertTo,
            (result) =>
              projectRevenueBreakdown(result, breakdown.dimension, convertTo),
          );
        }
        case "attribution-report": {
          const { convertTo, creditedTo, models } =
            options["attribution.report"].parse(params);
          return revenueResult(
            await runtime.execute(
              op,
              {
                ...baseQuery,
                ...attribution!,
                match: creditedTo,
                models,
                visitors: true,
              },
              execution,
            ),
            convertTo,
            (report) => projectAttributionReport(report, models),
          );
        }
        case "attribution-paths": {
          return revenueResult(
            await runtime.execute(
              op,
              { ...baseQuery, ...attribution! },
              execution,
            ),
            options["attribution.paths"].parse(params).convertTo,
            projectAttributionPaths,
          );
        }
        case "traffic-patterns":
          return runtime.execute(
            op,
            {
              ...baseQuery,
              ...options["traffic.patterns"].parse(params),
              timeZone: time.reportingTimeZone,
            },
            execution,
          );
        case "realtime": {
          if (
            type === "realtime.events" ||
            type === "realtime.sessions" ||
            type === "realtime.visitors"
          ) {
            const isEvents = type === "realtime.events";
            const { limit } = options[type].parse(params);
            const live = await runtime.execute(
              op,
              {
                ...baseQuery,
                siteId,
                mode: isEvents ? "events" : "sessions",
                limit,
              },
              execution,
            );
            if (!live.ok) throwMcpAnalyticsError(live.error);
            if (!("items" in live.data)) throw Error("query_failed");
            if (isEvents) {
              const items = live.data.items
                .filter((item) => "eventType" in item)
                .map(({ eventType, eventKind, eventName, eventAt }) => ({
                  eventType,
                  eventKind,
                  eventName,
                  eventAt,
                }));
              return { ...live, data: { asOf: now, items } };
            }
            const idField =
              type === "realtime.visitors" ? "visitorId" : "sessionId";
            const byId = new Map<string, number>();
            // Snapshots order active visits by latest activity. Limit the sample before deduplication.
            for (const item of live.data.items.slice(0, limit)) {
              if ("eventType" in item) continue;
              const id = item[idField];
              if (id)
                byId.set(
                  id,
                  Math.max(byId.get(id) ?? -Infinity, item.lastActivityAt),
                );
            }
            const items = [...byId].map(([id, lastActivityAt]) => ({
              [idField]: id,
              lastActivityAt,
            }));
            return { ...live, data: { asOf: now, items } };
          }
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
            { ...baseQuery, ...options["traffic.timeseries"].parse(params) },
            execution,
          );
        case "channels":
          return runtime.execute(
            op,
            {
              ...baseQuery,
              mode: "list",
              ...options["traffic.channels"].parse(params),
            },
            execution,
          );
        case "retention": {
          const result = await runtime.execute(
            op,
            { ...baseQuery, ...options.retention.parse(params) },
            execution,
          );
          return result.ok
            ? {
                ...result,
                data: projectRetentionObservation(result.data, time),
              }
            : result;
        }
        case "performance":
          if (type === "performance.breakdown") {
            const { limit, cursor, ...other } =
              options["performance.breakdown"].parse(params);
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
            type === "performance.timeseries"
              ? {
                  ...baseQuery,
                  mode: "timeseries",
                  ...options["performance.timeseries"].parse(params),
                }
              : { ...baseQuery, mode: "summary" },
            execution,
          );
        case "dimension": {
          const { limit, cursor, ...other } =
            options["traffic.breakdown"].parse(params);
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
            {
              ...baseQuery,
              ...options["traffic.cross_breakdown"].parse(params),
            },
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
            observationWindowMs: ACTIVE_NOW_WINDOW_MS,
            ignoredParameters: ["timeRange"],
            source: result.meta.source,
            approximateVisitors: result.meta.approximateVisitors,
          }
        : projectQueryMeta(result.meta);
    const data =
      op === "filter-values" &&
      result.data &&
      typeof result.data === "object" &&
      "data" in result.data
        ? {
            ...result.data,
            data: await wrapAnalyticsPage(result.data.data, snapshot),
          }
        : await wrapAnalyticsPage(result.data, snapshot);
    return {
      data: projectQueryResult(data, input.resultFields),
      meta: {
        ...meta,
        queryType: type,
        operation: op,
        subject: input.subject,
        requestedScope: input.scope ?? "auto",
        plannedScope:
          result.meta.filterScope?.resolved ?? plan?.scope ?? scopePreference,
        filterApplied: Boolean(document.root),
        ...(input.resultFields !== undefined
          ? { resultFields: input.resultFields }
          : {}),
        resolvedRange: op === "realtime" ? undefined : range,
        referenceRange: reference ?? undefined,
        ...((op === "goal-summary" || op === "goal-timeseries") && data === null
          ? {
              resultStatus: "unavailable",
              help: "Check the goal identifier and access using discover before retrying.",
            }
          : {}),
        savedFilterFingerprint: fingerprints.get(document),
      },
    };
  }
  const dashboardAccess: DashboardAccess = {
    scopes: principal.scopes,
    allowWholeTeam: all,
    resolveCanvasScopedExplore: principalCanvasScopedExploreResolver(
      env,
      async () => {
        const actor = canvasAnalyticsActor(principal);
        const team = await dashboardAccess.resolveTeam(teamId);
        return actor && team ? { ...actor, siteIds: [...team.siteIds] } : null;
      },
      now,
    ),
    capturedAtMs: now,
    executeCanvasFixed: principalCanvasFixedExecutor(
      env,
      async (subject) => {
        const actor = canvasAnalyticsActor(principal);
        if (subject.type === "site") return actor;
        const team = await dashboardAccess.resolveTeam(subject.id);
        return actor && team ? { ...actor, siteIds: [...team.siteIds] } : null;
      },
      now,
    ),
    executeCanvasExplore: principalCanvasExploreExecutor(
      env,
      async () => canvasAnalyticsActor(principal),
      now,
    ),
    signal,
    resolveTeam: async (id) => {
      if (id !== teamId) return null;
      const rows = await accessDb.all<{ id: string }>({
        sql: "SELECT id FROM sites WHERE team_id=?",
        bindings: [teamId],
        tag: "mcp.sites.all",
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
    const scopedExplore = readScopedMcpExplore(name, args);
    if (scopedExplore) {
      const actor = canvasAnalyticsActor(principal);
      if (!actor || (scopedExplore.teamId && scopedExplore.teamId !== teamId))
        throw Error("denied");
      return executeScopedMcpExplore(
        env,
        actor,
        scopedExplore.request,
        signal,
        now,
      );
    }
    if (
      Object.hasOwn(extra, name) &&
      !requiredScopes(resourceOperationScope(name as Extra, args)).every((s) =>
        principal.scopes.includes(s),
      )
    )
      throw Error("denied");
    const customAnalysis = readMcpCustomAnalysisOperation(name, args);
    if (customAnalysis) {
      const target = customAnalysis.input.subject;
      const actor = canvasAnalyticsActor(principal);
      if (!actor || target?.type !== "site" || !canReadDefinitions)
        throw Error("denied");
      if (customAnalysis.name === "discover")
        validateDiscoveryContext("resource", customAnalysis.input);
      const { resolvePrincipalAnalysisProject } =
        await import("@/lib/custom-dashboards/server/custom-analysis-principal");
      const project = await resolvePrincipalAnalysisProject(
        env,
        actor,
        target.id,
        principal.kind === "oauth"
          ? new Set(allowedTypes.map((type) => registry[type].operation))
          : undefined,
      );
      if (!project) throw mcpResourceNotFoundError();
      signal.throwIfAborted();
      return runMcpCustomAnalysis(env, project, customAnalysis, signal);
    }
    if (principal.kind === "apiKey") {
      if (name === "get_resource") {
        const input = extra.get_resource.schema.parse(args);
        if (input.includeReferences) throw Error("invalid_input");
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
              ? { type: "traffic" }
              : type === "goal"
                ? { type: "goal", params: { goalId: id } }
                : type === "funnel"
                  ? { type: "funnel", params: { funnelId: id } }
                  : { type: "traffic", filter: { type: "saved", id } }),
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
          filters,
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
          insightFilters,
          teamId: requestedTeamId,
          includeConfiguration,
          queryType,
          source,
        } = schemas.discover.parse(args);
        validateDiscoveryContext(type, {
          includeConfiguration,
          queryType,
          source,
          subject: target,
          resourceType,
          insightFilters,
        });
        if (requestedTeamId && type !== "site" && type !== "project")
          throw Error("invalid_input");
        if (!discoveryScopes(type).every((s) => principal.scopes.includes(s)))
          throw Error("denied");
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
        if (staticDiscoveryTypes.has(type)) {
          if (target?.type === "personal") throw Error("unsupported_subject");
          if (
            includeConfiguration &&
            (!readEventSelection ||
              principal.kind !== "oauth" ||
              !principal.scopes.includes("tracking:read") ||
              !principal.scopes.includes("analytics:read"))
          )
            throw Error("denied");
          if (target?.type === "site") await authorize(target.id);
          if (target?.type === "team" && target.id !== teamId)
            throw Error("denied");
          return describeMcpDiscovery(
            type,
            principal,
            {
              cursor,
              limit,
              search,
              subject: target,
              queryType,
              source,
            },
            includeConfiguration && target?.type === "site"
              ? await readEventSelection!(env, target.id)
              : undefined,
          );
        }
        if (type === "resource") {
          if (resourceType === "insight") {
            if (!target || target.type === "personal" || !canReadDefinitions)
              throw Error("denied");
            if (search)
              throw new AgentValidationError(
                [
                  {
                    path: ["search"],
                    reason: "unsupported_parameter",
                    suggestion: "Use insightFilters to filter insight results.",
                  },
                ],
                { topic: "resources", item: "insight" },
              );
            if (target.type === "site") {
              if (insightFilters?.siteIds)
                throw new AgentValidationError([
                  {
                    path: ["insightFilters", "siteIds"],
                    reason: "unsupported_parameter",
                    suggestion: "Use siteIds with a team subject.",
                  },
                ]);
              await authorize(target.id);
            } else if (target.id !== teamId) {
              throw Error("denied");
            }
            const permittedSites = (
              await readInsightSitesOfTeams(env, [teamId])
            ).filter(({ id }) => includesSite(access, id));
            const permittedIds = new Set(permittedSites.map(({ id }) => id));
            const requested =
              target.type === "site" ? [target.id] : insightFilters?.siteIds;
            if (requested?.some((id) => !permittedIds.has(id)))
              throw Error("denied");
            const requestedIds = requested ? new Set(requested) : permittedIds;
            const scopedSites = permittedSites.filter(({ id }) =>
              requestedIds.has(id),
            );
            const scopedIds = scopedSites.map(({ id }) => id);
            const { category, status, importantOnly, from, to } =
              insightFilters ?? {};
            const binding = await paginationBinding([
              "mcp-insights-v2",
              principal.grantId ?? principal.keyId,
              target,
              scopedIds,
              category,
              status,
              importantOnly,
              from,
              to,
            ]);
            const after = await decodePageCursor(
              env,
              binding,
              cursor,
              "insights",
              (value) => {
                if (!value || typeof value !== "object") return null;
                const { day, id } = value as Record<string, unknown>;
                return typeof day === "number" &&
                  Number.isSafeInteger(day) &&
                  typeof id === "string"
                  ? { day, id }
                  : null;
              },
            );
            const dayMs = 86_400_000;
            const page = await listInsights(env, scopedIds, {
              limit: Math.min(limit, 50),
              cursor: after ?? undefined,
              category,
              status,
              important: importantOnly,
              fromDay: from ? Date.parse(from) / dayMs : undefined,
              toDay: to ? Date.parse(to) / dayMs : undefined,
            });
            const coverage = scopedSites
              .slice(0, 50)
              .map(({ id, enabled, timeZone, lastDay }) => ({
                siteId: id,
                enabled,
                timeZone,
                analyzedThrough:
                  lastDay === null
                    ? null
                    : new Date(lastDay * dayMs).toISOString().slice(0, 10),
              }));
            return {
              items: page.items.map(
                ({
                  id,
                  siteId,
                  family,
                  direction,
                  status,
                  important,
                  startDay,
                  lastDay,
                  timeZone,
                  handling,
                }) => ({
                  id,
                  siteId,
                  family,
                  direction,
                  status,
                  important,
                  startDay,
                  lastDay,
                  timeZone,
                  handling,
                }),
              ),
              sites: coverage,
              coverage: {
                siteCount: scopedSites.length,
                analyzedSiteCount: scopedSites.filter(
                  ({ lastDay }) => lastDay !== null,
                ).length,
                truncated: scopedSites.length > coverage.length,
              },
              hasMore: page.next !== null,
              cursor: page.next
                ? await encodePageCursor(env, binding, page.next)
                : null,
            };
          }
          if (
            !target ||
            target.type !== "site" ||
            !canReadDefinitions ||
            !resourceType
          )
            throw Error("denied");
          await authorize(target.id);
          if (resourceType === "notification_rule")
            throw Error("unsupported_subject");
          if (resourceType === "annotation") {
            const rows = await db.all<{
              id: string;
              title: string;
              occurredAt: number;
            }>({
              sql: "SELECT id,title,occurred_at AS occurredAt FROM annotations WHERE site_id=? AND id>? AND instr(lower(title),lower(?))>0 ORDER BY id LIMIT ?",
              bindings: [target.id, cursor ?? "", search, limit + 1],
              tag: "annotations.list",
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
            tag: saved
              ? "mcp.saved_filters.all"
              : "mcp.analysis_definitions.all",
          });
          return {
            items: rows.results.slice(0, limit),
            hasMore: rows.results.length > limit,
            cursor:
              rows.results.length > limit ? rows.results[limit - 1].id : null,
          };
        }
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
          tag: "mcp.discover.sites",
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
        const requestedScope = input.scope ?? "auto";
        let scope = reconcileFilterScopePreferences(
          requestedScope,
          savedFilterScopePreferenceFromDocument(document) ?? "auto",
        );
        if (input.action === "combine") {
          const missing = (["other", "operator"] as const).filter(
            (key) => !input[key],
          );
          if (missing.length)
            throw new AgentValidationError(
              missing.map((key) => ({
                path: [key],
                reason: "required",
                suggestion: "action=combine needs other and operator.",
              })),
              { topic: "process_filter" },
            );
          if (!input.other || !input.operator || !document.root)
            throw Error("invalid_input");
          const other = await filters(
            input.subject.id,
            input.other,
            signal,
            undefined,
            ["other"],
          );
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
        } else if (input.other || input.operator)
          throw new AgentValidationError(
            [
              {
                path: [input.other ? "other" : "operator"],
                reason: "not_supported_for_action",
                suggestion: "Only for action=combine.",
              },
            ],
            { topic: "process_filter" },
          );
        if (input.action === "explain" || input.action === "validate") {
          const operation = "overview";
          const plan = createScopedFilterPlan(operation, document, scope);
          try {
            if (plan) validateScopedFilterSemantics(document, plan.scope);
          } catch (error) {
            if (scope !== "auto") throw error;
            const allowedScopes = (["session", "visitor"] as const).filter(
              (candidate) => {
                try {
                  const candidatePlan = createScopedFilterPlan(
                    operation,
                    document,
                    candidate,
                  );
                  if (!candidatePlan) return false;
                  validateScopedFilterSemantics(document, candidatePlan.scope);
                  return true;
                } catch {
                  return false;
                }
              },
            );
            if (!allowedScopes.length) throw error;
            return {
              valid: false,
              status: "scope_required",
              requestedScope,
              allowedScopes,
              operation,
              executed: false,
            };
          }
          return {
            ...(input.action === "validate"
              ? {
                  valid: true,
                  validated:
                    "syntax, permitted fields and scope plan of traffic queries",
                }
              : {
                  expansion: plan?.expansion,
                  requiresRawSource: plan?.requiresRawSource,
                }),
            operation,
            requestedScope,
            scope: plan?.scope,
            executed: false,
          };
        }
        return {
          expression: document.root,
          requestedScope,
          scope,
          fingerprint: fingerprints.get(document),
          dsl: formatFilterDsl(document),
        };
      }
      case "query_scoped_explore":
        throw Error("invalid_input");
      case "query":
        return run(query.parse(args), signal);
      case "query_batch":
        return executeMcpQueryBatch(args, run, signal, now, reportFailure);
    }
  };
}
