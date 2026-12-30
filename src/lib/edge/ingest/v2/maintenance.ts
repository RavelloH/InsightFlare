import type { DatabaseRuntime } from "@/lib/db";
import { D1_FLUSH_INTERVAL_MS } from "@/lib/edge/ingest/constants";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import { D1FlushCoordinator } from "./d1-flush";
import { hasPendingD1Work } from "./d1-planner";
import {
  nextDependencyAt,
  type ResolvedDependencyEvent,
} from "./dependency-consumer";
import type { PreparedEffects } from "./effects";
import type { CoreInput, LogDoStorageEngine } from "./engine-storage";
import type { CoreLine, EventRecordV4 } from "./lines";
import type { ReducerEffect } from "./reducer";
import { planRetention } from "./retention";
import {
  type AlarmStorage,
  d1RetryAt,
  nextLogAlarmAt,
  recoverD1RetryState,
} from "./scheduler";
import { DELETED_STREAM_EPOCH, StreamEpochFencedError } from "./stream-receipt";
import { readWalRange, type WalStorage } from "./wal";

const LIFECYCLE_BUDGET = 128;
const SOFT_DELAY_MS = 15 * 60_000;
const CONTINUE_MS = 1_000;
// Only LogDO relaxes the healthy deadline when no authorized dashboard
// is viewing this site. Never extend an already armed batch.
const UNOBSERVED_D1_FLUSH_INTERVAL_MS = 180_000;
// Keep a tiny unconsumed control suffix instead of chasing the ack that
// each receipt itself appends. Only retire larger suffixes at maintenance.
const CONTROL_RETIRE_MIN_LINES = 32;
const LIFECYCLE_COALESCE_MS = 60_000;
// Pruning, cold demotion and garbage collection only release local storage.
// They run inside whichever maintenance pass comes next, and wake an evicted
// object by themselves only after this long: a cold start costs far more
// than the work itself.
const HOUSEKEEPING_SLACK_MS = SOFT_DELAY_MS;
const MAX_DEPENDENCY_EFFECT_KEYS = 4_096;
const MAX_LAST_ERROR_LENGTH = 512;

function sanitizeLastError(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  let out = "";
  let last = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += value.slice(last, i) + " ";
      last = i + 1;
    }
  }
  const normalized = (last === 0 ? value : out + value.slice(last)).trim();
  return normalized ? normalized.slice(0, MAX_LAST_ERROR_LENGTH) : null;
}

export interface LogDoDiagnosticSchedule {
  failures: number;
  retryAt: number | null;
  lastError: string | null;
  d1At: number | null;
  dependencyAt: number | null;
  retentionAt: number | null;
  gcAt: number | null;
  nextAlarmAt: number | null;
  running: boolean;
}

// Round only future local deadlines up. An already due task stays due,
// including a bounded batch with more work left. Never execute early.
function coalesceLocalDeadline(at: number | null, now: number): number | null {
  return at === null || at <= now
    ? at
    : // The strict next boundary also groups exact-minute session expiry
      // with a Visit finalized just after that boundary.
      (Math.floor(at / LIFECYCLE_COALESCE_MS) + 1) * LIFECYCLE_COALESCE_MS;
}

interface GcProgress {
  targetSeq: number;
  walAfter: number;
  coldAfter: number;
  walDone: boolean;
  coldDone: boolean;
}

interface MaintenanceHost {
  storage: WalStorage & AlarmStorage;
  engine: LogDoStorageEngine;
  resolveDatabase: () => Promise<{ db: DatabaseRuntime; sitePk: number }>;
  /** Removes everything the object stores, for a deleted site. */
  discard?: () => Promise<void>;
  now: () => number;
  jitterMs: () => number;
  /** Omitted by standalone maintenance hosts: preserve the 60s contract. */
  hasRealtimeViewer?: () => boolean;
  /** A just-imported V1 alarm is not a V2 batching deadline. */
  resumeImmediately?: boolean;
  /** Must confirm storage and the scheduled alarm before exposing effects. */
  durable: () => Promise<void>;
  prepareEffects?: (
    line: CoreLine,
    effects: readonly ReducerEffect[],
  ) => PreparedEffects;
  effects?: (
    line: CoreLine,
    effects: readonly ReducerEffect[],
  ) => Promise<void>;
  committedStandaloneAnalytics?: (
    events: readonly EventRecordV4[],
  ) => Promise<void>;
  prepareDependencyEffects?: (
    events: readonly ResolvedDependencyEvent[],
  ) => PreparedEffects;
  dependencyEffects?: (
    events: readonly ResolvedDependencyEvent[],
  ) => Promise<void>;
  report: (kind: "d1" | "effect" | "fatal", error: unknown) => void;
  /** GC is disabled until the realtime adapter supplies all extra pins. */
  gcReferences?: () => Pick<
    Parameters<LogDoStorageEngine["collect"]>[0],
    "realtimeSeqs" | "inFlightRanges" | "coldSegmentIds"
  >;
}

