import {
  type ReducerState,
  restoreReducerState,
  type SerializedReducerState,
} from "./state";
import {
  readWalMeta,
  updateWalMeta,
  type WalMeta,
  type WalStorage,
  walTransaction,
} from "./wal";

const CHECKPOINT_PART_BYTES = 1024 * 1024;
// Every cold start replays the WAL tail, and an idle object is evicted within
// seconds, so a site's tail is replayed far more often than its checkpoint is
// written. Keep the tail short: at least 32 KiB, or a quarter of the
// checkpoint, which bounds checkpoint writes to about four times the WAL bytes.
const MIN_TAIL_BYTES = 32 * 1024;
const TAIL_TO_CHECKPOINT_RATIO = 1 / 4;
const MAX_PARTS = 1000;
const encoder = new TextEncoder();
// A BOM can occur inside a JSON string at a part boundary. Preserve it.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface CheckpointPart {
  part: number;
  p: string;
}

/** Keep the exact fmt=1 JSON shape and entry order, without spreading
 * every Map into a second array or constructing the whole JSON string. */
function* checkpointFragments(state: ReducerState): Generator<string> {
  const fields: Omit<
    Pick<ReducerState, keyof SerializedReducerState>,
    "pendingSubmitVisits" | "submitPendingThrough"
  > &
    Partial<
      Pick<ReducerState, "pendingSubmitVisits" | "submitPendingThrough">
    > = {
    seq: state.seq,
    visits: state.visits,
    coldDirectory: state.coldDirectory,
    sessions: state.sessions,
    events: state.events,
    dependencies: state.dependencies,
    dirtyWatermark: state.dirtyWatermark,
    detachedVisitorCandidates: state.detachedVisitorCandidates,
    ...(state.pendingSubmitVisits.size
      ? { pendingSubmitVisits: state.pendingSubmitVisits }
      : {}),
    ...(state.submitPendingThrough
      ? { submitPendingThrough: state.submitPendingThrough }
      : {}),
    pendingEventsByVisit: state.pendingEventsByVisit,
    pendingIdentitiesByVisit: state.pendingIdentitiesByVisit,
    pendingPerformanceByVisit: state.pendingPerformanceByVisit,
    cursor: state.cursor,
    epoch: state.epoch,
    quarantined: state.quarantined,
    frozen: state.frozen,
  };
  yield "{";
  let firstField = true;
  for (const [key, value] of Object.entries(fields)) {
    yield (firstField ? "" : ",") + JSON.stringify(key) + ":";
    firstField = false;
    if (!(value instanceof Map)) {
      yield JSON.stringify(value);
      continue;
    }
    yield "[";
    let firstEntry = true;
    for (const entry of value) {
      yield (firstEntry ? "" : ",") + JSON.stringify(entry);
      firstEntry = false;
    }
    yield "]";
  }
  yield "}";
}

/** At most one encoded part and one serialized entry at a time.
 * encodeInto never cuts a UTF-8 code point. The inactive bank remains
 * protected by the caller's existing transaction until the meta switch. */
function streamCheckpoint(
  state: ReducerState,
  writePart: (index: number, payload: string) => void,
): { parts: number; bytes: number } {
  // Small sites should not allocate a full megabyte on every checkpoint.
  let buffer = new Uint8Array(16 * 1024);
  let used = 0,
    parts = 0,
    bytes = 0;
  const flush = () => {
    if (!used) return;
    if (parts + 1 >= MAX_PARTS)
      throw new Error("LogDO checkpoint exceeds bank capacity");
    writePart(parts++, decoder.decode(buffer.subarray(0, used)));
    bytes += used;
    used = 0;
  };
  for (let fragment of checkpointFragments(state)) {
    while (fragment.length) {
      const { read, written } = encoder.encodeInto(
        fragment,
        buffer.subarray(used),
      );
      used += written;
      if (read === fragment.length) break;
      fragment = fragment.slice(read);
      if (buffer.length < CHECKPOINT_PART_BYTES) {
        const grown = new Uint8Array(
          Math.min(CHECKPOINT_PART_BYTES, buffer.length * 2),
        );
        grown.set(buffer.subarray(0, used));
        buffer = grown;
      } else flush();
    }
  }
  flush();
  return { parts, bytes };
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
  return (
    meta.tailBytes >=
    Math.max(MIN_TAIL_BYTES, meta.checkpointBytes * TAIL_TO_CHECKPOINT_RATIO)
  );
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
  const meta = readWalMeta(storage);
  if (!meta || state.seq !== meta.seq) {
    throw new Error("LogDO checkpoint state is not at the durable WAL head");
  }
  if (state.seq === meta.checkpointSeq && meta.parts > 0) {
    return {
      seq: state.seq,
      bank: meta.bank,
      parts: meta.parts,
      bytes: meta.checkpointBytes,
    };
  }
  const bank: 0 | 1 = meta.bank === 0 ? 1 : 0;
  const { parts, bytes } = streamCheckpoint(state, (index, payload) => {
    storage.sql
      .exec(
        "INSERT INTO ckpt (part, p) VALUES (?, ?) ON CONFLICT(part) DO UPDATE SET p = excluded.p",
        bank * MAX_PARTS + index,
        payload,
      )
      .toArray();
  });
  // The inactive bank may still contain the previous generation. Replace
  // retained part keys directly and delete only the obsolete suffix; the
  // bank switch remains atomic with these writes.
  storage.sql
    .exec(
      "DELETE FROM ckpt WHERE part >= ? AND part < ?",
      bank * MAX_PARTS + parts,
      (bank + 1) * MAX_PARTS,
    )
    .toArray();
  const next: WalMeta = {
    ...meta,
    journaled: true,
    bank,
    parts,
    checkpointSeq: state.seq,
    headFirst: null,
    headBytes: 0,
    tailBytes: 0,
    checkpointBytes: bytes,
  };
  updateWalMeta(storage, next);
  return { seq: state.seq, bank, parts, bytes };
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
