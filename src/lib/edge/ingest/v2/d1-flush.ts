import type { DatabaseRuntime } from "@/lib/db";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import { ConfirmedDictionaryCache } from "./writers/dictionary-batch";
import {
  applyAckLine,
  quarantineInvalidEvent,
  writeReceiptAck,
} from "./control";
import { D1CursorConsumer } from "./d1-consumer";
import { hasPendingD1Work, planD1Flush } from "./d1-planner";
import { consumeDependencies, nextDependencyAt } from "./dependency-consumer";
import type { LogDoStorageEngine } from "./engine-storage";
import { preflightEvents } from "./event-preflight";
import type { EventRecordV4 } from "./lines";
import { noteRevenueConflicts } from "./revenue-conflicts";
import {
  DELETED_STREAM_EPOCH,
  makeStreamBatchPlan,
  readStreamReceipt,
  registerStreamEpoch,
  StreamEpochFencedError,
} from "./stream-receipt";
import type { WalStorage } from "./wal";

/** One instance owns one stream. Registration precedes all business writes. */
export class D1FlushCoordinator {
  private epoch: number | null = null;
  private sitePk: number | null = null;
  private needsSync = true;
  private registered = false;
  private inFlight = false;
  private readonly consumer = new D1CursorConsumer();
  private readonly dictionaries = new ConfirmedDictionaryCache();