/** Runtime-independent maintenance coordinator. Only one physical alarm. */
export class LogDoMaintenance {
  private readonly consumer = new D1FlushCoordinator();
  private d1At: number | null = null;
  private recoveringDeadline = false;
  private retryAt: number | null = null;
  private failures = 0;
  private lastError: string | null = null;
  private dependencyAt: number | null = null;
  private retentionAt: number | null = null;
  private localResumeAt = 0;
  private gcAt: number | null = null;
  private walAfter = 0;
  private coldAfter = 0;
  private walDone = false;
  private coldDone = false;
  private gcTargetSeq = 0;
  private gcRescan = false;
  private gcInProgress = false;
  private running = false;
  // The D1 owner retains its single-flight receipt/cursor lock, but network
  // waits must not monopolize local lifecycle deadlines.
  private awaitingD1 = false;
  // Non-alarm manual flushes lack Cloudflare alarm retry and must arm a
  // coarse fallback alarm if no physical alarm is scheduled before awaiting D1.
  private awaitingD1Manual = false;
  private readonly dependencyEffectKeys = new Set<string>();
  private alarmQueue: Promise<unknown> = Promise.resolve();
  private effectQueue: Promise<void> = Promise.resolve();
  private alarmKnown = false;
  private alarmGeneration = 0;
  private alarmAt: number | null = null;

  constructor(private readonly host: MaintenanceHost) {
    const now = host.now();
    const retry = recoverD1RetryState(host.storage, now, host.jitterMs, () => {
      currentInvocationLogger()?.warn("do.logdo.retry_metadata_rebuilt");
    });
    if (retry) {
      this.failures = retry.failures;
      this.retryAt = retry.retryAt;
      this.lastError = sanitizeLastError(retry.lastError);
    }
    // A future durable physical alarm is evidence of an existing wakeup.
    // On the first reconciliation only, preserve that bound if the
    // unconfirmed WAL prefix also proves that the window has not expired.
    // Missing/consumed alarms and persisted retries retain immediate recovery.
    if (hasPendingD1Work(host.engine.state)) {
      this.d1At = now;
      this.recoveringDeadline = !retry && !host.resumeImmediately;
    }
    this.refreshRetention();
    this.dependencyAt = nextDependencyAt(host.engine.state);
    if (host.gcReferences) {
      const row = host.storage.sql
        .exec("SELECT v FROM meta WHERE k = 3")
        .toArray()[0];
      let progress: GcProgress | undefined;
      if (row) {
        try {
          const decoded = JSON.parse(String(row.v)) as GcProgress;
          if (
            !decoded ||
            typeof decoded !== "object" ||
            ![decoded.targetSeq, decoded.walAfter, decoded.coldAfter].every(
              (n) => Number.isSafeInteger(n) && n >= 0,
            ) ||
            decoded.targetSeq > host.engine.state.seq ||
            typeof decoded.walDone !== "boolean" ||
            typeof decoded.coldDone !== "boolean"
          )
            throw new Error("Invalid LogDO GC progress");
          progress = decoded;
        } catch {
          // This row is only a sweep cursor. Start from zero and rebuild
          // all references from the authoritative checkpoint and WAL.
          host.storage.sql.exec("DELETE FROM meta WHERE k=3").toArray();
          currentInvocationLogger()?.warn("do.logdo.gc_metadata_rebuilt");
        }
      }
      if (progress) {
        // A terminal one-page sweep may omit its completion marker. Verify
        // the storage itself before ignoring a stale but valid progress row.
        if (host.engine.isIdleCollectionComplete()) return;
        if (!progress.walDone || !progress.coldDone) {
          this.gcTargetSeq = progress.targetSeq;
          this.walAfter = progress.walAfter;
          this.coldAfter = progress.coldAfter;
          this.walDone = progress.walDone;
          this.coldDone = progress.coldDone;
          this.gcInProgress = true;
          this.gcAt = now;
        } else if (
          progress.targetSeq < host.engine.state.seq ||
          host.engine.fullyCheckpointedIdle
        ) {
          // Older implementations may have marked a sweep complete while
          // retaining a confirmed prefix in the final mixed WAL block.
          this.requestGC(now, false, host.engine.fullyCheckpointedIdle);
        }
      } else if (
        host.engine.state.seq > 0 &&
        !host.engine.isIdleCollectionComplete()
      )
        // A closing sweep that was interrupted has no later work to join.
        this.requestGC(now, false, host.engine.fullyCheckpointedIdle);
    }
  }

