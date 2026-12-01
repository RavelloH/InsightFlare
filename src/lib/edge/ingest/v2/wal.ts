import type { SqlBinding } from "@/lib/edge/ingest/sql";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import type { LegacyEventRecord, LogLine } from "./lines";

export const WAL_TARGET_BYTES = 64 * 1024;

interface SqlCursor {
  toArray(): Record<string, unknown>[];
  readonly rowsWritten?: number;
}

export interface WalStorage {
  sql: {
    exec(query: string, ...bindings: SqlBinding[]): SqlCursor;
  };
  transactionSync<T>(callback: () => T): T;
}

export interface WalMeta {
  fmt: 1;
  seq: number;
  bank: 0 | 1;
  parts: number;
  checkpointSeq: number;
  epoch: number;
  headFirst: number | null;
  headBytes: number;
  tailBytes: number;
  checkpointBytes: number;
  nextColdSegmentId: number;
}

interface MetaRow {
  v: string;
}

interface BlockRow {
  first: number;
  p: string;
}

const encoder = new TextEncoder();

function readRows<T>(
  storage: WalStorage,
  query: string,
  ...bindings: SqlBinding[]
): T[] {
  return storage.sql.exec(query, ...bindings).toArray() as T[];
}

function run(
  storage: WalStorage,
  query: string,
  ...bindings: SqlBinding[]
): number {
  const cursor = storage.sql.exec(query, ...bindings);
  cursor.toArray();
  return cursor.rowsWritten ?? 0;
}

export function initializeWalSchema(storage: WalStorage): void {
  storage.sql
    .exec(
      "CREATE TABLE IF NOT EXISTS wal (first INTEGER PRIMARY KEY, p TEXT NOT NULL)",
    )
    .toArray();
  storage.sql
    .exec(
      "CREATE TABLE IF NOT EXISTS ckpt (part INTEGER PRIMARY KEY, p TEXT NOT NULL)",
    )
    .toArray();
  storage.sql
    .exec(
      "CREATE TABLE IF NOT EXISTS meta (k INTEGER PRIMARY KEY, v TEXT NOT NULL)",
    )
    .toArray();
  storage.sql
    .exec(
      "CREATE TABLE IF NOT EXISTS coldv (segment_id INTEGER PRIMARY KEY, p TEXT NOT NULL)",
    )
    .toArray();
  storage.sql
    .exec(
      "CREATE TABLE IF NOT EXISTS quarantine (s INTEGER PRIMARY KEY, p TEXT NOT NULL, err TEXT NOT NULL)",
    )
    .toArray();
}

export function readWalMeta(storage: WalStorage): WalMeta | null {
  const row = readRows<MetaRow>(storage, "SELECT v FROM meta WHERE k = 0")[0];
  if (!row) return null;
  const meta = JSON.parse(row.v) as WalMeta;
  if (
    meta.fmt !== 1 ||
    !Number.isSafeInteger(meta.seq) ||
    meta.seq < 0 ||
    !Number.isSafeInteger(meta.epoch) ||
    meta.epoch < 0 ||
    (meta.bank !== 0 && meta.bank !== 1) ||
    !Number.isSafeInteger(meta.parts) ||
    meta.parts < 0 ||
    meta.parts >= 1000 ||
    !Number.isSafeInteger(meta.checkpointSeq) ||
    meta.checkpointSeq < 0 ||
    meta.checkpointSeq > meta.seq ||
    (meta.headFirst !== null &&
      (!Number.isSafeInteger(meta.headFirst) ||
        meta.headFirst < 1 ||
        meta.headFirst > meta.seq)) ||
    !Number.isSafeInteger(meta.headBytes) ||
    meta.headBytes < 0 ||
    !Number.isSafeInteger(meta.tailBytes) ||
    meta.tailBytes < 0 ||
    !Number.isSafeInteger(meta.checkpointBytes) ||
    meta.checkpointBytes < 0 ||
    !Number.isSafeInteger(meta.nextColdSegmentId) ||
    meta.nextColdSegmentId < 1
  ) {
    throw new Error("Invalid LogDO WAL metadata");
  }
  return meta;
}

export function createInitialWalMeta(): WalMeta {
  return {
    fmt: 1,
    seq: 0,
    bank: 0,
    parts: 0,
    checkpointSeq: 0,
    epoch: 0,
    headFirst: null,
    headBytes: 0,
    tailBytes: 0,
    checkpointBytes: 0,
    nextColdSegmentId: 1,
  };
}

/** Only use on a new V2 namespace or inside the verified V1 migration boundary. */
export function initializeWalMeta(storage: WalStorage): WalMeta {
  return storage.transactionSync(() => {
    const current = readWalMeta(storage);
    if (current) return current;
    const meta = createInitialWalMeta();
    const inserted = run(
      storage,
      "INSERT OR IGNORE INTO meta (k, v) VALUES (0, ?)",
      JSON.stringify(meta),
    );
    if (inserted !== 1) return readWalMeta(storage)!;
    return meta;
  });
}

