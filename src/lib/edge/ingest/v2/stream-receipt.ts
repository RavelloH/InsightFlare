import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

/** No stream can register above this epoch: the site of the stream is gone. */
export const DELETED_STREAM_EPOCH = Number.MAX_SAFE_INTEGER;

export interface StreamReceipt {
  epoch: number;
  to_seq: number;
}

export interface StreamBatchPlan {
  readonly sitePk: number;
  readonly epoch: number;
  readonly from: number;
  readonly to: number;
  readonly statements: readonly DatabaseStatement[];
}

const guardSql = `
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM ingest_streams
    WHERE site_pk = ? AND epoch = ? AND to_seq = ?
  ) THEN 1 ELSE json('stream_cas_failed') END
`;

/** Registration preserves a higher epoch and the last committed cursor. */
export function streamRegistrationStatement(
  sitePk: number,
  epoch: number,
): DatabaseStatement {
  if (
    !Number.isSafeInteger(sitePk) ||
    sitePk < 1 ||
    !Number.isSafeInteger(epoch) ||
    epoch < 1
  ) {
    throw new Error("Invalid LogDO stream registration");
  }
  return {
    sql: `
      INSERT INTO ingest_streams (site_pk, epoch, to_seq)
      VALUES (?, ?, 0)
      ON CONFLICT(site_pk) DO UPDATE SET epoch = excluded.epoch
      WHERE ingest_streams.epoch < excluded.epoch
    `,
    bindings: [sitePk, epoch],
    tag: "ingest.v2.stream.register",
  };
}

export function streamReceiptStatement(sitePk: number): DatabaseStatement {
  return {
    sql: "SELECT epoch, to_seq FROM ingest_streams WHERE site_pk = ?",
    bindings: [sitePk],
    tag: "ingest.v2.stream.receipt",
  };
}

/** The guard runs first inside the same D1 batch transaction as business SQL. */
export function makeStreamBatchPlan(input: {
  sitePk: number;
  epoch: number;
  from: number;
  to: number;
  business: readonly DatabaseStatement[];
}): StreamBatchPlan {
  if (
    !Number.isSafeInteger(input.sitePk) ||
    input.sitePk < 1 ||
    !Number.isSafeInteger(input.epoch) ||
    input.epoch < 1 ||
    !Number.isSafeInteger(input.from) ||
    input.from < 1 ||
    !Number.isSafeInteger(input.to) ||
    input.to < input.from
  ) {
    throw new Error("Invalid LogDO stream batch interval");
  }
  const freezeStatement = (statement: DatabaseStatement): DatabaseStatement =>
    Object.freeze({
      sql: statement.sql,
      bindings: statement.bindings
        ? Object.freeze([...statement.bindings])
        : undefined,
      tag: statement.tag,
    });
  const statements = Object.freeze([
    freezeStatement({
      sql: guardSql,
      bindings: [input.sitePk, input.epoch, input.from - 1],
      tag: "ingest.v2.stream.guard",
    }),
    freezeStatement({
      sql: `
        UPDATE ingest_streams SET to_seq = ?
        WHERE site_pk = ? AND epoch = ? AND to_seq = ?
      `,
      bindings: [input.to, input.sitePk, input.epoch, input.from - 1],
      tag: "ingest.v2.stream.advance",
    }),
    ...input.business.map(freezeStatement),
    freezeStatement(streamReceiptStatement(input.sitePk)),
  ]);
  return Object.freeze({
    sitePk: input.sitePk,
    epoch: input.epoch,
    from: input.from,
    to: input.to,
    statements,
  });
}

export async function readStreamReceipt(
  db: DatabaseRuntime,
  sitePk: number,
): Promise<StreamReceipt | null> {
  return db.first<StreamReceipt>(streamReceiptStatement(sitePk));
}

/**
 * Run before deleting the data of sites. What their Durable Objects still hold
 * then fails in the same D1 transaction that would have written it.
 */
