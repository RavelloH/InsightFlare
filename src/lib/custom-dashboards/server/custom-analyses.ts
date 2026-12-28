import { z } from "zod";

import { inspectJsonBudget } from "@/lib/api-v1/application/request-budget";
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import {
  DASHBOARD_CONFIG_VERSION_V2,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  copyCustomAnalysisSchema,
  createCustomAnalysisSchema,
  CUSTOM_ANALYSIS_KIND,
  type CustomAnalysisDetail,
  type CustomAnalysisList,
  type CustomAnalysisSummary,
  customAnalysisVersionSchema,
  listCustomAnalysesSchema,
  updateCustomAnalysisSchema,
} from "@/lib/custom-dashboards/contract/custom-analysis";
import { createDatabaseRuntime } from "@/lib/db";
import type { SiteAccessRecord } from "@/lib/edge/auth/site-access";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import {
  decodePageCursor,
  encodePageCursor,
  InvalidCursorError,
  pageResponse,
  pageResult,
  paginationBinding,
} from "@/lib/pagination";
import { contentVersion } from "@/lib/resources/mutation/version";

import { validateProjectCanvasConfig } from "./canvas-project-config";

type AnalysisRow = CustomAnalysisSummary & {
  configJson: string;
  configVersion: number;
  createdAt: number;
};
type AnalysisInput =
  | { action: "list"; data: unknown }
  | { action: "read"; id: string }
  | { action: "create"; data: unknown }
  | { action: "copy" | "update"; id: string; version?: string; data: unknown }
  | { action: "archive"; id: string; version?: string };

type FailureCode =
  | "invalid_input"
  | "invalid_cursor"
  | "invalid_config"
  | "forbidden"
  | "not_found"
  | "version_required"
  | "conflict"
  | "config_unavailable";

type AnalysisResult =
  | {
      ok: true;
      data: CustomAnalysisDetail | CustomAnalysisList | { id: string };
    }
  | { ok: false; code: FailureCode; issues?: unknown };

type ProjectAnalysisAccess = {
  /** Issued by the transport's project ACL resolution for each invocation. */
  site: SiteAccessRecord;
  identity: readonly unknown[];
};

const summaryColumns =
  "id, site_id AS siteId, name, description, updated_at AS updatedAt";
const detailColumns =
  summaryColumns +
  ", config_json AS configJson, config_version AS configVersion, created_at AS createdAt";
const activeAnalysis =
  "id = ? AND site_id = ? AND kind = ? AND archived_at IS NULL";
const cursorKey = z.strictObject({
  id: z.string().max(120),
  updatedAt: z.number().int(),
  name: z.string().max(120),
});

function failure(code: FailureCode, issues?: unknown): AnalysisResult {
  return { ok: false, code, ...(issues ? { issues } : {}) };
}

function summary(row: CustomAnalysisSummary): CustomAnalysisSummary {
  const { id, siteId, name, description, updatedAt } = row;
  return { id, siteId, name, description, updatedAt };
}

function snapshot(row: AnalysisRow): Promise<string> {
  return contentVersion([
    CUSTOM_ANALYSIS_KIND,
    row.id,
    row.siteId,
    row.name,
    row.description,
    row.configVersion,
    row.configJson,
    row.createdAt,
    row.updatedAt,
  ]);
}

async function readDetail(
  row: AnalysisRow,
  canEdit: boolean,
): Promise<CustomAnalysisDetail | null> {
  if (
    row.configVersion !== DASHBOARD_CONFIG_VERSION_V2 ||
    new TextEncoder().encode(row.configJson).byteLength >
      DASHBOARD_LIMITS.configBytes
  )
    return null;
  let raw: unknown;
  try {
    raw = JSON.parse(row.configJson);
  } catch {
    return null;
  }
  if (
    !inspectJsonBudget(raw, {
      maxStringBytes: DASHBOARD_LIMITS.configBytes,
      maxNodes: 40_000,
    }).ok
  )
    return null;
  const parsed = dashboardConfigV2Schema.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.cards.some((card) =>
      card.queries.some(
        ({ source }) => source.type !== "site" || source.siteId !== row.siteId,
      ),
    )
  )
    return null;
  return {
    ...summary(row),
    config: parsed.data,
    configVersion: DASHBOARD_CONFIG_VERSION_V2,
    createdAt: row.createdAt,
    version: await snapshot(row),
    canEdit,
  };
}

