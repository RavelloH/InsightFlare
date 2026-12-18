import type { DatabaseRuntime } from "@/lib/db";
import { insertBufferedVisitRow } from "@/lib/edge/ingest/buffer-store";
import { ensureVisitVisibilityColumn } from "@/lib/edge/ingest/schema";
import type { SqlBinding } from "@/lib/edge/ingest/sql";
import { toUnixSeconds } from "@/lib/edge/ingest/time";

import { buildV1VisitBindingRow } from "./writers/visit-writer";
import { ColdVisitReader } from "./cold-tier";
import { applyAckLine, writeReceiptAck } from "./control";
import { updateTime } from "./d1-planner";
import { dependencyKey } from "./deps";
import type { LogDoStorageEngine } from "./engine-storage";
import { isEventRecordV4 } from "./lines";
import { readMigrationMarker, type V1RollbackMarker } from "./migrate-v1";
import { readD1RetryState } from "./scheduler";
import { registerStreamEpoch } from "./stream-receipt";
import {
  readEventRecord,
  readWalMeta,
  readWalRange,
  type WalStorage,
} from "./wal";

function run(storage: WalStorage, sql: string, ...args: SqlBinding[]): number {
  const result = storage.sql.exec(sql, ...args);
  result.toArray();
  return result.rowsWritten ?? 0;
}

/**
 * Caller must stop admission and wait for all V2 in-flight maintenance,
 * ingest and effects. D1 fencing plus receipt reconciliation precede the
 * export. A failure keeps V2 authoritative; reopen it before resuming work.
 * Non-event patches/quarantined work cannot be represented in V1's schema:
 * defer rollback rather than silently dropping them.
 */