/** One logical append, including sequence metadata, commits in one DO transaction. */
export function appendWalLineInTransaction(
  storage: WalStorage,
  line: LogLine,
  updateMeta?: (meta: WalMeta) => void,
): WalMeta {
  const payload = `${JSON.stringify(line)}\n`;
  const bytes = encoder.encode(payload).byteLength;
  const meta = readWalMeta(storage);
  if (!meta) throw new Error("LogDO WAL not initialized");
  if (line.s !== meta.seq + 1) {
    throw new Error(`Noncontiguous WAL append ${line.s} after ${meta.seq}`);
  }
  const newBlock =
    meta.headFirst === null || meta.headBytes + bytes > WAL_TARGET_BYTES;
  if (newBlock) {
    if (
      run(
        storage,
        "INSERT INTO wal (first, p) VALUES (?, ?)",
        line.s,
        payload,
      ) !== 1
    ) {
      throw new Error("LogDO WAL block insert failed");
    }
    meta.headFirst = line.s;
    meta.headBytes = bytes;
  } else {
    if (
      run(
        storage,
        "UPDATE wal SET p = p || ? WHERE first = ?",
        payload,
        meta.headFirst,
      ) !== 1
    ) {
      throw new Error("LogDO WAL head disappeared");
    }
    meta.headBytes += bytes;
  }
  meta.seq = line.s;
  meta.tailBytes += bytes;
  updateMeta?.(meta);
  if (
    run(storage, "UPDATE meta SET v = ? WHERE k = 0", JSON.stringify(meta)) !==
    1
  ) {
    throw new Error("LogDO WAL metadata update failed");
  }
  // Counts successful SQL appends within the current invocation, like
  // the storage row counters (an enclosing transaction can still fail).
  const logger = currentInvocationLogger();
  logger?.increment("logdoAppends");
  logger?.setPerformance({
    logdoTailBytes: meta.tailBytes,
    logdoCheckpointBytes: meta.checkpointBytes,
  });
  return meta;
}

/** One logical append, including sequence metadata, commits in one DO transaction. */
export function appendWalLine(storage: WalStorage, line: LogLine): WalMeta {
  return storage.transactionSync(() =>
    appendWalLineInTransaction(storage, line),
  );
}

export function decodeBlock(row: BlockRow): LogLine[] {
  if (!row.p.endsWith("\n"))
    throw new Error(`Unterminated LogDO WAL block ${row.first}`);
  const lines = row.p
    .slice(0, -1)
    .split("\n")
    .map((json) => JSON.parse(json) as LogLine);
  if (lines[0]?.s !== row.first) {
    throw new Error(`LogDO WAL block key mismatch ${row.first}`);
  }
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]!.s !== lines[i - 1]!.s + 1) {
      throw new Error(`LogDO WAL block sequence gap ${row.first}`);
    }
  }
  return lines;
}

export interface WalReadResult {
  lines: LogLine[];
  nextSeq: number;
  blocksRead: number;
  bytesRead: number;
}

/** Reads at most maxLines; the first indexed lookup finds the containing block. */
export function readWalRange(
  storage: WalStorage,
  from: number,
  to: number,
  maxLines: number,
): WalReadResult {
  if (
    !Number.isSafeInteger(from) ||
    from < 1 ||
    !Number.isSafeInteger(to) ||
    to < from - 1
  ) {
    throw new Error("Invalid LogDO WAL range");
  }
  if (!Number.isSafeInteger(maxLines) || maxLines < 1) {
    throw new Error("Invalid LogDO WAL read budget");
  }
  const result: WalReadResult = {
    lines: [],
    nextSeq: from,
    blocksRead: 0,
    bytesRead: 0,
  };
  if (to < from) return result;
  let blocks = readRows<BlockRow>(
    storage,
    "SELECT first, p FROM wal WHERE first <= ? ORDER BY first DESC LIMIT 1",
    from,
  );
  if (blocks.length === 0) throw new Error(`Missing LogDO WAL seq ${from}`);
  let lastFirst = blocks[0]!.first;
  while (
    blocks.length > 0 &&
    result.lines.length < maxLines &&
    result.nextSeq <= to
  ) {
    for (const block of blocks) {
      result.blocksRead += 1;
      result.bytesRead += encoder.encode(block.p).byteLength;
      for (const line of decodeBlock(block)) {
        if (line.s < result.nextSeq) continue;
        if (line.s > to || result.lines.length >= maxLines) break;
        if (line.s !== result.nextSeq) {
          throw new Error(`Missing LogDO WAL seq ${result.nextSeq}`);
        }
        result.lines.push(line);
        result.nextSeq += 1;
      }
      lastFirst = block.first;
      if (result.lines.length >= maxLines || result.nextSeq > to) break;
    }
    if (result.lines.length >= maxLines || result.nextSeq > to) break;
    blocks = readRows<BlockRow>(
      storage,
      "SELECT first, p FROM wal WHERE first > ? ORDER BY first LIMIT 16",
      lastFirst,
    );
  }
  if (result.nextSeq <= to && result.lines.length < maxLines) {
    throw new Error(`Missing LogDO WAL seq ${result.nextSeq}`);
  }
  return result;
}

/** Resolve a checkpointed dependency from its pinned WAL sequence. */
export function readLegacyEventRecord(
  storage: WalStorage,
  seq: number,
  eventId: string,
): LegacyEventRecord {
  const line = readWalRange(storage, seq, seq, 1).lines[0];
  if (line?.k !== "ev" || line.r.eventId !== eventId) {
    throw new Error(`Invalid LogDO event reference ${eventId} at ${seq}`);
  }
  return line.r;
}
