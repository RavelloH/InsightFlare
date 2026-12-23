import { z } from "zod";

import { AgentValidationError } from "@/lib/agent/validation/issues";
import { canvasTransformSchema } from "@/lib/analytics/canvas-transforms-schema";
import {
  DASHBOARD_CONFIG_VERSION,
  type DashboardConfig,
  type DataSource,
  parseDashboardConfig,
} from "@/lib/custom-dashboards/contract/config";
import {
  DASHBOARD_CONFIG_VERSION_V2,
  dashboardCardInputSchema,
  dashboardCardV2Schema,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  dashboardQueryV2Schema,
  dropRetiredCanvasFields,
  isDashboardConfigV2,
  migrateDashboardCardV1,
  migrateDashboardConfigV1,
  normalizePrivateCanvasConfig,
  type PrivateScopedDashboardConfig,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  createCanvasDashboardInputSchema,
  updateCanvasDashboardInputSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import { LAYOUT_COLUMN_COUNTS } from "@/lib/custom-dashboards/contract/sizes";
import type { VisualIssue } from "@/lib/custom-dashboards/contract/visualization-v2";
import { visualizationV2Schema } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  cardIssues,
  VISUALIZATIONS,
} from "@/lib/custom-dashboards/contract/visualizations";
import {
  effectiveLayoutItems,
  solveLayout,
} from "@/lib/custom-dashboards/layout/solver";
import {
  type CanvasCardReadOptions,
  type DashboardQuery,
  readCanvasCardData,
  readDashboardCardData,
} from "@/lib/custom-dashboards/server/card-data";
import {
  canvasConfigProblem,
  configProblem,
  configSources,
} from "@/lib/custom-dashboards/server/dashboards";
import { createDatabaseRuntime, D1_MAX_BOUND_PARAMETERS } from "@/lib/db";
import type { Env } from "@/lib/edge/types";
import { createWithReceipt } from "@/lib/resources/mutation/receipts";
import {
  assertExpectedVersion,
  assertSingleMutation,
  revisionVersion,
} from "@/lib/resources/mutation/version";

export type DashboardSubject =
  { type: "personal" } | { type: "team"; id: string };
type TeamAccess = { siteIds: readonly string[]; scopes: readonly string[] };
export type DashboardAccess = {
  userId?: string;
  grantId?: string;
  scopes: readonly string[];
  resolveTeam: (teamId: string) => Promise<TeamAccess | null>;
  /** Only a dynamic team authorization can authorize whole-team data sources. */
  allowWholeTeam: boolean;
  executeQuery?: DashboardQuery;
  executeCanvasExplore?: CanvasCardReadOptions["executeExplore"];
  signal?: AbortSignal;
  capturedAtMs?: number;
};
type Row = {
  id: string;
  ownerUserId: string;
  teamId: string | null;
  visibility: "private" | "team";
  name: string;
  description: string;
  icon: string;
  configJson: string;
  configVersion: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
};
/** Exposed only after authorization of the row and its actual sources. */
export class DashboardDefinitionNotPortable extends AgentValidationError {
  constructor(
    readonly field:
      "includeConfig" | "cardId" | "configVersion" | "view" | "id",
  ) {
    super([
      {
        path: [field],
        reason: "unsupported_query",
        suggestion:
          field === "id"
            ? "This operation only supports portable dashboard definitions."
            : "Request the dashboard summary without a full definition or card.",
      },
    ]);
    this.message = "unsupported_query";
  }
}

type Input = {
  subject?: DashboardSubject;
  id?: string;
  view?: string;
  includeConfig?: boolean;
  configVersion?: 2;
  cardId?: string;
  timeRange?: unknown;
  action?: "create" | "update";
  dryRun?: boolean;
  data?: unknown;
  idempotencyKey?: string;
  expectedVersion?: string;
  confirmId?: string;
  search?: string;
  cursor?: string;
  limit?: number;
};
const projection =
  "id,owner_user_id AS ownerUserId,team_id AS teamId,visibility,name,description,icon,config_json AS configJson,config_version AS configVersion,revision,created_at AS createdAt,updated_at AS updatedAt";

