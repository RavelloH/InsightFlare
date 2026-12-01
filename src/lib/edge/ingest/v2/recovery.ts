import { readCheckpoint } from "./checkpoint";
import {
  applyDemoteLine,
  ColdVisitReader,
  promoteColdVisit,
} from "./cold-tier";
import { applyAckLine, applyEpochLine } from "./control";
import { applyDependencyLine } from "./deps";
import { MemoryIndexes } from "./indexes";
import type { CoreLine, LogLine } from "./lines";
import { applyRetentionLine } from "./retention";
import type { ReducerState } from "./state";
import { readWalMeta, readWalRange, type WalStorage } from "./wal";

export interface RecoveryResult {
  indexes: MemoryIndexes;
  state: ConstructorParameters<typeof MemoryIndexes>[0];
  walLinesRead: number;
  walBlocksRead: number;
  walBytesRead: number;
  coldSegmentsRead: number;
  coldBytesRead: number;
  checkpointColdSegmentIds: Set<number>;
  recoveryTailColdSegmentIds: Set<number>;
}

export function prepareColdContext(
  reader: ColdVisitReader,
  state: ReducerState,
  line: CoreLine,
  indexes: MemoryIndexes,
): void {
  const ids: string[] = [];
  switch (line.k) {
    case "pv":
      ids.push(line.r.previousVisitId);
      break;
    case "vis":
    case "id":
    case "ev":
      ids.push(line.r.visitId);
      break;
    case "leave":
      ids.push(line.r.visitId, line.r.performanceVisitId);
      break;
    case "fin":
      ids.push(...line.cold);
      break;
  }
  for (const id of new Set(ids)) {
    const reference = state.coldDirectory.get(id);
    if (!reference) continue;
    promoteColdVisit(state, id, reader.read(id, reference));
    indexes.syncVisit(id);
  }
}

function replayLine(
  reader: ColdVisitReader,
  state: ReducerState,
  indexes: MemoryIndexes,
  line: LogLine,
  recoveryTailColdSegmentIds: Set<number>,
): void {
  switch (line.k) {
    case "pv":
    case "vis":
    case "leave":
    case "id":
    case "ev":
    case "fin":
      prepareColdContext(reader, state, line, indexes);
      indexes.apply(line as CoreLine);
      return;
    case "demote":
      applyDemoteLine(state, line);
      for (const [segmentId] of Object.values(line.b))
        recoveryTailColdSegmentIds.add(segmentId);
      for (const id of Object.keys(line.b)) indexes.syncVisit(id);
      return;
    case "ack":
      applyAckLine(state, line);
      return;
    case "prune":
      applyRetentionLine(state, indexes, line);
      return;
    case "dep":
      applyDependencyLine(state, line);
      for (const outcome of line.outcomes)
        if (outcome.key.startsWith("event\u0000"))
          indexes.realtime.syncEvent(outcome.key.slice(6));
      return;
    case "epoch":
      applyEpochLine(state, line);
      return;
    case "q":
      state.quarantined.set(line.qs, line.err);
      state.seq = line.s;
      return;
    case "mig":
      // Migration records are atomic with their initial checkpoint and
      // cannot appear in a valid recovery tail.
      throw new Error("LogDO migration marker outside its atomic checkpoint");
  }
}

/** Recovery reads only the checkpoint tail, never the D1 backlog. */
export function recoverCoreState(storage: WalStorage): RecoveryResult {
  const meta = readWalMeta(storage);
  if (!meta) throw new Error("LogDO WAL not initialized");
  const state = readCheckpoint(storage, meta);
  const indexes = new MemoryIndexes(state);
  const coldReader = new ColdVisitReader(storage);
  const result: RecoveryResult = {
    indexes,
    state,
    walLinesRead: 0,
    walBlocksRead: 0,
    walBytesRead: 0,
    coldSegmentsRead: 0,
    coldBytesRead: 0,
    checkpointColdSegmentIds: new Set(
      [...state.coldDirectory.values()].map((reference) => reference.segmentId),
    ),
    recoveryTailColdSegmentIds: new Set(),
  };
  if (state.seq < meta.seq) {
    const chunk = readWalRange(
      storage,
      state.seq + 1,
      meta.seq,
      meta.seq - state.seq,
    );
    for (const line of chunk.lines) {
      replayLine(
        coldReader,
        state,
        indexes,
        line,
        result.recoveryTailColdSegmentIds,
      );
    }
    result.walLinesRead += chunk.lines.length;
    result.walBlocksRead += chunk.blocksRead;
    result.walBytesRead += chunk.bytesRead;
  }
  result.coldSegmentsRead = coldReader.segmentsRead;
  result.coldBytesRead = coldReader.bytesRead;
  if (state.epoch !== meta.epoch)
    throw new Error("LogDO WAL epoch metadata mismatch");
  return result;
}
