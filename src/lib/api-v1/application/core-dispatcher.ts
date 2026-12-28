import { requireScope } from "@/lib/api-v1/application/auth-helpers";
import type { ApiV1CoreRouteId } from "@/lib/api-v1/application/core-registry";
import {
  DashboardGetQuerySchema,
  DashboardListQuerySchema,
  TokenCheckSchema,
} from "@/lib/api-v1/application/core-registry";
import {
  fromRequestBodyError,
  fromZodIssues,
} from "@/lib/api-v1/contract/errors";
import { epochSecondsToIso } from "@/lib/api-v1/contract/normalization";
import {
  API_V1_VERSION,
  BATCH_MAX_REQUESTS,
  jsonError,
  jsonSuccess,
  methodNotAllowed,
} from "@/lib/api-v1/contract/wire-helpers";
import {
  type DashboardAccess,
  runDashboardResource,
} from "@/lib/custom-dashboards/server/resource-service";
import {
  compileD1Query,
  createDatabaseRuntime,
  eq,
  filter,
  limit,
  param,
  project,
  scan,
  schema,
} from "@/lib/db";
import {
  type ApiKeyPrincipal,
  canAccessSiteId,
  hasFullSiteAccess,
} from "@/lib/edge/auth/api-key-auth";
import {
  createAccessDatabaseClient,
  repeatRefusedReads,
} from "@/lib/edge/runtime/d1-overload";
import type { Env } from "@/lib/edge/types";
import {
  decodePageCursor,
  encodePageCursor,
  paginationBinding,
} from "@/lib/pagination";
export interface CoreDispatchInput {
  readonly dashboardId?: string;
  readonly routeId: ApiV1CoreRouteId;
  readonly request: Request;
  readonly env: Env;
  readonly principal?: ApiKeyPrincipal;
}
interface TeamRow {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
}
async function teamByPrincipal(
  env: Env,
  principal: ApiKeyPrincipal,
): Promise<TeamRow> {
  const teams = scan(schema.teams);
  const matchingTeams = filter(
    teams,
    eq(teams.columns.id, param(principal.teamId)),
  );
  const teamQuery = limit(
    project(matchingTeams, {
      id: matchingTeams.columns.id,
      name: matchingTeams.columns.name,
      createdAt: matchingTeams.columns.created_at,
    }),
    1,
  );
  const row = await createAccessDatabaseClient(env.DB).first(
    compileD1Query(teamQuery, { tag: "api-v1.teams.first" }),
  );
  if (row && row.id !== null) {
    return { id: row.id, name: row.name, createdAt: row.createdAt };
  }
  return {
    id: principal.teamId,
    name: principal.teamId,
    createdAt: principal.createdAt ?? 0,
  };
}
async function teamSiteIds(
  env: Env,
  principal: ApiKeyPrincipal,
): Promise<Set<string>> {
  const sites = scan(schema.sites);
  const teamSites = filter(
    sites,
    eq(sites.columns.team_id, param(principal.teamId)),
  );
  const siteIds = project(teamSites, { id: teamSites.columns.id });
  const rows = await createAccessDatabaseClient(env.DB).all(
    compileD1Query(siteIds, { tag: "api-v1.sites.all" }),
  );
  const ids = new Set<string>();
  for (const site of rows.results) {
    if (site.id !== null) ids.add(site.id);
  }
  return ids;
}
async function visibleSiteCount(
  env: Env,
  principal: ApiKeyPrincipal,
): Promise<number> {
  const ids = await teamSiteIds(env, principal);
  if (hasFullSiteAccess(principal)) return ids.size;
  let count = 0;
  for (const id of ids) {
    if (canAccessSiteId(principal, id)) count += 1;
  }
  return count;
}
function rootResponse(request: Request): Response {
  if (request.method !== "GET") return methodNotAllowed(request, "GET");
  return jsonSuccess(
    {
      version: API_V1_VERSION,
      service: "insightflare",
      links: {
        openapi: "/.well-known/openapi.json",
        skills: "/.well-known/skills.json",
        token: "/api/v1/token",
        capabilities: "/api/v1/capabilities",
        team: "/api/v1/team",
        sites: "/api/v1/sites",
        batch: "/api/v1/batch",
      },
    },
    { request },
  );
}
async function tokenCheckResponse(
  request: Request,
  env: Env,
  principal: ApiKeyPrincipal,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed(request, "POST");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError(
      "invalid_json",
      "Invalid JSON body",
      400,
      undefined,
      request,
      fromRequestBodyError(new Error("invalid_json")),
    );
  }
  const parsed = TokenCheckSchema.safeParse(body);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => {
        const path = issue.path.join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join("; ");
    return jsonError(
      "validation_failed",
      message || "Validation failed",
      400,
      undefined,
      request,
      fromZodIssues(parsed.error.issues),
    );
  }
  const active = (principal.status ?? "active") === "active";
  const ownedSiteIds = parsed.data.checks.some((check) => check.siteId)
    ? await teamSiteIds(env, principal)
    : null;
  return jsonSuccess(
    {
      checks: parsed.data.checks.map((check) => {
        const hasScope = principal.scopes.includes(check.scope as never);
        const hasSite =
          !check.siteId ||
          (canAccessSiteId(principal, check.siteId) &&
            Boolean(ownedSiteIds?.has(check.siteId)));
        return {
          scope: check.scope,
          ...(check.siteId ? { siteId: check.siteId } : {}),
          allowed: hasScope && hasSite && active,
          ...(!hasScope
            ? { reason: "missing_scope" as const }
            : !hasSite
              ? { reason: "site_not_allowed" as const }
              : !active
                ? { reason: "token_inactive" as const }
                : {}),
        };
      }),
    },
    { request },
  );
}
/** Typed implementation for discovery, token, and team API v1 routes. */
export async function dispatchApiV1CoreRoute(
  input: CoreDispatchInput,
): Promise<Response> {
  const { request, env, routeId, principal } = input;
  if (routeId === "core.root") return rootResponse(request);
  if (!principal)
    throw new Error(`${routeId} requires an authenticated principal`);

  if (routeId === "core.token.check")
    return tokenCheckResponse(request, env, principal);
  if (request.method !== "GET") return methodNotAllowed(request, "GET");

  if (routeId === "core.token.get") {
    const team = await teamByPrincipal(env, principal);
    return jsonSuccess(
      {
        id: principal.keyId,
        name: principal.name ?? "",
        status: principal.status ?? "active",
        createdAt: epochSecondsToIso(principal.createdAt),
        expiresAt: epochSecondsToIso(principal.expiresAt),
        lastUsedAt: epochSecondsToIso(principal.lastUsedAt),
        team: { id: team.id, name: team.name },
        scopes: principal.scopes,
        siteAccess: {
          mode: hasFullSiteAccess(principal) ? "all" : "restricted",
          siteIds: principal.siteIds,
        },
      },
      { request },
    );
  }

  if (routeId === "core.capabilities") {
    const has = (scope: string) => principal.scopes.includes(scope as never);
    return jsonSuccess(
      {
        apiVersion: API_V1_VERSION,
        features: {
          sites: has("site:read") || has("site:write"),
          tracking: has("site_config:read") || has("site_config:write"),
          privacy: has("site_config:read") || has("site_config:write"),
          sharing: has("site_config:read") || has("site_config:write"),
          analytics: has("analytics:read"),
          events: has("analytics:read"),
          visitors: has("analytics:read"),
          sessions: has("analytics:read"),
          funnels: has("analytics:read"),
          performance: has("analytics:read"),
          realtime: has("analytics:read"),
          dashboards: has("analysis:read"),
          exports: false,
          batch: true,
        },
        limits: {
          batchMaxRequests: BATCH_MAX_REQUESTS,
          defaultTimeRangeDays: 7,
          maxTimeRangeDays: 365,
          defaultPageLimit: 100,
          maxPageLimit: 1000,
        },
        links: {
          token: "/api/v1/token",
          sites: "/api/v1/sites",
          batch: "/api/v1/batch",
          operations: "/.well-known/api-operations.json",
        },
      },
      { request },
    );
  }

  if (
    routeId === "core.team.dashboards.list" ||
    routeId === "core.team.dashboards.get"
  ) {
    const denied = requireScope(principal.scopes, "analysis:read", request);
    if (denied) return denied;
    const params = new URL(request.url).searchParams;
    const db = repeatRefusedReads(createDatabaseRuntime(env.DB));
    const all = hasFullSiteAccess(principal);
    const teamId = principal.teamId;
    const subject = { type: "team" as const, id: teamId };
    const access: DashboardAccess = {
      scopes: principal.scopes,
      allowWholeTeam: all,
      resolveTeam: async (id) => {
        if (id !== teamId) return null;
        const rows = await db.all<{ id: string }>({
          sql: "SELECT id FROM sites WHERE team_id=?",
          bindings: [teamId],
          tag: "api-v1.access.sites",
        });
        return {
          scopes: principal.scopes,
          siteIds: rows.results
            .map((row) => row.id)
            .filter((id) => all || principal.siteIds.includes(id)),
        };
      },
    };
    const list = routeId === "core.team.dashboards.list";
    const raw: Record<string, unknown> = {};
    for (const [key, value] of params) {
      if (Object.hasOwn(raw, key))
        return jsonError(
          "validation_failed",
          "Duplicate query parameter",
          400,
          undefined,
          request,
        );
      raw[key] =
        key === "limit" || (key === "configVersion" && value === "2")
          ? Number(value)
          : key === "includeConfig" && ["true", "false"].includes(value)
            ? value === "true"
            : value;
    }
    if (list) {
      const parsed = DashboardListQuerySchema.safeParse(raw);
      if (!parsed.success)
        return jsonError(
          "validation_failed",
          "Invalid dashboard list query",
          400,
          undefined,
          request,
          fromZodIssues(parsed.error.issues),
        );
      const { limit, search, cursor } = parsed.data;
      const binding = await paginationBinding([
        "team-dashboards-v1",
        principal.keyId,
        teamId,
        all ? "all" : [...principal.siteIds].sort(),
        search,
      ]);
      let after: string | null = null;
      try {
        after = await decodePageCursor(
          env,
          binding,
          cursor,
          "team-dashboards",
          (value) =>
            typeof value === "string" && value.length > 0 && value.length <= 120
              ? value
              : null,
        );
      } catch {
        return jsonError(
          "invalid_cursor",
          "Invalid dashboard cursor",
          400,
          undefined,
          request,
        );
      }
      try {
        const page = await runDashboardResource(env, access, "discover", {
          subject,
          limit,
          search,
          cursor: after ?? undefined,
        });
        if (!("items" in page) || !Array.isArray(page.items))
          throw Error("internal_error");
        return jsonSuccess(
          {
            items: page.items,
            pagination: {
              limit,
              returned: page.items.length,
              hasMore: page.hasMore,
              nextCursor: page.cursor
                ? await encodePageCursor(env, binding, page.cursor)
                : null,
            },
          },
          { request },
        );
      } catch (error) {
        if (error instanceof Error && error.message === "query_too_expensive")
          return jsonError(
            "query_too_expensive",
            "Dashboard exceeds the source authorization budget",
            422,
            undefined,
            request,
          );
        return jsonError(
          "internal_error",
          "Dashboard discovery failed",
          500,
          undefined,
          request,
        );
      }
    }
    const parsed = DashboardGetQuerySchema.safeParse({
      ...raw,
      dashboardId: input.dashboardId,
    });
    if (!parsed.success || (parsed.data.includeConfig && parsed.data.cardId))
      return jsonError(
        "validation_failed",
        "Invalid dashboard query",
        400,
        undefined,
        request,
      );
    try {
      const result = await runDashboardResource(env, access, "get_resource", {
        subject,
        id: parsed.data.dashboardId,
        view: "definition",
        includeConfig: parsed.data.includeConfig,
        configVersion: parsed.data.configVersion,
        cardId: parsed.data.cardId,
      });
      if (!("data" in result)) throw Error("internal_error");
      return jsonSuccess(result.data, { request });
    } catch (error) {
      if (
        error instanceof Error &&
        ["unavailable", "denied"].includes(error.message)
      )
        return jsonError(
          "resource_not_found",
          "Dashboard not found",
          404,
          undefined,
          request,
        );
      if (error instanceof Error && error.message === "query_too_expensive")
        return jsonError(
          "query_too_expensive",
          "Dashboard exceeds the source authorization budget",
          422,
          undefined,
          request,
        );
      return jsonError(
        "internal_error",
        "Dashboard read failed",
        500,
        undefined,
        request,
      );
    }
  }

  if (routeId === "core.team.get") {
    const team = await teamByPrincipal(env, principal);
    return jsonSuccess(
      {
        id: team.id,
        name: team.name,
        createdAt: epochSecondsToIso(team.createdAt),
        links: {
          usage: "/api/v1/team/usage",
          sites: "/api/v1/sites",
          analyticsOverview: "/api/v1/team/analytics/overview",
          dashboards: "/api/v1/team/dashboards",
        },
      },
      { request },
    );
  }

  return jsonSuccess(
    { sites: await visibleSiteCount(env, principal) },
    { request },
  );
}