const canvasWriteModules = {
  config: dashboardConfigV2Schema,
  card: dashboardCardV2Schema,
  query: dashboardQueryV2Schema,
  visualization: visualizationV2Schema,
  transform: canvasTransformSchema,
} as const;
type CanvasWriteModule = keyof typeof canvasWriteModules;
const canvasWriteSchemaUri = (module: CanvasWriteModule) =>
  "urn:insightflare:dashboard:canvas-v2:" + module;

/** The SDK carries both text and structured copies. Keep shared Canvas
 * subtrees as exact standalone documents rather than tripling them in one
 * response. These identifiers are not network URLs. */
function dashboardWireSchema(schema: z.ZodType) {
  const references = new WeakMap<object, CanvasWriteModule>();
  for (const module of Object.keys(canvasWriteModules) as CanvasWriteModule[]) {
    const contract: z.ZodType = canvasWriteModules[module];
    if (schema !== contract) references.set(contract, module);
  }
  return z.toJSONSchema(schema, {
    io: "input",
    unrepresentable: "any",
    // The kinds of rows a query can read share most of their parts.
    reused: schema === dashboardQueryV2Schema ? "ref" : "inline",
    override({ zodSchema, jsonSchema }) {
      const module = references.get(zodSchema);
      if (!module) return;
      for (const field of Object.keys(jsonSchema))
        Reflect.deleteProperty(jsonSchema, field);
      jsonSchema.$ref = canvasWriteSchemaUri(module);
    },
  });
}

function omitDerivedField(schema: z.ZodType, field: string) {
  const result = dashboardWireSchema(schema);
  if (result.properties && typeof result.properties === "object")
    result.properties = Object.fromEntries(
      Object.entries(result.properties).filter(([key]) => key !== field),
    );
  if (Array.isArray(result.required))
    result.required = result.required.filter((key) => key !== field);
  return result;
}
const cardEdit = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("upsert"),
    card: dashboardCardInputSchema,
    size: z.enum(["cube", "fat", "tall", "bigCube"]).optional(),
  }),
  z.strictObject({
    action: z.literal("remove"),
    cardId: z.string().min(1).max(64),
  }),
]);
const cardEdits = z.array(cardEdit).min(1).max(20);
function applyCardEdits(
  config: DashboardConfigV2,
  edits: z.infer<typeof cardEdits>,
  storedVersion: number,
) {
  const next = structuredClone(config);
  const seen = new Set<string>();
  for (const edit of edits) {
    const id = edit.action === "upsert" ? edit.card.id : edit.cardId;
    if (seen.has(id)) throw Error("invalid_input");
    seen.add(id);
    const index = next.cards.findIndex((card) => card.id === id);
    if (edit.action === "remove") {
      if (index < 0) throw Error("invalid_input");
      next.cards.splice(index, 1);
      next.layout.items = next.layout.items.filter(
        (item) => item.cardId !== id,
      );
      for (const override of Object.values(next.layout.overrides)) {
        if (!override) continue;
        if (override.order)
          override.order = override.order.filter((cardId) => cardId !== id);
        override.sizes = Object.fromEntries(
          Object.entries(override.sizes).filter(([key]) => key !== id),
        );
      }
    } else {
      const replacement = edit.card;
      const legacy = "slots" in replacement;
      if (legacy && storedVersion === DASHBOARD_CONFIG_VERSION_V2)
        throw Error("conflict");
      const card =
        "slots" in replacement
          ? migrateDashboardCardV1(replacement)
          : replacement;
      if (index < 0) {
        if (!edit.size) throw Error("invalid_input");
        next.cards.push(card);
        next.layout.items.push({ cardId: id, size: edit.size });
      } else {
        next.cards[index] = card;
        if (edit.size) {
          const item = next.layout.items.find((item) => item.cardId === id);
          if (!item) throw Error("invalid_input");
          item.size = edit.size;
        }
      }
    }
  }
  return dashboardConfigV2Schema.parse(next);
}
export const dashboardWriteSchemas = () => ({
  create: omitDerivedField(createCanvasDashboardInputSchema, "teamId"),
  update: omitDerivedField(
    updateCanvasDashboardInputSchema,
    "expectedRevision",
  ),
  cardEdits: dashboardWireSchema(cardEdits),
});

export const dashboardWriteSchemaLinks = (
  Object.keys(canvasWriteModules) as CanvasWriteModule[]
).map((module) => ({
  id: canvasWriteSchemaUri(module),
  help: {
    topic: "save_resource",
    item: "dashboard_schema_" + module,
    detail: "schema",
  },
}));

