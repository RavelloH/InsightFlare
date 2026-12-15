import { readBoundedBody } from "@/lib/api-v1/application/request-budget";
import { calculatedParamsSchema } from "@/lib/custom-dashboards/calc/formula";
import {
  DASHBOARD_CONFIG_VERSION,
  DASHBOARD_LIMITS,
  type DashboardConfig,
  type DataSource,
  parseDashboardConfig,
} from "@/lib/custom-dashboards/contract/config";
import { definitionsForShape } from "@/lib/custom-dashboards/contract/definitions";
import {
  createDashboardInputSchema,
  type DashboardDetail,
  type DashboardErrorCode,
  type DashboardSummary,
  type DashboardVisibility,
  updateDashboardInputSchema,
} from "@/lib/custom-dashboards/contract/resource";
import {
  incompleteCardIds,
  unsupportedSizeCardIds,
} from "@/lib/custom-dashboards/contract/visualizations";
import { dimensionsFor } from "@/lib/custom-dashboards/query/category";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import {
  add,
  and,
  compileD1Mutation,
  compileD1Query,
  createD1DatabaseClient,
  deleteFrom,
  eq,
  filter,
  inList,
  insert,
  isNull,
  join,
  limit,
  or,
  param,
  project,
  scan,
  schema,
  sort,
  unixepoch,
  update,
} from "@/lib/db";
import { D1_MAX_BOUND_PARAMETERS } from "@/lib/db/d1-budget";
import { canAccessMemberSite } from "@/lib/edge/auth/member-site-access";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import { readTeamAccessForIdentity } from "@/lib/edge/auth/site-access";
import type { Env } from "@/lib/edge/types";
import { jsonResponseFor, na } from "@/lib/response";

/** JSON envelope overhead on top of the config byte budget. */
const MAX_BODY_BYTES = DASHBOARD_LIMITS.configBytes + 16 * 1024;
const MAX_LIST_ITEMS = 200;

interface TeamAccess {
  readonly teamId: string;
  /** Team owner/admin or system admin. */
  readonly canManage: boolean;
  /** undefined for managers; [] means every site for members. */
  readonly allowedSiteIds?: readonly string[];
}