  private recordFailure(now: number, error: unknown) {
    this.failures++;
    this.retryAt = d1RetryAt(now, this.failures, this.host.jitterMs());
    const lastError =
      error instanceof Error ? sanitizeLastError(error.message) : null;
    this.lastError = lastError;
    try {
      this.host.storage.sql
        .exec(
          "INSERT INTO meta(k,v) VALUES (2,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
          JSON.stringify({
            failures: this.failures,
            retryAt: this.retryAt,
            lastError: lastError ?? undefined,
          }),
        )
        .toArray();
    } catch (error) {
      this.host.report("fatal", error);
      throw error;
    }
  }

  private clearFailure() {
    if (this.failures === 0 && this.retryAt === null && this.lastError === null)
      return;
    try {
      this.host.storage.sql.exec("DELETE FROM meta WHERE k = 2").toArray();
    } catch (error) {
      this.host.report("fatal", error);
      throw error;
    }
    this.failures = 0;
    this.retryAt = null;
    this.lastError = null;
  }

  private refreshRetention() {
    this.retentionAt = planRetention(
      this.host.engine.state,
      this.host.now(),
    ).nextAt;
  }

  private pruneAndSchedule(now: number) {
    const { line, nextAt } = this.host.engine.pruneWithDeadline(
      now,
      LIFECYCLE_BUDGET,
    );
    this.retentionAt = nextAt;
    if (line) this.requestGC(now);
  }

  private refreshDependency() {
    this.dependencyAt = nextDependencyAt(this.host.engine.state);
  }

  private noteAppend(line: CoreLine, changed: boolean) {
    const { engine, now } = this.host;
    // Avoid scanning the full event/dependency maps on every pageview.
    if (
      this.d1At === null &&
      (engine.state.dirtyWatermark.size > 0 ||
        (changed &&
          (line.k === "ev" ||
            line.k === "id" ||
            line.k === "leave" ||
            (line.k === "vis" && line.submitPending))))
    )
      this.d1At =
        now() +
        (this.host.hasRealtimeViewer?.() === false
          ? UNOBSERVED_D1_FLUSH_INTERVAL_MS
          : D1_FLUSH_INTERVAL_MS);
    if ((line.k === "vis" || line.k === "leave") && line.submitPending) {
      const expiresAt = engine.state.pendingSubmitVisits.get(
        line.r.visitId,
      )?.expiresAt;
      if (expiresAt !== undefined)
        this.retentionAt = Math.min(this.retentionAt ?? Infinity, expiresAt);
    }
  }

  /** A 0 -> 1 authorized viewer transition accelerates existing work only.
   * Reuse the ordinary alarm and its retry/budget/single-owner semantics.
   * Never call the exclusive E2E force drain from a dashboard handshake. */
  async viewerConnected(): Promise<void> {
    const { engine, now } = this.host;
    if (!hasPendingD1Work(engine.state)) return;
    this.recoveringDeadline = false;
    this.d1At = Math.min(this.d1At ?? Infinity, now());
    await this.confirm();
  }

  private persistGC() {
    const progress: GcProgress = {
      targetSeq: this.gcTargetSeq,
      walAfter: this.walAfter,
      coldAfter: this.coldAfter,
      walDone: this.walDone,
      coldDone: this.coldDone,
    };
    try {
      this.host.storage.sql
        .exec(
          "INSERT INTO meta(k,v) VALUES (3,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
          JSON.stringify(progress),
        )
        .toArray();
    } catch (error) {
      this.host.report("fatal", error);
      throw error;
    }
  }

