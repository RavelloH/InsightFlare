import { readBoundedBody } from "@/lib/api-v1/application/request-budget";
import { calculatedParamsSchema } from "@/lib/custom-dashboards/calc/formula";
import {
  acceptsCanvasCardBatchStream,
  CANVAS_CARD_BATCH_STREAM_TYPE,
  type CanvasCardBatchItem,
  type CanvasCardBatchStreamLine,
  encodeCanvasCardBatchStreamLine,
  parseCanvasCardBatchIds,
  PRIVATE_CANVAS_ADD_VISIT_CARD_VIEW,
  PRIVATE_CANVAS_CONVERSION_VIEW,
  PRIVATE_CANVAS_OBSERVED_PREVIEW_VIEW,
  PRIVATE_CANVAS_SOURCE_SAVE_VIEW,
  PRIVATE_CANVAS_VISIT_PROJECT_PREVIEW_VIEW,
  PRIVATE_CANVAS_VISIT_PROJECT_SAVE_VIEW,
} from "@/lib/custom-dashboards/contract/canvas-http";
import {
  DASHBOARD_CONFIG_VERSION,
  DASHBOARD_LIMITS,
  type DashboardConfig,
  type DataSource,
} from "@/lib/custom-dashboards/contract/config";
import {
  applyPrivateCanvasVisitProject,
  buildPrivateCanvasEventRankingCard,
  buildPrivateCanvasVisitCard,
  CANVAS_CONFIG_LIMITS,
  DASHBOARD_CONFIG_VERSION_V2,
  type DashboardConfigV2,
  dropRetiredCanvasFields,
  isDashboardConfigV2,
  keepsPrivateScopedCanvasSource,
  migrateDashboardConfigV1,
  normalizeDashboardConfig,
  normalizePrivateCanvasConfig,
  PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  privateCanvasConversionCard,
  privateCanvasEventSiteRanking,
  privateCanvasHourlyEvent,
  privateCanvasHourlyVisit,
  privateCanvasObservedHistogram,
  privateCanvasPageEventConversion,
  type PrivateCanvasPreviewCard,
  privateCanvasSourcePreviewQuery,
  privateCanvasTimeGraph,
  privateCanvasVisitProjectState,
  type PrivateScopedDashboardConfig,
  privateScopedDashboardConfigSchema,
  samePrivateCanvasSource,
  serializeDashboardConfigV2,
  withPrivateCanvasPreviewSource,
} from "@/lib/custom-dashboards/contract/config-v2";
import { definitionsForShape } from "@/lib/custom-dashboards/contract/definitions";
import {
  type DashboardErrorCode,
  type DashboardSummary,
  type DashboardVisibility,
} from "@/lib/custom-dashboards/contract/resource";
import {
  applyCanvasCardSelection,
  type CanvasDashboardDetail,
  createCanvasDashboardInputSchema,
  parseCanvasCardReference,
  parseCanvasCardSelection,
  previewCanvasCardSchema,
  privateCanvasAddVisitCardRequestSchema,
  privateCanvasObservedPreviewRequestSchema,
  privateCanvasObservedSelectionBlocked,
  privateCanvasSourcePreviewRequestSchema,
  privateCanvasSourceSaveRequestSchema,
  privateCanvasVisitProjectPreviewSchema,
  privateCanvasVisitProjectSaveSchema,
  privateScopedCanvasPreviewRequestSchema,
  updateCanvasDashboardInputSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import {
  compileCanvasVisualization,
  type VisualIssue,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  incompleteCardIds,
  unsupportedSizeCardIds,
} from "@/lib/custom-dashboards/contract/visualizations";
import {
  canvasSchemaResolvers,
  compileScopedVisitAlignmentGraph,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";
import { parseCanvasFactBrushSelection } from "@/lib/custom-dashboards/query/canvas-fact-brush";
import { dimensionsFor } from "@/lib/custom-dashboards/query/category";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import type { readPrivateCanvasCardData as ReadPrivateCanvasCardData } from "@/lib/custom-dashboards/server/canvas-private";
import type {
  CanvasCardRead,
  CanvasReadableConfig,
} from "@/lib/custom-dashboards/server/card-data";
import {
  add,
  aggregate,
  and,
  compileD1Mutation,
  compileD1Query,
  count,
  createD1DatabaseClient,
  deleteFrom,
  eq,
  filter,
  inList,
  insert,
  inSubquery,
  isNull,
  join,
  limit,
  or,
  param,
  project,
  scalar,
  scan,
  schema,
  sort,
  unixepoch,
  update,
} from "@/lib/db";
import { D1_MAX_BOUND_PARAMETERS } from "@/lib/db/d1-budget";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  assertAuthorizedEventTargetKnown,
  createEdgeTeamAnalyticsRuntime,
} from "@/lib/edge/analytics/composition/edge-runtime";
import { eventTargetFromKey } from "@/lib/edge/analytics/contract/event-identity";
import { canRankScopedSites } from "@/lib/edge/analytics/contract/operations/explore";
import { canAccessMemberSite } from "@/lib/edge/auth/member-site-access";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import {
  readTeamAccessForIdentity,
  readTeamAccessSnapshot,
  type TeamAccessGrant,
} from "@/lib/edge/auth/site-access";
import {
  currentInvocationLogger,
  errorLogData,
} from "@/lib/edge/observability/logger";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import { jsonResponseFor, na } from "@/lib/response";

/** JSON envelope overhead on top of the config byte budget. */
const MAX_BODY_BYTES = DASHBOARD_LIMITS.configBytes + 16 * 1024;
const MAX_LIST_ITEMS = 200;

type AnyDashboardConfig = DashboardConfig | DashboardConfigV2;

/** A request body with the config's retired Canvas fields dropped. */
function withoutRetiredFields(body: unknown): unknown {
  if (typeof body !== "object" || body === null || !("config" in body))
    return body;
  return { ...body, config: dropRetiredCanvasFields(body.config) };
}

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
  const readOnly =
    row.configVersion === PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION;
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
    canEdit: !readOnly && isOwner,
    canDelete:
      !readOnly &&
      (isOwner || (row.visibility === "team" && access?.canManage === true)),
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
  config: AnyDashboardConfig | PrivateScopedDashboardConfig,
): Map<string, DataSource> {
  const sources = new Map<string, DataSource>();
  if ("version" in config) {
    for (const card of config.cards) {
      for (const query of card.queries)
        sources.set(JSON.stringify([card.id, "query", query.id]), query.source);
    }
    return sources;
  }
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
  config: AnyDashboardConfig,
  previous: AnyDashboardConfig | null,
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
  return validateSourceAccess(request, env, session, teamId, fresh);
}