export async function fenceDeletedSiteStreams(
  db: DatabaseRuntime,
  siteIds: readonly string[],
): Promise<void> {
  // One binding is left for the epoch.
  for (let offset = 0; offset < siteIds.length; offset += 99) {
    const ids = siteIds.slice(offset, offset + 99);
    const marks = ids.map(() => "?").join(",");
    // A site that never flushed has no identity yet, and could still do so.
    await db.run({
      sql: `INSERT OR IGNORE INTO site_identities (site_id)
        SELECT id FROM sites WHERE id IN (${marks})`,
      bindings: ids,
      tag: "ingest.v2.stream.delete_identity",
    });
    await db.run({
      sql: `INSERT INTO ingest_streams (site_pk, epoch, to_seq)
        SELECT site_pk, ?, 0 FROM site_identities WHERE site_id IN (${marks})
        ON CONFLICT(site_pk) DO UPDATE SET epoch = excluded.epoch`,
      bindings: [DELETED_STREAM_EPOCH, ...ids],
      tag: "ingest.v2.stream.delete_fence",
    });
  }
}

export class StreamEpochFencedError extends Error {
  readonly sitePk: number;
  readonly localEpoch: number;
  readonly remoteEpoch: number | null;
  readonly remoteSeq: number | null;

  constructor(
    message: string,
    details: {
      sitePk: number;
      localEpoch: number;
      remoteEpoch: number | null;
      remoteSeq?: number | null;
    },
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "StreamEpochFencedError";
    this.sitePk = details.sitePk;
    this.localEpoch = details.localEpoch;
    this.remoteEpoch = details.remoteEpoch;
    this.remoteSeq = details.remoteSeq ?? null;
  }
}

export async function registerStreamEpoch(
  db: DatabaseRuntime,
  sitePk: number,
  epoch: number,
): Promise<StreamReceipt> {
  await db.run(streamRegistrationStatement(sitePk, epoch));
  const receipt = await readStreamReceipt(db, sitePk);
  if (!receipt) {
    throw new Error("LogDO stream receipt missing after registration");
  }
  if (!Number.isSafeInteger(receipt.epoch)) {
    throw new Error("LogDO stream receipt epoch is invalid after registration");
  }
  if (receipt.epoch > epoch) {
    throw new StreamEpochFencedError(
      "LogDO stream epoch fenced during registration",
      {
        sitePk,
        localEpoch: epoch,
        remoteEpoch: receipt.epoch,
        remoteSeq: Number.isSafeInteger(receipt.to_seq) ? receipt.to_seq : null,
      },
    );
  }
  if (receipt.epoch < epoch) {
    throw new Error(
      "LogDO stream epoch registration did not advance remote receipt",
    );
  }
  return receipt;
}

export async function commitStreamBatch(
  db: DatabaseRuntime,
  plan: StreamBatchPlan,
  insertedEventIds?: string[],
): Promise<StreamReceipt> {
  const result = await db.batch(plan.statements);
  const receipt = result.at(-1)?.results?.[0] as StreamReceipt | undefined;
  if (receipt?.epoch !== plan.epoch || receipt.to_seq !== plan.to) {
    throw new Error("LogDO D1 batch did not return its committed receipt");
  }
  if (insertedEventIds) {
    // The stream receipt proves commit; only the targeted INSERT's RETURNING
    // rows prove which facts were new in that transaction.
    for (const [index, statement] of plan.statements.entries()) {
      if (statement.tag !== "ingest.m3.insert.returning") continue;
      const insert = result[index];
      if (!insert?.success) continue;
      for (const row of insert.results ?? []) {
        if (
          row &&
          typeof row === "object" &&
          "event_id" in row &&
          typeof row.event_id === "string"
        )
          insertedEventIds.push(row.event_id);
      }
    }
  }
  return receipt;
}

export type ReceiptResolution =
  | { kind: "fenced"; receipt: StreamReceipt }
  | { kind: "covered"; upto: number }
  | { kind: "partial"; nextFrom: number }
  | { kind: "needs_registration" }
  | { kind: "retry" };

/** A lost response is resolved from a consistent primary receipt read. */
export function resolveStreamReceipt(
  plan: StreamBatchPlan,
  receipt: StreamReceipt,
): ReceiptResolution {
  if (receipt.epoch > plan.epoch) return { kind: "fenced", receipt };
  if (receipt.epoch < plan.epoch) return { kind: "needs_registration" };
  if (receipt.to_seq >= plan.to) return { kind: "covered", upto: plan.to };
  if (receipt.to_seq >= plan.from)
    return { kind: "partial", nextFrom: receipt.to_seq + 1 };
  if (receipt.to_seq === plan.from - 1) return { kind: "retry" };
  throw new Error("LogDO stream receipt regressed before batch start");
}