  private needsControlRetirement() {
    const state = this.host.engine.state;
    return (
      !hasPendingD1Work(state) &&
      state.seq - state.cursor >= CONTROL_RETIRE_MIN_LINES
    );
  }

  private requestGC(now: number, force = false, immediate = false) {
    if (!this.host.gcReferences) return;
    // A prefix must already be checkpointed and confirmed before it can
    // release storage. Sealing short active tails just for a scan adds
    // recurring writes even when every old block is still referenced.
    if (
      !force &&
      Math.min(this.host.engine.sealedSeq, this.host.engine.state.cursor) === 0
    )
      return;
    // Coalesce soft GC; do not restart a paginated sweep for every ack.
    if (this.gcInProgress) {
      this.gcRescan = true;
      return;
    }
    if (this.gcAt !== null) {
      if (immediate) this.gcAt = Math.min(this.gcAt, now);
      return;
    }
    this.gcAt = immediate ? now : now + SOFT_DELAY_MS;
    this.walAfter = 0;
    this.coldAfter = 0;
    this.walDone = false;
    this.coldDone = false;
  }

  diagnostics(): LogDoDiagnosticSchedule {
    return {
      failures: this.failures,
      retryAt: this.retryAt,
      lastError: this.lastError,
      d1At: this.d1At,
      dependencyAt: this.dependencyAt,
      retentionAt: this.retentionAt,
      gcAt: this.gcAt,
      nextAlarmAt: this.nextAlarm(),
      running: this.running,
    };
  }

  private nextAlarm(): number | null {
    const now = this.host.now();
    const { engine } = this.host;
    const index = engine.indexes;
    const deferD1 = (at: number | null) =>
      at === null
        ? null
        : Math.max(at, this.retryAt ?? 0, this.running ? now + CONTINUE_MS : 0);
    const localAt = (at: number | null) => {
      const due = coalesceLocalDeadline(at, now);
      return due === null ? null : Math.max(due, this.localResumeAt);
    };
    // The in-flight owner will resume D1 and GC/retention after its
    // network operation settles. Only schedule independent lifecycle work
    // while it waits; never poll D1 at one-second intervals.
    if (this.awaitingD1) {
      const due = localAt(index.nextDeadline());
      return due === null ? null : Math.max(due, now + CONTINUE_MS);
    }
    const lazily = (at: number | null) =>
      at === null ? null : localAt(at + HOUSEKEEPING_SLACK_MS);
    // Expired /submit patches hold one of a bounded number of slots.
    const retentionAt = engine.state.pendingSubmitVisits.size
      ? localAt(this.retentionAt)
      : lazily(this.retentionAt);
    // Later wakeups pick up a requested sweep. Only an unfinished one, or the
    // closing checkpoint and sweep of a site with nothing left to wake it,
    // need their own.
    const gcAt = engine.closingCheckpointDue
      ? now
      : this.gcAt !== null &&
          (this.gcInProgress || engine.fullyCheckpointedIdle)
        ? this.gcAt
        : null;
    const maintenanceAt = Math.min(
      retentionAt ?? Infinity,
      gcAt ?? Infinity,
      lazily(index.nextIdleDeadline()) ?? Infinity,
    );
    const next = nextLogAlarmAt({
      lifecycleAt: localAt(index.nextDeadline()),
      d1At: deferD1(this.d1At),
      dependencyAt: deferD1(this.dependencyAt),
      gcAt: Number.isFinite(maintenanceAt) ? maintenanceAt : null,
    });
    // A maintenance owner is already working. Do not schedule an immediate
    // GC/checkpoint/lifecycle callback while it is awaiting D1.
    return next === null || !this.running
      ? next
      : Math.max(next, now + CONTINUE_MS);
  }

  private restoreDeadline(current: number | null): void {
    if (!this.recoveringDeadline) return;
    this.recoveringDeadline = false;
    const now = this.host.now();
    if (current === null || current <= now) return;
    const { state } = this.host.engine;
    if (!hasPendingD1Work(state) || state.cursor >= state.seq) return;
    // At most one WAL block: even an older control record is a safe
    // conservative lower bound on the age of the pending business prefix.
    const first = readWalRange(
      this.host.storage,
      state.cursor + 1,
      state.seq,
      1,
    ).lines[0];
    if (!first || !Number.isSafeInteger(first.t) || first.t > now) return;
    const interval =
      this.host.hasRealtimeViewer?.() === false
        ? UNOBSERVED_D1_FLUSH_INTERVAL_MS
        : D1_FLUSH_INTERVAL_MS;
    this.d1At = Math.max(now, Math.min(current, first.t + interval));
  }

