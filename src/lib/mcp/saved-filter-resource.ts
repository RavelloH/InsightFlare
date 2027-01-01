import { z } from "zod";

import { parseApiV1FilterDsl } from "@/lib/api-v1/analytics/overview";
import { createDatabaseRuntime } from "@/lib/db";
import { assertAnalyticsFilterAccess } from "@/lib/edge/analytics/contract/filter-access";
import type { Env } from "@/lib/edge/types";
import {
  FILTER_DSL_MAX_LENGTH,
  FILTER_DSL_VERSION,
  type FilterDocument,
} from "@/lib/filter-contract";
import {
  previewResourceCreate,
  previewResourceUpdate,
} from "@/lib/resources/mutation/preview";
import { createWithReceipt } from "@/lib/resources/mutation/receipts";
import {
  assertExpectedVersion,
  contentVersion,
} from "@/lib/resources/mutation/version";

import { McpFilterError, mcpResourceNotFoundError } from "./errors";
import { filterIssueOf } from "./filter-issue";

const fields = z.strictObject({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000),
  visibility: z.enum(["private", "team"]),
  scopePreference: z.enum(["auto", "event", "session", "visitor"]),
  filterDsl: z.string().min(1).max(FILTER_DSL_MAX_LENGTH),
});
export const createSavedFilterSchema = fields.extend({
  description: fields.shape.description.default(""),
  visibility: fields.shape.visibility.default("private"),
  scopePreference: fields.shape.scopePreference.default("auto"),
});
export const updateSavedFilterSchema = fields
  .partial()
  .refine((value) => Object.keys(value).length > 0);
type Fields = z.infer<typeof fields>;
type Row = Fields & {
  id: string;
  siteId: string;
  ownerUserId: string;
  filterDslVersion: number;
  createdAt: number;
  updatedAt: number;
};
const projection =
  "id,site_id AS siteId,owner_user_id AS ownerUserId,name,description,visibility,scope_preference AS scopePreference,filter_dsl AS filterDsl,filter_dsl_version AS filterDslVersion,created_at AS createdAt,updated_at AS updatedAt";
