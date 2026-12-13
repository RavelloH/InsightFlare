import type { SqlBinding } from "@/lib/edge/ingest/sql";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import {
  type EventRecord,
  isEventRecordV4,
  type LegacyEventRecord,
  type LogLine,
} from "./lines";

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
  /** Metadata may lag the tail. The missing fields are derived from WAL. */
  journaled?: true;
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
const liveHeads = new WeakMap<WalStorage, WalMeta>();
interface WalWrite {
  insert: boolean;
  payload: string;
}
const pendingWrites = new WeakMap<WalStorage, Map<number, WalWrite>>();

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

function readStoredWalMeta(storage: WalStorage): WalMeta | null {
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

/** Read only an in-memory WAL head, without falling back to durable reads. */
export function peekLiveWalMeta(storage: WalStorage): WalMeta | null {
  const head = liveHeads.get(storage);
  return head ? { ...head } : null;
}

/** Use the immutable committed head snapshot while this instance owns the WAL. */
export function readWalMeta(storage: WalStorage): WalMeta | null {
  const live = liveHeads.get(storage);
  if (live) return { ...live };
  const meta = readStoredWalMeta(storage);
  if (meta?.journaled) readJournalTail(storage, meta);
  return meta;
}

function readJournalTail(storage: WalStorage, meta: WalMeta): WalReadResult {
  const result: WalReadResult = {
    lines: [],
    nextSeq: meta.checkpointSeq + 1,
    blocksRead: 0,
    bytesRead: 0,
  };
  const rows = readRows<BlockRow>(
    storage,
    "SELECT first, p FROM wal WHERE first > ? ORDER BY first",
    meta.checkpointSeq,
  );
  for (const row of rows) {
    const bytes = encoder.encode(row.p).byteLength;
    result.blocksRead++;
    result.bytesRead += bytes;
    for (const line of decodeBlock(row)) {
      if (line.s !== result.nextSeq++)
        throw new Error("Missing LogDO journal sequence");
      result.lines.push(line);
      if (line.s > meta.seq) {
        meta.seq = line.s;
        if (line.k === "epoch") {
          if (line.e !== meta.epoch + 1)
            throw new Error("Nonmonotonic LogDO journal epoch");
          meta.epoch = line.e;
        } else if (line.k === "demote") {
          for (const [segmentId] of Object.values(line.b))
            meta.nextColdSegmentId = Math.max(
              meta.nextColdSegmentId,
              segmentId + 1,
            );
        }
      }
    }
    meta.headFirst = row.first;
    meta.headBytes = bytes;
  }
  if (result.nextSeq !== meta.seq + 1)
    throw new Error("Missing LogDO journal head");
  meta.tailBytes = result.bytesRead;
  return result;
}

/** Recover the checkpoint metadata and tail with one pass over the WAL. */
export function readWalForRecovery(storage: WalStorage): {
  meta: WalMeta;
  tail: WalReadResult;
} {
  const meta = readStoredWalMeta(storage);
  if (!meta) throw new Error("LogDO WAL not initialized");
  const start = meta.checkpointSeq + 1;
  return {
    meta,
    tail: meta.journaled
      ? readJournalTail(storage, meta)
      : readWalRange(
          storage,
          start,
          meta.seq,
          Math.max(1, meta.seq - start + 1),
        ),
  };
}

/** Only a live, recovered LogDO enables one-row appends. */
export function openWalJournal(storage: WalStorage, meta: WalMeta): void {
  if (!meta.journaled) {
    const journaled: WalMeta = { ...meta, journaled: true };
    if (
      run(
        storage,
        "UPDATE meta SET v = ? WHERE k = 0",
        JSON.stringify(journaled),
      ) !== 1
    )
      throw new Error("LogDO WAL journal initialization failed");
    meta = journaled;
  }
  liveHeads.set(storage, { ...meta });
}

export function closeWalJournal(storage: WalStorage): void {
  liveHeads.delete(storage);
}

/** Publish the head in memory only as part of the matching SQLite operation. */
export function updateWalMeta(storage: WalStorage, meta: WalMeta): void {
  if (
    run(storage, "UPDATE meta SET v = ? WHERE k = 0", JSON.stringify(meta)) !==
    1
  )
    throw new Error("LogDO WAL metadata update failed");
  if (liveHeads.has(storage)) liveHeads.set(storage, { ...meta });
}

export function walTransaction<T>(storage: WalStorage, callback: () => T): T {
  if (pendingWrites.has(storage)) return callback();
  const before = liveHeads.get(storage);
  try {
    return storage.transactionSync(callback);
  } catch (error) {
    if (before) liveHeads.set(storage, before);
    throw error;
  }
}

/** Flush adjacent maintenance records in one SQLite write per touched block. */
export function batchWalWrites<T>(storage: WalStorage, callback: () => T): T {
  return walTransaction(storage, () => {
    if (!liveHeads.has(storage) || pendingWrites.has(storage))
      throw new Error("LogDO WAL batching requires its live journal");
    const writes = new Map<number, WalWrite>();
    pendingWrites.set(storage, writes);
    try {
      const result = callback();
      for (const [first, write] of writes)
        writeWalBlock(storage, first, write.payload, write.insert);
      return result;
    } finally {
      pendingWrites.delete(storage);
    }
  });
}

function writeWalBlock(
  storage: WalStorage,
  first: number,
  payload: string,
  insert: boolean,
): void {
  const changed = insert
    ? run(storage, "INSERT INTO wal (first, p) VALUES (?, ?)", first, payload)
    : run(storage, "UPDATE wal SET p = p || ? WHERE first = ?", payload, first);
  if (changed !== 1)
    throw new Error(
      insert ? "LogDO WAL block insert failed" : "LogDO WAL head disappeared",
    );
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
  const first = newBlock ? line.s : meta.headFirst!;
  const writes = pendingWrites.get(storage);
  if (writes) {
    const entry = writes.get(first);
    if (entry) entry.payload += payload;
    else writes.set(first, { insert: newBlock, payload });
  } else writeWalBlock(storage, first, payload, newBlock);
  if (newBlock) {
    meta.headFirst = line.s;
    meta.headBytes = bytes;
  } else {
    meta.headBytes += bytes;
  }
  meta.seq = line.s;
  meta.tailBytes += bytes;
  updateMeta?.(meta);
  if (liveHeads.has(storage)) liveHeads.set(storage, { ...meta });
  else updateWalMeta(storage, meta);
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
  return walTransaction(storage, () =>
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

/**
 * Bounded decoded-block cache for a single synchronous, immutable planning
 * operation. Never retain it across an await or a WAL mutation.
 */
export class WalPlanReader {
  private readonly blocks = new Map<
    number,
    { lines: LogLine[]; bytes: number }
  >();
  private bytes = 0;
  constructor(private readonly storage: WalStorage) {}

  remember(row: BlockRow, lines: LogLine[], bytes: number): void {
    if (this.blocks.has(row.first) || bytes > 1024 * 1024) return;
    this.blocks.set(row.first, { lines, bytes });
    this.bytes += bytes;
    while (this.bytes > 1024 * 1024 || this.blocks.size > 16) {
      const first = this.blocks.keys().next().value!;
      this.bytes -= this.blocks.get(first)!.bytes;
      this.blocks.delete(first);
    }
  }

  read(seq: number): LogLine {
    for (const [first, block] of this.blocks) {
      if (seq >= first && seq - first < block.lines.length) {
        this.blocks.delete(first);
        this.blocks.set(first, block);
        return block.lines[seq - first]!;
      }
    }
    return readWalRange(this.storage, seq, seq, 1, this).lines[0]!;
  }
}

/** Reads at most maxLines; the first indexed lookup finds the containing block. */
export function readWalRange(
  storage: WalStorage,
  from: number,
  to: number,
  maxLines: number,
  reader?: WalPlanReader,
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
      const bytes = encoder.encode(block.p).byteLength;
      result.bytesRead += bytes;
      const lines = decodeBlock(block);
      reader?.remember(block, lines, bytes);
      for (const line of lines) {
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
      "SELECT first, p FROM wal WHERE first > ? AND first <= ? ORDER BY first LIMIT ?",
      lastFirst,
      to,
      Math.min(16, maxLines - result.lines.length),
    );
  }
  if (result.nextSeq <= to && result.lines.length < maxLines) {
    throw new Error(`Missing LogDO WAL seq ${result.nextSeq}`);
  }
  return result;
}

/** Resolve any retained event (pre-M3 or M3) from its pinned WAL sequence. */
export function readEventRecord(
  storage: WalStorage,
  seq: number,
  eventId: string,
): EventRecord {
  const line = readWalRange(storage, seq, seq, 1).lines[0];
  if (line?.k !== "ev" || line.r.eventId !== eventId)
    throw new Error(`Invalid LogDO event reference ${eventId} at ${seq}`);
  return line.r;
}

/** Resolve a checkpointed dependency from its pinned WAL sequence. Only
 * pre-M3 records carry Visit dependencies. */
export function readLegacyEventRecord(
  storage: WalStorage,
  seq: number,
  eventId: string,
): LegacyEventRecord {
  const line = readWalRange(storage, seq, seq, 1).lines[0];
  if (
    line?.k !== "ev" ||
    line.r.eventId !== eventId ||
    isEventRecordV4(line.r)
  ) {
    throw new Error(`Invalid LogDO event reference ${eventId} at ${seq}`);
  }
  return line.r;
}
