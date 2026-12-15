import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

import { createWithReceipt, type ReceiptPrincipal } from "./receipts";
import { contentVersion } from "./version";

/** Legacy namespace is part of the public retry contract. Never change it. */
export async function analysisCreateId(
  kind: "goal" | "funnel",
  teamId: string,
  siteId: string,
  key?: string,
) {
  if (!key) return crypto.randomUUID();
  return (
    "mcp_" +
    (await contentVersion(
      kind === "goal" ? [teamId, siteId, key] : ["funnel", teamId, siteId, key],
    ))
  );
}

/** Shared deterministic-ID strategy for existing archived D1 resources. */
export async function createWithDeterministicId<T>(input: {
  key?: string;
  create: () => Promise<unknown>;
  read: () => Promise<T | null>;
  matches: (row: T) => boolean;
}): Promise<
  { kind: "created" } | { kind: "replayed"; row: T } | { kind: "conflict" }
> {
  try {
    await input.create();
    return { kind: "created" };
  } catch (error) {
    if (!input.key) throw error;
    const row = await input.read();
    if (!row) throw error;
    return input.matches(row)
      ? { kind: "replayed", row }
      : { kind: "conflict" };
  }
}

/** New keyed management requests use receipts; old deterministic IDs stay stable. */
export async function createAnalysisResource<T>(input: {
  db: DatabaseRuntime;
  kind: "goal" | "funnel";
  teamId: string;
  siteId: string;
  id: string;
  key?: string;
  principal?: ReceiptPrincipal;
  payload: unknown;
  statement: DatabaseStatement;
  read: () => Promise<T | null>;
  matches: (row: T) => boolean;
}): Promise<
  { kind: "created" } | { kind: "replayed"; row: T } | { kind: "conflict" }
> {
  if (!input.key || !input.principal)
    return createWithDeterministicId({
      key: input.key,
      create: () => input.db.run(input.statement),
      read: input.read,
      matches: input.matches,
    });
  try {
    await createWithReceipt(
      input.db,
      {
        ...input.principal,
        kind: input.kind,
        siteId: input.siteId,
        scopeKey: "team:" + input.teamId,
        key: input.key,
      },
      input.payload,
      () => input.statement,
      {
        resourceId: () => input.id,
        legacyReplay: async () => {
          const row = await input.read();
          if (!row) return false;
          if (!input.matches(row)) throw Error("conflict");
          return true;
        },
      },
    );
  } catch (error) {
    if (error instanceof Error && error.message === "conflict")
      return { kind: "conflict" };
    throw error;
  }
  const row = await input.read();
  // A completed request must not revive an archived definition.
  return row ? { kind: "replayed", row } : { kind: "conflict" };
}
