import type { ColumnRef } from "@/lib/analytics/dataset";
import { readBoundedBody } from "@/lib/api-v1/application/request-budget";
import { calculatedParamsSchema } from "@/lib/custom-dashboards/calc/formula";
import {
  acceptsCanvasCardBatchStream,
  CANVAS_CARD_BATCH_STREAM_TYPE,
  type CanvasCardBatchItem,
  type CanvasCardBatchStreamLine,
  encodeCanvasCardBatchStreamLine,
  parseCanvasCardBatchIds,
} from "@/lib/custom-dashboards/contract/canvas-http";
import {
  DASHBOARD_CONFIG_VERSION,
  DASHBOARD_LIMITS,
  type DashboardConfig,
  type DataSource,
  parseDashboardConfig,
} from "@/lib/custom-dashboards/contract/config";
import {
  CANVAS_CONFIG_LIMITS,
  DASHBOARD_CONFIG_VERSION_V2,
  type DashboardCardV2,
  type DashboardConfigV2,
  isDashboardConfigV2,
  migrateDashboardConfigV1,
  normalizeDashboardConfig,
  projectLegacyDashboardCard,
  projectLegacyDashboardConfig,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import { definitionsForShape } from "@/lib/custom-dashboards/contract/definitions";
import {
  type DashboardDetail,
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
  updateCanvasDashboardInputSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import {
  compileCanvasVisualization,
  type ResolvedVisualField,
  type VisualIssue,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  incompleteCardIds,
  unsupportedSizeCardIds,
} from "@/lib/custom-dashboards/contract/visualizations";
import { canvasExploreColumns } from "@/lib/custom-dashboards/query/canvas-explore-dataset";
import { parseCanvasFactBrushSelection } from "@/lib/custom-dashboards/query/canvas-fact-brush";
import { dimensionsFor } from "@/lib/custom-dashboards/query/category";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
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
import {
  eventExploreColumns,
  visitExploreColumns,
} from "@/lib/edge/analytics/contract/event-explore-presentation";
import { normalizeExploreEventTarget } from "@/lib/edge/analytics/contract/operations/explore";
import { canAccessMemberSite } from "@/lib/edge/auth/member-site-access";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import { readTeamAccessForIdentity } from "@/lib/edge/auth/site-access";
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

function wantsCanvasConfig(request: Request): boolean {
  return new URL(request.url).searchParams.get("configVersion") === "2";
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
  config: AnyDashboardConfig,
): Map<string, DataSource> {
  const sources = new Map<string, DataSource>();
  if (isDashboardConfigV2(config)) {
    for (const card of config.cards) {
      for (const query of card.queries)
        sources.set(JSON.stringify([card.id, "query", query.id]), query.source);
      for (const [slotId, slot] of Object.entries(card.legacy?.slots ?? {})) {
        // Residual bindings can be replaced or exposed by a compatibility
        // projection. Check them even in a null/unknown/incompatible slot.
        const occurrences = new Map<string, number>();
        for (const binding of slot.unprojected ?? []) {
          const seen = occurrences.get(binding.id) ?? 0;
          occurrences.set(binding.id, seen + 1);
          const key: (string | number)[] = [
            card.id,
            slotId,
            "binding",
            binding.id,
          ];
          // A native V2 envelope is not proof of a valid V1 binding set.
          // Prevent duplicate archived IDs masking each other's sources.
          if (seen > 0) key.push(seen);
          sources.set(JSON.stringify(key), binding.source);
        }
        // Preserve V1 checks for every configured operand, even unused.
        // Only canonical queries are executed at runtime.
        if (slot.type?.definitionId !== "calculated") continue;
        const params = calculatedParamsSchema.safeParse(
          slot.type.semanticParams,
        );
        if (!params.success) continue;
        for (const [key, operand] of Object.entries(params.data.operands))
          if (operand && operand.source !== "inherit")
            sources.set(
              JSON.stringify([card.id, slotId, "operand", key]),
              operand.source,
            );
      }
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

/** Resolve fields known from Explore's authoritative column presenter without
 * executing queries or guessing dynamic Fixed/transform column contracts. */
function declaredExploreFields(card: DashboardCardV2) {
  const maps = new Map<string, Map<string, ResolvedVisualField>>();
  for (const query of card.queries) {
    if (query.kind !== "explore") continue;
    const definition = query.definition;
    const columns =
      definition.source === "visit"
        ? visitExploreColumns(definition)
        : eventExploreColumns({
            ...definition,
            eventTargets: definition.eventTargets?.flatMap((value) => {
              const target = normalizeExploreEventTarget(value);
              return target === null ? [] : [target];
            }),
          });
    maps.set(
      query.id,
      new Map(
        canvasExploreColumns(definition, columns).all.map((column) => [
          column.id,
          { ...column, grain: definition.interval ?? definition.grain },
        ]),
      ),
    );
  }
  return ({
    datasetId,
    fieldId,
  }: ColumnRef): ResolvedVisualField | undefined => {
    const fields = maps.get(datasetId);
    return fields ? fields.get(fieldId) : { type: "unknown" };
  };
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
  const legacy = projectLegacyDashboardConfig(config);
  if (legacy && !previous) return configProblem(legacy);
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
    // Only a proven lossless old configuration may exceed the authored
    // limits; a caller-authored migration hint is never a budget exemption.
    if (
      (card.queries.length > CANVAS_CONFIG_LIMITS.queriesPerCard ||
        card.transforms.length > CANVAS_CONFIG_LIMITS.transformsPerCard) &&
      !projectLegacyDashboardCard(card)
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
      if (
        !parseBindingFilter(query.context.filterDsl) ||
        (query.context.operandFilterDsl &&
          !parseBindingFilter(query.context.operandFilterDsl))
      )
        return "invalid_dashboard";
      if (query.kind === "explore") continue;
      const definition = definitionsForShape(
        query.shape,
        query.source.type,
      ).find((entry) => entry.id === query.definitionId);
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
    }
    if (options.preview) continue;
    let resolve: ReturnType<typeof declaredExploreFields> | undefined;
    if (card.visualization.mode === "spec") {
      try {
        resolve = declaredExploreFields(card);
      } catch {
        return "invalid_dashboard";
      }
    }
    for (const { size } of layouts.filter((item) => item.cardId === card.id)) {
      const compiled = compileCanvasVisualization(
        card.visualization,
        size,
        resolve,
        (id) => {
          const query = card.queries.find((candidate) => candidate.id === id);
          if (!query) return undefined;
          if (query.kind !== "fixed") return "table";
          if (query.shape === "ordered-steps") return "funnel";
          return query.shape === "cohort-matrix" ? "cohort" : "table";
        },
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

function detail(
  row: DashboardRow,
  session: EdgeSessionClaims,
  access: TeamAccess | null,
  canvas = false,
): DashboardDetail | CanvasDashboardDetail | null {
  if (!canvas && row.configVersion === DASHBOARD_CONFIG_VERSION) {
    const parsed = parseDashboardConfig(row.configJson);
    if (!parsed.ok) return null;
    return {
      ...summary(row, session, access),
      configVersion: 1,
      config: parsed.config,
    };
  }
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
  const parsed = createCanvasDashboardInputSchema.safeParse(body);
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
      dashboard: detail(
        row,
        session,
        access,
        inputIsV2 || wantsCanvasConfig(request),
      ),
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
  const parsed = updateCanvasDashboardInputSchema.safeParse(body);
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
    dashboard: detail(current, session, access, wantsCanvasConfig(request)),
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
  let selection = parseCanvasCardSelection(params);
  if (request.method === "POST") {
    if (row.ownerUserId !== session.userId)
      return fail(request, 403, "dashboard_forbidden");
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const preview = previewCanvasCardSchema.safeParse(body);
    if (!preview.success) return fail(request, 400, "invalid_dashboard");
    const { config: draft, ...draftSelection } = preview.data;
    const problem = canvasConfigProblem(draft, saved.config, { preview: true });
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
  }
  const reference = parseCanvasCardReference(selection?.reference);
  const selectedFilter = parseCanvasFactBrushSelection(selection?.filterDsl);
  if (!selection || reference === null || !selectedFilter)
    return fail(request, 400, "invalid_dashboard");
  const input = {
    session,
    dashboardTeamId: row.teamId,
    config: applyCanvasCardSelection(config, {
      ...selection,
      filterDsl: selectedFilter.filterDsl,
    }),
    factBrush: selectedFilter.factBrush,
    timeRange: selection.timeRange,
    interval: selection.interval,
    reference,
    nowMs: appNow(),
  };
  if (batchIds) {
    const [{ readPrivateCanvasCardData }, { readCanvasCardBatch }] =
      await Promise.all([
        import("@/lib/custom-dashboards/server/canvas-private"),
        import("@/lib/custom-dashboards/server/canvas-card-batch"),
      ]);
    const readBatch = (
      onItem?: (item: CanvasCardBatchItem<CanvasCardRead>) => void,
    ) =>
      readCanvasCardBatch(
        config,
        batchIds,
        (card, scheduler) =>
          readPrivateCanvasCardData(request, env, {
            ...input,
            card,
            scheduler,
          }),
        { onItem },
      );
    if (acceptsCanvasCardBatchStream(request.headers.get("accept")))
      return canvasCardBatchStream(readBatch);
    const cards = await readBatch();
    return jsonResponseFor(request, { cards });
  }
  const card = config.cards.find((entry) => entry.id === cardId);
  if (!card) return fail(request, 404, "dashboard_not_found");
  const [{ readPrivateCanvasCardData }, { CanvasRequestWindowError }] =
    await Promise.all([
      import("@/lib/custom-dashboards/server/canvas-private"),
      import("@/lib/custom-dashboards/server/card-data"),
    ]);
  try {
    const data = await readPrivateCanvasCardData(request, env, {
      ...input,
      card,
    });
    return jsonResponseFor(request, { data });
  } catch (error) {
    if (selection.timeRange && error instanceof CanvasRequestWindowError)
      return fail(request, 400, error.code);
    throw error;
  }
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
  if (
    (url.searchParams.get("view") === "data" &&
      (request.method === "GET" || request.method === "POST")) ||
    url.searchParams.get("view") === "data-batch"
  )
    return canvasCardData(request, env, session, row, url.searchParams);
  if (request.method === "GET") {
    const dashboard = detail(
      row,
      session,
      authorized.access,
      wantsCanvasConfig(request),
    );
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
