import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";
import { sha256Hex } from "@/lib/sha256";

/** Atomic receipt + create; deletion cannot resurrect a completed request. */
export async function createWithReceipt(
  db: DatabaseRuntime,
  context: {
    grantId: string;
    siteId: string | null;
    scopeKey?: string;
    kind: "saved_filter" | "annotation" | "dashboard";
    key: string;
  },
  payload: unknown,
  statement: (id: string) => DatabaseStatement,
) {
  const id = await sha256Hex(
    JSON.stringify([
      context.grantId,
      context.siteId,
      context.scopeKey ?? null,
      context.kind,
      context.key,
    ]),
  );
  const hash = await sha256Hex(JSON.stringify(payload));
  const resourceId =
    context.kind === "dashboard"
      ? [
          id.slice(0, 8),
          id.slice(8, 12),
          id.slice(12, 16),
          id.slice(16, 20),
          id.slice(20, 32),
        ].join("-")
      : "mcp_" + id;
  const prior = () =>
    db.first<{ payload_hash: string; resource_id: string }>({
      sql: "SELECT payload_hash,resource_id FROM mcp_resource_create_receipts WHERE id=? AND grant_id=? AND site_id IS ? AND kind=?",
      bindings: [id, context.grantId, context.siteId, context.kind],
    });
  let receipt = await prior();
  if (!receipt) {
    try {
      const results = await db.batch([
        statement(resourceId),
        {
          sql: "INSERT INTO mcp_resource_create_receipts(id,grant_id,site_id,kind,payload_hash,resource_id) SELECT ?,?,?,?,?,? WHERE changes()=1",
          bindings: [
            id,
            context.grantId,
            context.siteId,
            context.kind,
            hash,
            resourceId,
          ],
        },
      ]);
      if (results.some((result) => result.meta.changes !== 1))
        throw Error("conflict");
    } catch (error) {
      receipt = await prior();
      if (!receipt) throw error;
    }
  }
  if (
    receipt &&
    (receipt.payload_hash !== hash || receipt.resource_id !== resourceId)
  )
    throw Error("conflict");
  return resourceId;
}
