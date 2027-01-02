import { AgentValidationError } from "@/lib/agent/validation/issues";
import {
  principalCanvasExploreExecutor,
  principalCanvasFixedExecutor,
  principalCanvasScopedExploreResolver,
} from "@/lib/custom-dashboards/server/canvas-principal";
import { scanVisibleDashboardReferences } from "@/lib/custom-dashboards/server/references";
import {
  currentInvocationLogger,
  safeErrorLogData,
} from "@/lib/edge/observability/logger";
import { readEventProducerSelection } from "@/lib/edge/sites/event-producer-selection";
import type { Env } from "@/lib/edge/types";
import type { GrantAccessResolver } from "@/lib/oauth/grant-access";
import type { UserOAuthIdentity } from "@/lib/oauth/user-store";
import {
  decodePageCursor,
  encodePageCursor,
  paginationBinding,
} from "@/lib/pagination";

import {
  canvasAnalyticsActor,
  describeMcpDiscovery,
  describeMcpTool,
  executeMcpQueryBatch,
  executeScopedMcpExplore,
  mcpAuthorizationHints,
  queryScopes,
  schemas,
  type Tool,
  toolsFor,
  visible,
} from "./analytics";
import { readScopedMcpExplore } from "./contract";
import {
  type DashboardAccess,
  runDashboardResource,
} from "./dashboard-resource";
import { validateDiscoveryContext } from "./discovery";
import { mcpErrorCode, type McpFailureReporter } from "./errors";
import {
  discoverMcpNotificationRules,
  discoveryScopes,
  type Extra,
  extra,
  readMcpNotificationRule,
  requiredScopes,
  resourceOperationScope,
  runExtra,
} from "./operations";
import {
  createManagedSite,
  readManagedSite,
  readTrackingSettings,
  readTrackingSetup,
  updateManagedSite,
  updateTrackingSettings,
} from "./site-resource";

const baseScope = "analytics:read";
type Target = { type: "site" | "team"; id: string };

function requiredFor(name: Tool, args: unknown): string[] {
  const input = args as {
    type?: string;
    relatedTo?: unknown;
    includeRelated?: boolean;
    includeConfiguration?: boolean;
    filter?: { type?: string };
    other?: { type?: string };
  };
  const needed = [baseScope];
  if (
    name === "discover" &&
    input.type === "system_event" &&
    input.includeConfiguration
  )
    needed.push("tracking:read");
  if (name === "query") needed.push(...queryScopes(args));
  if (Object.hasOwn(extra, name))
    needed.push(resourceOperationScope(name as Extra, args));
  if (name === "discover") needed.push(...discoveryScopes(input.type));
  if (
    name === "process_filter" &&
    (input.filter?.type === "saved" || input.other?.type === "saved")
  )
    needed.push("analysis:read");
  if (
    (name === "search_records" || name === "get_record") &&
    (input.type === "visitor" ||
      input.type === "session" ||
      input.relatedTo ||
      input.includeRelated === true)
  )
    needed.push("journey:read");
  return [...new Set(needed.flatMap(requiredScopes))];
}

type SiteAccessRow = { teamId: string; scopes: readonly string[] };

/** One connection usually has the same access to every site it lists. State
 * that once, and keep on each site whatever differs between them. */
export function shareSiteAccess<T extends SiteAccessRow>(
  sites: readonly T[],
): {
  everySite?: Partial<SiteAccessRow>;
  sites: (Omit<T, keyof SiteAccessRow> & Partial<SiteAccessRow>)[];
} {
  const [first] = sites;
  if (!first) return { sites: [] };
  const sameTeam = sites.every((site) => site.teamId === first.teamId);
  const sameScopes = sites.every(
    (site) =>
      site.scopes.length === first.scopes.length &&
      site.scopes.every((scope) => first.scopes.includes(scope)),
  );
  return {
    ...(sameTeam || sameScopes
      ? {
          everySite: {
            ...(sameTeam ? { teamId: first.teamId } : {}),
            ...(sameScopes ? { scopes: first.scopes } : {}),
          },
        }
      : {}),
    sites: sites.map(({ teamId, scopes, ...site }) => ({
      ...site,
      ...(sameTeam ? {} : { teamId }),
      ...(sameScopes ? {} : { scopes }),
    })),
  };
}

