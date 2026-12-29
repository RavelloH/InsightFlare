import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

import { assertSingleMutation, contentVersion } from "./version";

export type ReceiptPrincipal =
  { grantId: string; apiKeyId?: never } | { apiKeyId: string; grantId?: never };

type ReceiptContext = ReceiptPrincipal & {
  siteId: string | null;
  scopeKey?: string;
  kind:
    "saved_filter" | "annotation" | "dashboard" | "site" | "goal" | "funnel";
  key: string;
};

interface Receipt {
  payload_hash: string;
  resource_id: string;
  status: "pending" | "ready";
}

interface ReceiptOptions {
  initialize?: (id: string) => Promise<void>;
  resourceId?: (digest: string) => string;
  legacyReplay?: () => Promise<boolean>;
  mapCreateError?: (error: unknown) => Promise<never>;
}

/** Existing OAuth receipt identities must remain unchanged across upgrades. */
export function receiptId(context: ReceiptContext) {
  return contentVersion([
    context.grantId ?? ["api-key", context.apiKeyId],
    context.siteId,
    context.scopeKey ?? null,
    context.kind,
    context.key,
  ]);
}

function defaultResourceId(kind: ReceiptContext["kind"], id: string) {
  return kind === "dashboard"
    ? [
        id.slice(0, 8),
        id.slice(8, 12),
        id.slice(12, 16),
        id.slice(16, 20),
        id.slice(20, 32),
      ].join("-")
    : "mcp_" + id;
}

/** Atomic D1 create + receipt. Prepare the insert only when a receipt is absent.
 * Optional external initialization is retryable, not atomic. */
export async function createWithReceipt(
  db: DatabaseRuntime,
  context: ReceiptContext,
  payload: unknown,
  statement: (id: string) => DatabaseStatement | Promise<DatabaseStatement>,
  options: ReceiptOptions = {},
): Promise<string> {
  const id = await receiptId(context);
  const hash = await contentVersion(payload);
  const resourceId = options.resourceId
    ? options.resourceId(id)
    : defaultResourceId(context.kind, id);
  const identity = [id, context.grantId ?? null, context.apiKeyId ?? null];
  const prior = () =>
    db.first<Receipt>({
      sql: "SELECT payload_hash,resource_id,status FROM mcp_resource_create_receipts WHERE id=? AND grant_id IS ? AND api_key_id IS ? AND site_id IS ? AND kind=?",
      bindings: [...identity, context.siteId, context.kind],
      tag: "resource_receipts.first",
    });
  let receipt = await prior();
  if (!receipt) {
    try {
      const results = await db.batch([
        await statement(resourceId),
        {
          sql: "INSERT INTO mcp_resource_create_receipts(id,grant_id,api_key_id,site_id,kind,payload_hash,resource_id,status) SELECT ?,?,?,?,?,?,?,? WHERE changes()=1",
          bindings: [
            ...identity,
            context.siteId,
            context.kind,
            hash,
            resourceId,
            options.initialize ? "pending" : "ready",
          ],
          tag: "resource_receipts.insert",
        },
      ]);
      for (const result of results) assertSingleMutation(result.meta.changes);
    } catch (error) {
      receipt = await prior();
      if (!receipt) {
        // Never invent a receipt for a legacy request: the original payload
        // is unavailable after an edit. Its existing deterministic ID remains authoritative.
        if (options.legacyReplay && (await options.legacyReplay()))
          return resourceId;
        if (options.mapCreateError) return options.mapCreateError(error);
        throw error;
      }
    }
    receipt ??= await prior();
  }
  if (
    !receipt ||
    receipt.payload_hash !== hash ||
    receipt.resource_id !== resourceId
  )
    throw Error("conflict");
  if (receipt.status === "pending") {
    if (!options.initialize) throw Error("conflict");
    await options.initialize(resourceId);
    const result = await db.run({
      sql: "UPDATE mcp_resource_create_receipts SET status='ready' WHERE id=? AND grant_id IS ? AND api_key_id IS ? AND payload_hash=? AND resource_id=?",
      bindings: [...identity, hash, resourceId],
      tag: "resource_receipts.finish",
    });
    assertSingleMutation(result.meta.changes);
  }
  return resourceId;
}
