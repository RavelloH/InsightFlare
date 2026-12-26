import {
  DIAGNOSTIC_HARD_AGE_MS,
  DIAGNOSTIC_STALE_MS,
  DIAGNOSTIC_STUCK_FLUSH_ATTEMPTS,
  HIDDEN_LEAVE_GRACE_MS,
  ORPHAN_CUSTOM_EVENT_TIMEOUT_MS,
  VISIT_TIMEOUT_MS,
} from "@/lib/edge/ingest/constants";
import { jsonResponse } from "@/lib/edge/ingest/normalize";
import type { NextDueWork } from "@/lib/edge/ingest/scheduler";
import type { DoDiagnosticPayload } from "@/lib/system-performance";

import { dependencyKey } from "./deps";
import type { LogDoStorageEngine } from "./engine-storage";
import type { LogDoDiagnosticSchedule, LogDoMaintenance } from "./maintenance";
import type { AlarmStorage } from "./scheduler";
import { peekLiveWalMeta, readWalMeta, type WalStorage } from "./wal";

export type { LogDoDiagnosticSchedule };

export async function readLogDoDiagnostic(
  storage: WalStorage & Pick<AlarmStorage, "getAlarm">,
  engine: LogDoStorageEngine,
  maintenance: LogDoMaintenance,
  now = Date.now(),
  maxEntries?: number,
) {
  let scheduledAt: number | null = null;
  try {
    scheduledAt = await storage.getAlarm();
  } catch {
    /* Match V1 diagnostic. */
  }
  const state = engine.state;
  if (
    maxEntries !== undefined &&
    state.visits.size +
      state.coldDirectory.size +
      state.events.size +
      state.sessions.size >
      maxEntries
  )
    throw new Error("LogDO diagnostic budget exceeded");
  const meta =
    maxEntries === undefined ? readWalMeta(storage) : peekLiveWalMeta(storage);
  if (!meta || meta.seq !== state.seq)
    throw new Error("LogDO diagnostic WAL head mismatch");
  const schedule: LogDoDiagnosticSchedule = maintenance.diagnostics();
  const byStatus: Record<string, number> = {};
  const open: DoDiagnosticPayload["visits"]["open"] = {
    total: 0,
    stale: 0,
    timedOut: 0,
    hardAged: 0,
    futureSkewed: 0,
    oldestStartedAt: null,
    newestActivityAt: null,
    futureMaxActivityAt: null,
  };
  // The existing frontend type omits the session/cleanup variants that
  // the V1 scheduler actually returns. Preserve the wire contract here.
  type Alarm = {
    scheduledAt: number | null;
    nextDueAt: number | null;
    nextDueKind: NextDueWork["reason"];
    nextDueEntity: NextDueWork["entity"];
  };
  const alarm: Alarm = {
    scheduledAt,
    nextDueAt: null,
    nextDueKind: null,
    nextDueEntity: null,
  };
  const offer = (
    at: number | null,
    kind: Alarm["nextDueKind"],
    entity: Alarm["nextDueEntity"],
  ) => {
    if (at !== null && (alarm.nextDueAt === null || at < alarm.nextDueAt)) {
      alarm.nextDueAt = at;
      alarm.nextDueKind = kind;
      alarm.nextDueEntity = entity;
    }
  };
  const visit = (
    status: string,
    started: number,
    activity: number,
    hiddenAt: number | null,
  ) => {
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    if (status === "hidden_pending" && hiddenAt !== null)
      offer(hiddenAt + HIDDEN_LEAVE_GRACE_MS, "hidden_fallback", "visit");
    else if (status === "open" || status === "hidden_pending")
      offer(activity + VISIT_TIMEOUT_MS, "visit_timeout", "visit");
    if (status !== "open") return;
    open.total++;
    if (now - activity > DIAGNOSTIC_STALE_MS) open.stale++;
    if (now - activity > VISIT_TIMEOUT_MS) open.timedOut++;
    if (now - started > DIAGNOSTIC_HARD_AGE_MS) open.hardAged++;
    if (activity > now) {
      open.futureSkewed++;
      open.futureMaxActivityAt = Math.max(
        open.futureMaxActivityAt ?? -Infinity,
        activity,
      );
    }
    open.oldestStartedAt = Math.min(open.oldestStartedAt ?? Infinity, started);
    open.newestActivityAt = Math.max(
      open.newestActivityAt ?? -Infinity,
      activity,
    );
  };
  for (const v of state.visits.values())
    visit(v.status, v.pageview.startedAt, v.lastActivityAt, v.hiddenAt);
  for (const { candidate: c } of state.coldDirectory.values())
    visit(c.status, c.startedAt, c.lastActivityAt, null);

  // V2 has stream-wide D1 backoff, not per-row attempt counters. Report
  // the applicable stream failure count for pending rows and expose the
  // distinction explicitly in logdo below.
  const failures = schedule.failures;
  const dirty = state.dirtyWatermark.size;
  let dirtyEvents = 0,
    stuckEvents = 0,
    maxEventAttempts = 0,
    oldestOccurredAt: number | null = null;
  for (const event of state.events.values()) {
    const dep = state.dependencies.get(dependencyKey("event", event.eventId));
    if (
      (event.importedClean || event.seq <= state.cursor) &&
      !dep &&
      !event.waitingForVisit
    )
      continue;
    const attempts = Math.max(failures, dep?.attempts ?? 0);
    dirtyEvents++;
    if (attempts >= DIAGNOSTIC_STUCK_FLUSH_ATTEMPTS) stuckEvents++;
    maxEventAttempts = Math.max(maxEventAttempts, attempts);
    oldestOccurredAt = Math.min(oldestOccurredAt ?? Infinity, event.occurredAt);
  }
  for (const session of state.sessions.values())
    offer(session.nextDueAt, "session_timeout", "session");
  const flushAt = (at: number | null) =>
    at === null ? null : Math.max(at, schedule.retryAt ?? 0);
  if (dirty || dirtyEvents)
    offer(flushAt(schedule.d1At), "flush", dirty ? "visit" : "custom_event");
  if (dirtyEvents)
    offer(flushAt(schedule.dependencyAt), "flush", "custom_event");
  const payload = {
    ok: true as const,
    snapshotAt: now,
    thresholds: {
      staleMs: DIAGNOSTIC_STALE_MS,
      timeoutMs: VISIT_TIMEOUT_MS,
      orphanCustomEventTimeoutMs: ORPHAN_CUSTOM_EVENT_TIMEOUT_MS,
      hardAgedMs: DIAGNOSTIC_HARD_AGE_MS,
      stuckFlushAttempts: DIAGNOSTIC_STUCK_FLUSH_ATTEMPTS,
    },
    visits: {
      total: state.visits.size + state.coldDirectory.size,
      byStatus,
      open,
      dirty: {
        total: dirty,
        stuck: failures >= DIAGNOSTIC_STUCK_FLUSH_ATTEMPTS ? dirty : 0,
        maxFlushAttempts: dirty ? failures : 0,
      },
    },
    customEvents: {
      total: state.events.size,
      dirty: dirtyEvents,
      stuck: stuckEvents,
      maxFlushAttempts: maxEventAttempts,
      oldestOccurredAt,
    },
    alarm,
  } satisfies Omit<DoDiagnosticPayload, "thresholds" | "alarm"> & {
    thresholds: DoDiagnosticPayload["thresholds"] & {
      orphanCustomEventTimeoutMs: number;
    };
    alarm: Alarm;
  };
  return {
    ...payload,
    logdo: {
      engine: "v2",
      format: meta.fmt,
      seq: state.seq,
      cursor: state.cursor,
      cursorLag: state.seq - state.cursor,
      epoch: state.epoch,
      checkpointSeq: meta.checkpointSeq,
      checkpointBytes: meta.checkpointBytes,
      tailBytes: meta.tailBytes,
      headBytes: meta.headBytes,
      hotVisits: state.visits.size,
      coldVisits: state.coldDirectory.size,
      hotOverflow: state.visits.size > 20_000,
      sessions: state.sessions.size,
      detachedCandidates: state.detachedVisitorCandidates.size,
      dependencies: state.dependencies.size,
      quarantined: state.quarantined.size,
      flushAttemptsScope: "stream" as const,
      schedule,
      recovery: engine.recoveryMetrics,
      indexes: engine.indexes.diagnostics(),
    },
  };
}

export async function handleLogDoDiagnostic(
  storage: WalStorage & Pick<AlarmStorage, "getAlarm">,
  engine: LogDoStorageEngine,
  maintenance: LogDoMaintenance,
  now = Date.now(),
): Promise<Response> {
  return jsonResponse(
    await readLogDoDiagnostic(storage, engine, maintenance, now),
  );
}