async function validateSourceAccess(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  teamId: string | null,
  fresh: readonly DataSource[],
): Promise<boolean> {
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

function canvasQueryConfigProblem(
  query: PrivateCanvasPreviewCard["queries"][number],
): DashboardErrorCode | null {
  if (
    !parseBindingFilter(query.context.filterDsl) ||
    (query.context.operandFilterDsl &&
      !parseBindingFilter(query.context.operandFilterDsl))
  )
    return "invalid_dashboard";
  if (query.kind === "explore") return null;
  const definition = definitionsForShape(query.shape, query.source.type).find(
    (entry) => entry.id === query.definitionId,
  );
  if (!definition) return "invalid_dashboard";
  if (
    query.shape === "category-series" &&
    !dimensionsFor(query.definitionId, query.source.type).some(
      (dimension) => dimension === query.semanticParams.dimension,
    )
  )
    return "invalid_dashboard";
  if (
    definition.params?.includes("goal") &&
    (typeof query.sourceParams.goalId !== "string" ||
      !query.sourceParams.goalId.trim())
  )
    return "invalid_dashboard";
  if (
    definition.params?.includes("funnel") &&
    (typeof query.sourceParams.funnelId !== "string" ||
      !query.sourceParams.funnelId.trim())
  )
    return "invalid_dashboard";
  return null;
}

/** Match the old checks for unchanged migrated cards. The native Canvas
 * path validates every editable query and available visualization role. */
export function canvasConfigProblem(
  config: DashboardConfigV2,
  previous?: DashboardConfigV2,
  options: {
    readonly preview?: boolean;
    readonly visualIssues?: VisualIssue[];
  } = {},
): DashboardErrorCode | null {
  if (!parseBindingFilter(config.defaults.filterDsl))
    return "invalid_dashboard";
  const previousCards = new Map(previous?.cards.map((card) => [card.id, card]));
  const layouts = [
    ...config.layout.items,
    ...Object.values(config.layout.overrides).flatMap((override) =>
      Object.entries(override?.sizes ?? {}).map(([cardId, size]) => ({
        cardId,
        size,
      })),
    ),
  ];
  for (const [cardIndex, card] of config.cards.entries()) {
    if (
      card.queries.length > CANVAS_CONFIG_LIMITS.queriesPerCard ||
      card.transforms.length > CANVAS_CONFIG_LIMITS.transformsPerCard
    )
      return "invalid_dashboard";
    const old = previousCards.get(card.id);
    if (
      previous &&
      old &&
      card.visualization.mode !== "spec" &&
      JSON.stringify(old) === JSON.stringify(card)
    ) {
      const before = [
        ...previous.layout.items
          .filter((item) => item.cardId === card.id)
          .map(({ size }) => size),
        ...Object.values(previous.layout.overrides).flatMap((override) =>
          override?.sizes[card.id] ? [override.sizes[card.id]] : [],
        ),
      ];
      if (
        layouts
          .filter((item) => item.cardId === card.id)
          .every(({ size }) => before.includes(size))
      )
        continue;
    }
    for (const query of card.queries) {
      const problem = canvasQueryConfigProblem(query);
      if (problem) return problem;
    }
    if (options.preview) continue;
    // Fields resolve from the card's static schema (the same column
    // builders reads use), so preset and spec cards alike cannot save a
    // mapping to a field their data will not have.
    const schemas = inferCanvasCardSchema(card);
    // A saved append must have compatible declarations. The partial preview
    // above still returns useful siblings if one node cannot execute.
    for (const transform of card.transforms) {
      if (transform.kind !== "union") continue;
      const result = schemas.get(transform.id);
      if (result?.status === "error") {
        options.visualIssues?.push({
          code: "FIELD_TYPE",
          path: ["cards", cardIndex, ...result.path],
          suggestion: result.message,
        });
        return "dashboard_incomplete_card";
      }
    }
    const resolvers = canvasSchemaResolvers(schemas);
    for (const { size } of layouts.filter((item) => item.cardId === card.id)) {
      const compiled = compileCanvasVisualization(
        card.visualization,
        size,
        resolvers.field,
        resolvers.kind,
      );
      if (!compiled.ok) {
        options.visualIssues?.push(
          ...compiled.issues.map((issue) => ({
            ...issue,
            path: ["cards", cardIndex, "visualization", ...issue.path],
          })),
        );
        return "dashboard_incomplete_card";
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

/** Every dashboard is read as V2; a V1 row is converted as it is read. */
function detail(
  row: DashboardRow,
  session: EdgeSessionClaims,
  access: TeamAccess | null,
): CanvasDashboardDetail | null {
  const normalized = normalizeDashboardConfig(
    row.configJson,
    row.configVersion,
  );
  if (!normalized.ok) return null;
  return {
    ...summary(row, session, access),
    configVersion: DASHBOARD_CONFIG_VERSION_V2,
    storedConfigVersion: normalized.storedVersion,
    config: normalized.config,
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
    items: rows.results.map((raw) => {
      const row = toRow(raw);
      const metadata = summary(row, session, access);
      return row.teamId &&
        row.visibility === "private" &&
        metadata.isOwner &&
        row.configVersion === PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION
        ? {
            ...metadata,
            privateScopedConfigVersion:
              PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
          }
        : metadata;
    }),
  });
}

async function create(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
): Promise<Response> {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const parsed = createCanvasDashboardInputSchema.safeParse(
    withoutRetiredFields(body),
  );
  if (!parsed.success) return fail(request, 400, "invalid_dashboard");
  const input = parsed.data;
  if (input.teamId !== null) {
    const access = await teamAccess(request, env, session, input.teamId);
    if (!access) return fail(request, 404, "dashboard_not_found");
  }
  const inputConfig = input.config;
  const inputIsV2 = isDashboardConfigV2(inputConfig);
  const visualIssues: VisualIssue[] = [];
  const problem = inputIsV2
    ? canvasConfigProblem(inputConfig, undefined, { visualIssues })
    : configProblem(inputConfig);
  if (problem)
    return fail(
      request,
      400,
      problem,
      visualIssues.length ? { issues: visualIssues } : {},
    );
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
  const config = inputIsV2
    ? inputConfig
    : migrateDashboardConfigV1(inputConfig);
  const configJson = serializeDashboardConfigV2(config);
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
        config_version: DASHBOARD_CONFIG_VERSION_V2,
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
    {
      dashboard: detail(row, session, access),
    },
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
  if (
    row.configVersion !== DASHBOARD_CONFIG_VERSION &&
    row.configVersion !== DASHBOARD_CONFIG_VERSION_V2
  )
    return fail(request, 422, "invalid_dashboard");
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const parsed = updateCanvasDashboardInputSchema.safeParse(
    withoutRetiredFields(body),
  );
  if (!parsed.success) return fail(request, 400, "invalid_dashboard");
  const input = parsed.data;
  // A revision-only request would bump the revision without any change.
  if (Object.keys(input).length < 2)
    return fail(request, 400, "invalid_dashboard");
  if (row.teamId === null && input.visibility === "team")
    return fail(request, 400, "invalid_dashboard");
  let configJson: string | undefined;
  const inputConfig = input.config;
  if (inputConfig) {
    const inputIsV2 = isDashboardConfigV2(inputConfig);
    if (!inputIsV2 && row.configVersion === DASHBOARD_CONFIG_VERSION_V2)
      return fail(request, 409, "dashboard_revision_conflict", {
        currentRevision: row.revision,
        updateRequiresConfigVersion: 2,
      });
    const previous = normalizeDashboardConfig(
      row.configJson,
      row.configVersion,
    );
    if (!previous.ok) return fail(request, 422, "invalid_dashboard");
    const next = inputIsV2
      ? inputConfig
      : migrateDashboardConfigV1(inputConfig);
    const visualIssues: VisualIssue[] = [];
    const problem = inputIsV2
      ? canvasConfigProblem(next, previous.config, { visualIssues })
      : configProblem(inputConfig);
    if (problem)
      return fail(
        request,
        400,
        problem,
        visualIssues.length ? { issues: visualIssues } : {},
      );
    if (
      !(await validateNewSources(
        request,
        env,
        session,
        row.teamId,
        next,
        previous.config,
      ))
    )
      return fail(request, 400, "dashboard_source_out_of_scope");
    const json = serializeDashboardConfigV2(next);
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
                config_version: DASHBOARD_CONFIG_VERSION_V2,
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
          eq(columns.config_version, param(row.configVersion)),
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
    if (current.configVersion !== row.configVersion)
      return fail(request, 409, "dashboard_revision_conflict");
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
  const result = await db(env).run(
    compileD1Mutation(
      deleteFrom(schema.dashboards, (columns) =>
        and(
          eq(columns.id, param(row.id)),
          eq(columns.config_version, param(row.configVersion)),
          eq(columns.revision, param(row.revision)),
          managerDelete
            ? eq(columns.visibility, param("team"))
            : eq(columns.owner_user_id, param(session.userId)),
        ),
      ),
      { tag: "dashboards.delete" },
    ),
  );
  if (Number(result.meta?.changes ?? 0) !== 1)
    return fail(request, 409, "dashboard_revision_conflict");
  return jsonResponseFor(request, { deletedId: row.id });
}

/** Same batch, same scheduler, written per item as each card settles. A
 * failure after the 200 status was sent becomes a terminal error line. */
function canvasCardBatchStream(
  readBatch: (
    onItem: (item: CanvasCardBatchItem<CanvasCardRead>) => void,
  ) => Promise<unknown>,
): Response {
  const encoder = new TextEncoder();
  const logger = currentInvocationLogger();
  let open = true;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (line: CanvasCardBatchStreamLine<CanvasCardRead>) => {
        if (open)
          controller.enqueue(
            encoder.encode(encodeCanvasCardBatchStreamLine(line)),
          );
      };
      const work = readBatch(write).then(
        () => write({ done: true }),
        (error: unknown) => {
          logger?.error("dashboards.batch_stream_failed", errorLogData(error));
          write({ done: true, error: { status: 500, code: "request_failed" } });
        },
      );
      void (logger ? logger.track(work) : work).finally(() => {
        if (!open) return;
        open = false;
        controller.close();
      });
    },
    cancel() {
      open = false;
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": `${CANVAS_CARD_BATCH_STREAM_TYPE}; charset=utf-8`,
      "cache-control": "no-store",
    },
  });
}

function canvasSelectionReadInput(
  session: EdgeSessionClaims,
  dashboardTeamId: string | null,
  config: CanvasReadableConfig,
  selection: ReturnType<typeof parseCanvasCardSelection>,
) {
  const reference = parseCanvasCardReference(selection?.reference);
  const selectedFilter = parseCanvasFactBrushSelection(selection?.filterDsl);
  if (!selection || reference === null || !selectedFilter) return null;
  return {
    session,
    dashboardTeamId,
    config: applyCanvasCardSelection(config, {
      ...selection,
      filterDsl: selectedFilter.filterDsl,
    }),
    storedDefaults: config.defaults,
    factBrush: selectedFilter.factBrush,
    timeRange: selection.timeRange,
    interval: selection.interval,
    reference,
    nowMs: appNow(),
  };
}

type SingleCanvasCardInput = Parameters<typeof ReadPrivateCanvasCardData>[2];

const privateCanvasNoStore = { "cache-control": "no-store" };

async function readSinglePrivateCanvasCard(
  request: Request,
  env: Env,
  input: SingleCanvasCardInput,
  headers?: Record<string, string>,
): Promise<Response> {
  const [{ readPrivateCanvasCardData }, { CanvasRequestWindowError }] =
    await Promise.all([
      import("@/lib/custom-dashboards/server/canvas-private"),
      import("@/lib/custom-dashboards/server/card-data"),
    ]);
  try {
    const data = await readPrivateCanvasCardData(request, env, input);
    return jsonResponseFor(request, { data }, 200, headers);
  } catch (error) {
    if (input.timeRange && error instanceof CanvasRequestWindowError)
      return fail(request, 400, error.code);
    throw error;
  }
}

async function readPrivateCanvasBatch<T extends PrivateCanvasPreviewCard>(
  request: Request,
  env: Env,
  config: { readonly cards: readonly T[] },
  cardIds: readonly string[],
  input: Omit<SingleCanvasCardInput, "card" | "scheduler">,
  mode: "portable" | "private-scoped",
): Promise<Response> {
  const [
    { readPrivateCanvasCardData, preparePrivateCanvasBatchRead },
    { readCanvasCardBatch },
  ] = await Promise.all([
    import("@/lib/custom-dashboards/server/canvas-private"),
    import("@/lib/custom-dashboards/server/canvas-card-batch"),
  ]);
  const group =
    mode === "private-scoped"
      ? preparePrivateCanvasBatchRead(
          request,
          env,
          input,
          config.cards.filter((card) => cardIds.includes(card.id)),
        )
      : undefined;
  const readBatch = (
    onItem?: (item: CanvasCardBatchItem<CanvasCardRead>) => void,
  ) =>
    readCanvasCardBatch(
      config,
      cardIds,
      (card, scheduler) =>
        readPrivateCanvasCardData(
          request,
          env,
          {
            ...input,
            card,
            visibleOnly: true,
            scheduler,
          },
          group,
        ),
      { onItem },
    );
  // Keep V2 progressive streaming as-is. The scoped read-only transport
  // returns a buffered JSON list in requested, not completion, order.
  if (
    mode === "portable" &&
    acceptsCanvasCardBatchStream(request.headers.get("accept"))
  )
    return canvasCardBatchStream(readBatch);
  const cards = await readBatch();
  return jsonResponseFor(
    request,
    { cards },
    200,
    mode === "private-scoped" ? privateCanvasNoStore : undefined,
  );
}

/** Change only the stored source property, not defaults added by the read parser. */
function replaceStoredPrivateCanvasSource(
  configJson: string,
  cardIndex: number,
  source: DataSource,
  converting: boolean,
): string | null {
  const raw: unknown = JSON.parse(configJson);
  if (
    !raw ||
    typeof raw !== "object" ||
    !("cards" in raw) ||
    !Array.isArray(raw.cards)
  )
    return null;
  const card: unknown = raw.cards[cardIndex];
  if (
    !card ||
    typeof card !== "object" ||
    !("queries" in card) ||
    !Array.isArray(card.queries) ||
    card.queries.length !== 1
  )
    return null;
  const query: unknown = card.queries[0];
  if (!query || typeof query !== "object" || !("source" in query)) return null;
  if (converting) {
    if (!("version" in raw) || raw.version !== DASHBOARD_CONFIG_VERSION_V2)
      return null;
    raw.version = PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION;
  }
  query.source = source;
  return JSON.stringify(raw);
}

async function savePrivateCanvasSource(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  teamId: string,
  saved: PrivateScopedDashboardConfig | DashboardConfigV2,
  cardId: string,
): Promise<Response> {
  const cardIndex = saved.cards.findIndex((card) => card.id === cardId);
  const card = saved.cards[cardIndex];
  if (!card) return fail(request, 404, "dashboard_not_found");
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const parsed = privateCanvasSourceSaveRequestSchema.safeParse(body);
  if (!parsed.success) return fail(request, 400, "invalid_dashboard");
  const { expectedRevision, source } = parsed.data;
  if (row.revision !== expectedRevision)
    return fail(request, 409, "dashboard_revision_conflict", {
      currentRevision: row.revision,
    });
  const previousSource = privateCanvasSourcePreviewQuery(card)?.source;
  const draft = withPrivateCanvasPreviewSource(card, source);
  const candidate = draft?.queries[0]?.source;
  if (
    !draft ||
    !candidate ||
    !previousSource ||
    (saved.version === DASHBOARD_CONFIG_VERSION_V2
      ? candidate.type === "site"
      : !keepsPrivateScopedCanvasSource(saved, cardId, candidate)) ||
    samePrivateCanvasSource(previousSource, candidate)
  )
    return fail(request, 400, "invalid_dashboard");
  if (!(await validateSourceAccess(request, env, session, teamId, [candidate])))
    return fail(request, 400, "dashboard_source_out_of_scope");
  for (const query of draft.queries) {
    const problem = canvasQueryConfigProblem(query);
    if (problem) return fail(request, 400, problem);
  }

  const configJson = replaceStoredPrivateCanvasSource(
    row.configJson,
    cardIndex,
    candidate,
    saved.version === DASHBOARD_CONFIG_VERSION_V2,
  );
  if (!configJson) return fail(request, 400, "invalid_dashboard");
  const normalized = normalizePrivateCanvasConfig(
    configJson,
    PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  );
  if (!normalized.ok)
    return normalized.reason === "too_large"
      ? fail(request, 413, "dashboard_too_large")
      : fail(request, 400, "invalid_dashboard");

  const writeGrant =
    privateCanvasEventSiteRanking(card) || privateCanvasHourlyEvent(card)
      ? await privateEventRankWriteGrant(
          request,
          env,
          session,
          teamId,
          saved,
          candidate,
          privateCanvasHourlyEvent(card)?.eventKey,
        )
      : undefined;
  if (writeGrant instanceof Response) return writeGrant;
  if (
    !(await updatePrivateScopedCanvasConfig(
      env,
      session,
      row,
      teamId,
      expectedRevision,
      configJson,
      "dashboards.private_scoped_source.update",
      writeGrant,
    ))
  )
    return fail(request, 409, "dashboard_revision_conflict");
  return jsonResponseFor(
    request,
    { revision: expectedRevision + 1 },
    200,
    privateCanvasNoStore,
  );
}

type PrivateCanvasWriteGrant = {
  readonly grant: TeamAccessGrant;
  readonly siteIds: readonly string[];
};

function currentPrivateCanvasGrant(
  userId: string,
  teamId: string,
  { grant, siteIds }: PrivateCanvasWriteGrant,
) {
  const teams = scan(schema.teams);
  const sites = scan(schema.sites);
  // Compare the exact authority that passed the canonical checks. A
  // concurrent edit to the grant may cause a conservative conflict.
  const current = (() => {
    if (grant.kind === "system-admin") {
      const users = scan(schema.users);
      const admins = filter(
        users,
        eq(users.columns.system_role, param("admin")),
      );
      return inSubquery(
        param(userId),
        project(admins, { id: admins.columns.id }),
      );
    }
    if (grant.kind === "team-owner") {
      const owned = filter(
        teams,
        eq(teams.columns.owner_user_id, param(userId)),
      );
      return inSubquery(
        param(teamId),
        project(owned, { id: owned.columns.id }),
      );
    }
    const members = scan(schema.team_members);
    const matching = filter(
      members,
      and(
        eq(members.columns.team_id, param(teamId)),
        eq(members.columns.role, param(grant.role)),
        grant.siteIdsJson === null
          ? isNull(members.columns.site_ids_json)
          : eq(members.columns.site_ids_json, param(grant.siteIdsJson)),
      ),
    );
    return inSubquery(
      param(userId),
      project(matching, { id: matching.columns.user_id }),
    );
  })();
  const sameTeam = inSubquery(
    param(teamId),
    project(teams, { id: teams.columns.id }),
  );
  if (!siteIds.length) return and(current, sameTeam);
  const sameSites = aggregate(
    filter(
      sites,
      and(
        eq(sites.columns.team_id, param(teamId)),
        inList(sites.columns.id, siteIds),
      ),
    ),
    { groupBy: {}, aggregates: { total: count() } },
  );
  return and(current, sameTeam, eq(scalar(sameSites), param(siteIds.length)));
}

/** Keep authoring actions on the existing owner, team, private format
 * and revision comparison. A failed compare never discloses the new row. */
async function updatePrivateScopedCanvasConfig(
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  teamId: string,
  expectedRevision: number,
  configJson: string,
  tag:
    | "dashboards.private_scoped_source.update"
    | "dashboards.private_visit_card.update"
    | "dashboards.private_visit_project.update"
    | "dashboards.private_canvas_card.update",
  writeGrant?: PrivateCanvasWriteGrant,
) {
  const updated = await db(env).run(
    compileD1Mutation(
      update(schema.dashboards, (columns) => ({
        set: {
          config_json: configJson,
          config_version: PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
          revision: add(columns.revision, param(1)),
          updated_at: unixepoch(),
        },
        where: and(
          eq(columns.id, param(row.id)),
          eq(columns.owner_user_id, param(session.userId)),
          eq(columns.team_id, param(teamId)),
          eq(columns.visibility, param("private")),
          eq(columns.config_version, param(row.configVersion)),
          eq(columns.revision, param(expectedRevision)),
          ...(writeGrant
            ? [
                eq(columns.config_json, param(row.configJson)),
                currentPrivateCanvasGrant(session.userId, teamId, writeGrant),
              ]
            : []),
        ),
      })),
      { tag },
    ),
  );
  return Number(updated.meta?.changes ?? 0) === 1;
}

async function privateEventRankWriteGrant(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  teamId: string,
  saved: PrivateScopedDashboardConfig | DashboardConfigV2,
  source: DataSource,
  hourlyKey?: string,
): Promise<PrivateCanvasWriteGrant | Response> {
  // The authenticated dashboard loader checked old sources, and the new source was
  // validated above. Bind every exact site and the fresh grant to the same durable CAS.
  if (source.type === "site") return fail(request, 400, "invalid_dashboard");
  const auth = await readTeamAccessSnapshot(env, teamId, session);
  const siteIds = [
    ...new Set(
      [...configSources(saved).values(), source].flatMap((s) =>
        s.type === "sites" ? s.siteIds : s.type === "site" ? [s.siteId] : [],
      ),
    ),
  ];
  const allowed = auth?.allowedSiteIds;
  if (!auth || (allowed && siteIds.some((id) => !allowed.includes(id))))
    return fail(request, 404, "dashboard_not_found");
  const selectedSites =
    source.type === "sites"
      ? source.siteIds
      : auth.allowedSiteIds?.length === 0
        ? []
        : await createEdgeTeamAnalyticsRuntime({
            env,
            teamId,
            allowedSiteIds: auth.allowedSiteIds,
          }).readAuthorizedSiteIds();
  if (hourlyKey !== undefined) {
    const target = eventTargetFromKey(hourlyKey);
    if (target === null) return fail(request, 400, "invalid_dashboard");
    try {
      await assertAuthorizedEventTargetKnown(
        env,
        teamId,
        selectedSites,
        target,
        () => request.signal.throwIfAborted(),
      );
    } catch (error) {
      if (error instanceof AnalyticsProviderDomainError) {
        const e = error.domainError;
        if (e.kind === "invalid-input")
          return fail(request, 400, "invalid_dashboard", {
            reason: "unknown_event_target",
            path: "eventKey",
          });
        if (e.kind === "not-found")
          return fail(request, 404, "dashboard_not_found");
        if (e.kind === "query-cost-exceeded")
          return fail(request, 422, "invalid_dashboard", {
            reason: "query-cost-exceeded",
          });
      }
      throw error;
    }
  } else if (!canRankScopedSites(selectedSites.length))
    return fail(request, 422, "invalid_dashboard");
  return { grant: auth.grant, siteIds };
}

async function savePrivateCanvasVisitCard(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  teamId: string,
  saved: PrivateScopedDashboardConfig,
): Promise<Response> {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const parsed = privateCanvasAddVisitCardRequestSchema.safeParse(body);
  if (!parsed.success) return fail(request, 400, "invalid_dashboard");
  const { expectedRevision, title, source } = parsed.data;
  if (row.revision !== expectedRevision)
    return fail(request, 409, "dashboard_revision_conflict", {
      currentRevision: row.revision,
    });
  if (saved.cards.length >= DASHBOARD_LIMITS.cards)
    return fail(request, 413, "dashboard_too_large");
  if (!(await validateSourceAccess(request, env, session, teamId, [source])))
    return fail(request, 400, "dashboard_source_out_of_scope");
  const cardId = crypto.randomUUID();
  const card =
    parsed.data.metric === "event.count_by_site" ||
    parsed.data.metric === "event.count_by_hour"
      ? buildPrivateCanvasEventRankingCard(
          cardId,
          title,
          source,
          parsed.data.eventKey,
          parsed.data.metric,
        )
      : buildPrivateCanvasVisitCard(cardId, title, source, parsed.data.metric);
  if (!card) return fail(request, 400, "invalid_dashboard");
  for (const query of card.queries) {
    const problem = canvasQueryConfigProblem(query);
    if (problem) return fail(request, 400, problem);
  }

  // Append to the raw document so defaults and older card/layout entries are
  // not rewritten just because the read normalizer supplies optional fields.
  const raw: unknown = JSON.parse(row.configJson);
  if (
    !raw ||
    typeof raw !== "object" ||
    !("cards" in raw) ||
    !Array.isArray(raw.cards) ||
    !("layout" in raw) ||
    !raw.layout ||
    typeof raw.layout !== "object" ||
    !("items" in raw.layout) ||
    !Array.isArray(raw.layout.items)
  )
    return fail(request, 400, "invalid_dashboard");
  raw.cards.push(card);
  raw.layout.items.push({
    cardId,
    size:
      parsed.data.metric === "event.count_by_site" ||
      parsed.data.metric === "event.count_by_hour"
        ? "bigCube"
        : "cube",
  });
  const configJson = JSON.stringify(raw);
  const valid = normalizePrivateCanvasConfig(
    configJson,
    PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  );
  if (!valid.ok)
    return valid.reason === "too_large"
      ? fail(request, 413, "dashboard_too_large")
      : fail(request, 400, "invalid_dashboard");
  const writeGrant =
    parsed.data.metric === "event.count_by_site" ||
    parsed.data.metric === "event.count_by_hour"
      ? await privateEventRankWriteGrant(
          request,
          env,
          session,
          teamId,
          saved,
          source,
          parsed.data.metric === "event.count_by_hour"
            ? parsed.data.eventKey
            : undefined,
        )
      : undefined;
  if (writeGrant instanceof Response) return writeGrant;
  if (
    !(await updatePrivateScopedCanvasConfig(
      env,
      session,
      row,
      teamId,
      expectedRevision,
      configJson,
      "dashboards.private_visit_card.update",
      writeGrant,
    ))
  )
    return fail(request, 409, "dashboard_revision_conflict");
  return jsonResponseFor(
    request,
    { cardId, revision: expectedRevision + 1 },
    200,
    privateCanvasNoStore,
  );
}

function privateScopedCanvasCardId(params: URLSearchParams): string | null {
  const id = params.get("cardId");
  return id &&
    params.getAll("cardId").length === 1 &&
    /^[A-Za-z0-9_-]{1,64}$/.test(id)
    ? id
    : null;
}

/** The caller reaches this only after the stored V3 owner, tenant, and
 * original full source selection are authenticated. Input cannot swap a source. */
async function editPrivateCanvasVisitProject(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  teamId: string,
  saved: PrivateScopedDashboardConfig,
  cardId: string,
) {
  const cardIndex = saved.cards.findIndex((card) => card.id === cardId);
  const before = saved.cards[cardIndex];
  if (!before) return fail(request, 404, "dashboard_not_found");
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const preview =
    request.method === "POST"
      ? privateCanvasVisitProjectPreviewSchema.safeParse(body)
      : null;
  const parsed = preview ?? privateCanvasVisitProjectSaveSchema.safeParse(body);
  if (!parsed.success) return fail(request, 400, "invalid_dashboard");
  const { expectedRevision, project } = parsed.data;
  if (expectedRevision !== row.revision)
    return fail(request, 409, "dashboard_revision_conflict", {
      currentRevision: row.revision,
    });
  const card = applyPrivateCanvasVisitProject(before, project);
  if (!card || card.visualization.mode !== "preset")
    return fail(request, 422, "invalid_dashboard");
  if (preview?.success) {
    const input = canvasSelectionReadInput(
      session,
      teamId,
      saved,
      preview.data,
    );
    if (!input) return fail(request, 400, "invalid_dashboard");
    return readSinglePrivateCanvasCard(
      request,
      env,
      { ...input, card, allowScopedExplore: true },
      privateCanvasNoStore,
    );
  }
  if (
    !project ||
    JSON.stringify(project) ===
      JSON.stringify(privateCanvasVisitProjectState(before)?.project)
  )
    return fail(request, 400, "invalid_dashboard");

  // Preserve the unnormalized document values outside this
  // card's transform and its single metric binding.
  const raw: unknown = JSON.parse(row.configJson);
  if (
    !raw ||
    typeof raw !== "object" ||
    !("cards" in raw) ||
    !Array.isArray(raw.cards)
  )
    return fail(request, 400, "invalid_dashboard");
  const target: unknown = raw.cards[cardIndex];
  if (
    !target ||
    typeof target !== "object" ||
    !("id" in target) ||
    target.id !== cardId ||
    !("visualization" in target) ||
    !target.visualization ||
    typeof target.visualization !== "object"
  )
    return fail(request, 400, "invalid_dashboard");
  raw.cards[cardIndex] = {
    ...target,
    transforms: card.transforms,
    visualization: {
      ...target.visualization,
      bindings: card.visualization.bindings,
    },
  };
  const configJson = JSON.stringify(raw);
  const valid = normalizePrivateCanvasConfig(
    configJson,
    PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  );
  if (!valid.ok)
    return valid.reason === "too_large"
      ? fail(request, 413, "dashboard_too_large")
      : fail(request, 400, "invalid_dashboard");
  if (
    !(await updatePrivateScopedCanvasConfig(
      env,
      session,
      row,
      teamId,
      expectedRevision,
      configJson,
      "dashboards.private_visit_project.update",
    ))
  )
    return fail(request, 409, "dashboard_revision_conflict");
  return jsonResponseFor(
    request,
    { revision: expectedRevision + 1 },
    200,
    privateCanvasNoStore,
  );
}

const privateScopedCanvasDataDraft =
  privateScopedCanvasPreviewRequestSchema.extend({
    expectedRevision:
      privateCanvasSourceSaveRequestSchema.shape.expectedRevision,
  });

const privateScopedCanvasDataSave = privateScopedCanvasDataDraft.pick({
  expectedRevision: true,
  draftCard: true,
});

/** The same closed graph may be previewed or saved through the private
 * owner card selector. A preview never issues a Dashboard UPDATE. */
async function editPrivateScopedCanvasData(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  teamId: string,
  saved: PrivateScopedDashboardConfig,
  cardId: string,
): Promise<Response> {
  const before = saved.cards.find(({ id }) => id === cardId);
  if (!before) return fail(request, 404, "dashboard_not_found");
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const saving = request.method === "PATCH";
  // Whole-dashboard replacement is not supported by the private card
  // selector. Keep that distinct from a malformed single-card draft.
  if (
    typeof body === "object" &&
    body !== null &&
    "config" in body &&
    !("draftCard" in body)
  )
    return fail(request, 422, "invalid_dashboard");
  const parsed = (
    saving ? privateScopedCanvasDataSave : privateScopedCanvasDataDraft
  ).safeParse(body);
  if (!parsed.success) return fail(request, 400, "invalid_dashboard");
  const { expectedRevision, draftCard, ...selection } = parsed.data;
  if (expectedRevision !== row.revision)
    return fail(request, 409, "dashboard_revision_conflict", {
      currentRevision: row.revision,
    });
  if (draftCard.id !== before.id)
    return fail(request, 400, "invalid_dashboard");

  const timeGrid = privateCanvasTimeGraph(draftCard);
  if (timeGrid) {
    const original = before.queries[0],
      authored = privateCanvasVisitProjectState(before);
    if (
      (!privateCanvasTimeGraph(before) &&
        !privateCanvasHourlyVisit(before) &&
        (!authored || authored.project !== null)) ||
      !original ||
      original.id !== timeGrid.query.id ||
      !samePrivateCanvasSource(original.source, timeGrid.query.source) ||
      before.title !== draftCard.title ||
      before.description !== draftCard.description
    )
      return fail(request, 422, "invalid_dashboard");
  }
  const conversion = privateCanvasPageEventConversion(draftCard);
  if (conversion) {
    const original = before.queries[0],
      ordinary = privateCanvasVisitProjectState(before);
    if (
      (!privateCanvasPageEventConversion(before) &&
        (!ordinary || ordinary.project !== null)) ||
      !original ||
      original.id !== conversion.id ||
      !samePrivateCanvasSource(original.source, conversion.source) ||
      before.title !== draftCard.title ||
      before.description !== draftCard.description
    )
      return fail(request, 422, "invalid_dashboard");
  }
  const observed = privateCanvasObservedHistogram(draftCard);
  if (observed) {
    const savedObserved = privateCanvasObservedHistogram(before);
    const beforeProject = privateCanvasVisitProjectState(before);
    const original = before.queries[0];
    if (
      (!savedObserved && (!beforeProject || beforeProject.project !== null)) ||
      !original ||
      original.id !== observed.id ||
      !samePrivateCanvasSource(original.source, observed.source) ||
      before.title !== draftCard.title ||
      before.description !== draftCard.description
    )
      return fail(request, 422, "invalid_dashboard");
  }
  const alignment =
    observed || conversion || timeGrid
      ? null
      : compileScopedVisitAlignmentGraph(draftCard);
  if (!observed && !conversion && !timeGrid && !alignment?.ok)
    return fail(request, 422, "invalid_dashboard");
  // A valid target is not evidence of an allowed transition from the saved
  // card. The ordinary difference editor starts only with scoped Views (with
  // or without Project), or a previously accepted two-source Views graph.
  if (
    alignment?.ok &&
    !privateCanvasVisitProjectState(before) &&
    !compileScopedVisitAlignmentGraph(before).ok
  )
    return fail(request, 422, "invalid_dashboard");
  const candidate = privateScopedDashboardConfigSchema.safeParse({
    ...saved,
    cards: saved.cards.map((card) =>
      card.id === before.id ? draftCard : card,
    ),
  });
  if (!candidate.success) return fail(request, 422, "invalid_dashboard");
  for (const query of draftCard.queries) {
    const problem = canvasQueryConfigProblem(query);
    if (problem) return fail(request, 400, problem);
  }
  if (
    !(await validateSourceAccess(
      request,
      env,
      session,
      teamId,
      draftCard.queries.map(({ source }) => source),
    ))
  )
    return fail(request, 400, "dashboard_source_out_of_scope");
  if (saving)
    return savePrivateScopedCanvasData(
      request,
      env,
      session,
      row,
      teamId,
      saved,
      candidate.data,
      before,
      draftCard,
      expectedRevision,
    );
  const input = canvasSelectionReadInput(
    session,
    teamId,
    candidate.data,
    selection,
  );
  if (!input) return fail(request, 400, "invalid_dashboard");
  if (input.reference || input.factBrush)
    return fail(request, 422, "invalid_dashboard");

  if (observed || conversion || timeGrid) {
    const { readPrivateCanvasCardData } = await import("./canvas-private");
    // Do not expose a draft after a concurrent edit or ownership change.
    let data: CanvasCardRead;
    try {
      data = await readPrivateCanvasCardData(request, env, {
        ...input,
        card: draftCard,
        allowScopedExplore: true,
        shareScopedBudget: true,
      });
    } catch (error) {
      const { CanvasRequestWindowError } = await import("./card-data");
      if (error instanceof CanvasRequestWindowError)
        return fail(request, 400, error.code);
      throw error;
    }
    const stale = await unchangedOwnerPreview(
      request,
      env,
      session,
      row,
      teamId,
      expectedRevision,
    );
    return (
      stale ?? jsonResponseFor(request, { data }, 200, privateCanvasNoStore)
    );
  }

  const [
    { readPrivateCanvasVisitAlignmentProof },
    { CanvasRequestWindowError, DASHBOARD_CARD_QUERY_LIMIT },
  ] = await Promise.all([
    import("@/lib/custom-dashboards/server/canvas-private"),
    import("@/lib/custom-dashboards/server/card-data"),
  ]);
  try {
    const result = await readPrivateCanvasVisitAlignmentProof(request, env, {
      ...input,
      config: { ...candidate.data, defaults: input.config.defaults },
      cardId,
    });
    if (!result.ok && "issue" in result)
      return fail(request, 422, "invalid_dashboard");

    // A concurrent edit can finish while the fact reads are in flight. Don't
    // publish the draft after the row's owner, scope, format or revision moves.
    const stale = await unchangedOwnerPreview(
      request,
      env,
      session,
      row,
      teamId,
      expectedRevision,
    );
    if (stale) return stale;
    const queries: CanvasCardRead["queries"] = draftCard.queries.map(
      ({ id }) => {
        if (!result.ok)
          return { queryId: id, status: "error", code: result.code };
        const fact = result.datasets.find((dataset) => dataset.id === id);
        return fact
          ? { queryId: id, status: "ok", current: fact }
          : { queryId: id, status: "error", code: "data-unavailable" };
      },
    );
    const available =
      result.ok && queries.every(({ status }) => status === "ok");
    const data: CanvasCardRead = {
      cardId,
      status: available ? "ok" : "unavailable",
      queries,
      datasets: available && result.ok ? result.datasets : [],
      referenceDatasets: [],
      transformIssues: [],
      queriesExecuted: result.ok ? draftCard.queries.length : 0,
      queryLimit: DASHBOARD_CARD_QUERY_LIMIT,
    };
    return jsonResponseFor(request, { data }, 200, privateCanvasNoStore);
  } catch (error) {
    if (error instanceof CanvasRequestWindowError)
      return fail(request, 400, error.code);
    throw error;
  }
}

async function unchangedOwnerPreview(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  teamId: string,
  expectedRevision: number,
): Promise<Response | null> {
  const current = await readDashboard(env, row.id);
  if (
    !current ||
    current.ownerUserId !== session.userId ||
    current.teamId !== teamId ||
    current.visibility !== "private" ||
    current.configVersion !== PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION
  )
    return fail(request, 404, "dashboard_not_found");
  if (
    current.revision !== expectedRevision ||
    current.configJson !== row.configJson
  )
    return fail(request, 409, "dashboard_revision_conflict", {
      currentRevision: current.revision,
    });

  return null;
}

async function savePrivateScopedCanvasData(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  teamId: string,
  saved: PrivateScopedDashboardConfig,
  candidate: PrivateScopedDashboardConfig,
  before: PrivateCanvasPreviewCard,
  card: PrivateCanvasPreviewCard,
  expectedRevision: number,
): Promise<Response> {
  if (
    (!privateCanvasVisitProjectState(before) &&
      !privateCanvasObservedHistogram(before) &&
      !privateCanvasPageEventConversion(before) &&
      !privateCanvasTimeGraph(before) &&
      !privateCanvasHourlyVisit(before) &&
      !compileScopedVisitAlignmentGraph(before).ok) ||
    card.title !== before.title ||
    card.description !== before.description
  )
    return fail(request, 422, "invalid_dashboard");

  const { layout } = saved;
  const sizes = [
    ...layout.items
      .filter(({ cardId }) => cardId === card.id)
      .map(({ size }) => size),
    ...Object.values(layout.overrides).flatMap((override) => {
      const size = override?.sizes[card.id];
      return size ? [size] : [];
    }),
  ];
  const resolvers = canvasSchemaResolvers(inferCanvasCardSchema(card));
  if (
    !sizes.length ||
    sizes.some(
      (size) =>
        !compileCanvasVisualization(
          card.visualization,
          size,
          resolvers.field,
          resolvers.kind,
        ).ok,
    )
  )
    return fail(request, 422, "dashboard_incomplete_card");

  // Keep the raw stored metadata, layout and all unrelated cards intact.
  const raw: unknown = JSON.parse(row.configJson);
  if (
    !raw ||
    typeof raw !== "object" ||
    !("cards" in raw) ||
    !Array.isArray(raw.cards)
  )
    return fail(request, 422, "invalid_dashboard");
  const index = saved.cards.findIndex(({ id }) => id === card.id);
  const target: unknown = raw.cards[index];
  if (
    !target ||
    typeof target !== "object" ||
    !("id" in target) ||
    target.id !== card.id
  )
    return fail(request, 422, "invalid_dashboard");
  raw.cards[index] = {
    ...target,
    queries: card.queries,
    transforms: card.transforms,
    visualization: card.visualization,
  };
  const configJson = JSON.stringify(raw);
  const checked = normalizePrivateCanvasConfig(
    configJson,
    PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  );
  if (!checked.ok)
    return checked.reason === "too_large"
      ? fail(request, 413, "dashboard_too_large")
      : fail(request, 422, "invalid_dashboard");

  const sources = [
    ...configSources(saved).values(),
    ...configSources(candidate).values(),
  ];
  const scopedSites = [
    ...new Set(
      sources.flatMap((source) =>
        source.type === "site"
          ? [source.siteId]
          : source.type === "sites"
            ? source.siteIds
            : [],
      ),
    ),
  ];
  const access = await readTeamAccessSnapshot(env, teamId, session);
  const allowedSiteIds = access?.allowedSiteIds;
  if (
    !access ||
    sources.some(
      (source) => source.type === "team" && source.teamId !== teamId,
    ) ||
    (allowedSiteIds &&
      scopedSites.some(
        (siteId) => !canAccessMemberSite(allowedSiteIds, siteId),
      ))
  )
    return fail(request, 404, "dashboard_not_found");

  if (
    !(await updatePrivateScopedCanvasConfig(
      env,
      session,
      row,
      teamId,
      expectedRevision,
      configJson,
      "dashboards.private_canvas_card.update",
      { grant: access.grant, siteIds: scopedSites },
    ))
  )
    return fail(request, 409, "dashboard_revision_conflict");
  return jsonResponseFor(
    request,
    { revision: expectedRevision + 1 },
    200,
    privateCanvasNoStore,
  );
}

/** Only the version-aware owner path can read, preview or edit scoped cards.
 * Never expose this stored format to V1 or V2 clients. */
async function readPrivateScopedDashboard(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  access: TeamAccess | null,
  params: URLSearchParams,
): Promise<Response> {
  const { teamId } = row;
  if (
    !teamId ||
    !access ||
    row.visibility !== "private" ||
    row.ownerUserId !== session.userId
  )
    return fail(request, 404, "dashboard_not_found");

  const version = String(PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION);
  const view = params.get("view");
  const read =
    request.method === "GET" &&
    (view === null || view === "data" || view === "data-batch");
  const dataEdit =
    (request.method === "POST" || request.method === "PATCH") &&
    view === "data";
  const sourcePreview = request.method === "POST" && view === "source-preview";
  const observedPreview =
    request.method === "POST" && view === PRIVATE_CANVAS_OBSERVED_PREVIEW_VIEW;
  const sourceSave =
    request.method === "PATCH" && view === PRIVATE_CANVAS_SOURCE_SAVE_VIEW;
  const visitCardAdd =
    request.method === "PATCH" && view === PRIVATE_CANVAS_ADD_VISIT_CARD_VIEW;
  const visitProject =
    (request.method === "POST" &&
      view === PRIVATE_CANVAS_VISIT_PROJECT_PREVIEW_VIEW) ||
    (request.method === "PATCH" &&
      view === PRIVATE_CANVAS_VISIT_PROJECT_SAVE_VIEW);
  if (
    (!read &&
      !dataEdit &&
      !sourcePreview &&
      !sourceSave &&
      !observedPreview &&
      !visitCardAdd &&
      !visitProject) ||
    params.getAll("configVersion").length !== 1 ||
    params.get("configVersion") !== version ||
    params.getAll("view").length > 1
  )
    return fail(request, 422, "invalid_dashboard");

  const saved = normalizePrivateCanvasConfig(row.configJson, row.configVersion);
  if (!saved.ok || saved.kind !== "private-scoped")
    return fail(request, 422, "invalid_dashboard");
  if (
    !(await validateSourceAccess(request, env, session, teamId, [
      ...configSources(saved.config).values(),
    ]))
  )
    return fail(request, 404, "dashboard_not_found");

  if (dataEdit) {
    const cardId = privateScopedCanvasCardId(params);
    const response = cardId
      ? await editPrivateScopedCanvasData(
          request,
          env,
          session,
          row,
          teamId,
          saved.config,
          cardId,
        )
      : fail(request, 400, "invalid_dashboard");
    response.headers.set("cache-control", "no-store");
    return response;
  }

  if (visitProject) {
    const cardId = privateScopedCanvasCardId(params);
    return cardId
      ? editPrivateCanvasVisitProject(
          request,
          env,
          session,
          row,
          teamId,
          saved.config,
          cardId,
        )
      : fail(request, 400, "invalid_dashboard");
  }

  if (visitCardAdd) {
    if (params.has("cardId")) return fail(request, 400, "invalid_dashboard");
    return savePrivateCanvasVisitCard(
      request,
      env,
      session,
      row,
      teamId,
      saved.config,
    );
  }

  if (observedPreview) {
    if (params.has("cardId")) return fail(request, 400, "invalid_dashboard");
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const preview = privateCanvasObservedPreviewRequestSchema.safeParse(body);
    if (!preview.success) return fail(request, 400, "invalid_dashboard");
    if (
      privateCanvasObservedSelectionBlocked(preview.data, saved.config.defaults)
    )
      return fail(request, 422, "dashboard_observed_preview_incompatible");
    if (
      !(await validateSourceAccess(request, env, session, teamId, [
        preview.data.source,
      ]))
    )
      return fail(request, 404, "dashboard_not_found");
    const { readPrivateCanvasObservedPreview } =
      await import("./canvas-private");
    try {
      const result = await readPrivateCanvasObservedPreview(
        request,
        env,
        session,
        teamId,
        preview.data,
      );
      return result
        ? jsonResponseFor(request, { data: result }, 200, privateCanvasNoStore)
        : fail(request, 404, "dashboard_not_found");
    } catch (error) {
      if (!(error instanceof AnalyticsProviderDomainError)) throw error;
      if (error.domainError.kind === "not-found")
        return fail(request, 404, "dashboard_not_found");
      if (error.domainError.kind === "invalid-input")
        return fail(request, 400, "invalid_dashboard");
      if (error.domainError.kind === "query-cost-exceeded")
        return fail(request, 422, "dashboard_observed_preview_out_of_budget");
      throw error;
    }
  }

  if (sourceSave) {
    const cardId = privateScopedCanvasCardId(params);
    return cardId
      ? savePrivateCanvasSource(
          request,
          env,
          session,
          row,
          teamId,
          saved.config,
          cardId,
        )
      : fail(request, 400, "invalid_dashboard");
  }

  if (sourcePreview) {
    const cardId = privateScopedCanvasCardId(params);
    if (!cardId) return fail(request, 400, "invalid_dashboard");
    const savedCard = saved.config.cards.find((card) => card.id === cardId);
    if (!savedCard) return fail(request, 404, "dashboard_not_found");
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const preview = privateCanvasSourcePreviewRequestSchema.safeParse(body);
    if (!preview.success) return fail(request, 400, "invalid_dashboard");
    const { source, ...selection } = preview.data;
    const card = withPrivateCanvasPreviewSource(savedCard, source);
    const input = canvasSelectionReadInput(
      session,
      teamId,
      saved.config,
      selection,
    );
    if (!card || !input) return fail(request, 400, "invalid_dashboard");
    if (!(await validateSourceAccess(request, env, session, teamId, [source])))
      return fail(request, 400, "dashboard_source_out_of_scope");
    for (const query of card.queries) {
      const problem = canvasQueryConfigProblem(query);
      if (problem) return fail(request, 400, problem);
    }
    return readSinglePrivateCanvasCard(
      request,
      env,
      { ...input, card, allowScopedExplore: source.type !== "site" },
      privateCanvasNoStore,
    );
  }

  if (view === null) {
    const dashboard = {
      ...summary(row, session, access),
      configVersion: saved.storedVersion,
      storedConfigVersion: saved.storedVersion,
      config: saved.config,
    };
    return jsonResponseFor(request, { dashboard }, 200, privateCanvasNoStore);
  }

  const input = canvasSelectionReadInput(
    session,
    teamId,
    saved.config,
    parseCanvasCardSelection(params),
  );
  if (!input) return fail(request, 400, "invalid_dashboard");
  const cardId =
    view === "data-batch" ? null : privateScopedCanvasCardId(params);
  const cardIds =
    view === "data-batch"
      ? parseCanvasCardBatchIds(params, "3")
      : cardId
        ? [cardId]
        : null;
  if (!cardIds) return fail(request, 400, "invalid_dashboard");
  // Only this owner's selected, stored graph activates joint accounting.
  // Preserve the existing card executor and the whole response contract.
  const shareScopedBudget = saved.config.cards.some(
    (card) =>
      cardIds.includes(card.id) &&
      (Boolean(
        privateCanvasEventSiteRanking(card) || privateCanvasHourlyEvent(card),
      ) ||
        Boolean(privateCanvasObservedHistogram(card)) ||
        Boolean(privateCanvasPageEventConversion(card)) ||
        Boolean(privateCanvasTimeGraph(card)) ||
        (card.queries.length === 2 &&
          card.transforms.some((node) => node.kind === "align") &&
          compileScopedVisitAlignmentGraph(card).ok)),
  );
  const selected = { ...input, allowScopedExplore: true, shareScopedBudget };
  if (view === "data-batch")
    return readPrivateCanvasBatch(
      request,
      env,
      saved.config,
      cardIds,
      selected,
      "private-scoped",
    );

  const card = saved.config.cards.find((entry) => entry.id === cardId);
  if (!card) return fail(request, 404, "dashboard_not_found");
  return readSinglePrivateCanvasCard(
    request,
    env,
    { ...selected, card },
    privateCanvasNoStore,
  );
}

async function canvasCardData(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  row: DashboardRow,
  params: URLSearchParams,
): Promise<Response> {
  const isBatch = params.get("view") === "data-batch";
  const batchIds = isBatch ? parseCanvasCardBatchIds(params) : null;
  const cardId = params.get("cardId");
  if (
    isBatch
      ? request.method !== "GET" || !batchIds
      : !cardId ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(cardId) ||
        params.getAll("cardId").length !== 1
  )
    return fail(request, 400, "invalid_dashboard");
  const saved = normalizeDashboardConfig(row.configJson, row.configVersion);
  if (!saved.ok) return fail(request, 422, "invalid_dashboard");
  let config = saved.config;
  let scopedDraftCard: PrivateCanvasPreviewCard | undefined;
  let ownerDraftNativeReads = false;
  let selection = parseCanvasCardSelection(params);
  if (request.method === "POST") {
    if (row.ownerUserId !== session.userId)
      return fail(request, 403, "dashboard_forbidden");
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const preview = previewCanvasCardSchema.safeParse(
      withoutRetiredFields(body),
    );
    if (preview.success) {
      const { config: draft, ...draftSelection } = preview.data;
      const problem = canvasConfigProblem(draft, saved.config, {
        preview: true,
      });
      if (problem) return fail(request, 400, problem);
      if (
        !(await validateNewSources(
          request,
          env,
          session,
          row.teamId,
          draft,
          saved.config,
        ))
      )
        return fail(request, 400, "dashboard_source_out_of_scope");
      config = draft;
      selection = draftSelection;
      ownerDraftNativeReads =
        row.visibility === "private" &&
        row.teamId !== null &&
        row.configVersion === DASHBOARD_CONFIG_VERSION_V2;
    } else {
      const scopedPreview =
        privateScopedCanvasPreviewRequestSchema.safeParse(body);
      if (!scopedPreview.success || scopedPreview.data.draftCard.id !== cardId)
        return fail(request, 400, "invalid_dashboard");
      const { draftCard, ...draftSelection } = scopedPreview.data;
      // Event counts activate only through explicit V2 owner conversion
      // and the version-aware saved/source-preview path, not a draft payload.
      const hasScopedVisit = draftCard.queries.some(
        (query) =>
          query.kind === "explore" &&
          query.definition.source === "visit" &&
          query.source.type !== "site",
      );
      if (
        !hasScopedVisit ||
        !parseBindingFilter(saved.config.defaults.filterDsl)
      )
        return fail(request, 400, "invalid_dashboard");
      for (const query of draftCard.queries) {
        const problem = canvasQueryConfigProblem(query);
        if (problem) return fail(request, 400, problem);
        if (
          query.kind === "explore" &&
          query.source.type === "sites" &&
          row.teamId === null
        )
          return fail(request, 400, "dashboard_source_out_of_scope");
      }
      if (
        !(await validateSourceAccess(
          request,
          env,
          session,
          row.teamId,
          draftCard.queries.map((query) => query.source),
        ))
      )
        return fail(request, 400, "dashboard_source_out_of_scope");
      scopedDraftCard = draftCard;
      selection = draftSelection;
    }
  }
  const base = canvasSelectionReadInput(session, row.teamId, config, selection);
  if (!base) return fail(request, 400, "invalid_dashboard");
  // Every concrete source is authorized again by the host on this request.
  const input = { ...base, allowScopedExplore: true };
  if (batchIds)
    return readPrivateCanvasBatch(
      request,
      env,
      config,
      batchIds,
      input,
      "portable",
    );
  const card =
    scopedDraftCard ?? config.cards.find((entry) => entry.id === cardId);
  if (!card) return fail(request, 404, "dashboard_not_found");
  return readSinglePrivateCanvasCard(request, env, {
    ...input,
    card,
    visibleOnly: request.method === "GET",
    ownerDraftNativeReads,
  });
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
  if (row.configVersion === PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION)
    return readPrivateScopedDashboard(
      request,
      env,
      session,
      row,
      authorized.access,
      url.searchParams,
    );
  const params = url.searchParams;
  if (
    request.method === "PATCH" &&
    params.getAll("view").includes("data") &&
    params
      .getAll("configVersion")
      .includes(String(PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION))
  )
    return fail(request, 422, "invalid_dashboard");
  // A private authoring PATCH must not enter either the normal portable
  // update or a conversion branch, even with another selector appended.
  if (
    (request.method === "PATCH" || request.method === "POST") &&
    params
      .getAll("view")
      .some(
        (view) =>
          view === PRIVATE_CANVAS_ADD_VISIT_CARD_VIEW ||
          view === PRIVATE_CANVAS_VISIT_PROJECT_PREVIEW_VIEW ||
          view === PRIVATE_CANVAS_VISIT_PROJECT_SAVE_VIEW,
      )
  )
    return fail(request, 422, "invalid_dashboard");
  if (params.getAll("view").includes(PRIVATE_CANVAS_CONVERSION_VIEW)) {
    if (
      row.configVersion !== DASHBOARD_CONFIG_VERSION_V2 ||
      request.method !== "PATCH" ||
      params.getAll("view").length !== 1 ||
      params.getAll("configVersion").length !== 1 ||
      params.get("configVersion") !==
        String(PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION)
    )
      return fail(request, 422, "invalid_dashboard");
    if (
      !row.teamId ||
      !authorized.access ||
      row.visibility !== "private" ||
      row.ownerUserId !== session.userId
    )
      return fail(request, 404, "dashboard_not_found");
    const current = normalizeDashboardConfig(row.configJson, row.configVersion);
    const cardId = privateScopedCanvasCardId(params);
    if (
      !current.ok ||
      !cardId ||
      privateCanvasConversionCard(current.config)?.card.id !== cardId
    )
      return fail(request, 400, "invalid_dashboard");
    if (
      !(await validateSourceAccess(request, env, session, row.teamId, [
        ...configSources(current.config).values(),
      ]))
    )
      return fail(request, 404, "dashboard_not_found");
    return savePrivateCanvasSource(
      request,
      env,
      session,
      row,
      row.teamId,
      current.config,
      cardId,
    );
  }
  // The explicit private source selector must not fall back to V1/V2 PATCH.
  if (url.searchParams.getAll("view").includes(PRIVATE_CANVAS_SOURCE_SAVE_VIEW))
    return fail(request, 422, "invalid_dashboard");
  if (
    (url.searchParams.get("view") === "data" &&
      (request.method === "GET" || request.method === "POST")) ||
    url.searchParams.get("view") === "data-batch"
  )
    return canvasCardData(request, env, session, row, url.searchParams);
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
