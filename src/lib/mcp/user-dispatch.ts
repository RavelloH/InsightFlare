import type { Env } from "@/lib/edge/types";
import type { GrantAccessResolver } from "@/lib/oauth/grant-access";
import type { UserOAuthIdentity } from "@/lib/oauth/user-store";

import {
  describeMcpDiscovery,
  describeMcpTool,
  executeMcpQueryBatch,
  mcpAuthorizationHints,
  queryScopes,
  schemas,
  type Tool,
  toolsFor,
  visible,
} from "./analytics";
import {
  type DashboardAccess,
  runDashboardResource,
} from "./dashboard-resource";
import { type Extra, extra, requiredScopes, runExtra } from "./operations";

const baseScope = "analytics:read";
type Target = { type: "site" | "team"; id: string };

function requiredFor(name: Tool, args: unknown): string[] {
  const input = args as {
    type?: string;
    relatedTo?: unknown;
    filter?: { type?: string };
    other?: { type?: string };
  };
  const needed = [baseScope];
  if (name === "query") needed.push(...queryScopes(args));
  if (Object.hasOwn(extra, name)) needed.push(extra[name as Extra].scope);
  if (
    (name === "process_filter" &&
      (input.filter?.type === "saved" || input.other?.type === "saved")) ||
    (name === "discover" && input.type === "resource")
  )
    needed.push("analysis:read");
  if (
    (name === "search_records" || name === "get_record") &&
    (input.type === "visitor" || input.type === "session" || input.relatedTo)
  )
    needed.push("journey:read");
  return [...new Set(needed.flatMap(requiredScopes))];
}

/** V2 dispatcher. A user token is never passed directly into an analytics executor. */
export function toolsForUser(
  env: Env,
  identity: UserOAuthIdentity,
  resolver: GrantAccessResolver,
  signal: AbortSignal,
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
    return toolsFor(env, principal, abort, now)(name, args);
  }
  const dashboardAccess: DashboardAccess = {
    userId: identity.userId,
    grantId: identity.grantId,
    scopes: identity.scopes,
    allowWholeTeam: identity.accessMode !== "sites",
    resolveTeam: (id) => resolver.resolveTeam(id, ["analysis:read"]),
  };
  return async function execute(name: Tool, args: unknown) {
    if (!visible(name, ceiling)) throw Error("denied");
    if (name === "get_context") {
      schemas.get_context.parse(args);
      return {
        authentication: "oauth",
        accessMode: identity.accessMode,
        scopes: identity.scopes,
        scopeMeaning:
          "Token ceiling; effective scopes depend on the target team's current permissions.",
        reauthorization: mcpAuthorizationHints(),
      };
    }
    if (name === "get_help") return describeMcpTool(ceiling, args);
    if (name === "discover") {
      const input = schemas.discover.parse(args);
      if (input.teamId && input.type !== "site") throw Error("invalid_input");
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
        const result = await resolver.listSites({
          ...paging,
          teamId: input.teamId,
        });
        return {
          sites: result.items,
          cursor: result.next,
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
        ...describeMcpDiscovery(input.type, ceiling),
        scopeMeaning:
          "Token ceiling; discover sites or teams for effective scopes.",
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
    if (
      name === "get_resource" ||
      name === "save_resource" ||
      name === "delete_resource"
    ) {
      const input = extra[name].schema.parse(args);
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