  /** Serialize alarm mutations; recompute after await, not from stale snapshots. */
  reconcile(): Promise<number | null> {
    const operation = this.alarmQueue.then(async () => {
      for (;;) {
        const generation = this.alarmGeneration;
        if (!this.alarmKnown) {
          const current = await this.host.storage.getAlarm();
          if (generation !== this.alarmGeneration) continue;
          this.alarmAt = current;
          this.alarmKnown = true;
        }
        const current = this.alarmAt;
        this.restoreDeadline(current);
        const target = this.nextAlarm();
        const now = this.host.now();
        const next =
          target === null
            ? this.awaitingD1
              ? current !== null
                ? current
                : this.awaitingD1Manual
                  ? now + D1_FLUSH_INTERVAL_MS
                  : null
              : null
            : current !== null &&
                ((target <= now && current <= now) ||
                  (this.running && current > now && current <= target))
              ? current
              : Math.max(now, target);
        if (next !== current) {
          if (next === null) await this.host.storage.deleteAlarm();
          else await this.host.storage.setAlarm(next);
          // An alarm can be consumed while either storage operation yields.
          // Re-read instead of trusting the now-obsolete cached timestamp.
          if (generation !== this.alarmGeneration) continue;
          this.alarmAt = next;
        }
        return next;
      }
    });
    this.alarmQueue = operation.catch(() => {});
    return operation;
  }

  private async confirm(): Promise<void> {
    try {
      await this.reconcile();
      await this.host.durable();
    } catch (error) {
      this.host.report("fatal", error);
      throw error;
    }
  }

  private readonly confirmEpoch = async (): Promise<void> => {
    try {
      await this.host.durable();
    } catch (error) {
      this.host.report("fatal", error);
      throw error;
    }
  };

  private prepare(
    line: CoreLine,
    effects: readonly ReducerEffect[],
  ): PreparedEffects {
    if (!effects.length) return async () => {};
    try {
      return (
        this.host.prepareEffects?.(line, effects) ??
        (async () => {
          await this.host.effects?.(line, effects);
        })
      );
    } catch (error) {
      this.host.report("effect", error);
      return async () => {};
    }
  }

  private async deliver(prepared: PreparedEffects) {
    try {
      await prepared();
    } catch (error) {
      this.host.report("effect", error);
    }
  }

  private publishCommittedStandaloneAnalytics = (
    events: readonly EventRecordV4[],
  ): Promise<void> =>
    this.deliver(async () => this.host.committedStandaloneAnalytics?.(events));

  /**
   * Dependency effects are best effort and must not wait for D1. Keep only a
   * bounded set of unresolved event IDs so an in-instance retry after an
   * uncertain D1 response cannot broadcast the same event twice.
   */
  private queueDependencyEffects(
    events: readonly ResolvedDependencyEvent[],
  ): Promise<void> {
    const fresh: ResolvedDependencyEvent[] = [];
    for (const event of events) {
      const id = event.record.eventId;
      if (this.dependencyEffectKeys.has(id)) continue;
      if (this.dependencyEffectKeys.size >= MAX_DEPENDENCY_EFFECT_KEYS) {
        const oldest = this.dependencyEffectKeys.values().next().value;
        if (oldest !== undefined) this.dependencyEffectKeys.delete(oldest);
      }
      this.dependencyEffectKeys.add(id);
      fresh.push(event);
    }
    if (!fresh.length) return Promise.resolve();
    let prepared: PreparedEffects;
    try {
      prepared =
        this.host.prepareDependencyEffects?.(fresh) ??
        (async () => {
          await this.host.dependencyEffects?.(fresh);
        });
    } catch (error) {
      this.host.report("effect", error);
      return Promise.resolve();
    }
    // Match the V1 deferred-event order: expose AE/WS before the D1 event
    // batch. New ingress remains independent of this maintenance promise.
    return this.deliverConfirmed([prepared]);
  }

