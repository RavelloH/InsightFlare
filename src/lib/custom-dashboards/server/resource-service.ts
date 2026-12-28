import { z } from "zod";

import { AgentValidationError } from "@/lib/agent/validation/issues";
import { AnalyticsTimeRangeInputDtoSchema } from "@/lib/api-v1/contract/dto/analytics";
import {
  DASHBOARD_CONFIG_VERSION,
  type DashboardConfig,
  type DataSource,
  parseDashboardConfig,
} from "@/lib/custom-dashboards/contract/config";
import {
  DASHBOARD_CONFIG_VERSION_V2,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  dropRetiredCanvasFields,
  isDashboardConfigV2,
  migrateDashboardConfigV1,
  normalizeDashboardConfig,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  createCanvasDashboardInputSchema,
  createCanvasDashboardMetadataSchema,
  updateCanvasDashboardInputSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import {
  CARD_SIZES,
  LAYOUT_COLUMN_COUNTS,
} from "@/lib/custom-dashboards/contract/sizes";
import type { VisualIssue } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  cardIssues,
  VISUALIZATIONS,
} from "@/lib/custom-dashboards/contract/visualizations";
import { planCanvasCopy } from "@/lib/custom-dashboards/editor/canvas-draft";
import {
  effectiveLayoutItems,
  solveLayout,
} from "@/lib/custom-dashboards/layout/solver";
import { mergeCanvasFixed } from "@/lib/custom-dashboards/server/canvas-fixed";
import {
  type CanvasCardReadOptions,
  readCanvasCardData,
} from "@/lib/custom-dashboards/server/card-data";
import {
  canvasConfigProblem,
  configProblem,
  configSources,
} from "@/lib/custom-dashboards/server/dashboards";
import {
  applyCardEdits,
  type CardEdits,
  cardEdits,
  defaultsEdit,
  editedCardIds,
} from "@/lib/custom-dashboards/server/resource-edits";
import {
  buildTemplate,
  templateInput,
} from "@/lib/custom-dashboards/server/resource-presets";
import {
  canvasWriteSchema,
  dashboardSchemaRef,
  schemaLinks,
} from "@/lib/custom-dashboards/server/write-schemas";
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
  canManageTeam?: (teamId: string) => Promise<boolean>;
  executeCanvasFixed?: CanvasCardReadOptions["executeFixed"];
  executeCanvasExplore?: CanvasCardReadOptions["executeExplore"];
  resolveCanvasScopedExplore?: CanvasCardReadOptions["resolveScopedExplore"];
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
type Input = {
  subject?: DashboardSubject;
  id?: string;
  view?: string;
  includeConfig?: boolean;
  configVersion?: 2;
  cardId?: string;
  cardIds?: readonly string[];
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

/** Up to here a preview lists the place of every card. */
const FULL_PREVIEW_CARDS = 40;

export const dashboardCardReadIds = z
  .array(z.string().min(1).max(64))
  .min(1)
  .max(4)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate card IDs");

const copyFields = {
  subject: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("personal") }),
    z.strictObject({ type: z.literal("team"), id: z.string().min(1).max(120) }),
  ]),
  id: z.string().min(1).max(120),
  expectedVersion: z.string().min(1).max(120),
  sources: z.record(z.string().max(125), z.string().min(1).max(120)).optional(),
  resources: z
    .record(z.string().max(512), z.string().min(1).max(120))
    .optional(),
};
const copyDashboardInput = z.strictObject(copyFields);
const copyCardInput = z.strictObject({
  ...copyFields,
  cardId: z.string().min(1).max(64),
  asCardId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  size: z.enum(CARD_SIZES).optional(),
});

const previewCardsInput = z.strictObject({
  cardIds: dashboardCardReadIds,
  timeRange: AnalyticsTimeRangeInputDtoSchema.optional(),
});

const previewCardInput = z
  .strictObject({
    cardId: z.string().min(1).max(64),
    timeRange: AnalyticsTimeRangeInputDtoSchema.optional(),
  })
  .describe("With dryRun only: also read this card's data before saving.");