/** V2 dispatcher. A user token is never passed directly into an analytics executor. */
export function toolsForUser(
  env: Env,
  identity: UserOAuthIdentity,
  resolver: GrantAccessResolver,
  signal: AbortSignal,
  issuer = "",
  reportFailure?: McpFailureReporter,
) {
  const now = Date.now();
  const ceiling = { kind: "oauth" as const, scopes: identity.scopes };
  const resolutions = new Map<
    string,
    ReturnType<GrantAccessResolver["resolveSite"]>
  >();
  async function executeTarget(
    name: Tool,
    args: unknown,
    target: Target,
    abort: AbortSignal,
  ) {
    const key = target.type + ":" + target.id;
    let pending = resolutions.get(key);
    if (!pending) {
      pending =
        target.type === "team"
          ? resolver.resolveTeam(target.id)
          : resolver.resolveSite(target.id);
      resolutions.set(key, pending);
    }
    const principal = await pending;
    if (
      abort.aborted ||
      !principal ||
      requiredFor(name, args).some((s) => !principal.scopes.includes(s))
    )
      throw Error("denied");
    const result = await toolsFor(
      env,
      principal,
      abort,
      now,
      readEventProducerSelection,
    )(name, args);
    if (name === "get_resource" || name === "delete_resource") {
      const input = args as {
        type: string;
        id: string;
        includeReferences?: boolean;
        confirmId?: string;
      };
      if (
        target.type === "site" &&
        ((name === "get_resource" && input.includeReferences) ||
          (name === "delete_resource" && !input.confirmId))
      ) {
        if (input.type === "goal" || input.type === "funnel") {
          const references = await scanVisibleDashboardReferences(
            env,
            dashboardAccess,
            principal.teamId,
            { type: input.type, siteId: target.id, id: input.id },
            abort,
          );
          return { ...(result as object), references };
        }
        if (input.type === "saved_filter")
          return {
            ...(result as object),
            references: {
              coverage: "no_persisted_dashboard_id_reference",
              complete: false,
              items: [],
              warning:
                "Dashboards store DSL, not saved filter IDs. External clients may still reference this ID. No global dependency check.",
            },
          };
      }
    }
    return result;
  }
  const dashboardAccess: DashboardAccess = {
    userId: identity.userId,
    grantId: identity.grantId,
    scopes: identity.scopes,
    allowWholeTeam: identity.accessMode !== "sites",
    capturedAtMs: now,
    executeCanvasFixed: principalCanvasFixedExecutor(
      env,
      async ({ type, id }) => {
        const required = ["analytics:read", "analysis:read"];
        const principal =
          type === "team"
            ? await resolver.resolveTeam(id, required)
            : await resolver.resolveSite(id, required);
        return principal ? canvasAnalyticsActor(principal) : null;
      },
      now,
    ),
    resolveTeam: (id) => resolver.resolveTeam(id, ["analysis:read"]),
    canManageTeam: async (id) =>
      (await resolver.resolveWholeTeam(id, ["analysis:write"])) !== null,
    resolveCanvasScopedExplore: principalCanvasScopedExploreResolver(
      env,
      async (source) => {
        const required = ["analytics:read", "analysis:read"];
        const principal =
          source.type === "team"
            ? await resolver.resolveTeam(source.teamId, required)
            : await resolver.resolveSite(source.siteIds[0]!, required);
        return principal ? canvasAnalyticsActor(principal) : null;
      },
      now,
    ),
    executeCanvasExplore: principalCanvasExploreExecutor(
      env,
      async (siteId) => {
        const allowed = await resolver.resolveSite(siteId, [
          "analytics:read",
          "analysis:read",
        ]);
        return allowed ? canvasAnalyticsActor(allowed) : null;
      },
      now,
    ),
    signal,
  };
  return async function execute(name: Tool, args: unknown) {
    if (!visible(name, ceiling)) throw Error("denied");
    const scoped = readScopedMcpExplore(name, args);
    if (scoped) {
      const { subject } = scoped.request;
      // Resolve a real grant before selecting a tenant. Explicit sets use
      // one known site only to locate the tenant; the shared operation must
      // still authorize all requested sites, with no cross-tenant combining.
      const scopes = requiredScopes(baseScope);
      const principal =
        subject.type === "team"
          ? scoped.teamId
            ? await resolver.resolveTeam(scoped.teamId, scopes)
            : null
          : await resolver.resolveSite(
              subject.type === "site" ? subject.siteId : subject.siteIds[0]!,
              scopes,
            );
      if (signal.aborted) throw Error("request_cancelled");
      if (!principal || (scoped.teamId && scoped.teamId !== principal.teamId))
        throw Error("denied");
      return executeScopedMcpExplore(
        env,
        principal,
        scoped.request,
        signal,
        now,
      );
    }
    if (name === "get_context") {
      schemas.get_context.parse(args);
      return {
        authentication: "oauth",
        accessMode: identity.accessMode,
        scopes: identity.scopes,
        scopeMeaning:
          "Current connection permissions; effective permissions depend on the target team and credential restrictions.",
        reauthorization: mcpAuthorizationHints(),
      };
    }
    if (name === "get_help") return describeMcpTool(ceiling, args);
    if (name === "discover") {
      const input = schemas.discover.parse(args);
      validateDiscoveryContext(input.type, input);
      if (input.teamId && input.type !== "site" && input.type !== "project")
        throw Error("invalid_input");
      if (input.type === "project") {
        if (!input.teamId || input.subject || input.resourceType)
          throw Error("invalid_input");
        return executeTarget(
          name,
          input,
          { type: "team", id: input.teamId },
          signal,
        );
      }
      if (
        input.cursor &&
        input.cursor.length > 120 &&
        input.type !== "resource" &&
        input.type !== "site"
      )
        throw Error("invalid_input");
      if (
        input.type === "resource" &&
        input.resourceType === "notification_rule"
      ) {
        const subject = input.subject;
        if (subject?.type !== "team") throw Error("unsupported_subject");
        if (!(await resolver.resolveWholeTeam(subject.id, ["analysis:read"])))
          throw Error("denied");
        signal.throwIfAborted();
        return discoverMcpNotificationRules(
          env,
          subject.id,
          identity.grantId,
          input,
        );
      }
      if (input.type === "resource" && input.resourceType === "dashboard") {
        if (!input.subject || input.subject.type === "site")
          throw Error("unsupported_subject");
        return runDashboardResource(env, dashboardAccess, "discover", {
          ...input,
          subject: input.subject,
        });
      }

      const paging = {
        after: input.cursor,
        limit: input.limit,
        search: input.search,
      };
      if (input.type === "site") {
        const binding = await paginationBinding([
          "mcp-discover-sites-v1",
          identity.userId,
          identity.grantId,
          identity.version,
          identity.grantRevision,
          identity.accessMode,
          [...identity.scopes].sort(),
          input.teamId,
          input.search,
        ]);
        const after = await decodePageCursor(
          env,
          binding,
          input.cursor,
          "sites",
          (value) =>
            typeof value === "string" && value.length > 0 ? value : null,
        );
        const result = await resolver.listSites({
          ...paging,
          after: after ?? undefined,
          teamId: input.teamId,
        });
        return {
          ...shareSiteAccess(result.items),
          cursor: result.next
            ? await encodePageCursor(env, binding, result.next)
            : null,
          hasMore: result.next !== null,
        };
      }
      if (input.type === "team") {
        const result = await resolver.listTeams(paging);
        return {
          teams: result.items,
          cursor: result.next,
          hasMore: result.next !== null,
        };
      }
      if (input.subject) {
        if (input.subject.type === "personal")
          throw Error("unsupported_subject");
        return executeTarget(name, input, input.subject, signal);
      }
      if (input.type === "resource") throw Error("denied");
      return {
        ...describeMcpDiscovery(input.type, ceiling, input),
        scopeMeaning:
          "Current connection permissions; discover sites or teams for effective permissions.",
      };
    }
    if (name === "query_batch") {
      return executeMcpQueryBatch(
        args,
        (query, abort) => {
          const { id: _id, ...input } = query;
          return executeTarget("query", input, input.subject, abort);
        },
        signal,
        now,
        reportFailure,
      );
    }
    if (name === "query_system" || name === "get_system_detail") {
      if (
        !identity.scopes.includes("system:read") ||
        !(await resolver.canReadSystem())
      )
        throw Error("denied");
      return runExtra(
        name,
        args,
        env,
        "",
        async () => {
          throw Error("denied");
        },
        signal,
        now,
        identity.grantId,
        identity.scopes,
      );
    }
    if (name === "create_site") {
      const input = extra.create_site.schema.parse(args);
      const principal = await resolver.resolveWholeTeam(
        input.teamId,
        requiredFor(name, args),
      );
      if (!principal || signal.aborted) throw Error("denied");
      return createManagedSite(env, principal, input, signal);
    }
    if (name === "update_site") {
      const input = extra.update_site.schema.parse(args);
      const principal = await resolver.resolveSite(
        input.subject.id,
        requiredFor(name, args),
      );
      if (!principal || signal.aborted) throw Error("denied");
      return updateManagedSite(env, principal, input.subject.id, input, signal);
    }
    if (name === "update_site_settings") {
      const input = extra.update_site_settings.schema.parse(args);
      const principal = await resolver.resolveSite(
        input.subject.id,
        requiredFor(name, args),
      );
      if (!principal || signal.aborted) throw Error("denied");
      return updateTrackingSettings(
        env,
        principal,
        input.subject.id,
        input,
        signal,
      );
    }
    if (name === "get_tracking_setup" || name === "verify_tracking") {
      const { subject } = extra[name].schema.parse(args);
      const principal = await resolver.resolveSite(
        subject.id,
        requiredFor(name, args),
      );
      if (!principal || signal.aborted) throw Error("denied");
      if (name === "get_tracking_setup")
        return readTrackingSetup(env, principal, subject.id, issuer, signal);
      const settings = await readTrackingSettings(env, principal, subject.id);
      let recentAnalytics: unknown = null;
      let recentAnalyticsStatus:
        "available" | "unavailable" | "not_authorized" = "not_authorized";
      if (principal.scopes.includes("analysis:read")) {
        try {
          recentAnalytics = await executeTarget(
            "query",
            {
              subject,
              type: "traffic",
              timeRange: {
                kind: "preset",
                preset: "last_7_days",
                timeZone: "UTC",
              },
            },
            subject,
            signal,
          );
          recentAnalyticsStatus = "available";
        } catch (error) {
          if (signal.aborted) throw error;
          currentInvocationLogger()?.warn(
            "mcp.verify_tracking.analytics_unavailable",
            {
              ...safeErrorLogData(error),
              errorCode: mcpErrorCode(error),
              tool: "verify_tracking",
            },
          );
          recentAnalyticsStatus = "unavailable";
        }
      }
      return {
        siteId: subject.id,
        configuration: settings.data === null ? "missing" : "present",
        recentAnalytics,
        recentAnalyticsStatus,
        analyticsEvidence: {
          kind: "historical_aggregate",
          requestedWindow: { preset: "last_7_days", timeZone: "UTC" },
          provesCurrentInstallation: false,
          lastReceivedAt: null,
        },
        clientInstallation: "unverified",
        testTrafficSent: false,
      };
    }
    if (
      name === "get_resource" ||
      name === "save_resource" ||
      name === "delete_resource"
    ) {
      const input = extra[name].schema.parse(args);
      if (name === "get_resource") {
        const read = extra.get_resource.schema.parse(args);
        if (
          read.includeReferences &&
          (read.subject.type !== "site" ||
            !["goal", "funnel", "saved_filter"].includes(read.type) ||
            read.view !== "definition" ||
            read.includeConfig !== undefined ||
            read.cardId !== undefined ||
            read.timeRange !== undefined)
        )
          throw Error("invalid_input");
        if (read.type === "notification_rule") {
          if (read.subject.type !== "team") throw Error("unsupported_subject");
          if (
            read.view !== "definition" ||
            read.timeRange ||
            read.includeConfig ||
            read.cardId
          )
            throw Error("invalid_input");
          if (
            !(await resolver.resolveWholeTeam(read.subject.id, [
              "analysis:read",
            ]))
          )
            throw Error("denied");
          signal.throwIfAborted();
          return readMcpNotificationRule(env, read.subject.id, read.id, now);
        }
        if (
          read.type === "tracking_settings" &&
          read.includeConfig !== undefined
        )
          throw new AgentValidationError(
            [
              {
                path: ["includeConfig"],
                reason: "unsupported_parameter",
                suggestion:
                  "Omit includeConfig. A tracking_settings definition already includes tracking, privacy and blocking settings.",
              },
            ],
            { topic: "resources", item: "tracking_settings" },
          );
        if (
          read.type === "tracking_settings" ||
          (read.type === "site" && read.includeConfig === true)
        ) {
          if (
            read.subject.type !== "site" ||
            read.id !== read.subject.id ||
            read.view !== "definition" ||
            read.timeRange !== undefined ||
            read.cardId !== undefined
          )
            throw Error("invalid_input");
          const principal = await resolver.resolveSite(
            read.subject.id,
            requiredFor(name, args),
          );
          if (!principal || signal.aborted) throw Error("denied");
          return read.type === "site"
            ? readManagedSite(env, principal, read.id, signal)
            : readTrackingSettings(env, principal, read.id);
        }
      }
      if (input.type === "dashboard") {
        if (input.subject.type === "site") throw Error("unsupported_subject");
        return runDashboardResource(env, dashboardAccess, name, {
          ...input,
          subject: input.subject,
        });
      }
    }
    // Parse the tool's strict input schema before selecting an authoritative target.
    const input = schemas[name].parse(args) as {
      subject?: Target | { type: "personal" };
    };
    if (!input.subject || input.subject.type === "personal")
      throw Error("invalid_input");
    return executeTarget(name, input, input.subject, signal);
  };
}