  private releaseDependencyEffectKeys(eventIds: readonly string[]) {
    for (const id of eventIds) this.dependencyEffectKeys.delete(id);
  }

  private deliverConfirmed(
    prepared: readonly PreparedEffects[],
  ): Promise<void> {
    // Confirmation starts immediately, while actual effects are delivered in
    // durable append order. A failed confirmation suppresses its own effects.
    const confirmed = this.confirm();
    const ready = confirmed.then(
      () => true,
      () => false,
    );
    const operation = this.effectQueue.then(async () => {
      if (await ready)
        for (const effect of prepared) await this.deliver(effect);
    });
    this.effectQueue = operation.catch(() => {});
    return Promise.all([confirmed, operation]).then(() => {});
  }

  async ingest(input: CoreInput) {
    const { engine } = this.host;
    const appended = engine.append(input);
    this.noteAppend(appended.line, appended.result.changed);
    const prepared = this.prepare(appended.line, appended.result.effects);
    if (appended.checkpointDue) {
      engine.checkpoint();
      this.requestGC(this.host.now());
    }
    await this.deliverConfirmed([prepared]);
    return appended.result;
  }

  /** Hidden finalization, session expiry, then timeout; never awaits D1. */
  private prepareLifecycle(now: number): PreparedEffects[] {
    const { engine } = this.host;
    const due = engine.indexes.dueVisits(now, LIFECYCLE_BUDGET);
    const hidden = due.filter((id) => {
      const visit = engine.state.visits.get(id);
      return visit?.status === "hidden_pending" && visit.hiddenAt !== null;
    });
    const other = due.filter((id) => !hidden.includes(id));
    const sessions = engine.indexes.dueSessions(now, LIFECYCLE_BUDGET);
    const groups = [
      { ids: hidden, cold: [], sess: [] },
      { ids: [], cold: [], sess: sessions },
      {
        ids: other.filter((id) => engine.state.visits.has(id)),
        cold: other.filter((id) => engine.state.coldDirectory.has(id)),
        sess: [],
      },
    ];
    // Complete all synchronous transitions before exposing effects. Ingest
    // may run during the subsequent awaits and must see the complete state.
    const appended = [];
    for (const group of groups) {
      if (!group.ids.length && !group.cold.length && !group.sess.length)
        continue;
      const result = engine.append({ k: "fin", t: now, ...group });
      this.noteAppend(result.line, result.result.changed);
      appended.push(this.prepare(result.line, result.result.effects));
    }
    return appended;
  }

  private async lifecycle(now: number) {
    const appended = this.host.engine.batchLocalMaintenance(() =>
      this.prepareLifecycle(now),
    );
    if (appended.length) await this.deliverConfirmed(appended);
  }

  /** Another owner took the stream over, or its site was deleted. */
  private async abandon(error: StreamEpochFencedError) {
    if (error.remoteEpoch === DELETED_STREAM_EPOCH) await this.host.discard?.();
    this.host.report("fatal", error);
  }