export async function rollbackToV1(input: {
  storage: WalStorage;
  engine: LogDoStorageEngine;
  db: DatabaseRuntime;
  siteId: string;
  sitePk: number;
  now: number;
  confirmEpoch?: () => Promise<void>;
}): Promise<V1RollbackMarker> {
  const { engine, db, siteId, sitePk, now } = input;
  const storage = engine.walStorage;
  const marker = readMigrationMarker(storage);
  if (!marker || marker.siteId !== siteId)
    throw new Error("LogDO rollback marker mismatch");
  if (marker.phase === "v1") return marker;
  const state = engine.state;
  if (
    state.quarantined.size ||
    state.pendingIdentitiesByVisit.size ||
    state.pendingPerformanceByVisit.size ||
    state.pendingSubmitVisits.size ||
    [...state.dependencies.values()].some((dep) => dep.kind !== "event")
  )
    throw new Error(
      "LogDO rollback deferred: unresolved patches or quarantine",
    );
  const priorHead = state.seq;
  const epoch = engine.advanceEpoch(now);
  await input.confirmEpoch?.();
  const receipt = await registerStreamEpoch(db, sitePk, epoch);
  if (
    receipt.epoch !== epoch ||
    !Number.isSafeInteger(receipt.to_seq) ||
    receipt.to_seq < state.cursor ||
    receipt.to_seq > priorHead
  )
    throw new Error("LogDO rollback receipt mismatch");
  if (receipt.to_seq > state.cursor)
    applyAckLine(
      state,
      writeReceiptAck(storage, state, receipt, receipt.to_seq, now),
    );
  const head = state.seq;
  const cursor = state.cursor;
  // Dependency transactions deliberately don't advance the main cursor.
  // Probe their event IDs after fencing to resolve lost responses.
  const pendingIds = [...state.events.values()]
    .filter(
      (e) =>
        state.dependencies.has(dependencyKey("event", e.eventId)) ||
        (!e.importedClean && e.seq > cursor),
    )
    .map((e) => e.eventId);
  const persisted = new Set<string>();
  for (let start = 0; start < pendingIds.length; start += 80) {
    const ids = pendingIds.slice(start, start + 80);
    const result = await db.all<{ event_id: string }>({
      sql: `SELECT event_id FROM events WHERE site_pk = ? AND event_id IN (${ids.map(() => "?").join(",")})`,
      bindings: [sitePk, ...ids],
      tag: "ingest.v2.rollback.events",
    });
    for (const row of result.results) persisted.add(row.event_id);
  }
  if (state.seq !== head || state.epoch !== epoch || state.cursor !== cursor)
    throw new Error("LogDO rollback lost exclusive ownership");

  return storage.transactionSync(() => {
    const meta = readWalMeta(storage);
    if (
      !meta ||
      meta.seq !== head ||
      meta.epoch !== epoch ||
      readMigrationMarker(storage)?.phase !== "v2"
    )
      throw new Error("LogDO rollback stale export");
    const streamRetry = readD1RetryState(storage);
    const retryDueAt = Math.max(now, streamRetry?.retryAt ?? now);
    const retryError = streamRetry
      ? (streamRetry.lastError ?? "LogDO D1 retry pending")
      : null;
    // A V2-authoritative object may have been activated before the
    // local visibility column was introduced. Upgrade inside export.
    ensureVisitVisibilityColumn(storage.sql);
    // The old V1 buffer is a stale snapshot, not a merge target.
    // Replacement and marker switch must commit together.
    for (const table of [
      "buffered_custom_events",
      "buffered_visits",
      "analytics_sessions",
    ])
      run(storage, "DELETE FROM " + table);
    const cold = new ColdVisitReader(storage);
    const writer = {
      sqlRun: (query: string, ...args: SqlBinding[]) =>
        run(storage, query, ...args),
    };
    for (const id of [...state.visits.keys(), ...state.coldDirectory.keys()]) {
      const ref = state.coldDirectory.get(id);
      const visit =
        state.visits.get(id) ?? (ref ? cold.read(id, ref) : undefined);
      if (!visit || visit.pageview.siteId !== siteId)
        throw new Error("Invalid LogDO rollback Visit");
      const pv = engine.realtime.pageview(visit);
      // Refuse rollback if required timestamps cannot be recovered; never
      // fabricate a newer persisted revision. GC must pin this reference.
      const line = readWalRange(storage, visit.lastSeq, visit.lastSeq, 1)
        .lines[0]!;
      const row = buildV1VisitBindingRow({
        pageview: pv,
        visit,
        updateReceivedAt: updateTime(line),
        batchTo: head,
      });
      const dirty = state.dirtyWatermark.has(id) ? 1 : 0;
      insertBufferedVisitRow(writer, {
        ...row,
        hiddenAt: visit.hiddenAt,
        visibilityAt: visit.visibilityAt ?? 0,
        dirty,
        flushAttempts: dirty ? (streamRetry?.failures ?? 0) : 0,
        flushDueAt: dirty ? retryDueAt : null,
        bufferRevision: 1,
        lastFlushError: dirty ? retryError : null,
      });
    }
    for (const event of state.events.values()) {
      const record = readEventRecord(storage, event.seq, event.eventId);
      if (record.siteId !== siteId)
        throw new Error("Invalid LogDO rollback Event");
      const dep = state.dependencies.get(dependencyKey("event", event.eventId));
      const dirty =
        !event.importedClean &&
        (event.seq > cursor || !!dep || event.waitingForVisit) &&
        !persisted.has(event.eventId)
          ? 1
          : 0;
      // The V1 buffer only represents browser, Visit-linked events. A
      // standalone or server M3 fact is skipped once persisted in D1 and
      // defers the rollback (instead of being lost) while still unflushed.
      if (
        isEventRecordV4(record) &&
        (record.visitId === null || record.source !== "browser")
      ) {
        if (dirty)
          throw new Error(
            "LogDO rollback deferred: unflushed standalone M3 events",
          );
        continue;
      }
      const due = dirty ? Math.max(dep?.nextDueAt ?? now, retryDueAt) : null;
      const error =
        dirty &&
        dep &&
        !isEventRecordV4(record) &&
        !record.suppressDependencyEffects
          ? "waiting_for_visit"
          : dirty
            ? retryError
            : null;
      run(
        storage,
        `INSERT INTO buffered_custom_events(event_id,site_id,visit_id,occurred_at,received_at,sequence,event_name,event_data_json,user_id,
        dirty,flush_attempts,last_flush_error,next_due_at,flush_due_at,buffer_revision,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`,
        record.eventId,
        siteId,
        record.visitId,
        record.occurredAt,
        record.receivedAt,
        record.sequence ?? 0,
        record.eventName,
        record.eventDataJson,
        record.userId ?? "",
        dirty,
        dirty ? Math.max(dep?.attempts ?? 0, streamRetry?.failures ?? 0) : 0,
        error,
        due,
        due,
        toUnixSeconds(record.receivedAt),
      );
    }
    for (const session of state.sessions.values()) {
      if (session.siteId !== siteId)
        throw new Error("Invalid LogDO rollback Session");
      run(
        storage,
        `INSERT INTO analytics_sessions(site_id,session_id,visitor_id,started_at,last_activity_at,page_count,entry_path,last_path,last_visit_id,next_due_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`,
        siteId,
        session.sessionId,
        session.visitorId,
        session.startedAt,
        session.lastActivityAt,
        session.pageCount,
        session.entryPath,
        session.lastPath,
        session.lastVisitId,
        session.nextDueAt,
      );
    }
    const exported: V1RollbackMarker = {
      version: 1,
      phase: "v1",
      siteId,
      exportedAt: now,
      exportedSeq: head,
      epoch,
      cursor,
    };
    if (
      run(
        storage,
        "UPDATE meta SET v = ? WHERE k = 1",
        JSON.stringify(exported),
      ) !== 1
    )
      throw new Error("LogDO rollback marker update failed");
    return exported;
  });
}
