import {
  type ReducerState,
  restoreReducerState,
  type SerializedReducerState,
  serializeReducerState,
} from "./state";
import {
  readWalMeta,
  updateWalMeta,
  type WalMeta,
  type WalStorage,
  walTransaction,
} from "./wal";

const CHECKPOINT_PART_BYTES = 1024 * 1024;
const MIN_TAIL_BYTES = 256 * 1024;
const MAX_PARTS = 1000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

interface CheckpointPart {
  part: number;
  p: string;
}

function splitUtf8(payload: string): string[] {
  const bytes = encoder.encode(payload);
  const parts: string[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + CHECKPOINT_PART_BYTES, bytes.length);
    if (end < bytes.length) {
      while ((bytes[end]! & 0xc0) === 0x80) end -= 1;
    }
    if (end <= start)
      throw new Error("Invalid LogDO checkpoint UTF-8 boundary");
    parts.push(decoder.decode(bytes.subarray(start, end)));
    start = end;
  }
  if (parts.length === 0) parts.push("");
  if (parts.length >= MAX_PARTS)
    throw new Error("LogDO checkpoint exceeds bank capacity");
  return parts;
}

export interface CheckpointWriteResult {
  seq: number;
  bank: 0 | 1;
  parts: number;
  bytes: number;
}

/** Bound recovery-tail bytes without rewriting the checkpoint on every append. */
export function shouldCheckpoint(meta: WalMeta, stateEmpty: boolean): boolean {
  if (meta.seq === meta.checkpointSeq) return false;
  if (stateEmpty) return true;
  return meta.tailBytes >= Math.max(MIN_TAIL_BYTES, meta.checkpointBytes);
}

/** The inactive bank and metadata switch commit together. */
export function writeCheckpoint(
  storage: WalStorage,
  state: ReducerState,
): CheckpointWriteResult {
  return walTransaction(storage, () =>
    writeCheckpointInTransaction(storage, state),
  );
}

/** Caller owns the transaction, including migration marker and imported WAL. */
export function writeCheckpointInTransaction(
  storage: WalStorage,
  state: ReducerState,
): CheckpointWriteResult {
  const payload = JSON.stringify(serializeReducerState(state));
  const parts = splitUtf8(payload);
  const bytes = encoder.encode(payload).byteLength;
  const meta = readWalMeta(storage);
  if (!meta || state.seq !== meta.seq) {
    throw new Error("LogDO checkpoint state is not at the durable WAL head");
  }
  if (state.seq === meta.checkpointSeq && meta.parts > 0) {
    return {
      seq: state.seq,
      bank: meta.bank,
      parts: meta.parts,
      bytes,
    };
  }
  const bank: 0 | 1 = meta.bank === 0 ? 1 : 0;
  // The inactive bank may still contain the previous generation. Replace
  // retained part keys directly and delete only the obsolete suffix; the
  // bank switch remains atomic with these writes.
  storage.sql
    .exec(
      "DELETE FROM ckpt WHERE part >= ? AND part < ?",
      bank * MAX_PARTS + parts.length,
      (bank + 1) * MAX_PARTS,
    )
    .toArray();
  for (let i = 0; i < parts.length; i += 1) {
    storage.sql
      .exec(
        "INSERT INTO ckpt (part, p) VALUES (?, ?) ON CONFLICT(part) DO UPDATE SET p = excluded.p",
        bank * MAX_PARTS + i,
        parts[i]!,
      )
      .toArray();
  }
  const next: WalMeta = {
    ...meta,
    journaled: true,
    bank,
    parts: parts.length,
    checkpointSeq: state.seq,
    headFirst: null,
    headBytes: 0,
    tailBytes: 0,
    checkpointBytes: bytes,
  };
  updateWalMeta(storage, next);
  return { seq: state.seq, bank, parts: parts.length, bytes };
}

export function readCheckpoint(
  storage: WalStorage,
  meta: WalMeta,
): ReducerState {
  if (meta.parts === 0) {
    if (meta.checkpointSeq !== 0)
      throw new Error("LogDO checkpoint metadata is incomplete");
    return restoreReducerState({
      seq: 0,
      visits: [],
      coldDirectory: [],
      sessions: [],
      events: [],
      dependencies: [],
      dirtyWatermark: [],
      detachedVisitorCandidates: [],
      pendingEventsByVisit: [],
      pendingIdentitiesByVisit: [],
      pendingPerformanceByVisit: [],
      cursor: 0,
      epoch: 0,
      quarantined: [],
      frozen: [],
    });
  }
  const first = meta.bank * MAX_PARTS;
  const rows = storage.sql
    .exec(
      "SELECT part, p FROM ckpt WHERE part >= ? AND part < ? ORDER BY part",
      first,
      first + meta.parts,
    )
    .toArray() as unknown as CheckpointPart[];
  if (
    rows.length !== meta.parts ||
    rows.some((row, index) => row.part !== first + index)
  ) {
    throw new Error("LogDO checkpoint part missing or out of order");
  }
  const data = JSON.parse(
    rows.map((row) => row.p).join(""),
  ) as SerializedReducerState;
  if (data.seq !== meta.checkpointSeq) {
    throw new Error("LogDO checkpoint sequence mismatch");
  }
  return restoreReducerState(data);
}