  /** E2E only: host excludes ingress and waits for existing maintenance.
   * Drain the fixed input set, visiting each waiting dependency once even
   * if it was in backoff. A missing parent is not a failure or a spin loop. */
  async forceFlush(): Promise<void> {
    if (this.running)
      throw new Error("LogDO force flush requires exclusive maintenance");
    this.recoveringDeadline = false;
    this.running = true;
    let fenced = false;
    const { engine, now, storage } = this.host;
    try {
      await this.lifecycle(now());
      const horizon = engine.state.seq;
      if (hasPendingD1Work(engine.state) || engine.state.dependencies.size) {
        const { db, sitePk } = await this.host.resolveDatabase();
        while (hasPendingD1Work(engine.state)) {
          const before = engine.state.cursor;
          await this.consumer.flush({
            db,
            sitePk,
            storage,
            engine,
            now,
            confirmEpoch: this.confirmEpoch,
            dependencies: false,
            onCommittedStandaloneAnalytics:
              this.publishCommittedStandaloneAnalytics,
          });
          if (engine.state.cursor <= before && hasPendingD1Work(engine.state))
            throw new Error("LogDO force flush made no progress");
        }
        const forceKeys = new Set<string>();
        while (
          [...engine.state.dependencies].some(
            ([key, dep]) => dep.seq <= horizon && !forceKeys.has(key),
          )
        ) {
          const before = forceKeys.size;
          await this.consumer.flush({
            db,
            sitePk,
            storage,
            engine,
            now,
            confirmEpoch: this.confirmEpoch,
            main: false,
            forceKeys,
            onDependencyReady: (events) => this.queueDependencyEffects(events),
            onDependencyResolved: (ids) =>
              this.releaseDependencyEffectKeys(ids),
            onCandidateChange: (id) => engine.indexes.syncDetachedCandidate(id),
          });
          if (forceKeys.size <= before)
            throw new Error("LogDO force dependency flush made no progress");
        }
      }
      this.d1At = null;
      this.clearFailure();
      this.refreshDependency();
      this.refreshRetention();
      if (engine.checkpointIfDue()) this.requestGC(now());
      // Forced receipts may release old pins even below the checkpoint
      // threshold. Use the same coalesced collection path as normal D1.
      this.requestGC(now(), true);
    } catch (error) {
      if (error instanceof StreamEpochFencedError) {
        fenced = true;
        await this.abandon(error);
        throw error;
      }
      this.recordFailure(now(), error);
      if (hasPendingD1Work(engine.state)) this.d1At = now();
      this.refreshDependency();
      this.host.report("d1", error);
      throw error;
    } finally {
      this.running = false;
      if (!fenced) await this.confirm();
    }
    // E2E must not report a fully successful flush when a historical
    // payload remains isolated for manual recovery.
    if (engine.state.quarantined.size)
      throw new Error("LogDO force flush contains quarantined records");
  }

