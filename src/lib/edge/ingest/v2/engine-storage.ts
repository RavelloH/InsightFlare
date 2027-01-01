import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import { shouldCheckpoint, writeCheckpoint } from "./checkpoint";
import {
  applyDemoteLine,
  ColdVisitReader,
  writeColdDemotion,
} from "./cold-tier";
import { applyEpochLine, writeEpochLine } from "./control";
import type { ControlLine, CoreLine } from "./lines";
import { LogDoRealtimeView } from "./realtime-view";
import { prepareColdContext, recoverCoreState } from "./recovery";
import {
  checkpointColdSegmentIds,
  collectColdSegments,
  collectWalBlocks,
  ReferenceGraph,
  type ReferenceOptions,
} from "./references";
import {
  applyRetentionLine,
  candidatePruneAt,
  planRetention,
} from "./retention";
import {
  appendWalLine,
  batchWalWrites,
  closeWalJournal,
  openWalJournal,
  readWalMeta,
  type WalStorage,
} from "./wal";

export type CoreInput = {
  [K in CoreLine["k"]]: Omit<Extract<CoreLine, { k: K }>, "s" | "fz">;
}[CoreLine["k"]];

/**
 * Synchronous durable-state boundary for request and maintenance paths.
 * The outer DO initializes/migrates storage before opening it, confirms durable
 * writes before external effects, and aborts the instance on a fatal error.
 * No D1 or network awaits occur inside a mutation.
 */
export class LogDoStorageEngine {
  private failed = false;
  private readonly recovered: ReturnType<typeof recoverCoreState>;
  private checkpointSegments: Set<number>;
  // Only reused for successive pages of the production sweep with no
  // external pins. The sequence and checkpoint identify its durable view.
  private gcReferenceCache: { key: string; graph: ReferenceGraph } | null =
    null;
  readonly realtime: LogDoRealtimeView;

  constructor(
    private readonly storage: WalStorage,
    private readonly onFatal: (cause: unknown) => void,
  ) {
    closeWalJournal(storage);
    this.recovered = recoverCoreState(storage);
    openWalJournal(storage, this.recovered.walMeta);
    this.checkpointSegments = this.recovered.checkpointColdSegmentIds;
    currentInvocationLogger()?.setPerformance({
      logdoRecoveryWalLines: this.recovered.walLinesRead,
      logdoRecoveryWalBytes: this.recovered.walBytesRead,
      logdoRecoveryColdBytes: this.recovered.coldBytesRead,
    });
    this.observeState();
    this.realtime = new LogDoRealtimeView(
      storage,
      this.state,
      this.indexes.realtime,
    );
  }

  get recoveryMetrics() {
    const {
      walLinesRead,
      walBlocksRead,
      walBytesRead,
      coldSegmentsRead,
      coldBytesRead,
    } = this.recovered;
    return {
      walLinesRead,
      walBlocksRead,
      walBytesRead,
      coldSegmentsRead,
      coldBytesRead,
    };
  }

  get state() {
    return this.recovered.state;
  }

  get indexes() {
    return this.recovered.indexes;
  }

  get sealedSeq() {
    return readWalMeta(this.storage)!.checkpointSeq;
  }

  private get empty(): boolean {
    const state = this.state;
    return (
      state.visits.size === 0 &&
      state.coldDirectory.size === 0 &&
      state.sessions.size === 0 &&
      state.events.size === 0 &&
      state.dependencies.size === 0 &&
      state.pendingSubmitVisits.size === 0 &&
      state.detachedVisitorCandidates.size === 0 &&
      state.dirtyWatermark.size === 0
    );
  }

  /** Nothing is retained, but the last checkpoint does not say so yet. */
  get closingCheckpointDue(): boolean {
    return this.empty && this.sealedSeq !== this.state.seq;
  }