async function validateSaveConfig(
  config: DashboardConfigV2,
  access: ProjectAnalysisAccess,
) {
  return validateProjectCanvasConfig(
    config,
    { kind: "site", siteId: access.site.id, revision: "config" },
    async () => access.identity,
  );
}

/** Shared application boundary. Transports must resolve the current project
 * permission before supplying access. All writes are scoped to the active
 * custom-analysis kind, including the complete atomic snapshot comparison. */
export async function runCustomAnalysisResource(
  env: Pick<Env, "DB" | "MAIN_SECRET">,
  access: ProjectAnalysisAccess,
  input: AnalysisInput,
): Promise<AnalysisResult> {
  const { site, identity } = access;
  if (!site.id || site.id.startsWith("public:") || !identity.length)
    return failure("not_found");

  const canEdit = site.canManage === true;
  if (input.action !== "read" && input.action !== "list" && !canEdit)
    return failure("forbidden");
  const db = createDatabaseRuntime(env.DB);
  if (input.action === "list") {
    const parsed = listCustomAnalysesSchema.safeParse(input.data);
    if (!parsed.success) return failure("invalid_input");
    const { search, limit, cursor, sort } = parsed.data;
    const byName = sort === "name";
    const binding = await paginationBinding([
      "custom-analyses-list-v1",
      site.id,
      identity,
      canEdit,
      search,
      sort,
    ]);
    let after: z.output<typeof cursorKey> | null;
    try {
      after = await decodePageCursor(
        env,
        binding,
        cursor,
        "custom-analyses-list",
        (value) => cursorKey.safeParse(value).data ?? null,
      );
    } catch (error) {
      if (error instanceof InvalidCursorError) return failure("invalid_cursor");
      throw error;
    }
    const rows = await db.all<CustomAnalysisSummary>({
      sql:
        "SELECT " +
        summaryColumns +
        " FROM analysis_definitions WHERE site_id = ? AND kind = ? AND archived_at IS NULL" +
        (search
          ? " AND (instr(lower(name), lower(?)) > 0 OR instr(lower(description), lower(?)) > 0)"
          : "") +
        (after
          ? byName
            ? " AND (name COLLATE NOCASE, id) > (?, ?)"
            : " AND (updated_at, id) < (?, ?)"
          : "") +
        (byName
          ? " ORDER BY name COLLATE NOCASE, id LIMIT ?"
          : " ORDER BY updated_at DESC, id DESC LIMIT ?"),
      bindings: [
        site.id,
        CUSTOM_ANALYSIS_KIND,
        ...(search ? [search, search] : []),
        ...(after ? [byName ? after.name : after.updatedAt, after.id] : []),
        limit + 1,
      ],
      tag: "custom-analysis.list",
    });
    const { rows: items, hasMore, last } = pageResult(rows.results, limit);
    const nextCursor =
      hasMore && last
        ? await encodePageCursor(env, binding, {
            updatedAt: last.updatedAt,
            name: last.name,
            id: last.id,
          })
        : null;
    return {
      ok: true,
      data: { ...pageResponse(items, limit, nextCursor), canCreate: canEdit },
    };
  }

  const now = Math.floor(appNow() / 1000);
  async function create(
    name: string,
    description: string,
    config: DashboardConfigV2,
  ): Promise<AnalysisResult> {
    const checked = await validateSaveConfig(config, access);
    if (!checked.ok) return failure("invalid_config", checked.issues);
    const configJson = serializeDashboardConfigV2(checked.config);
    if (configJson === null) return failure("invalid_config");
    const row: AnalysisRow = {
      id: crypto.randomUUID(),
      siteId: site.id,
      name,
      description,
      configJson,
      configVersion: DASHBOARD_CONFIG_VERSION_V2,
      createdAt: now,
      updatedAt: now,
    };
    await db.run({
      sql: "INSERT INTO analysis_definitions (id, site_id, kind, name, description, config_json, config_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      bindings: [
        row.id,
        row.siteId,
        CUSTOM_ANALYSIS_KIND,
        row.name,
        row.description,
        row.configJson,
        row.configVersion,
        row.createdAt,
        row.updatedAt,
      ],
      tag: "custom-analysis.create",
    });
    const data = await readDetail(row, true);
    return data ? { ok: true, data } : failure("config_unavailable");
  }

  if (input.action === "create") {
    const parsed = createCustomAnalysisSchema.safeParse(input.data);
    if (!parsed.success) return failure("invalid_input");
    const { name, description, config } = parsed.data;
    return create(name, description, config);
  }

  const bindings = [input.id, site.id, CUSTOM_ANALYSIS_KIND];
  const row = await db.first<AnalysisRow>({
    sql:
      "SELECT " +
      detailColumns +
      " FROM analysis_definitions WHERE " +
      activeAnalysis +
      " LIMIT 1",
    bindings,
    tag: "custom-analysis.read",
  });
  if (!row) return failure("not_found");
  if (input.action === "read") {
    const detail = await readDetail(row, canEdit);
    return detail ? { ok: true, data: detail } : failure("config_unavailable");
  }
  if (!customAnalysisVersionSchema.safeParse(input.version).success)
    return failure("version_required");
  if (input.version !== (await snapshot(row))) return failure("conflict");

  const snapshotWhere =
    activeAnalysis +
    " AND name = ? AND description = ? AND config_json = ? AND config_version = ? AND created_at = ? AND updated_at = ?";
  const snapshotBindings = [
    ...bindings,
    row.name,
    row.description,
    row.configJson,
    row.configVersion,
    row.createdAt,
    row.updatedAt,
  ];
  if (input.action === "archive") {
    const result = await db.run({
      sql:
        "UPDATE analysis_definitions SET archived_at = ?, updated_at = ? WHERE " +
        snapshotWhere,
      bindings: [now, now, ...snapshotBindings],
      tag: "custom-analysis.archive",
    });
    return Number(result.meta?.changes) === 1
      ? { ok: true, data: { id: row.id } }
      : failure("conflict");
  }
  const previous = await readDetail(row, true);
  if (!previous) return failure("config_unavailable");
  if (input.action === "copy") {
    const parsed = copyCustomAnalysisSchema.safeParse(input.data);
    if (!parsed.success) return failure("invalid_input");
    return create(parsed.data.name, previous.description, previous.config);
  }

  const patch = updateCustomAnalysisSchema.safeParse(input.data);
  if (!patch.success) return failure("invalid_input");
  const { name = row.name, description = row.description, config } = patch.data;
  const checked = config && (await validateSaveConfig(config, access));
  if (checked && !checked.ok) return failure("invalid_config", checked.issues);
  const configJson = checked
    ? serializeDashboardConfigV2(checked.config)
    : row.configJson;
  if (configJson === null) return failure("invalid_config");
  const result = await db.run({
    sql:
      "UPDATE analysis_definitions SET name = ?, description = ?, config_json = ?, updated_at = ? WHERE " +
      snapshotWhere,
    bindings: [name, description, configJson, now, ...snapshotBindings],
    tag: "custom-analysis.update",
  });
  if (Number(result.meta?.changes) !== 1) return failure("conflict");
  const data = await readDetail(
    { ...row, name, description, configJson, updatedAt: now },
    true,
  );
  return data ? { ok: true, data } : failure("config_unavailable");
}