  async flush(input: {
    db: DatabaseRuntime;
    storage: WalStorage;
    engine: LogDoStorageEngine;
    sitePk: number;
    now: () => number;
    confirmEpoch?: () => Promise<void>;
    batchStatements?: number;
    flushStatements?: number;
    lineBudget?: number;
    main?: boolean;
    dependencies?: boolean;
    forceKeys?: Set<string>;
    onDependencyReady?: Parameters<
      typeof consumeDependencies
    >[0]["onPreparedEvents"];
    onDependencyResolved?: Parameters<
      typeof consumeDependencies
    >[0]["onDependencyResolved"];
    onCandidateChange?: Parameters<
      typeof consumeDependencies
    >[0]["onCandidateChange"];
    retireControlTail?: boolean;
    onCommittedStandaloneAnalytics?: (
      events: readonly EventRecordV4[],
    ) => Promise<void>;
  }) {
    if (this.inFlight) throw new Error("LogDO D1 flush is already in flight");
    const { db, engine, sitePk, now } = input;
    const storage = engine.walStorage;
    const state = engine.state;
    if (this.sitePk !== null && this.sitePk !== sitePk)
      throw new Error("LogDO D1 coordinator cannot change stream");
    const dependencyAt = nextDependencyAt(state);
    if (
      (input.main === false ||
        (!hasPendingD1Work(state) && !input.retireControlTail)) &&
      (input.dependencies === false ||
        dependencyAt === null ||
        (!input.forceKeys && dependencyAt > now()))
    ) {
      return {
        batches: 0,
        statements: 0,
        cursor: state.cursor,
        pending: false,
      };
    }
    this.inFlight = true;
    try {
      this.sitePk = sitePk;
      if (this.epoch === null) {
        const epoch = engine.advanceEpoch(now());
        await input.confirmEpoch?.();
        this.epoch = epoch;
      }
      if (state.epoch !== this.epoch)
        throw new Error("LogDO D1 coordinator has stale local epoch");

      if (this.needsSync) {
        const receipt = this.registered
          ? await readStreamReceipt(db, sitePk)
          : await registerStreamEpoch(db, sitePk, this.epoch);
        if (!receipt) {
          this.registered = false;
          throw new Error("LogDO remote receipt is missing");
        }
        if (!Number.isSafeInteger(receipt.epoch)) {
          throw new Error("LogDO remote receipt epoch is invalid");
        }
        if (receipt.epoch > this.epoch) {
          throw new StreamEpochFencedError(
            "LogDO stream epoch was fenced during sync",
            {
              sitePk,
              localEpoch: this.epoch,
              remoteEpoch: receipt.epoch,
              remoteSeq: Number.isSafeInteger(receipt.to_seq)
                ? receipt.to_seq
                : null,
            },
          );
        }
        if (receipt.epoch < this.epoch) {
          this.registered = false;
          throw new Error("LogDO remote receipt epoch is behind local epoch");
        }
        if (!Number.isSafeInteger(receipt.to_seq)) {
          throw new Error("LogDO remote receipt cursor is invalid");
        }
        if (receipt.to_seq < state.cursor) {
          throw new Error("LogDO remote receipt regressed before local cursor");
        }
        if (receipt.to_seq > state.seq) {
          throw new Error("LogDO remote receipt exceeds local WAL sequence");
        }

        // The previous owner may have committed before its local ack became
        // durable. The D1 stream receipt, not a newly generated plan, proves
        // exactly which contiguous prefix can be acknowledged.
        if (receipt.to_seq > state.cursor) {
          currentInvocationLogger()?.increment("logdoReceiptHits");
          const ack = writeReceiptAck(
            storage,
            state,
            receipt,
            receipt.to_seq,
            now(),
          );
          applyAckLine(state, ack);
        }
        this.registered = true;
        this.needsSync = false;
      }

      // Facts proven present in D1 for this flush (immutable, so safe to skip).
      const skip = new Set<number>();
      const checked = new Set<number>();
      let lineBudget = input.lineBudget;
      const buildPlan = () =>
        input.main === false
          ? undefined
          : planD1Flush({
              storage,
              state,
              sitePk,
              batchStatements: input.batchStatements,
              flushStatements: input.flushStatements,
              lineBudget,
              retireControlTail: input.retireControlTail,
              skip,
            });
      let plan = buildPlan();
      // Bound additional local work per invocation; a persistent invalid
      // payload cannot turn one maintenance tick into an unbounded scan.
      for (let i = 0; plan && i < 8; i++) {
        if (plan.invalidEvent) {
          const { seq, eventId, error } = plan.invalidEvent;
          quarantineInvalidEvent(storage, state, seq, eventId, now(), error);
          engine.indexes.realtime.syncEvent(eventId);
          currentInvocationLogger()?.warn("do.logdo.event_quarantined", {
            seq,
            error,
          });
          await input.confirmEpoch?.();
          plan = buildPlan();
          continue;
        }
        const unchecked = plan.events.filter(({ seq }) => !checked.has(seq));
        if (!unchecked.length) break;
        const verdict = await preflightEvents(db, sitePk, unchecked);
        for (const { seq } of unchecked) checked.add(seq);
        for (const seq of verdict.duplicates) skip.add(seq);
        if (verdict.duplicates.length)
          currentInvocationLogger()?.increment(
            "logdoDuplicateSkips",
            verdict.duplicates.length,
          );
        const rejected = new Map(
          verdict.conflicts.map((item) => [item.seq, item.recordedEventId]),
        );
        await noteRevenueConflicts(
          db,
          sitePk,
          unchecked.flatMap(({ seq, record }) => {
            const recordedEventId = rejected.get(seq);
            return recordedEventId === undefined
              ? []
              : [{ record, recordedEventId }];
          }),
        );
        for (const { seq, eventId, error } of verdict.conflicts) {
          quarantineInvalidEvent(storage, state, seq, eventId, now(), error);
          engine.indexes.realtime.syncEvent(eventId);
          currentInvocationLogger()?.warn("do.logdo.event_quarantined", {
            seq,
            error,
          });
        }
        if (verdict.conflicts.length) await input.confirmEpoch?.();
        if (!verdict.duplicates.length && !verdict.conflicts.length) break;
        // A duplicate can free statement capacity, but that must not extend
        // the preflighted interval. In-plan business duplicates depend on
        // the earlier winner being committed in the same contiguous prefix.
        // Later events are classified against committed facts next flush.
        lineBudget = plan.nextSeq - (state.cursor + 1);
        plan = buildPlan();
      }
      // The bounded loop may end immediately after rebuilding a plan.
      // Never commit an event that has not been classified, even on the
      // last iteration after quarantining an invalid record.
      if (
        plan?.invalidEvent ||
        plan?.events.some(({ seq }) => !checked.has(seq))
      )
        return {
          batches: 0,
          statements: 0,
          cursor: state.cursor,
          pending: true,
        };
      const deferred = new Map(
        (plan?.events ?? []).flatMap(({ seq, deferredAnalytics }) =>
          deferredAnalytics
            ? [
                [
                  deferredAnalytics.eventId,
                  { seq, event: deferredAnalytics },
                ] as const,
              ]
            : [],
        ),
      );
      let batches = 0;
      let statements = 0;
      for (const batch of plan?.batches ?? []) {
        // The immutable WAL interval and its business revision stay fixed.
        // Only omit confirmed dictionary upserts at the execution boundary.
        // Planning budgets remain conservative; a guard replaces at least
        // one omitted statement, so no batch gets larger.
        const business = batch.statements.slice(2, -1);
        const prepared = this.dictionaries.prepare(sitePk, business);
        const actual =
          prepared === business
            ? batch
            : makeStreamBatchPlan({ ...batch, business: prepared });
        this.needsSync = true;
        const inserted: EventRecordV4[] = [];
        await this.consumer.commit({
          db,
          storage,
          state,
          plan: actual,
          now,
          onInsertedEventIds:
            deferred.size && input.onCommittedStandaloneAnalytics
              ? (ids) => {
                  for (const id of ids) {
                    const match = deferred.get(id);
                    if (
                      match &&
                      match.seq >= actual.from &&
                      match.seq <= actual.to
                    ) {
                      deferred.delete(id);
                      inserted.push(match.event);
                    }
                  }
                }
              : undefined,
        });
        this.dictionaries.confirm(prepared);
        this.needsSync = false;
        if (inserted.length)
          await input.onCommittedStandaloneAnalytics?.(inserted);
        batches += 1;
        statements += actual.statements.length;
      }
      const remaining = (input.flushStatements ?? 400) - statements;
      const dependencies =
        remaining > 0 && input.dependencies !== false
          ? await consumeDependencies({
              db,
              storage,
              state,
              sitePk,
              now: now(),
              statementBudget: remaining,
              allowOversized: statements === 0,
              forceKeys: input.forceKeys,
              onEventChange: (id) => engine.indexes.realtime.syncEvent(id),
              confirmQuarantine: input.confirmEpoch,
              dictionaries: this.dictionaries,
              onPreparedEvents: input.onDependencyReady,
              onDependencyResolved: input.onDependencyResolved,
              onCandidateChange: input.onCandidateChange,
            })
          : undefined;
      if (dependencies?.orphaned)
        currentInvocationLogger()?.increment(
          "logdoOrphanDropped",
          dependencies.orphaned,
        );
      engine.observeState();
      return {
        batches,
        statements: statements + (dependencies?.statements ?? 0),
        cursor: state.cursor,
        pending: hasPendingD1Work(state),
        dependencies,
      };
    } catch (caught) {
      // Includes a stale dictionary guard, a lost/unproven response, and
      // local acknowledgement failure. Rebuild from confirmed upserts.
      this.dictionaries.clear();
      let error = caught;
      // A dependency batch reports only its own guard, so ask why it failed.
      if (!(error instanceof StreamEpochFencedError)) {
        const receipt = await readStreamReceipt(db, sitePk).catch(() => null);
        if (receipt?.epoch === DELETED_STREAM_EPOCH)
          error = new StreamEpochFencedError(
            "LogDO stream belongs to a deleted site",
            {
              sitePk,
              localEpoch: state.epoch,
              remoteEpoch: DELETED_STREAM_EPOCH,
            },
            { cause: caught },
          );
      }
      if (error instanceof StreamEpochFencedError) {
        currentInvocationLogger()?.increment("logdoFenced");
        this.epoch = null;
        this.registered = false;
        this.needsSync = true;
      }
      throw error;
    } finally {
      this.inFlight = false;
    }
  }
}