export function dashboardWriteSchemaModule(item: string) {
  const module = item.slice("dashboard_schema_".length);
  if (!Object.hasOwn(canvasWriteModules, module)) return undefined;
  const key = module as CanvasWriteModule;
  return {
    ...dashboardWireSchema(canvasWriteModules[key]),
    $id: canvasWriteSchemaUri(key),
  };
}

export async function runDashboardResource(
  env: Env,
  access: DashboardAccess,
  operation: "discover" | "get_resource" | "save_resource" | "delete_resource",
  input: Input,
) {
  const db = createDatabaseRuntime(env.DB);
  const target = input.subject;
  if (!target || (target.type !== "team" && target.type !== "personal"))
    throw Error("unsupported_subject");
  const teamId = target.type === "team" ? target.id : null;
  const actor = access.userId;
  if (!access.scopes.includes("analysis:read") || (teamId === null && !actor))
    throw Error("denied");
  const team = teamId === null ? null : await access.resolveTeam(teamId);
  if (teamId !== null && (!team || !team.scopes.includes("analysis:read")))
    throw Error("denied");
  const canWrite = Boolean(
    actor &&
    access.grantId &&
    access.scopes.includes("analysis:write") &&
    (teamId === null || team?.scopes.includes("analysis:write")),
  );
  if (
    (operation === "save_resource" || operation === "delete_resource") &&
    !canWrite
  )
    throw Error("denied");
  const visible =
    "team_id IS ? AND (owner_user_id=? OR (team_id IS NOT NULL AND visibility='team'))";
  const read = (id: string) =>
    db.first<Row>({
      sql:
        "SELECT " + projection + " FROM dashboards WHERE id=? AND " + visible,
      bindings: [id, teamId, actor ?? ""],
    });
  // Resolve authorization once per team, not once per card or site.
  const resolvedTeams = new Map<string, TeamAccess | null>();
  if (teamId !== null) resolvedTeams.set(teamId, team);
  const allowedSites = new Map<string, Set<string>>();
  const siteTeams = new Map<string, string | null>();
  const wholeTeams = new Map<string, boolean>();
  let remaining = 32;
  function spend() {
    if (remaining <= 0) throw Error("query_too_expensive");
    remaining--;
  }
  async function teamAccess(id: string) {
    if (!resolvedTeams.has(id)) {
      spend();
      resolvedTeams.set(id, await access.resolveTeam(id));
    }
    const resolved = resolvedTeams.get(id);
    if (!resolved || !resolved.scopes.includes("analysis:read")) return null;
    if (!allowedSites.has(id)) allowedSites.set(id, new Set(resolved.siteIds));
    return allowedSites.get(id)!;
  }
  async function checkSourceSet(sources: Iterable<DataSource>) {
    const sites = new Set<string>();
    const teams = new Set<string>();
    for (const source of sources) {
      if (source.type === "team") teams.add(source.teamId);
      else
        for (const id of source.type === "site"
          ? [source.siteId]
          : source.siteIds)
          sites.add(id);
    }
    if (teams.size && !access.allowWholeTeam) return false;
    if (teamId !== null) {
      if ([...teams].some((id) => id !== teamId)) return false;
      const allowed = await teamAccess(teamId);
      if (!allowed || [...sites].some((id) => !allowed.has(id))) return false;
    } else {
      const missing = [...sites].filter((id) => !siteTeams.has(id));
      for (
        let offset = 0;
        offset < missing.length;
        offset += D1_MAX_BOUND_PARAMETERS
      ) {
        spend();
        const ids = missing.slice(offset, offset + D1_MAX_BOUND_PARAMETERS);
        const rows = await db.all<{ id: string; teamId: string }>({
          sql:
            "SELECT id,team_id AS teamId FROM sites WHERE id IN (" +
            ids.map(() => "?").join(",") +
            ")",
          bindings: ids,
        });
        for (const id of ids) siteTeams.set(id, null);
        for (const row of rows.results) siteTeams.set(row.id, row.teamId);
      }
      for (const id of sites) {
        const owner = siteTeams.get(id);
        if (!owner || !(await teamAccess(owner))?.has(id)) return false;
      }
    }
    for (const id of teams) {
      if (!wholeTeams.has(id)) {
        const allowed = await teamAccess(id);
        if (!allowed) return false;
        spend();
        const rows = await db.all<{ id: string }>({
          sql: "SELECT id FROM sites WHERE team_id=?",
          bindings: [id],
        });
        wholeTeams.set(
          id,
          rows.results.every((row) => allowed.has(row.id)),
        );
      }
      if (!wholeTeams.get(id)) return false;
    }
    return true;
  }
  type StoredConfig = DashboardConfigV2 | PrivateScopedDashboardConfig;
  const checkSources = (config: StoredConfig | DashboardConfig) =>
    checkSourceSet(configSources(config).values());
  async function getConfig(row: Row) {
    const normalized = normalizePrivateCanvasConfig(
      row.configJson,
      row.configVersion,
    );
    return normalized.ok && (await checkSources(normalized.config))
      ? normalized
      : null;
  }
  async function getLegacyConfig(row: Row) {
    const parsed = parseDashboardConfig(row.configJson);
    return parsed.ok && (await checkSources(parsed.config))
      ? parsed.config
      : null;
  }
  function summarize(row: Row, config: StoredConfig | DashboardConfig) {
    const isOwner = row.ownerUserId === actor;
    const portable =
      !("version" in config) || config.version === DASHBOARD_CONFIG_VERSION_V2;
    return {
      id: row.id,
      teamId: row.teamId,
      visibility: row.visibility,
      name: row.name,
      description: row.description,
      icon: row.icon,
      isOwner,
      canEdit: portable && canWrite && isOwner,
      canDelete:
        portable &&
        canWrite &&
        (isOwner ||
          (row.visibility === "team" &&
            Boolean(team?.scopes.includes("analysis:write")))),
      revision: row.revision,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      configVersion: row.configVersion,
      cardCount: config.cards.length,
    };
  }
  function summarizeCards(config: StoredConfig | DashboardConfig) {
    return config.cards.map(({ id, title, visualization }) => ({
      id,
      title,
      visualization:
        "presetId" in visualization
          ? visualization.presetId
          : "type" in visualization
            ? visualization.type
            : (visualization.presetHint ?? "spec"),
    }));
  }
  function detail(row: Row, config: DashboardConfigV2 | DashboardConfig) {
    const base = summarize(row, config);
    const version =
      "version" in config ? config.version : DASHBOARD_CONFIG_VERSION;
    const card = input.cardId
      ? config.cards.find((card) => card.id === input.cardId)
      : undefined;
    if (input.cardId && !card) throw Error("unavailable");
    return {
      data: {
        ...base,
        configVersion: version,
        ...(row.configVersion !== version
          ? { storedConfigVersion: row.configVersion }
          : {}),
        ...(input.includeConfig
          ? { config }
          : card
            ? { card }
            : { cards: summarizeCards(config) }),
      },
      version: revisionVersion(row.revision),
    };
  }
  if (operation === "discover") {
    const limit = Math.min(20, input.limit ?? 20);
    const { results } = await db.all<Row>({
      sql:
        "SELECT " +
        projection +
        " FROM dashboards WHERE " +
        visible +
        " AND id>? AND instr(lower(name),lower(?))>0 ORDER BY id LIMIT ?",
      bindings: [
        teamId,
        actor ?? "",
        input.cursor ?? "",
        input.search ?? "",
        limit + 1,
      ],
    });
    const page = results.slice(0, limit);
    const items = [];
    // Advance the cursor even if a restricted grant cannot see any candidate.
    let processed = 0;
    for (const row of page) {
      try {
        const config =
          row.configVersion === DASHBOARD_CONFIG_VERSION
            ? await getLegacyConfig(row)
            : (await getConfig(row))?.config;
        if (config) items.push(summarize(row, config));
        processed++;
      } catch (error) {
        if (
          processed === 0 ||
          !(error instanceof Error) ||
          error.message !== "query_too_expensive"
        )
          throw error;
        break;
      }
    }
    const hasMore = results.length > processed;
    return {
      items,
      hasMore,
      cursor: hasMore ? (page[processed - 1]?.id ?? null) : null,
    };
  }
  function layoutPreview(config: DashboardConfig | DashboardConfigV2) {
    return LAYOUT_COLUMN_COUNTS.map((columns) => {
      const solved = solveLayout(
        effectiveLayoutItems(config.layout, columns),
        columns,
      );
      const used = solved.placements.reduce(
        (sum, item) => sum + item.columns * item.rows,
        0,
      );
      return {
        ...solved,
        utilization: solved.rows ? used / (columns * solved.rows) : 0,
      };
    });
  }
  async function validate(
    config: DashboardConfig | DashboardConfigV2,
    previous?: DashboardConfigV2,
  ) {
    const isV2 = isDashboardConfigV2(config);
    const visualIssues: VisualIssue[] = [];
    if (isV2 && canvasConfigProblem(config, previous, { visualIssues }))
      throw new AgentValidationError(
        visualIssues.length
          ? visualIssues.map((issue) => ({
              path: ["data", "config", ...issue.path],
              reason: issue.code,
              suggestion: issue.suggestion,
            }))
          : [{ path: ["data", "config"], reason: "invalid-canvas-config" }],
        { topic: "dashboard", item: "bindings" },
      );
    if (!isV2 && configProblem(config)) {
      const issues: { path: (string | number)[]; reason: string }[] =
        config.cards.flatMap((card, index) =>
          cardIssues(card).map((issue) => ({
            path: ["data", "config", "cards", index, "slots", issue.slotId],
            reason: issue.kind,
          })),
        );
      const cards = new Map(
        config.cards.map((card) => [
          card.id,
          VISUALIZATIONS[card.visualization.type],
        ]),
      );
      for (const [index, item] of config.layout.items.entries()) {
        if (!cards.get(item.cardId)?.sizes.includes(item.size))
          issues.push({
            path: ["data", "config", "layout", "items", index, "size"],
            reason: "unsupported-card-size",
          });
      }
      for (const [columns, override] of Object.entries(
        config.layout.overrides,
      )) {
        for (const [cardId, size] of Object.entries(override?.sizes ?? {})) {
          const definition = cards.get(cardId);
          if (definition && !definition.sizes.includes(size))
            issues.push({
              path: [
                "data",
                "config",
                "layout",
                "overrides",
                columns,
                "sizes",
                cardId,
              ],
              reason: "unsupported-card-size",
            });
        }
      }
      throw new AgentValidationError(
        issues.length
          ? issues
          : [{ path: ["data", "config"], reason: "invalid-binding-or-filter" }],
        { topic: "dashboard", item: "bindings" },
      );
    }
    const normalized = isV2 ? config : migrateDashboardConfigV1(config);
    if (!(await checkSources(normalized))) throw Error("denied");
    const json = serializeDashboardConfigV2(normalized);
    if (json === null) throw Error("response_too_large");
    return json;
  }
  if (operation === "save_resource" && input.action === "create") {
    if (input.id || input.expectedVersion) throw Error("invalid_input");
    const body = z.record(z.string(), z.unknown()).parse(input.data);
    if (Object.hasOwn(body, "teamId")) throw Error("invalid_input");
    const data = createCanvasDashboardInputSchema.parse(
      dropRetiredCanvasFields({ ...body, teamId }),
    );
    const configJson = await validate(data.config);
    if (input.dryRun)
      return {
        valid: true,
        executed: false,
        preview: {
          action: "create",
          cardCount: data.config.cards.length,
          layouts: layoutPreview(data.config),
          configuration: "validated",
          dataExecution: "not_run",
          versionReserved: false,
        },
      };
    if (!input.idempotencyKey || !access.grantId || !actor)
      throw Error("invalid_input");
    const id = await createWithReceipt(
      db,
      {
        grantId: access.grantId,
        siteId: null,
        scopeKey: teamId === null ? "personal" : "team:" + teamId,
        kind: "dashboard",
        key: input.idempotencyKey,
      },
      data,
      (id) => ({
        sql: "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,description,icon,config_json,config_version,revision) VALUES(?,?,?,?,?,?,?,?,?,1)",
        bindings: [
          id,
          actor,
          teamId,
          data.visibility,
          data.name,
          data.description,
          data.icon,
          configJson,
          DASHBOARD_CONFIG_VERSION_V2,
        ],
      }),
    );
    const row = await read(id);
    if (!row || row.ownerUserId !== actor) throw Error("conflict");
    const normalized = await getConfig(row);
    if (normalized?.kind !== "portable") throw Error("denied");
    return detail(row, normalized.config);
  }
  if (!input.id) throw Error("invalid_input");
  const row = await read(input.id);
  if (!row) throw Error("unavailable");
  if (
    operation === "get_resource" &&
    row.configVersion === DASHBOARD_CONFIG_VERSION
  ) {
    // Authorize the original V1 graph even when the caller requests Canvas.
    // A converted graph need not retain every historical source or operand.
    const legacy = await getLegacyConfig(row);
    if (!legacy) throw Error("unavailable");
    if (input.configVersion === undefined) {
      if (input.view === "data" || input.view === "both") {
        const executeQuery = access.executeQuery;
        if (!input.cardId || input.includeConfig || !executeQuery)
          throw Error("invalid_input");
        const card = legacy.cards.find((card) => card.id === input.cardId);
        if (!card) throw Error("unavailable");
        const data = await readDashboardCardData(
          legacy,
          card,
          executeQuery,
          input.timeRange,
          access.capturedAtMs ?? Date.now(),
        );
        return {
          data,
          version: revisionVersion(row.revision),
          ...(input.view === "both" ? { definition: detail(row, legacy) } : {}),
        };
      }
      if (
        input.view !== "definition" ||
        input.timeRange ||
        (input.includeConfig && input.cardId)
      )
        throw Error("invalid_input");
      return detail(row, legacy);
    }
  }
  const normalized = await getConfig(row);
  if (!normalized) throw Error("unavailable");
  if (operation === "get_resource") {
    if (normalized.kind === "private-scoped") {
      if (input.includeConfig && input.cardId) throw Error("invalid_input");
      if (input.view === "data" || input.view === "both")
        throw new DashboardDefinitionNotPortable("view");
      if (input.view !== "definition" || input.timeRange)
        throw Error("invalid_input");
      if (input.includeConfig)
        throw new DashboardDefinitionNotPortable("includeConfig");
      if (input.cardId) throw new DashboardDefinitionNotPortable("cardId");
      if (input.configVersion !== undefined)
        throw new DashboardDefinitionNotPortable("configVersion");
      return {
        data: {
          ...summarize(row, normalized.config),
          cards: summarizeCards(normalized.config),
        },
        version: revisionVersion(row.revision),
      };
    }
    const config = normalized.config;
    if (input.view === "data" || input.view === "both") {
      const executeQuery = access.executeQuery;
      if (!input.cardId || input.includeConfig || !executeQuery)
        throw Error("invalid_input");
      const card = config.cards.find((card) => card.id === input.cardId);
      if (!card) throw Error("unavailable");
      const data = await readCanvasCardData(config, card, {
        nowMs: access.capturedAtMs ?? Date.now(),
        timeRange: input.timeRange,
        signal: access.signal,
        authorize: async (intent) => {
          const source: DataSource =
            intent.kind === "explore"
              ? { type: "site", siteId: intent.siteId }
              : intent.input.subject.type === "site"
                ? { type: "site", siteId: intent.input.subject.id }
                : { type: "team", teamId: intent.input.subject.id };
          return (await checkSourceSet([source]))
            ? [
                actor ?? null,
                access.grantId ?? null,
                teamId,
                "dashboard-resource",
                source,
              ]
            : null;
        },
        // The online trend is the dashboard page's own extra; the public query
        // contract rejects it.
        executeFixed: (request) => {
          const { includeOnlineTrend, ...params } = (request.params ??
            {}) as Record<string, unknown>;
          return executeQuery(
            includeOnlineTrend === undefined ? request : { ...request, params },
          );
        },
        executeExplore: access.executeCanvasExplore,
      });
      return {
        data,
        version: revisionVersion(row.revision),
        ...(input.view === "both" ? { definition: detail(row, config) } : {}),
      };
    }
    if (
      input.view !== "definition" ||
      input.timeRange ||
      (input.includeConfig && input.cardId)
    )
      throw Error("invalid_input");
    return detail(row, config);
  }
  if (operation === "delete_resource") {
    if (row.ownerUserId !== actor && row.visibility !== "team")
      throw Error("denied");
    if (normalized.kind !== "portable")
      throw new DashboardDefinitionNotPortable("id");
    if (!input.confirmId)
      return {
        preview: true,
        id: row.id,
        name: row.name,
        version: revisionVersion(row.revision),
      };
    if (
      input.confirmId !== row.id ||
      input.expectedVersion !== revisionVersion(row.revision)
    )
      throw Error("conflict");
    const result = await db.run({
      sql: "DELETE FROM dashboards WHERE id=? AND team_id IS ? AND owner_user_id=? AND revision=? AND visibility=?",
      bindings: [row.id, teamId, row.ownerUserId, row.revision, row.visibility],
    });
    assertSingleMutation(result.meta.changes);
    return { deleted: true, id: row.id };
  }
  if (row.ownerUserId !== actor) throw Error("denied");
  assertExpectedVersion(input.expectedVersion, revisionVersion(row.revision));
  if (normalized.kind !== "portable")
    throw new DashboardDefinitionNotPortable("id");
  const config = normalized.config;
  const body = z.record(z.string(), z.unknown()).parse(input.data);
  if (Object.hasOwn(body, "expectedRevision")) throw Error("invalid_input");
  const { cardEdits: edits, ...metadata } = body;
  if (edits !== undefined && metadata.config !== undefined)
    throw Error("invalid_input");
  const patch = updateCanvasDashboardInputSchema.parse({
    ...metadata,
    ...(metadata.config === undefined
      ? {}
      : { config: dropRetiredCanvasFields(metadata.config) }),
    ...(edits === undefined
      ? {}
      : {
          config: applyCardEdits(
            config,
            cardEdits.parse(
              Array.isArray(edits)
                ? edits.map((edit: unknown) =>
                    typeof edit === "object" && edit !== null && "card" in edit
                      ? { ...edit, card: dropRetiredCanvasFields(edit.card) }
                      : edit,
                  )
                : edits,
            ),
            row.configVersion,
          ),
        }),
    expectedRevision: row.revision,
  });
  if (
    patch.config &&
    row.configVersion === DASHBOARD_CONFIG_VERSION_V2 &&
    !isDashboardConfigV2(patch.config)
  )
    throw Error("conflict");
  if (
    Object.keys(patch).length < 2 ||
    (teamId === null && patch.visibility === "team")
  )
    throw Error("invalid_input");
  const configJson = patch.config
    ? await validate(patch.config, config)
    : row.configJson;
  if (input.dryRun) {
    const next = patch.config ?? config;
    const oldCards = new Map(
      config.cards.map((card) => [card.id, JSON.stringify(card)]),
    );
    const nextCards = new Map(
      next.cards.map((card) => [card.id, JSON.stringify(card)]),
    );
    return {
      valid: true,
      executed: false,
      version: revisionVersion(row.revision),
      preview: {
        action: "update",
        cardCount: next.cards.length,
        layouts: layoutPreview(next),
        changedFields: Object.keys(patch).filter(
          (key) => key !== "expectedRevision",
        ),
        cardsAdded: [...nextCards.keys()].filter((id) => !oldCards.has(id)),
        cardsRemoved: [...oldCards.keys()].filter((id) => !nextCards.has(id)),
        cardsChanged: [...nextCards.keys()].filter(
          (id) => oldCards.has(id) && oldCards.get(id) !== nextCards.get(id),
        ),
        configuration: "validated",
        dataExecution: "not_run",
        versionReserved: false,
      },
    };
  }
  const result = await db.run({
    sql: "UPDATE dashboards SET name=?,description=?,icon=?,visibility=?,config_json=?,config_version=?,revision=revision+1,updated_at=unixepoch() WHERE id=? AND team_id IS ? AND owner_user_id=? AND revision=?",
    bindings: [
      patch.name ?? row.name,
      patch.description ?? row.description,
      patch.icon ?? row.icon,
      patch.visibility ?? row.visibility,
      configJson,
      patch.config ? DASHBOARD_CONFIG_VERSION_V2 : row.configVersion,
      row.id,
      teamId,
      row.ownerUserId,
      row.revision,
    ],
  });
  assertSingleMutation(result.meta.changes);
  const updated = await read(row.id);
  if (!updated) throw Error("conflict");
  const updatedConfig = await getConfig(updated);
  if (updatedConfig?.kind !== "portable") throw Error("unavailable");
  return detail(updated, updatedConfig.config);
}