interface DashboardRow {
  id: string;
  ownerUserId: string;
  ownerName: string;
  teamId: string | null;
  visibility: DashboardVisibility;
  name: string;
  description: string;
  icon: string;
  configJson: string;
  configVersion: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

function db(env: Env) {
  return createD1DatabaseClient(env.DB);
}

function fail(
  request: Request,
  status: number,
  code: DashboardErrorCode,
  extra: Record<string, unknown> = {},
): Response {
  return jsonResponseFor(
    request,
    { ok: false, error: { code, message: code, ...extra } },
    status,
  );
}

async function teamAccess(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  teamId: string,
): Promise<TeamAccess | null> {
  const access = await readTeamAccessForIdentity(request, env, teamId, session);
  if (!access) return null;
  return {
    teamId: access.id,
    canManage: access.allowedSiteIds === undefined,
    allowedSiteIds: access.allowedSiteIds,
  };
}

function dashboardRelation() {
  const dashboards = scan(schema.dashboards);
  const users = scan(schema.users);
  return join(
    dashboards,
    users,
    eq(dashboards.columns.owner_user_id, users.columns.id),
  );
}

function dashboardProjection(
  relation: ReturnType<typeof dashboardRelation>,
  withConfig: boolean,
) {
  return project(relation, {
    id: relation.columns.left_id,
    ownerUserId: relation.columns.left_owner_user_id,
    ownerDisplayName: relation.columns.right_name,
    ownerUsername: relation.columns.right_username,
    teamId: relation.columns.left_team_id,
    visibility: relation.columns.left_visibility,
    name: relation.columns.left_name,
    description: relation.columns.left_description,
    icon: relation.columns.left_icon,
    // Lists never ship configs; the column is still projected for one shape.
    configJson: withConfig ? relation.columns.left_config_json : param(""),
    configVersion: relation.columns.left_config_version,
    revision: relation.columns.left_revision,
    createdAt: relation.columns.left_created_at,
    updatedAt: relation.columns.left_updated_at,
  });
}

type QueryRow = NonNullable<ReturnType<typeof dashboardProjection>["__row"]>;

function toRow(row: QueryRow): DashboardRow {
  return {
    id: String(row.id),
    ownerUserId: String(row.ownerUserId),
    ownerName:
      (typeof row.ownerDisplayName === "string" && row.ownerDisplayName) ||
      (typeof row.ownerUsername === "string" && row.ownerUsername) ||
      "Unknown",
    teamId: row.teamId ?? null,
    visibility: row.visibility === "team" ? "team" : "private",
    name: String(row.name),
    description: String(row.description ?? ""),
    icon: String(row.icon ?? ""),
    configJson: String(row.configJson ?? ""),
    configVersion: Number(row.configVersion),
    revision: Number(row.revision),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

async function readDashboard(
  env: Env,
  id: string,
): Promise<DashboardRow | null> {
  const relation = dashboardRelation();
  const matching = filter(relation, eq(relation.columns.left_id, param(id)));
  const row = await db(env).first(
    compileD1Query(dashboardProjection(limit(matching, 1), true), {
      tag: "dashboards.first",
    }),
  );
  return row ? toRow(row) : null;
}

function summary(
  row: DashboardRow,
  session: EdgeSessionClaims,
  access: TeamAccess | null,
): DashboardSummary {
  const isOwner = row.ownerUserId === session.userId;
  return {
    id: row.id,
    teamId: row.teamId,
    visibility: row.visibility,
    name: row.name,
    description: row.description,
    icon: row.icon,
    ownerUserId: row.ownerUserId,
    ownerName: row.ownerName,
    isOwner,
    canEdit: isOwner,
    canDelete:
      isOwner || (row.visibility === "team" && access?.canManage === true),
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Read access: owner, or a current team member for team-visible ones. */
async function authorizeRead(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
): Promise<{ access: TeamAccess | null } | null> {
  if (row.teamId === null)
    return row.ownerUserId === session.userId ? { access: null } : null;
  const access = await teamAccess(request, env, session, row.teamId);
  if (!access) return null;
  if (row.ownerUserId !== session.userId && row.visibility !== "team")
    return null;
  return { access };
}

function sourceKey(source: DataSource): string {
  if (source.type === "site") return `site:${source.siteId}`;
  if (source.type === "team") return `team:${source.teamId}`;
  return `sites:${[...source.siteIds].sort().join(",")}`;
}

/** A stale reference is grandfathered only at its original identity.
 * Another binding cannot borrow the exemption just because the same site
 * already appears elsewhere in the dashboard. */
export function configSources(
  config: DashboardConfig,
): Map<string, DataSource> {
  const sources = new Map<string, DataSource>();
  for (const card of config.cards)
    for (const [slotId, slot] of Object.entries(card.slots)) {
      for (const binding of slot.bindings)
        sources.set(
          JSON.stringify([card.id, slotId, "binding", binding.id]),
          binding.source,
        );
      if (slot.type?.definitionId !== "calculated") continue;
      const params = calculatedParamsSchema.safeParse(slot.type.semanticParams);
      if (!params.success) continue;
      for (const [key, operand] of Object.entries(params.data.operands))
        if (operand && operand.source !== "inherit")
          sources.set(
            JSON.stringify([card.id, slotId, "operand", key]),
            operand.source,
          );
    }
  return sources;
}

/**
 * Newly added sources must be readable by the author and, for team
 * dashboards, belong to that team. Sources already saved are kept as-is so
 * a revoked site only fails its own cards instead of blocking every edit.
 */
async function validateNewSources(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  teamId: string | null,
  config: DashboardConfig,
  previous: DashboardConfig | null,
): Promise<boolean> {
  const known = previous
    ? configSources(previous)
    : new Map<string, DataSource>();
  const fresh = [...configSources(config)].flatMap(([key, source]) => {
    const existing = known.get(key);
    return existing && sourceKey(existing) === sourceKey(source)
      ? []
      : [source];
  });
  if (fresh.length === 0) return true;
  const siteIds = new Set<string>();
  const teamIds = new Set<string>();
  for (const source of fresh) {
    if (source.type === "team") teamIds.add(source.teamId);
    else if (source.type === "site") siteIds.add(source.siteId);
    else for (const siteId of source.siteIds) siteIds.add(siteId);
  }
  if (teamId !== null && [...teamIds].some((id) => id !== teamId)) return false;
  const siteTeams = new Map<string, string>();
  const ids = [...siteIds];
  for (let offset = 0; offset < ids.length; offset += D1_MAX_BOUND_PARAMETERS) {
    const sites = scan(schema.sites);
    const matching = filter(
      sites,
      inList(
        sites.columns.id,
        ids.slice(offset, offset + D1_MAX_BOUND_PARAMETERS),
      ),
    );
    const rows = await db(env).all(
      compileD1Query(
        project(matching, {
          id: matching.columns.id,
          teamId: matching.columns.team_id,
        }),
        { tag: "dashboards.sources.sites" },
      ),
    );
    for (const row of rows.results)
      if (row.id && row.teamId) siteTeams.set(row.id, row.teamId);
  }
  for (const siteId of siteIds) {
    const owner = siteTeams.get(siteId);
    if (!owner) return false;
    if (teamId !== null && owner !== teamId) return false;
    teamIds.add(owner);
  }
  const accessByTeam = new Map<string, TeamAccess | null>();
  for (const id of teamIds)
    accessByTeam.set(id, await teamAccess(request, env, session, id));
  for (const id of teamIds) if (!accessByTeam.get(id)) return false;
  for (const siteId of siteIds) {
    const access = accessByTeam.get(siteTeams.get(siteId) ?? "");
    if (
      !access ||
      (access.allowedSiteIds &&
        !canAccessMemberSite([...access.allowedSiteIds], siteId))
    )
      return false;
  }
  return true;
}

/** Shared write-time checks for complete configs. */
export function configProblem(
  config: DashboardConfig,
): DashboardErrorCode | null {
  if (incompleteCardIds(config).length > 0) return "dashboard_incomplete_card";
  if (unsupportedSizeCardIds(config).length > 0) return "invalid_dashboard";
  if (!parseBindingFilter(config.defaults.filterDsl))
    return "invalid_dashboard";
  for (const card of config.cards) {
    for (const slot of Object.values(card.slots)) {
      const type = slot.type;
      if (!type) continue;
      for (const binding of slot.bindings) {
        if (!parseBindingFilter(binding.context.filterDsl))
          return "invalid_dashboard";
        const definition = definitionsForShape(
          type.shape,
          binding.source.type,
        ).find((entry) => entry.id === type.definitionId);
        if (!definition) return "invalid_dashboard";
        if (
          type.shape === "category-series" &&
          !dimensionsFor(type.definitionId, binding.source.type).some(
            (dimension) => dimension === type.semanticParams.dimension,
          )
        )
          return "invalid_dashboard";
        if (
          definition.params?.includes("goal") &&
          (typeof binding.sourceParams.goalId !== "string" ||
            !binding.sourceParams.goalId.trim())
        )
          return "invalid_dashboard";
        if (
          definition.params?.includes("funnel") &&
          (typeof binding.sourceParams.funnelId !== "string" ||
            !binding.sourceParams.funnelId.trim())
        )
          return "invalid_dashboard";
        if (type.definitionId === "calculated") {
          const calculated = calculatedParamsSchema.safeParse(
            type.semanticParams,
          );
          if (!calculated.success) return "invalid_dashboard";
          for (const operand of Object.values(calculated.data.operands)) {
            if (!operand) continue;
            const source =
              operand.source === "inherit" ? binding.source : operand.source;
            const operandDefinition = definitionsForShape(
              type.shape,
              source.type,
            ).find((entry) => entry.id === operand.definitionId);
            if (!operandDefinition || !parseBindingFilter(operand.filterDsl))
              return "invalid_dashboard";
            if (
              operandDefinition.params?.includes("goal") &&
              !operand.goalId?.trim()
            )
              return "invalid_dashboard";
          }
        }
      }
    }
  }
  return null;
}

async function readBody(request: Request): Promise<unknown | Response> {
  const bounded = await readBoundedBody(request, MAX_BODY_BYTES);
  if (!bounded.ok)
    return fail(
      request,
      bounded.reason === "too_large" ? 413 : 400,
      bounded.reason === "too_large"
        ? "dashboard_too_large"
        : "invalid_dashboard",
    );
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bounded.bytes),
    );
  } catch {
    return fail(request, 400, "invalid_dashboard");
  }
}

export function serializeConfig(config: DashboardConfig): string | null {
  const json = JSON.stringify(config);
  return new TextEncoder().encode(json).byteLength >
    DASHBOARD_LIMITS.configBytes
    ? null
    : json;
}

function detail(
  row: DashboardRow,
  session: EdgeSessionClaims,
  access: TeamAccess | null,
): DashboardDetail | null {
  if (row.configVersion !== DASHBOARD_CONFIG_VERSION) return null;
  const parsed = parseDashboardConfig(row.configJson);
  if (!parsed.ok) return null;
  return {
    ...summary(row, session, access),
    configVersion: row.configVersion,
    config: parsed.config,
  };
}

async function list(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  url: URL,
): Promise<Response> {
  const teamId = url.searchParams.get("teamId");
  const relation = dashboardRelation();
  let access: TeamAccess | null = null;
  let visible;
  if (teamId) {
    access = await teamAccess(request, env, session, teamId);
    if (!access) return fail(request, 404, "dashboard_not_found");
    visible = filter(
      relation,
      and(
        eq(relation.columns.left_team_id, param(teamId)),
        or(
          eq(relation.columns.left_owner_user_id, param(session.userId)),
          eq(relation.columns.left_visibility, param("team")),
        ),
      ),
    );
  } else {
    visible = filter(
      relation,
      and(
        isNull(relation.columns.left_team_id),
        eq(relation.columns.left_owner_user_id, param(session.userId)),
      ),
    );
  }
  const ordered = sort(visible, [
    { expression: visible.columns.left_updated_at, direction: "DESC" },
    { expression: visible.columns.left_id, direction: "DESC" },
  ]);
  const rows = await db(env).all(
    compileD1Query(dashboardProjection(limit(ordered, MAX_LIST_ITEMS), false), {
      tag: "dashboards.all",
    }),
  );
  return jsonResponseFor(request, {
    items: rows.results.map((row) => summary(toRow(row), session, access)),
  });
}

async function create(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
): Promise<Response> {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const parsed = createDashboardInputSchema.safeParse(body);
  if (!parsed.success) return fail(request, 400, "invalid_dashboard");
  const input = parsed.data;
  if (input.teamId !== null) {
    const access = await teamAccess(request, env, session, input.teamId);
    if (!access) return fail(request, 404, "dashboard_not_found");
  }
  const problem = configProblem(input.config);
  if (problem) return fail(request, 400, problem);
  if (
    !(await validateNewSources(
      request,
      env,
      session,
      input.teamId,
      input.config,
      null,
    ))
  )
    return fail(request, 400, "dashboard_source_out_of_scope");
  const configJson = serializeConfig(input.config);
  if (configJson === null) return fail(request, 413, "dashboard_too_large");
  const id = crypto.randomUUID();
  await db(env).run(
    compileD1Mutation(
      insert(schema.dashboards, {
        id,
        owner_user_id: session.userId,
        team_id: input.teamId,
        visibility: input.visibility,
        name: input.name,
        description: input.description,
        icon: input.icon,
        config_json: configJson,
        config_version: DASHBOARD_CONFIG_VERSION,
        revision: 1,
        created_at: unixepoch(),
        updated_at: unixepoch(),
      }),
      { tag: "dashboards.insert" },
    ),
  );
  const row = await readDashboard(env, id);
  if (!row) throw new Error("dashboard was not created");
  const access = row.teamId
    ? await teamAccess(request, env, session, row.teamId)
    : null;
  return jsonResponseFor(
    request,
    { dashboard: detail(row, session, access) },
    201,
  );
}

async function patch(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  access: TeamAccess | null,
): Promise<Response> {
  if (row.ownerUserId !== session.userId)
    return fail(request, 403, "dashboard_forbidden");
  // Never downgrade a future config version through a direct PATCH.
  if (row.configVersion !== DASHBOARD_CONFIG_VERSION)
    return fail(request, 422, "invalid_dashboard");
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const parsed = updateDashboardInputSchema.safeParse(body);
  if (!parsed.success) return fail(request, 400, "invalid_dashboard");
  const input = parsed.data;
  // A revision-only request would bump the revision without any change.
  if (Object.keys(input).length < 2)
    return fail(request, 400, "invalid_dashboard");
  if (row.teamId === null && input.visibility === "team")
    return fail(request, 400, "invalid_dashboard");
  let configJson: string | undefined;
  if (input.config) {
    const problem = configProblem(input.config);
    if (problem) return fail(request, 400, problem);
    const previous = parseDashboardConfig(row.configJson);
    if (
      !(await validateNewSources(
        request,
        env,
        session,
        row.teamId,
        input.config,
        previous.ok ? previous.config : null,
      ))
    )
      return fail(request, 400, "dashboard_source_out_of_scope");
    const json = serializeConfig(input.config);
    if (json === null) return fail(request, 413, "dashboard_too_large");
    configJson = json;
  }
  const result = await db(env).run(
    compileD1Mutation(
      update(schema.dashboards, (columns) => ({
        set: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined
            ? { description: input.description }
            : {}),
          ...(input.icon !== undefined ? { icon: input.icon } : {}),
          ...(input.visibility !== undefined
            ? { visibility: input.visibility }
            : {}),
          ...(configJson !== undefined
            ? {
                config_json: configJson,
                config_version: DASHBOARD_CONFIG_VERSION,
              }
            : {}),
          revision: add(columns.revision, param(1)),
          updated_at: unixepoch(),
        },
        // Owner and revision are re-checked in the statement: a concurrent
        // save or ownership transfer turns this into a no-op, never a
        // silent overwrite.
        where: and(
          eq(columns.id, param(row.id)),
          eq(columns.owner_user_id, param(session.userId)),
          eq(columns.revision, param(input.expectedRevision)),
        ),
      })),
      { tag: "dashboards.update" },
    ),
  );
  const current = await readDashboard(env, row.id);
  if (!current) return fail(request, 404, "dashboard_not_found");
  if (Number(result.meta?.changes ?? 0) === 0) {
    if (current.ownerUserId !== session.userId)
      return fail(request, 403, "dashboard_forbidden");
    return fail(request, 409, "dashboard_revision_conflict", {
      currentRevision: current.revision,
    });
  }
  return jsonResponseFor(request, {
    dashboard: detail(current, session, access),
  });
}