function omitDerivedField(schema: z.ZodType, field: string) {
  const result = canvasWriteSchema(schema);
  if (result.properties && typeof result.properties === "object")
    result.properties = Object.fromEntries(
      Object.entries(result.properties).filter(([key]) => key !== field),
    );
  if (Array.isArray(result.required))
    result.required = result.required.filter((key) => key !== field);
  return result;
}
export function dashboardWriteSchemas() {
  const create = omitDerivedField(createCanvasDashboardInputSchema, "teamId");
  const previewCard = dashboardSchemaRef("preview_card");
  const previewCards = dashboardSchemaRef("preview_cards");
  const edits = dashboardSchemaRef("card_edits");
  const defaults = dashboardSchemaRef("defaults_edit");
  const update = omitDerivedField(
    updateCanvasDashboardInputSchema,
    "expectedRevision",
  );
  return {
    create: {
      ...create,
      properties: {
        ...create.properties,
        template: canvasWriteSchema(templateInput),
        copy: dashboardSchemaRef("dashboard_copy"),
        previewCard,
        previewCards,
      },
      required: create.required?.filter((key) => key !== "config"),
      oneOf: [
        { required: ["config"] },
        { required: ["template"] },
        { required: ["copy"] },
      ],
      not: { required: ["previewCard", "previewCards"] },
      description:
        "Send exactly one of config, template or copy. Data previews require a dry run.",
    },
    update: {
      ...update,
      properties: {
        ...update.properties,
        cardEdits: edits,
        defaults,
        copyCard: dashboardSchemaRef("canvas_card_copy"),
        previewCard,
        previewCards,
      },
      allOf: [
        {
          anyOf: Object.keys(update.properties ?? {})
            .concat("cardEdits", "defaults", "copyCard")
            .map((key) => ({ required: [key] })),
        },
        { not: { required: ["config", "cardEdits"] } },
        { not: { required: ["config", "defaults"] } },
        { not: { required: ["config", "copyCard"] } },
        { not: { required: ["previewCard", "previewCards"] } },
      ],
      description:
        "Edit metadata, replace config, or patch cards and defaults. Data previews require a dry run.",
    },
    cardEdits: edits,
    defaults,
    previewCards,
    previewCard,
  };
}

export function dashboardResourceSchemaModule(item: string) {
  const name = item.slice("dashboard_schema_".length);
  const modules = new Map<string, z.ZodType>([
    ["preview_card", previewCardInput],
    ["preview_cards", previewCardsInput],
    ["dashboard_copy", copyDashboardInput],
    ["canvas_card_copy", copyCardInput],
  ]);
  const schema = modules.get(name);
  if (schema)
    return { ...canvasWriteSchema(schema), $id: dashboardSchemaRef(name).$ref };
}

export const dashboardWriteSchemaLinks = () =>
  schemaLinks(dashboardWriteSchemas());

async function readCopyDefinition(
  env: Env,
  access: DashboardAccess,
  source: z.infer<typeof copyDashboardInput>,
): Promise<DashboardConfigV2> {
  const result: unknown = await runDashboardResource(
    env,
    access,
    "get_resource",
    {
      subject: source.subject,
      id: source.id,
      view: "definition",
      includeConfig: true,
    },
  );
  const parsed = z
    .object({
      version: z.string(),
      data: z.object({ config: dashboardConfigV2Schema }),
    })
    .safeParse(result);
  if (!parsed.success) throw Error("unavailable");
  assertExpectedVersion(source.expectedVersion, parsed.data.version);
  return parsed.data.data.config;
}