  /** Narrow proof used only at terminal GC and cold start. */
  get fullyCheckpointedIdle(): boolean {
    const state = this.state;
    return (
      state.visits.size === 0 &&
      state.coldDirectory.size === 0 &&
      state.sessions.size === 0 &&
      state.events.size === 0 &&
      state.dependencies.size === 0 &&
      state.dirtyWatermark.size === 0 &&
      state.detachedVisitorCandidates.size === 0 &&
      state.pendingEventsByVisit.size === 0 &&
      state.pendingIdentitiesByVisit.size === 0 &&
      state.pendingPerformanceByVisit.size === 0 &&
      state.pendingSubmitVisits.size === 0 &&
      state.quarantined.size === 0 &&
      state.frozen.size === 0 &&
      // Read storage last: scheduling asks this after every append.
      this.sealedSeq === state.seq
    );
  }

  /** An empty checkpoint is not itself proof that its GC committed. */
  isIdleCollectionComplete(): boolean {
    if (!this.fullyCheckpointedIdle) return false;
    return (
      this.storage.sql
        .exec(
          "SELECT first FROM wal WHERE first <= ? LIMIT 1",
          this.state.cursor,
        )
        .toArray().length === 0 &&
      this.storage.sql.exec("SELECT segment_id FROM coldv LIMIT 1").toArray()
        .length === 0
    );
  }

  get walStorage() {
    return this.storage;
  }

  batchLocalMaintenance<T>(operation: () => T): T {
    return this.mutate(() => batchWalWrites(this.storage, operation));
  }

  observeState() {
    const state = this.state;
    currentInvocationLogger()?.setPerformance({
      logdoCursorLag: state.seq - state.cursor,
      logdoHotVisits: state.visits.size,
      logdoColdVisits: state.coldDirectory.size,
      logdoDependencies: state.dependencies.size,
      logdoHotOverflow: state.visits.size > 20_000,
      logdoQuarantined: state.quarantined.size,
    });
  }

  private mutate<T>(operation: () => T): T {
    if (this.failed) throw new Error("LogDO storage engine requires recovery");
    try {
      const value = operation();
      this.observeState();
      return value;
    } catch (cause) {
      this.failed = true;
      this.onFatal(cause);
      throw cause;
    }
  }

  append(input: CoreInput) {
    return this.mutate(() => {
      const line = {
        ...structuredClone(input),
        ...(input.k === "leave" || input.k === "fin"
          ? { clampHiddenAt: true }
          : {}),
        s: this.state.seq + 1,
      } as CoreLine;
      prepareColdContext(
        new ColdVisitReader(this.storage),
        this.state,
        line,
        this.indexes,
      );
      const result = this.indexes.apply(line);
      // A no-op may have promoted a cold Visit or advanced index time.
      // Preserve replay equivalence until a proven no-op fast path is added.
      const meta = appendWalLine(this.storage, line);
      this.realtime.context.remember(line);
      return { line, result, checkpointDue: shouldCheckpoint(meta, false) };
    });
  }

  advanceEpoch(now: number) {
    return this.mutate(() => {
      const line = writeEpochLine(this.storage, this.state, now);
      applyEpochLine(this.state, line);
      return line.e;
    });
  }

  demote(ids: readonly string[], now: number, minimumIdleMs?: number) {
    return this.mutate(() => {
      const line = writeColdDemotion(
        this.storage,
        this.state,
        ids,
        now,
        minimumIdleMs,
      );
      if (!line) return null;
      applyDemoteLine(this.state, line);
      for (const [segmentId] of Object.values(line.b))
        this.recovered.recoveryTailColdSegmentIds.add(segmentId);
      for (const id of Object.keys(line.b)) this.indexes.syncVisit(id);
      return line;
    });
  }

  prune(now: number, limit?: number) {
    return this.pruneWithDeadline(now, limit).line;
  }