  /** One bounded maintenance invocation; D1 failures only defer D1 work. */
  async run(options?: { manual?: boolean }): Promise<void> {
    const manual = Boolean(options?.manual);
    // Even an overlapping callback consumes the physical alarm. Invalidate
    // before the single-flight guard so the current owner can re-arm it.
    this.recoveringDeadline = false;
    this.alarmKnown = false;
    this.alarmGeneration++;
    if (this.running) {
      if (this.awaitingD1) {
        if (manual) this.awaitingD1Manual = true;
        // Synchronous local append/reduce is safe alongside a fixed D1
        // horizon; a later revision remains dirty after the older ACK.
        // Never enter the consumer, demote, checkpoint or collect here.
        const at = this.host.now();
        this.localResumeAt = at + CONTINUE_MS;
        await this.lifecycle(at);
        await this.confirm();
      }
      return;
    }
    this.running = true;
    let fenced = false;
    try {
      const { engine, now } = this.host;
      // Do local maintenance before potentially slow network calls.
      const localAt = now();
      const effects = engine.batchLocalMaintenance(() => {
        const prepared = this.prepareLifecycle(localAt);
        const idle = engine.indexes.dueIdleVisits(localAt, LIFECYCLE_BUDGET);
        if (idle.length)
          engine.demote(idle, localAt, engine.indexes.idleThresholdMs());
        this.pruneAndSchedule(localAt);
        return prepared;
      });
      const retentionSeq = engine.state.seq;
      const retentionCursor = engine.state.cursor;
      this.localResumeAt = localAt + CONTINUE_MS;
      if (effects.length) await this.deliverConfirmed(effects);
      // A checkpoint created in this maintenance invocation can be collected
      // by the same owner after D1 work, without another wakeup. Keep the
      // normal soft delay for ingress and force-flush checkpoints.
      if (engine.checkpointIfDue()) this.requestGC(localAt, false, true);
      // Snapshot deadlines after local work: lifecycle can make new Visits dirty.
      const at = now();
      this.refreshDependency();
      const retire = !!this.host.gcReferences && this.needsControlRetirement();
      // The control-only path is coalesced with maintenance. If it fails,
      // keep an actual retry deadline, not an unbounded immediate loop.
      if (retire && this.d1At === null) this.d1At = at;
      const mainDue = this.d1At !== null && this.d1At <= at;
      const dependencyDue =
        this.dependencyAt !== null && this.dependencyAt <= at;
      if (
        (mainDue || dependencyDue) &&
        (this.retryAt === null || this.retryAt <= at)
      ) {
        this.awaitingD1 = true;
        this.awaitingD1Manual = manual;
        // Persist the next local lifecycle alarm (or preserve/fallback alarm)
        // BEFORE potentially unbounded D1 I/O. No ingress is required to rearm it.
        await this.confirm();
        try {
          const { db, sitePk } = await this.host.resolveDatabase();
          await this.consumer.flush({
            db,
            sitePk,
            storage: this.host.storage,
            engine,
            now,
            confirmEpoch: this.confirmEpoch,
            main: mainDue,
            dependencies: true,
            retireControlTail: retire,
            onCommittedStandaloneAnalytics:
              this.publishCommittedStandaloneAnalytics,
            onDependencyReady: (events) => this.queueDependencyEffects(events),
            onDependencyResolved: (ids) =>
              this.releaseDependencyEffectKeys(ids),
            onCandidateChange: (id) => engine.indexes.syncDetachedCandidate(id),
          });
          this.clearFailure();
          if (mainDue)
            this.d1At =
              // Ingress can append between the consumer resolving and this
              // continuation. Recheck live state before disarming D1.
              hasPendingD1Work(engine.state) || this.needsControlRetirement()
                ? now() + CONTINUE_MS
                : null;
          this.requestGC(now());
        } catch (error) {
          if (error instanceof StreamEpochFencedError) {
            fenced = true;
            await this.abandon(error);
            throw error;
          }
          this.recordFailure(now(), error);
          this.host.report("d1", error);
        } finally {
          this.awaitingD1 = false;
          this.awaitingD1Manual = false;
        }
      }
      const maintenanceAt = now();
      // D1 acknowledgements may make more rows eligible for retention.
      // The first pass already returned the remaining deadline. Revisit
      // only when a mutation/ack can have released a pin or a deadline
      // actually became due while the network operation was outstanding.
      if (
        engine.state.seq !== retentionSeq ||
        engine.state.cursor !== retentionCursor ||
        (this.retentionAt !== null && this.retentionAt <= maintenanceAt)
      )
        this.pruneAndSchedule(maintenanceAt);
      if (engine.checkpointIfDue()) this.requestGC(maintenanceAt, false, true);
      this.refreshDependency();

      if (
        this.gcAt !== null &&
        this.gcAt <= maintenanceAt &&
        this.host.gcReferences
      ) {
        if (!this.gcInProgress) {
          this.gcTargetSeq = engine.state.seq;
          this.gcInProgress = true;
        }
        const pins = this.host.gcReferences();
        const realtimeSeqs = [...pins.realtimeSeqs];
        const inFlightRanges = [...pins.inFlightRanges];
        const coldSegmentIds = [...pins.coldSegmentIds];
        const firstPage =
          this.walAfter === 0 &&
          this.coldAfter === 0 &&
          !this.walDone &&
          !this.coldDone;
        const gc = engine.collect({
          realtimeSeqs,
          inFlightRanges,
          coldSegmentIds,
          walAfter: this.walAfter,
          coldAfter: this.coldAfter,
          limit: 32,
          skipWal: this.walDone,
          skipCold: this.coldDone,
          reuseReferences: true,
        });
        this.walDone ||= gc.wal.nextAfterFirst === null;
        this.coldDone ||= gc.cold.nextAfterFirst === null;
        this.walAfter = gc.wal.nextAfterFirst ?? this.walAfter;
        this.coldAfter = gc.cold.nextAfterFirst ?? this.coldAfter;
        // No persisted page cursor is needed for a terminal single-page
        // sweep. Recovery proves completion by checking the remaining rows;
        // if collection was interrupted it simply repeats safely.
        const terminal =
          firstPage &&
          this.walDone &&
          this.coldDone &&
          !this.gcRescan &&
          engine.state.seq === this.gcTargetSeq &&
          realtimeSeqs.length === 0 &&
          inFlightRanges.length === 0 &&
          coldSegmentIds.length === 0 &&
          engine.fullyCheckpointedIdle;
        if (!terminal) this.persistGC();
        if (this.walDone && this.coldDone) {
          this.gcAt = null;
          this.gcInProgress = false;
          if (this.gcRescan || engine.state.seq > this.gcTargetSeq) {
            this.gcRescan = false;
            this.requestGC(now());
          }
        } else this.gcAt = now() + CONTINUE_MS;
      }
    } finally {
      this.localResumeAt = this.host.now() + CONTINUE_MS;
      this.awaitingD1 = false;
      this.awaitingD1Manual = false;
      this.running = false;
      if (!fenced) await this.confirm();
    }
  }
}