type Input = {
  id?: string;
  action?: "create" | "update";
  dryRun?: boolean;
  data?: unknown;
  idempotencyKey?: string;
  confirmId?: string;
  expectedVersion?: string;
};
function version(row: Row) {
  return contentVersion([
    row.id,
    row.siteId,
    row.ownerUserId,
    row.name,
    row.description,
    row.visibility,
    row.scopePreference,
    row.filterDsl,
    row.filterDslVersion,
    row.createdAt,
    row.updatedAt,
  ]);
}
function validate(data: Fields, scopes: readonly string[]) {
  const principal = { kind: "oauth", scopes } as const;
  let document: FilterDocument | undefined;
  try {
    document = parseApiV1FilterDsl(data.filterDsl);
    if (!document.root) throw Error("empty");
    assertAnalyticsFilterAccess(document, principal);
  } catch (error) {
    const issue = filterIssueOf(error, {
      path: ["data", "filterDsl"],
      principal,
      document,
    });
    throw issue ? new McpFilterError([issue]) : Error("invalid_filter");
  }
}
export async function runSavedFilter(
  env: Env,
  operation: "get_resource" | "save_resource" | "delete_resource",
  input: Input,
  context: {
    siteId: string;
    teamId: string;
    actorUserId?: string;
    grantId?: string;
    canManage: boolean;
    scopes?: readonly string[];
  },
) {
  const db = createDatabaseRuntime(env.DB);
  const { siteId, teamId, actorUserId, grantId, canManage } = context;
  const read = (id: string) =>
    db.first<Row>({
      sql:
        "SELECT " +
        projection +
        " FROM saved_filters WHERE site_id=? AND id=? AND (visibility='team' OR owner_user_id=?) AND EXISTS(SELECT 1 FROM sites WHERE id=? AND team_id=?)",
      bindings: [siteId, id, actorUserId ?? "", siteId, teamId],
      tag: "mcp.saved_filters.first",
    });
  const resource = async (row: Row) => ({
    data: {
      id: row.id,
      siteId: row.siteId,
      name: row.name,
      description: row.description,
      visibility: row.visibility,
      scopePreference: row.scopePreference,
      filterDsl: row.filterDsl,
      filterDslVersion: row.filterDslVersion,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      isOwner: row.ownerUserId === actorUserId,
      canEdit: row.ownerUserId === actorUserId && canManage,
      canDelete: Boolean(
        actorUserId &&
        canManage &&
        (row.ownerUserId === actorUserId || row.visibility === "team"),
      ),
    },
    version: await version(row),
  });
  if (operation !== "get_resource" && (!actorUserId || !grantId || !canManage))
    throw Error("denied");
  if (operation === "save_resource" && input.action === "create") {
    if (input.id || input.expectedVersion) throw Error("invalid_input");
    const data = createSavedFilterSchema.parse(input.data);
    validate(data, context.scopes ?? []);
    if (input.dryRun) return previewResourceCreate("saved_filter", data);
    if (!input.idempotencyKey || !grantId || !actorUserId)
      throw Error("invalid_input");
    const id = await createWithReceipt(
      db,
      { grantId, siteId, kind: "saved_filter", key: input.idempotencyKey },
      data,
      (id) => ({
        sql: "INSERT INTO saved_filters(id,site_id,owner_user_id,name,description,visibility,scope_preference,filter_dsl,filter_dsl_version) SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM saved_filters WHERE site_id=? AND owner_user_id=? AND filter_dsl=? AND scope_preference=?)",
        bindings: [
          id,
          siteId,
          actorUserId,
          data.name,
          data.description,
          data.visibility,
          data.scopePreference,
          data.filterDsl,
          FILTER_DSL_VERSION,
          siteId,
          actorUserId,
          data.filterDsl,
          data.scopePreference,
        ],
        tag: "mcp.saved_filters.insert",
      }),
    );
    const row = await read(id);
    if (!row || row.ownerUserId !== actorUserId) throw Error("conflict");
    return resource(row);
  }
  if (!input.id) throw Error("invalid_input");
  const row = await read(input.id);
  if (!row) throw mcpResourceNotFoundError();
  if (operation === "get_resource") return resource(row);
  const currentVersion = await version(row);
  // CAS binds all visible fields and the owner. A concurrent sharing change
  // cannot turn a team-visible delete into a private-resource delete.
  const predicate =
    "id=? AND site_id=? AND owner_user_id=? AND name=? AND description=? AND visibility=? AND scope_preference=? AND filter_dsl=? AND filter_dsl_version=? AND updated_at=?";
  const bindings = [
    row.id,
    siteId,
    row.ownerUserId,
    row.name,
    row.description,
    row.visibility,
    row.scopePreference,
    row.filterDsl,
    row.filterDslVersion,
    row.updatedAt,
  ];
  if (operation === "delete_resource") {
    if (row.ownerUserId !== actorUserId && row.visibility !== "team")
      throw Error("denied");
    if (!input.confirmId)
      return {
        preview: true,
        id: row.id,
        name: row.name,
        version: currentVersion,
      };
    if (input.confirmId !== row.id || input.expectedVersion !== currentVersion)
      throw Error("conflict");
    const result = await db.run({
      sql: "DELETE FROM saved_filters WHERE " + predicate,
      bindings,
      tag: "mcp.saved_filters.delete",
    });
    if (result.meta.changes !== 1) throw Error("conflict");
    return { deleted: true, id: row.id };
  }
  if (row.ownerUserId !== actorUserId) throw Error("denied");
  assertExpectedVersion(input.expectedVersion, currentVersion);
  const patch = updateSavedFilterSchema.parse(input.data);
  const data = fields.parse({
    name: row.name,
    description: row.description,
    visibility: row.visibility,
    scopePreference: row.scopePreference,
    filterDsl: row.filterDsl,
    ...patch,
  });
  validate(data, context.scopes ?? []);
  if (input.dryRun)
    return previewResourceUpdate("saved_filter", row, data, currentVersion);
  const result = await db.run({
    sql:
      "UPDATE saved_filters SET name=?,description=?,visibility=?,scope_preference=?,filter_dsl=?,filter_dsl_version=?,updated_at=unixepoch() WHERE " +
      predicate +
      " AND NOT EXISTS (SELECT 1 FROM saved_filters AS duplicate WHERE duplicate.site_id=? AND duplicate.owner_user_id=? AND duplicate.filter_dsl=? AND duplicate.scope_preference=? AND duplicate.id<>?)",
    bindings: [
      data.name,
      data.description,
      data.visibility,
      data.scopePreference,
      data.filterDsl,
      FILTER_DSL_VERSION,
      ...bindings,
      siteId,
      row.ownerUserId,
      data.filterDsl,
      data.scopePreference,
      row.id,
    ],
    tag: "mcp.saved_filters.update",
  });
  if (result.meta.changes !== 1) throw Error("conflict");
  const updated = await read(row.id);
  if (!updated) throw Error("conflict");
  return resource(updated);
}
