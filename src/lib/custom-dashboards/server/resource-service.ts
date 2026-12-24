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
  dropRetiredCanvasFields,
  isDashboardConfigV2,
  migrateDashboardConfigV1,
  normalizeDashboardConfig,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  createCanvasDashboardInputSchema,
  updateCanvasDashboardInputSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import { LAYOUT_COLUMN_COUNTS } from "@/lib/custom-dashboards/contract/sizes";
import type { VisualIssue } from "@/lib/custom-dashboards/contract/visualization-v2";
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

/** Up to here a preview lists the place of every card. */
const FULL_PREVIEW_CARDS = 40;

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
  const previewCard = canvasWriteSchema(previewCardInput);
  return {
    create: {
      ...create,
      properties: {
        ...create.properties,
        template: canvasWriteSchema(templateInput),
      },
      required: create.required?.filter((key) => key !== "config"),
      description: "Send either template or config.",
    },
    update: omitDerivedField(
      updateCanvasDashboardInputSchema,
      "expectedRevision",
    ),
    cardEdits: canvasWriteSchema(cardEdits),
    defaults: canvasWriteSchema(defaultsEdit),
    previewCard: {
      ...previewCard,
      properties: {
        ...previewCard.properties,
        timeRange: {
          type: "object",
          description: "In the form get_resource takes.",
        },
      },
    },
  };
}

export const dashboardWriteSchemaLinks = () =>
  schemaLinks(dashboardWriteSchemas());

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
  const checkSources = (config: DashboardConfigV2 | DashboardConfig) =>
    checkSourceSet(configSources(config).values());
  async function getConfig(row: Row) {
    const normalized = normalizeDashboardConfig(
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
  function summarize(row: Row, config: DashboardConfigV2 | DashboardConfig) {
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
      canDelete:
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
  function summarizeCards(config: DashboardConfigV2 | DashboardConfig) {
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
    });
    return new Map(results.map((site) => [site.id, site.name]));
  }
  /** One card's data under the caller's own permissions and the budget of a
   * single card, whether it is saved or still a draft. */
  function readCard(
    config: DashboardConfigV2,
    card: DashboardConfigV2["cards"][number],
    executeQuery: DashboardQuery,
    timeRange = input.timeRange,
  ) {
    return readCanvasCardData(config, card, {
      nowMs: access.capturedAtMs ?? Date.now(),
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
  }
  /** Reads a card of the config a dry run would save. */
  async function readDraftCard(
    config: DashboardConfig | DashboardConfigV2,
    raw: unknown,
  ) {
    if (raw === undefined) return { dataExecution: "not_run" as const };
    if (!input.dryRun || !access.executeQuery) throw Error("invalid_input");
    const { cardId, timeRange } = previewCardInput.parse(raw);
    const draft = isDashboardConfigV2(config)
      ? config
      : migrateDashboardConfigV1(config);
    const card = draft.cards.find((item) => item.id === cardId);
    if (!card)
      throw new AgentValidationError(
        [{ path: ["data", "previewCard", "cardId"], reason: "unknown-card" }],
        { topic: "dashboard", item: "editing" },
      );
    return {
      dataExecution: "one_card" as const,
      cardData: await readCard(draft, card, access.executeQuery, timeRange),
    };
  }
  if (operation === "save_resource" && input.action === "create") {
    if (input.id || input.expectedVersion) throw Error("invalid_input");
    const body = z.record(z.string(), z.unknown()).parse(input.data);
    if (Object.hasOwn(body, "teamId")) throw Error("invalid_input");
    const { template: rawTemplate, previewCard, ...given } = body;
    if (previewCard !== undefined && !input.dryRun)
      throw Error("invalid_input");
    if (rawTemplate !== undefined && given.config !== undefined)
      throw Error("invalid_input");
    const template =
      rawTemplate === undefined ? undefined : templateInput.parse(rawTemplate);
    const data = createCanvasDashboardInputSchema.parse(
      dropRetiredCanvasFields({
        ...given,
        ...(template
          ? { config: buildTemplate(template, ["data", "template"]) }
          : {}),
        teamId,
      }),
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
          ...(await readDraftCard(data.config, previewCard)),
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
      // A retry repeats the request, even when a release changed the template.
      template ? { ...data, config: null, template } : data,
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
    if (!normalized) throw Error("denied");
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
    const config = normalized.config;
    if (input.view === "data" || input.view === "both") {
      const executeQuery = access.executeQuery;
      if (!input.cardId || input.includeConfig || !executeQuery)
        throw Error("invalid_input");
      const card = config.cards.find((card) => card.id === input.cardId);
      if (!card) throw Error("unavailable");
      const data = await readCard(config, card, executeQuery);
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
  const config = normalized.config;
  const body = z.record(z.string(), z.unknown()).parse(input.data);
  if (Object.hasOwn(body, "expectedRevision")) throw Error("invalid_input");
  const {
    cardEdits: rawEdits,
    defaults: rawDefaults,
    previewCard,
    ...metadata
  } = body;
  if (previewCard !== undefined && !input.dryRun) throw Error("invalid_input");
  const partial = rawEdits !== undefined || rawDefaults !== undefined;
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
        ...(await readDraftCard(next, previewCard)),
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
  if (!updatedConfig) throw Error("unavailable");
  return detail(updated, updatedConfig.config);
}