async function remove(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  access: TeamAccess | null,
): Promise<Response> {
  const isOwner = row.ownerUserId === session.userId;
  const managerDelete =
    !isOwner && row.visibility === "team" && access?.canManage === true;
  if (!isOwner && !managerDelete)
    return fail(request, 403, "dashboard_forbidden");
  await db(env).run(
    compileD1Mutation(
      deleteFrom(schema.dashboards, (columns) =>
        and(
          eq(columns.id, param(row.id)),
          managerDelete
            ? eq(columns.visibility, param("team"))
            : eq(columns.owner_user_id, param(session.userId)),
        ),
      ),
      { tag: "dashboards.delete" },
    ),
  );
  return jsonResponseFor(request, { deletedId: row.id });
}

/** Private dashboard resource API (session-authenticated). */
export async function handleDashboards(
  request: Request,
  env: Env,
  input: { readonly session: EdgeSessionClaims; readonly dashboardId?: string },
): Promise<Response> {
  const { session } = input;
  const url = new URL(request.url);
  if (!input.dashboardId) {
    if (request.method === "GET") return list(request, env, session, url);
    if (request.method === "POST") return create(request, env, session);
    return na(request);
  }
  const id = input.dashboardId.trim();
  if (!/^[0-9a-f-]{36}$/i.test(id))
    return fail(request, 404, "dashboard_not_found");
  const row = await readDashboard(env, id);
  // Unreadable and missing dashboards look the same to the caller.
  const authorized = row
    ? await authorizeRead(request, env, session, row)
    : null;
  if (!row || !authorized) return fail(request, 404, "dashboard_not_found");
  if (request.method === "GET") {
    const dashboard = detail(row, session, authorized.access);
    return dashboard
      ? jsonResponseFor(request, { dashboard })
      : fail(request, 422, "invalid_dashboard");
  }
  if (request.method === "PATCH")
    return patch(request, env, session, row, authorized.access);
  if (request.method === "DELETE")
    return remove(request, env, session, row, authorized.access);
  return na(request);
}
