import type { ReducerState } from "./state";
import { decodeBlock, type WalStorage } from "./wal";

export interface SequenceRange {
  from: number;
  to: number;
}

export interface ReferenceOptions {
  checkpointSeq: number;
  cursor: number;
  headFirst: number | null;
  realtimeSeqs?: Iterable<number>;
  coldVisitPvSeqs?: Iterable<number>;
  inFlightRanges?: Iterable<SequenceRange>;
  coldSegmentIds?: Iterable<number>;
  checkpointColdSegmentIds: Iterable<number>;
  recoveryTailColdSegmentIds: Iterable<number>;
}

/** In-memory pins are rebuilt from durable state and active immutable plans. */
export class ReferenceGraph {
  readonly exactSeqs: number[];
  readonly inFlightRanges: SequenceRange[];
  readonly coldSegmentIds: Set<number>;

  constructor(
    state: ReducerState,
    readonly options: ReferenceOptions,
  ) {
    const seqs = new Set<number>(options.realtimeSeqs ?? []);
    for (const cold of state.coldDirectory.values()) {
      seqs.add(cold.pvSeq);
      // Exact last-update timestamp is needed for lossless V1 export.
      seqs.add(cold.dseq);
    }
    for (const seq of options.coldVisitPvSeqs ?? []) seqs.add(seq);
    for (const visit of state.visits.values()) {
      seqs.add(visit.pvSeq);
      seqs.add(visit.lastSeq);
    }
    for (const event of state.events.values()) seqs.add(event.seq);
    for (const dependency of state.dependencies.values())
      seqs.add(dependency.seq);
    for (const pending of state.pendingIdentitiesByVisit.values())
      seqs.add(pending.seq);
    for (const pending of state.pendingPerformanceByVisit.values())
      seqs.add(pending.seq);
    for (const seq of state.quarantined.keys()) seqs.add(seq);
    this.exactSeqs = [...seqs].sort((a, b) => a - b);
    this.inFlightRanges = [...(options.inFlightRanges ?? [])];
    this.coldSegmentIds = new Set(options.coldSegmentIds ?? []);
    for (const id of options.checkpointColdSegmentIds)
      this.coldSegmentIds.add(id);
    for (const id of options.recoveryTailColdSegmentIds)
      this.coldSegmentIds.add(id);
    for (const cold of state.coldDirectory.values())
      this.coldSegmentIds.add(cold.segmentId);
  }

  private hasExactSeq(first: number, last: number): boolean {
    let low = 0;
    let high = this.exactSeqs.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.exactSeqs[mid]! < first) low = mid + 1;
      else high = mid;
    }
    return (this.exactSeqs[low] ?? Infinity) <= last;
  }

  blockPins(first: number, last: number): string[] {
    const pins: string[] = [];
    if (first === this.options.headFirst) pins.push("active_head");
    if (last > this.options.checkpointSeq) pins.push("recovery_tail");
    if (last > this.options.cursor) pins.push("d1_cursor");
    if (this.hasExactSeq(first, last)) pins.push("exact_reference");
    if (
      this.inFlightRanges.some(
        (range) => range.from <= last && range.to >= first,
      )
    ) {
      pins.push("in_flight_plan");
    }
    return pins;
  }

  canCollectBlock(first: number, last: number): boolean {
    return this.blockPins(first, last).length === 0;
  }

  canCollectColdSegment(segmentId: number): boolean {
    return !this.coldSegmentIds.has(segmentId);
  }
}

/** Cold segments require both live-directory and checkpoint-generation pins. */
export function checkpointColdSegmentIds(state: ReducerState): Set<number> {
  return new Set(
    [...state.coldDirectory.values()].map((reference) => reference.segmentId),
  );
}

export interface GarbageCollectResult {
  scanned: number;
  deleted: number;
  nextAfterFirst: number | null;
}

/** One bounded pass; callers restart at zero after the final page. */
export function collectWalBlocks(
  storage: WalStorage,
  refs: ReferenceGraph,
  afterFirst: number,
  limit: number,
): GarbageCollectResult {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) {
    throw new Error("Invalid LogDO GC budget");
  }
  const rows = storage.sql
    .exec(
      "SELECT first, p FROM wal WHERE first > ? AND first <= ? ORDER BY first LIMIT ?",
      afterFirst,
      Math.min(refs.options.checkpointSeq, refs.options.cursor),
      limit,
    )
    .toArray() as unknown as Array<{ first: number; p: string }>;
  const deletable: number[] = [];
  const cutoff = Math.min(refs.options.checkpointSeq, refs.options.cursor);
  let compact: { first: number; nextFirst: number; payload: string } | null =
    null;
  for (const row of rows) {
    const lines = decodeBlock(row);
    const last = lines[lines.length - 1]!.s;
    if (refs.canCollectBlock(row.first, last)) {
      deletable.push(row.first);
    } else if (
      // An idle site can otherwise retain its last entire business block
      // forever, solely because of a short unconsumed control suffix.
      // Do not trim active/recovery blocks or churn pinned business blocks.
      refs.exactSeqs.length === 0 &&
      refs.inFlightRanges.length === 0 &&
      last <= refs.options.checkpointSeq &&
      row.first <= cutoff &&
      cutoff < last &&
      refs.canCollectBlock(row.first, cutoff)
    ) {
      // Preserve the suffix bytes, not just the parsed JSON values. Its
      // sequence still starts at cursor+1, including after a crash.
      const payload = row.p
        .split("\n")
        .slice(cutoff - row.first + 1)
        .join("\n");
      compact = { first: row.first, nextFirst: cutoff + 1, payload };
    }
  }
  if (deletable.length > 0 || compact) {
    storage.transactionSync(() => {
      for (const first of deletable) {
        storage.sql.exec("DELETE FROM wal WHERE first = ?", first).toArray();
      }
      if (compact) {
        storage.sql
          .exec(
            "UPDATE wal SET first = ?, p = ? WHERE first = ?",
            compact.nextFirst,
            compact.payload,
            compact.first,
          )
          .toArray();
      }
    });
  }
  return {
    scanned: rows.length,
    deleted: deletable.length,
    nextAfterFirst: rows.length === limit ? rows[rows.length - 1]!.first : null,
  };
}

export function collectColdSegments(
  storage: WalStorage,
  refs: ReferenceGraph,
  afterSegmentId: number,
  limit: number,
): GarbageCollectResult {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) {
    throw new Error("Invalid LogDO cold GC budget");
  }
  const rows = storage.sql
    .exec(
      "SELECT segment_id FROM coldv WHERE segment_id > ? ORDER BY segment_id LIMIT ?",
      afterSegmentId,
      limit,
    )
    .toArray() as unknown as Array<{ segment_id: number }>;
  const deletable = rows
    .map((row) => row.segment_id)
    .filter((id) => refs.canCollectColdSegment(id));
  if (deletable.length > 0) {
    storage.transactionSync(() => {
      for (const id of deletable)
        storage.sql
          .exec("DELETE FROM coldv WHERE segment_id = ?", id)
          .toArray();
    });
  }
  return {
    scanned: rows.length,
    deleted: deletable.length,
    nextAfterFirst:
      rows.length === limit ? rows[rows.length - 1]!.segment_id : null,
  };
}