export async function runDashboardResource(
  env: Env,
  access: DashboardAccess,
  operation: "discover" | "get_resource" | "save_resource" | "delete_resource",
  input: Input,
  // Server-only reference scans need bindings omitted by V1 migration.
  onStoredDefinition?: (config: DashboardConfig | DashboardConfigV2) => void,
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
  let teamManagement: Promise<boolean> | undefined;
  async function canDelete(row: Row) {
    if (!canWrite) return false;
    if (row.ownerUserId === actor) return true;
    if (row.visibility !== "team" || teamId === null) return false;
    teamManagement ??= access.canManageTeam?.(teamId) ?? Promise.resolve(false);
    return teamManagement;
  }
  const visible =
    "team_id IS ? AND (owner_user_id=? OR (team_id IS NOT NULL AND visibility='team'))";
  const read = (id: string) =>
    db.first<Row>({
      sql:
        "SELECT " + projection + " FROM dashboards WHERE id=? AND " + visible,
      bindings: [id, teamId, actor ?? ""],
      tag: "dashboards.first",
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
          tag: "dashboards.sources.sites",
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
          tag: "dashboards.sources.sites",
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
  const checkSources = (config: DashboardConfigV2 | DashboardConfig) =>
    checkSourceSet(configSources(config).values());
  async function getConfig(row: Row) {
    // Migration can omit historical operands. Authorize the original graph too.
    const legacy =
      row.configVersion === DASHBOARD_CONFIG_VERSION
        ? await getLegacyConfig(row)
        : undefined;
    if (legacy === null) return null;
    const normalized = normalizeDashboardConfig(
      row.configJson,
      row.configVersion,
    );
    return normalized.ok && (await checkSources(normalized.config))
      ? { ...normalized, stored: legacy ?? normalized.config }
      : null;
  }
  async function getLegacyConfig(row: Row) {
    const parsed = parseDashboardConfig(row.configJson);
    return parsed.ok && (await checkSources(parsed.config))
      ? parsed.config
      : null;
  }
  async function summarize(row: Row, config: DashboardConfigV2) {
    const isOwner = row.ownerUserId === actor;
    return {
      id: row.id,
      teamId: row.teamId,
      visibility: row.visibility,
      name: row.name,
      description: row.description,
      icon: row.icon,
      isOwner,
      canEdit: canWrite && isOwner,
      canDelete: await canDelete(row).catch(() => false),
      revision: row.revision,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      configVersion: config.version,

      cardCount: config.cards.length,
    };
  }
  function summarizeCards(config: DashboardConfigV2) {
    return config.cards.map(({ id, title, visualization }) => ({
      id,
      title,
      visualization:
        "presetId" in visualization
          ? visualization.presetId
          : (visualization.presetHint ?? "spec"),
    }));
  }
  async function detail(row: Row, config: DashboardConfigV2) {
    const base = await summarize(row, config);
    const card = input.cardId
      ? config.cards.find((card) => card.id === input.cardId)
      : undefined;
    if (input.cardId && !card) throw Error("unavailable");
    return {
      data: {
        ...base,
        ...(row.configVersion !== config.version
          ? { storedConfigVersion: row.configVersion }
          : {}),
        ...(input.includeConfig
          ? { config }
          : card
            ? { card }
            : {
                cards: summarizeCards(config),
                // What an editor needs to arrange cards without the config.
                ...(base.canEdit
                  ? { defaults: config.defaults, layout: config.layout }
                  : {}),
              }),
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
      tag: "dashboards.all",
    });
    const page = results.slice(0, limit);
    const items = [];
    // Advance the cursor even if a restricted grant cannot see any candidate.
    let processed = 0;
    for (const row of page) {
      try {
        const config = (await getConfig(row))?.config;
        if (config) items.push(await summarize(row, config));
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
  /** A large dashboard shows only where the cards of interest ended up. */
  function layoutPreview(
    config: DashboardConfig | DashboardConfigV2,
    cards?: ReadonlySet<string>,
  ) {
    return LAYOUT_COLUMN_COUNTS.map((columns) => {
      const solved = solveLayout(
        effectiveLayoutItems(config.layout, columns),
        columns,
      );
      const used = solved.placements.reduce(
        (sum, item) => sum + item.columns * item.rows,
        0,
      );
      const placements =
        cards && config.cards.length > FULL_PREVIEW_CARDS
          ? solved.placements.filter((item) => cards.has(item.cardId))
          : solved.placements;
      const omitted = solved.placements.length - placements.length;
      return {
        ...solved,
        placements,
        ...(omitted ? { placementsOmitted: omitted } : {}),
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
        { topic: "dashboard", item: "canvas_v2" },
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
        { topic: "dashboard", item: "v1" },
      );
    }
    const normalized = isV2 ? config : migrateDashboardConfigV1(config);
    if (!(await checkSources(normalized))) throw Error("denied");
    const json = serializeDashboardConfigV2(normalized);
    if (json === null) throw Error("response_too_large");
    return json;
  }
  /** Two sites in one chart are told apart by name. The save is refused later
   * when the caller may not read them. */
  async function comparedSiteNames(edits: CardEdits) {
    const ids = new Set(
      edits.flatMap((edit) =>
        edit.action === "add_preset" && edit.answers.baseline
          ? [edit.answers.source, edit.answers.baseline].flatMap((answer) =>
              typeof answer === "object" && answer.type === "site"
                ? [answer.siteId]
                : [],
            )
          : [],
      ),
    );
    if (!ids.size) return new Map<string, string>();
    const { results } = await db.all<{ id: string; name: string }>({
      sql:
        "SELECT id,name FROM sites WHERE id IN (" +
        [...ids].map(() => "?").join(",") +
        ")",
      bindings: [...ids],
      tag: "dashboards.sources.sites",
    });
    return new Map(results.map((site) => [site.id, site.name]));
  }
  /** One card's data under the caller's own permissions and the budget of a
   * single card, whether it is saved or still a draft. */
  function readCard(
    config: DashboardConfigV2,
    card: DashboardConfigV2["cards"][number],
    executeFixed: CanvasCardReadOptions["executeFixed"],
    timeRange = input.timeRange,
  ) {
    return readCanvasCardData(config, card, {
      nowMs: access.capturedAtMs ?? Date.now(),
      // The same reads as on the page. The executors apply the narrower policy.
      privateDashboard: true,
      timeRange,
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
      // The online trend is the dashboard page's own extra.
      executeFixed: (request, signal) => {
        const { includeOnlineTrend, ...params } = (request.params ??
          {}) as Record<string, unknown>;
        return executeFixed(
          includeOnlineTrend === undefined ? request : { ...request, params },
          signal,
        );
      },
      mergeFixed: mergeCanvasFixed("api-v1", access.signal),
      executeExplore: access.executeCanvasExplore,
      ...(access.resolveCanvasScopedExplore && {
        resolveScopedExplore: async (source) =>
          (await checkSourceSet([source]))
            ? ((await access.resolveCanvasScopedExplore?.(source)) ?? null)
            : null,
      }),
    });
  }
  async function readSelectedCards(
    config: DashboardConfigV2,
    cardIds: readonly string[],
    executeFixed: CanvasCardReadOptions["executeFixed"],
    timeRange: unknown,
  ) {
    const cards = cardIds.map((id) => {
      const card = config.cards.find((candidate) => candidate.id === id);
      if (!card) throw Error("unavailable");
      return card;
    });
    const results = [];
    for (const card of cards) {
      access.signal?.throwIfAborted();
      results.push(await readCard(config, card, executeFixed, timeRange));
    }
    return results;
  }

  /** Reads data from the config a dry run would save. */
  async function readDraftCard(
    config: DashboardConfig | DashboardConfigV2,
    raw: unknown,
    batch: unknown,
  ) {
    if (raw === undefined && batch === undefined)
      return { dataExecution: "not_run" as const };
    if (
      !input.dryRun ||
      !access.executeCanvasFixed ||
      (raw !== undefined && batch !== undefined)
    )
      throw Error("invalid_input");
    const draft = isDashboardConfigV2(config)
      ? config
      : migrateDashboardConfigV1(config);
    if (batch !== undefined) {
      const { cardIds, timeRange } = previewCardsInput.parse(batch);
      return {
        dataExecution: "selected_cards" as const,
        cardResults: await readSelectedCards(
          draft,
          cardIds,
          access.executeCanvasFixed,
          timeRange,
        ),
      };
    }
    const { cardId, timeRange } = previewCardInput.parse(raw);
    const card = draft.cards.find((item) => item.id === cardId);
    if (!card)
      throw new AgentValidationError(
        [{ path: ["data", "previewCard", "cardId"], reason: "unknown-card" }],
        { topic: "dashboard", item: "editing" },
      );
    return {
      dataExecution: "one_card" as const,
      cardData: await readCard(
        draft,
        card,
        access.executeCanvasFixed,
        timeRange,
      ),
    };
  }
  async function planCopy(
    source: z.infer<typeof copyDashboardInput>,
    cardId?: string,
  ) {
    // Use the same visibility checks as any saved definition, even across teams.
    const config = await readCopyDefinition(env, access, source);
    const cards =
      cardId === undefined
        ? config.cards
        : config.cards.filter((card) => card.id === cardId);
    if (cards.length === 0 && cardId !== undefined) throw Error("unavailable");
    const plan = planCanvasCopy(
      { ...config, cards },
      source.sources ?? {},
      source.resources ?? {},
    );
    const changed =
      cardId === undefined
        ? plan.config
        : {
            ...plan.config,
            layout: {
              ...plan.config.layout,
              items: plan.config.layout.items.filter(
                (item) => item.cardId === cardId,
              ),
              overrides: {},
            },
          };
    if (!(await checkSources(changed))) throw Error("denied");
    const issues = [];
    if (plan.invalidSource)
      issues.push({ path: ["sources"], reason: "duplicate-mapped-site" });
    for (const resource of plan.resources) {
      if (!resource.siteId || !resource.selectedId) {
        issues.push({
          path: ["resources", resource.key],
          reason: "resource-mapping-required",
        });
        continue;
      }
      spend();
      const definition = await db.first<{ id: string }>({
        sql: "SELECT id FROM analysis_definitions WHERE id=? AND site_id=? AND kind=? AND archived_at IS NULL",
        bindings: [resource.selectedId, resource.siteId, resource.kind],
        tag: "dashboards.sources.definitions",
      });
      if (!definition)
        issues.push({
          path: ["resources", resource.key],
          reason: "mapped-resource-unavailable",
        });
    }
    if (issues.length)
      throw new AgentValidationError(
        issues.map((issue) => ({
          ...issue,
          path: [
            "data",
            cardId === undefined ? "copy" : "copyCard",
            ...issue.path,
          ],
        })),
        { topic: "dashboard", item: "editing" },
      );
    return changed;
  }

  if (operation === "save_resource" && input.action === "create") {
    if (input.id || input.expectedVersion) throw Error("invalid_input");
    const body = z.record(z.string(), z.unknown()).parse(input.data);
    if (Object.hasOwn(body, "teamId")) throw Error("invalid_input");
    const {
      template: rawTemplate,
      copy: rawCopy,
      config: rawConfig,
      previewCard,
      previewCards,
      ...given
    } = body;
    if (
      (previewCard !== undefined || previewCards !== undefined) &&
      !input.dryRun
    )
      throw Error("invalid_input");
    if (
      [rawTemplate, rawCopy, rawConfig].filter((value) => value !== undefined)
        .length !== 1
    )
      throw Error("invalid_input");
    const template =
      rawTemplate === undefined ? undefined : templateInput.parse(rawTemplate);
    const copy =
      rawCopy === undefined ? undefined : copyDashboardInput.parse(rawCopy);
    const metadata = { ...given, teamId };
    const data = copy
      ? {
          ...createCanvasDashboardMetadataSchema.parse(
            dropRetiredCanvasFields(metadata),
          ),
          config: null,
          copy,
        }
      : createCanvasDashboardInputSchema.parse(
          dropRetiredCanvasFields({
            ...metadata,
            config: template
              ? buildTemplate(template, ["data", "template"])
              : rawConfig,
          }),
        );
    async function resolveCreateConfig() {
      return data.config === null
        ? dashboardConfigV2Schema.parse(await planCopy(data.copy))
        : data.config;
    }
    const configJson =
      data.config === null ? undefined : await validate(data.config);
    if (input.dryRun) {
      const config = await resolveCreateConfig();
      if (configJson === undefined) await validate(config);
      return {
        valid: true,
        executed: false,
        preview: {
          action: "create",
          cardCount: config.cards.length,
          layouts: layoutPreview(config),
          configuration: "validated",
          ...(await readDraftCard(config, previewCard, previewCards)),
          versionReserved: false,
        },
      };
    }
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
      // Bind the receipt to the request that produced the configuration.
      template ? { ...data, config: null, template } : data,
      async (id) => ({
        sql: "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,description,icon,config_json,config_version,revision) VALUES(?,?,?,?,?,?,?,?,?,1)",
        bindings: [
          id,
          actor,
          teamId,
          data.visibility,
          data.name,
          data.description,
          data.icon,
          configJson ?? (await validate(await resolveCreateConfig())),
          DASHBOARD_CONFIG_VERSION_V2,
        ],
        tag: "dashboards.insert",
      }),
    );
    const row = await read(id);
    if (!row || row.ownerUserId !== actor) throw Error("conflict");
    const normalized = await getConfig(row);
    if (!normalized) throw Error("denied");
    return detail(row, normalized.config);
  }
  if (!input.id) throw Error("invalid_input");
  const row = await read(input.id);
  if (!row) throw Error("unavailable");
  const normalized = await getConfig(row);
  if (!normalized) throw Error("unavailable");
  if (operation === "get_resource") {
    const config = normalized.config;
    if (input.view === "data" || input.view === "both") {
      const executeFixed = access.executeCanvasFixed;
      if (input.includeConfig || !executeFixed) throw Error("invalid_input");
      if (input.cardIds) {
        if (input.cardId || input.view !== "data") throw Error("invalid_input");
        const cardIds = dashboardCardReadIds.parse(input.cardIds);
        return {
          data: {
            cards: await readSelectedCards(
              config,
              cardIds,
              executeFixed,
              input.timeRange,
            ),
          },
          version: revisionVersion(row.revision),
        };
      }
      if (!input.cardId) throw Error("invalid_input");
      const card = config.cards.find((card) => card.id === input.cardId);
      if (!card) throw Error("unavailable");
      const data = await readCard(config, card, executeFixed);
      return {
        data,
        version: revisionVersion(row.revision),
        ...(input.view === "both"
          ? { definition: await detail(row, config) }
          : {}),
      };
    }
    if (
      input.view !== "definition" ||
      input.cardIds ||
      input.timeRange ||
      (input.includeConfig && input.cardId)
    )
      throw Error("invalid_input");
    const definition = await detail(row, config);
    if (input.includeConfig) onStoredDefinition?.(normalized.stored);
    return definition;
  }
  if (operation === "delete_resource") {
    if (!(await canDelete(row))) throw Error("denied");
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
      tag: "dashboards.delete",
    });
    assertSingleMutation(result.meta.changes);
    return { deleted: true, id: row.id };
  }
  if (row.ownerUserId !== actor) throw Error("denied");
  assertExpectedVersion(input.expectedVersion, revisionVersion(row.revision));
  const config = normalized.config;
  const body = z.record(z.string(), z.unknown()).parse(input.data);
  if (Object.hasOwn(body, "expectedRevision")) throw Error("invalid_input");
  const {
    cardEdits: rawEdits,
    defaults: rawDefaults,
    previewCard,
    previewCards,
    copyCard: rawCopyCard,
    ...metadata
  } = body;
  if (
    (previewCard !== undefined || previewCards !== undefined) &&
    !input.dryRun
  )
    throw Error("invalid_input");
  const partial =
    rawEdits !== undefined ||
    rawDefaults !== undefined ||
    rawCopyCard !== undefined;
  if (partial && metadata.config !== undefined) throw Error("invalid_input");
  const edits =
    rawEdits === undefined
      ? []
      : cardEdits.parse(
          Array.isArray(rawEdits)
            ? rawEdits.map((edit: unknown) =>
                typeof edit === "object" && edit !== null && "card" in edit
                  ? { ...edit, card: dropRetiredCanvasFields(edit.card) }
                  : edit,
              )
            : rawEdits,
        );
  if (rawCopyCard !== undefined) {
    const copy = copyCardInput.parse(rawCopyCard);
    if (config.cards.some((card) => card.id === copy.asCardId))
      throw Error("conflict");
    const source = await planCopy(copy, copy.cardId);
    const card = source.cards[0]!;
    const sourceItem = source.layout.items[0]!;
    edits.unshift({
      action: "upsert",
      card: { ...card, id: copy.asCardId },
      size: copy.size ?? sourceItem.size,
    });
  }
  const defaults =
    rawDefaults === undefined ? {} : defaultsEdit.parse(rawDefaults);
  const siteNames = await comparedSiteNames(edits);
  const edited = () => {
    const next = applyCardEdits(config, edits, row.configVersion, (source) =>
      source.type === "site" ? (siteNames.get(source.siteId) ?? "") : "",
    );
    return { ...next, defaults: { ...next.defaults, ...defaults } };
  };
  const patch = updateCanvasDashboardInputSchema.parse({
    ...metadata,
    ...(metadata.config === undefined
      ? {}
      : { config: dropRetiredCanvasFields(metadata.config) }),
    ...(partial ? { config: edited() } : {}),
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
    const cardsAdded = [...nextCards.keys()].filter((id) => !oldCards.has(id));
    const cardsChanged = [...nextCards.keys()].filter(
      (id) => oldCards.has(id) && oldCards.get(id) !== nextCards.get(id),
    );
    return {
      valid: true,
      executed: false,
      version: revisionVersion(row.revision),
      preview: {
        action: "update",
        cardCount: next.cards.length,
        layouts: layoutPreview(
          next,
          new Set([...cardsAdded, ...cardsChanged, ...editedCardIds(edits)]),
        ),
        changedFields: Object.keys(patch).filter(
          (key) => key !== "expectedRevision",
        ),
        cardsAdded,
        cardsRemoved: [...oldCards.keys()].filter((id) => !nextCards.has(id)),
        cardsChanged,
        configuration: "validated",
        ...(await readDraftCard(next, previewCard, previewCards)),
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
    tag: "dashboards.update",
  });
  assertSingleMutation(result.meta.changes);
  const updated = await read(row.id);
  if (!updated) throw Error("conflict");
  const updatedConfig = await getConfig(updated);
  if (!updatedConfig) throw Error("unavailable");
  return detail(updated, updatedConfig.config);
}
