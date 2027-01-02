import {
  CreateAnnotationBodySchema,
  UpdateAnnotationBodySchema,
} from "@/lib/api-v1/contract/resources";
import { createDatabaseRuntime } from "@/lib/db";
import {
  annotationCreateStatement,
  createSiteAnnotationsStore,
  type SiteAnnotation,
} from "@/lib/edge/sites/annotations-store";
import type { Env } from "@/lib/edge/types";
import {
  previewResourceCreate,
  previewResourceUpdate,
} from "@/lib/resources/mutation/preview";
import { createWithReceipt } from "@/lib/resources/mutation/receipts";
import {
  assertExpectedVersion,
  contentVersion,
} from "@/lib/resources/mutation/version";

import { mcpResourceNotFoundError } from "./errors";

type Input = {
  id?: string;
  action?: "create" | "update";
  dryRun?: boolean;
  data?: unknown;
  idempotencyKey?: string;
  confirmId?: string;
  expectedVersion?: string;
};
function version(row: SiteAnnotation) {
  return contentVersion([
    row.id,
    row.siteId,
    row.occurredAt,
    row.title,
    row.description,
    row.createdAt,
    row.updatedAt,
  ]);
}
async function resource(row: SiteAnnotation) {
  return {
    data: {
      ...row,
      createdAt: new Date(row.createdAt * 1000).toISOString(),
      updatedAt: new Date(row.updatedAt * 1000).toISOString(),
    },
    version: await version(row),
  };
}
export async function runAnnotation(
  env: Env,
  operation: "get_resource" | "save_resource" | "delete_resource",
  input: Input,
  context: {
    siteId: string;
    actorUserId?: string;
    grantId?: string;
    canManage: boolean;
  },
) {
  const { siteId, actorUserId, grantId, canManage } = context;
  const store = createSiteAnnotationsStore(env.DB);
  if (operation !== "get_resource" && (!actorUserId || !grantId || !canManage))
    throw Error("denied");
  if (operation === "save_resource" && input.action === "create") {
    if (input.id || input.expectedVersion) throw Error("invalid_input");
    const parsed = CreateAnnotationBodySchema.parse(input.data);
    const data = { ...parsed, description: parsed.description ?? "" };
    if (input.dryRun) return previewResourceCreate("annotation", data);
    if (!input.idempotencyKey || !grantId || !actorUserId)
      throw Error("invalid_input");
    const now = Math.floor(Date.now() / 1000);
    const id = await createWithReceipt(
      createDatabaseRuntime(env.DB),
      { grantId, siteId, kind: "annotation", key: input.idempotencyKey },
      data,
      (id) =>
        annotationCreateStatement(
          { id, siteId, ...data, createdAt: now, updatedAt: now },
          actorUserId,
        ),
    );
    const row = await store.get(siteId, id);
    if (!row) throw Error("conflict");
    return resource(row);
  }
  if (!input.id) throw Error("invalid_input");
  const row = await store.get(siteId, input.id);
  if (!row) throw mcpResourceNotFoundError();
  const currentVersion = await version(row);
  if (operation === "get_resource") return resource(row);
  if (operation === "delete_resource") {
    if (!input.confirmId)
      return {
        preview: true,
        id: row.id,
        name: row.title,
        version: currentVersion,
      };
    if (input.confirmId !== row.id || input.expectedVersion !== currentVersion)
      throw Error("conflict");
    if (!(await store.remove(siteId, row.id, row))) throw Error("conflict");
    return { deleted: true, id: row.id };
  }
  assertExpectedVersion(input.expectedVersion, currentVersion);
  const data = UpdateAnnotationBodySchema.parse(input.data);
  if (input.dryRun)
    return previewResourceUpdate("annotation", row, data, currentVersion);
  const updated = await store.patch(siteId, row.id, data, row);
  if (!updated) throw Error("conflict");
  return resource(updated);
}