  /** Return the post-prune deadline from the same scan, not a second scan. */
  pruneWithDeadline(now: number, limit?: number) {
    return this.mutate(() => {
      const { visits, events, candidates, submitPending, nextRemainingAt } =
        planRetention(this.state, now, limit);
      if (
        !visits.length &&
        !events.length &&
        !candidates.length &&
        !submitPending?.length
      )
        return { line: null, nextAt: nextRemainingAt };
      const line: Extract<ControlLine, { k: "prune" }> = {
        k: "prune",
        s: this.state.seq + 1,
        t: now,
        visits,
        events,
        candidates,
        ...(submitPending?.length ? { submitPending } : {}),
      };
      appendWalLine(this.storage, line);
      applyRetentionLine(this.state, this.indexes, line);
      // Visit removal can materialize a detached session candidate. Only
      // examine those newly affected IDs, rather than scanning all state.
      let nextAt = nextRemainingAt;
      for (const id of visits) {
        const due = candidatePruneAt(this.state, id);
        if (due !== null)
          nextAt = nextAt === null ? due : Math.min(nextAt, due);
      }
      return { line, nextAt };
    });
  }

  checkpointIfDue() {
    return this.mutate(() => {
      const meta = readWalMeta(this.storage);
      if (!meta) throw new Error("LogDO WAL metadata disappeared");
      if (!shouldCheckpoint(meta, this.empty)) return null;
      return this.persistCheckpoint();
    });
  }

  private persistCheckpoint() {
    const segments = checkpointColdSegmentIds(this.state);
    const result = writeCheckpoint(this.storage, this.state);
    this.checkpointSegments = segments;
    currentInvocationLogger()?.setPerformance({
      logdoCheckpointBytes: result.bytes,
      logdoTailBytes: 0,
    });
    this.recovered.recoveryTailColdSegmentIds.clear();
    return result;
  }

  checkpoint() {
    return this.mutate(() => this.persistCheckpoint());
  }

  /** Run GC only with the caller's complete realtime/in-flight reference set. */
  collect(input: {
    realtimeSeqs: Iterable<number>;
    inFlightRanges: NonNullable<ReferenceOptions["inFlightRanges"]>;
    coldSegmentIds: Iterable<number>;
    walAfter: number;
    coldAfter: number;
    limit: number;
    skipWal?: boolean;
    skipCold?: boolean;
    reuseReferences?: boolean;
  }) {
    return this.mutate(() => {
      const meta = readWalMeta(this.storage);
      if (!meta || meta.seq !== this.state.seq)
        throw new Error("LogDO GC has stale durable state");
      const realtimeSeqs = [...input.realtimeSeqs];
      const inFlightRanges = [...input.inFlightRanges];
      const coldSegmentIds = [...input.coldSegmentIds];
      const reusable =
        input.reuseReferences === true &&
        realtimeSeqs.length === 0 &&
        inFlightRanges.length === 0 &&
        coldSegmentIds.length === 0;
      const key = `${meta.seq}:${meta.checkpointSeq}:${this.state.cursor}:${meta.headFirst}`;
      const refs =
        reusable && this.gcReferenceCache?.key === key
          ? this.gcReferenceCache.graph
          : new ReferenceGraph(this.state, {
              checkpointSeq: meta.checkpointSeq,
              cursor: this.state.cursor,
              headFirst: meta.headFirst,
              realtimeSeqs,
              inFlightRanges,
              coldSegmentIds,
              checkpointColdSegmentIds: this.checkpointSegments,
              recoveryTailColdSegmentIds:
                this.recovered.recoveryTailColdSegmentIds,
            });
      const result = {
        wal: input.skipWal
          ? { scanned: 0, deleted: 0, nextAfterFirst: null }
          : collectWalBlocks(this.storage, refs, input.walAfter, input.limit),
        cold: input.skipCold
          ? { scanned: 0, deleted: 0, nextAfterFirst: null }
          : collectColdSegments(
              this.storage,
              refs,
              input.coldAfter,
              input.limit,
            ),
      };
      // Release the extra pin graph when the sweep finishes. A later
      // ingress/receipt/checkpoint necessarily changes the key.
      this.gcReferenceCache =
        reusable &&
        (result.wal.nextAfterFirst !== null ||
          result.cold.nextAfterFirst !== null)
          ? { key, graph: refs }
          : null;
      return result;
    });
  }
}
