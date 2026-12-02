import type { DatabaseRuntime } from "@/lib/db";
import { WS_PRESENCE_LEAVE_EVENT } from "@/lib/edge/ingest/constants";
import { expandCustomEventDataJson } from "@/lib/edge/ingest/custom-event-json";
import type { AnalyticsSessionState } from "@/lib/edge/ingest/session-state";
import type { SqlBinding } from "@/lib/edge/ingest/sql";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import type { NormalizedPageview } from "@/lib/edge/types";

import { writeCheckpointInTransaction } from "./checkpoint";
import { dependencyKey, enqueueDependency } from "./deps";
import type { CoreLine, LegacyEventRecord } from "./lines";
import { createReducerState, type VisitState } from "./state";
import {
  commitStreamBatch,
  makeStreamBatchPlan,
  readStreamReceipt,
} from "./stream-receipt";
import {
  VISITOR_CANDIDATE_RETENTION_MS,
  type VisitorCandidate,
} from "./visitor-index";
import {
  appendWalLineInTransaction,
  closeWalJournal,
  createInitialWalMeta,
  initializeWalSchema,
  readWalMeta,
  type WalStorage,
} from "./wal";

const PAGE = 500;
const MAX_CANDIDATES = 100_000;
const MIGRATED_SESSION_WINDOW_MS = 1440 * 60_000;
type Row = Record<string, unknown>;

export interface V2MigrationMarker {
  version: 1;
  phase: "v2";
  siteId: string;
  importedAt: number;
  importedSeq: number;
  visits: number;
  events: number;
  sessions: number;
  candidates: number;
  quarantined?: number;
}

export interface V1RollbackMarker {
  version: 1;
  phase: "v1";
  siteId: string;
  exportedAt: number;
  exportedSeq: number;
  epoch: number;
  cursor: number;
}
export type MigrationMarker = V2MigrationMarker | V1RollbackMarker;

export interface PreparedV1Migration {
  base?: V1RollbackMarker;
  siteId: string;
  preparedAt: number;
  candidates: readonly VisitorCandidate[];
}

function rows<T>(
  storage: WalStorage,
  sql: string,
  ...bindings: SqlBinding[]
): T[] {
  return storage.sql.exec(sql, ...bindings).toArray() as T[];
}

export function readMigrationMarker(
  storage: WalStorage,
): MigrationMarker | null {
  if (
    !rows(
      storage,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
    ).length
  )
    return null;
  const row = rows<{ v: string }>(storage, "SELECT v FROM meta WHERE k = 1")[0];
  if (!row) return null;
  const marker = JSON.parse(row.v) as MigrationMarker;
  if (
    marker.version !== 1 ||
    !marker.siteId ||
    (marker.phase === "v2"
      ? !Number.isSafeInteger(marker.importedSeq) || marker.importedSeq < 1
      : marker.phase !== "v1" ||
        !Number.isSafeInteger(marker.exportedSeq) ||
        !Number.isSafeInteger(marker.epoch) ||
        marker.epoch < 1 ||
        !Number.isSafeInteger(marker.cursor) ||
        marker.cursor < 0 ||
        marker.exportedSeq < marker.cursor)
  )
    throw new Error("Invalid LogDO migration marker");
  return marker;
}

/**
 * Caller must exclude V1 writes/flushes until activation completes. No
 * local data is modified while the D1 snapshot is loaded. Re-entry requires
 * the exact durable rollback marker, verified by the exclusive migration owner.
 */
export async function prepareV1Migration(input: {
  db: DatabaseRuntime;
  siteId: string;
  sitePk: number;
  now: number;
  maxCandidates?: number;
  base?: V1RollbackMarker;
}): Promise<PreparedV1Migration> {
  const { db, siteId, sitePk, now } = input;
  const max = input.maxCandidates ?? MAX_CANDIDATES;
  if (
    !siteId ||
    !Number.isSafeInteger(sitePk) ||
    sitePk < 1 ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(max) ||
    max < 1 ||
    max > MAX_CANDIDATES
  )
    throw new Error("Invalid LogDO migration input");
  const receipt = await readStreamReceipt(db, sitePk);
  const base = input.base;
  if (base) {
    if (
      base.siteId !== siteId ||
      !receipt ||
      receipt.epoch !== base.epoch ||
      (receipt.to_seq !== base.cursor && receipt.to_seq !== base.exportedSeq)
    )
      throw new Error("LogDO re-entry receipt mismatch");
  } else if (receipt) {
    throw new Error("LogDO previous stream requires re-entry reconciliation");
  }
  const candidates: VisitorCandidate[] = [];
  const cutoff = now - VISITOR_CANDIDATE_RETENTION_MS;
  let afterAt = cutoff,
    afterId = "";
  for (;;) {
    const page = await db.all<Omit<VisitorCandidate, "source">>({
      sql: `SELECT ? AS siteId, visit_id AS visitId, visitor_id AS visitorId,
      session_id AS sessionId, status, last_activity_at AS lastActivityAt,
      started_at AS startedAt, hostname, pathname, query_string AS queryString,
      hash_fragment AS hashFragment, country
      FROM visits WHERE site_pk = ? AND last_activity_at >= ?
      AND (last_activity_at,visit_id) > (?,?) AND session_id != ''
      ORDER BY last_activity_at,visit_id LIMIT ?`,
      bindings: [siteId, sitePk, cutoff, afterAt, afterId, PAGE],
      tag: "ingest.v2.migration.candidates",
    });
    for (const candidate of page.results) {
      if (
        candidate.lastActivityAt < afterAt ||
        (candidate.lastActivityAt === afterAt && candidate.visitId <= afterId)
      )
        throw new Error("LogDO migration candidate pagination regressed");
      candidates.push({ ...candidate, source: "persisted" });
      afterAt = candidate.lastActivityAt;
      afterId = candidate.visitId;
      if (candidates.length > max)
        throw new Error(
          "LogDO migration candidate capacity exceeded; retain V1",
        );
    }
    if (page.results.length < PAGE) break;
  }
  // Only after V1 owns the exported state may the obsolete V2 interval
  // be retired. A lost response is safe: a retry accepts the exact head.
  if (base && receipt!.to_seq < base.exportedSeq) {
    await commitStreamBatch(
      db,
      makeStreamBatchPlan({
        sitePk,
        epoch: base.epoch,
        from: receipt!.to_seq + 1,
        to: base.exportedSeq,
        business: [],
      }),
    );
  }
  return { siteId, preparedAt: now, candidates, ...(base ? { base } : {}) };
}

function text(row: Row, key: string): string {
  return typeof row[key] === "string" ? (row[key] as string) : "";
}
function number(row: Row, key: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error("Invalid V1 numeric field " + key);
  return value;
}
function optionalNumber(row: Row, key: string): number | null {
  return row[key] === null || row[key] === undefined ? null : number(row, key);
}

function pageview(row: Row): NormalizedPageview {
  const s = (key: string) => text(row, key);
  const n = (key: string) => optionalNumber(row, key);
  return {
    kind: "pageview",
    siteId: s("site_id"),
    visitId: s("visit_id"),
    visitorId: s("visitor_id"),
    sessionId: s("session_id"),
    startedAt: number(row, "started_at"),
    receivedAt: number(row, "created_at") * 1000,
    previousVisitId: "",
    previousVisitStartedAt: null,
    pathname: s("pathname"),
    queryString: s("query_string"),
    hashFragment: s("hash_fragment"),
    hostname: s("hostname"),
    title: s("title"),
    referrerUrl: s("referrer_url"),
    referrerHost: s("referrer_host"),
    utmSource: s("utm_source"),
    utmMedium: s("utm_medium"),
    utmCampaign: s("utm_campaign"),
    utmTerm: s("utm_term"),
    utmContent: s("utm_content"),
    isEU: Boolean(row.is_eu),
    country: s("country"),
    region: s("region"),
    regionCode: s("region_code"),
    city: s("city"),
    continent: s("continent"),
    latitude: n("latitude"),
    longitude: n("longitude"),
    postalCode: s("postal_code"),
    metroCode: s("metro_code"),
    timezone: s("timezone"),
    asOrganization: s("as_organization"),
    uaRaw: s("ua_raw"),
    browser: s("browser"),
    browserVersion: s("browser_version"),
    os: s("os"),
    osVersion: s("os_version"),
    deviceType: s("device_type"),
    screenWidth: n("screen_width"),
    screenHeight: n("screen_height"),
    language: s("language"),
    userId: s("user_id"),
    userName: s("user_name"),
  };
}
function visitState(row: Row, pv: NormalizedPageview, seq: number): VisitState {
  const status = text(row, "status");
  if (
    status !== "open" &&
    status !== "hidden_pending" &&
    status !== "complete" &&
    status !== "timeout"
  )
    throw new Error("Unknown V1 visit status " + status);
  const n = (key: string) => optionalNumber(row, key);
  return {
    pageview: {
      siteId: pv.siteId,
      visitId: pv.visitId,
      visitorId: pv.visitorId,
      sessionId: pv.sessionId,
      startedAt: pv.startedAt,
      hostname: pv.hostname,
      pathname: pv.pathname,
      queryString: pv.queryString,
      hashFragment: pv.hashFragment,
      country: pv.country,
    },
    pvSeq: seq,
    lastSeq: seq,
    status,
    lastActivityAt: number(row, "last_activity_at"),
    // A pre-upgrade V1 row cannot distinguish a visible transition
    // from later activity once hidden_at has been cleared. Use the
    // conservative activity watermark for those unknown rows only.
    // New V1 rows and V2 rollback exports carry the exact watermark.
    visibilityAt:
      n("visibility_at") === 0
        ? null
        : (n("visibility_at") ??
          (number(row, "last_activity_at") > pv.startedAt
            ? number(row, "last_activity_at")
            : n("hidden_at"))),
    hiddenAt: n("hidden_at"),
    endedAt: n("ended_at"),
    finalizedAt: n("finalized_at"),
    durationMs: n("duration_ms"),
    durationSource: text(row, "duration_source"),
    exitReason: text(row, "exit_reason"),
    userId: text(row, "user_id"),
    userName: text(row, "user_name"),
    perfTtfbMs: n("perf_ttfb_ms"),
    perfFcpMs: n("perf_fcp_ms"),
    perfLcpMs: n("perf_lcp_ms"),
    perfCls: n("perf_cls"),
    perfInpMs: n("perf_inp_ms"),
  };
}

/** Initial activation or re-entry. V1 tables are untouched, and marker, WAL and
 * checkpoint become visible together or not at all. No AE/WS is emitted. */
export function importV1(
  storage: WalStorage,
  prepared: PreparedV1Migration,
  now: number,
): V2MigrationMarker {
  initializeWalSchema(storage);
  return storage.transactionSync(() => {
    const existing = readMigrationMarker(storage);
    if (existing?.phase !== "v2") closeWalJournal(storage);
    const previousMeta = readWalMeta(storage);
    if (existing?.siteId !== undefined && existing.siteId !== prepared.siteId)
      throw new Error("LogDO migration site mismatch");
    if (existing?.phase === "v2") {
      if (!previousMeta) throw new Error("LogDO migration marker lacks WAL");
      return existing;
    }
    const base = prepared.base;
    if (existing?.phase === "v1") {
      if (
        !base ||
        base.exportedSeq !== existing.exportedSeq ||
        base.epoch !== existing.epoch ||
        base.cursor !== existing.cursor ||
        base.siteId !== existing.siteId ||
        previousMeta?.seq !== base.exportedSeq ||
        previousMeta.epoch !== base.epoch
      )
        throw new Error("LogDO re-entry local marker mismatch");
    } else if (previousMeta || base) {
      throw new Error("LogDO existing WAL requires migration reconciliation");
    }
    if (
      !prepared.siteId ||
      !Number.isSafeInteger(now) ||
      now < prepared.preparedAt
    )
      throw new Error("Invalid LogDO migration activation time");
    const initial = createInitialWalMeta();
    if (base) {
      // V1 is authoritative; old V2 references no longer serve readers.
      // Retire the previous generation atomically with the new checkpoint.
      initial.seq = base.exportedSeq;
      initial.checkpointSeq = base.exportedSeq;
      initial.epoch = base.epoch;
      initial.nextColdSegmentId = previousMeta!.nextColdSegmentId;
      for (const table of ["wal", "ckpt", "coldv", "quarantine"])
        storage.sql.exec("DELETE FROM " + table).toArray();
      storage.sql.exec("DELETE FROM meta WHERE k IN (2,3)").toArray();
      storage.sql
        .exec("UPDATE meta SET v = ? WHERE k = 0", JSON.stringify(initial))
        .toArray();
    } else {
      storage.sql
        .exec("INSERT INTO meta(k,v) VALUES (0,?)", JSON.stringify(initial))
        .toArray();
    }
    if (
      rows<Row>(
        storage,
        "SELECT 1 FROM buffered_visits WHERE visit_id IS NULL OR visit_id = '' LIMIT 1",
      ).length ||
      rows<Row>(
        storage,
        "SELECT 1 FROM buffered_custom_events WHERE event_id IS NULL OR event_id = '' LIMIT 1",
      ).length
    )
      throw new Error("Invalid empty V1 primary identifier");
    const state = createReducerState();
    state.seq = initial.seq;
    state.cursor = initial.seq;
    state.epoch = initial.epoch;
    const site = prepared.siteId;
    const assertSite = (row: Row) => {
      if (row.site_id !== site)
        throw new Error("Cross-site V1 migration record");
    };
    const append = (line: CoreLine) => {
      appendWalLineInTransaction(storage, line);
      state.seq = line.s;
    };
    // Preserve V1 SQLite row order within each snapshot source. The realtime
    // view uses imported seq as its per-source tie order.
    for (let afterRowId = 0; ;) {
      const page = rows<Row>(
        storage,
        "SELECT rowid AS _logdo_rowid, * FROM buffered_visits WHERE rowid > ? ORDER BY rowid LIMIT ?",
        afterRowId,
        PAGE,
      );
      for (const row of page) {
        assertSite(row);
        const pv = pageview(row);
        const seq = state.seq + 1;
        append({
          k: "pv",
          s: seq,
          t: now,
          r: pv,
          w: MIGRATED_SESSION_WINDOW_MS,
          importedUpdatedAt: number(row, "updated_at") * 1000,
        });
        state.visits.set(pv.visitId, visitState(row, pv, seq));
        if (number(row, "dirty") !== 0)
          state.dirtyWatermark.set(pv.visitId, seq);
        afterRowId = number(row, "_logdo_rowid");
      }
      if (page.length < PAGE) break;
    }
    for (let afterRowId = 0; ;) {
      const page = rows<Row>(
        storage,
        "SELECT rowid AS _logdo_rowid, * FROM buffered_custom_events WHERE rowid > ? ORDER BY rowid LIMIT ?",
        afterRowId,
        PAGE,
      );
      for (const row of page) {
        assertSite(row);
        const dirty = number(row, "dirty") !== 0;
        const waiting =
          dirty &&
          (text(row, "last_flush_error") === "waiting_for_visit" ||
            !state.visits.has(text(row, "visit_id")));
        const record: LegacyEventRecord = {
          ...(waiting && text(row, "last_flush_error") !== "waiting_for_visit"
            ? { suppressDependencyEffects: true as const }
            : {}),
          siteId: site,
          visitId: text(row, "visit_id"),
          eventId: text(row, "event_id"),
          eventName: text(row, "event_name"),
          eventDataJson: text(row, "event_data_json"),
          occurredAt: number(row, "occurred_at"),
          receivedAt: number(row, "received_at"),
          sequence: number(row, "sequence"),
          userId: text(row, "user_id"),
          source: "browser",
          sessionId: null,
          visitorId: null,
        };
        const seq = state.seq + 1;
        append({
          k: "ev",
          s: seq,
          t: now,
          r: record,
          ...(!dirty ? { importedClean: true as const } : {}),
        });
        // The V1 buffer normally contains only normalized JSON. An
        // explicitly invalid historical payload must not poison every
        // subsequent valid D1 batch. Retain the complete original row,
        // pin its WAL line and expose the error; do not quarantine D1 or
        // platform failures, including legal oversized event batches.
        const expanded = expandCustomEventDataJson(record.eventDataJson);
        if (!expanded.ok) {
          storage.sql
            .exec(
              "INSERT INTO quarantine(s,p,err) VALUES(?,?,?)",
              seq,
              JSON.stringify(row),
              expanded.error,
            )
            .toArray();
          state.quarantined.set(seq, expanded.error);
          afterRowId = number(row, "_logdo_rowid");
          continue;
        }
        state.events.set(record.eventId, {
          eventId: record.eventId,
          visitId: record.visitId,
          occurredAt: record.occurredAt,
          receivedAt: record.receivedAt,
          seq,
          waitingForVisit: waiting,
          presenceLeave: record.eventName === WS_PRESENCE_LEAVE_EVENT,
          ...(!dirty ? { importedClean: true as const } : {}),
        });
        if (waiting) {
          enqueueDependency(
            state,
            "event",
            record.eventId,
            record.visitId,
            seq,
            record.receivedAt,
          );
          const dep = state.dependencies.get(
            dependencyKey("event", record.eventId),
          )!;
          dep.attempts = number(row, "flush_attempts");
          dep.nextDueAt = optionalNumber(row, "flush_due_at") ?? now;
          const pending = state.pendingEventsByVisit.get(record.visitId) ?? [];
          pending.push(record.eventId);
          state.pendingEventsByVisit.set(record.visitId, pending);
        }
        afterRowId = number(row, "_logdo_rowid");
      }
      if (page.length < PAGE) break;
    }
    const sessions = rows<AnalyticsSessionState>(
      storage,
      `SELECT site_id AS siteId,session_id AS sessionId,visitor_id AS visitorId,
      started_at AS startedAt,last_activity_at AS lastActivityAt,page_count AS pageCount,entry_path AS entryPath,
      last_path AS lastPath,last_visit_id AS lastVisitId,next_due_at AS nextDueAt FROM analytics_sessions`,
    );
    for (const session of sessions) {
      if (session.siteId !== site)
        throw new Error("Cross-site V1 migration session");
      state.sessions.set(session.sessionId, session);
    }
    for (const candidate of prepared.candidates) {
      if (candidate.siteId !== site || candidate.source !== "persisted")
        throw new Error("Invalid LogDO migrated candidate");
      if (!state.visits.has(candidate.visitId))
        state.detachedVisitorCandidates.set(candidate.visitId, candidate);
    }
    const marker: V2MigrationMarker = {
      version: 1,
      phase: "v2",
      siteId: site,
      importedAt: now,
      importedSeq: state.seq + 1,
      visits: state.visits.size,
      events: state.events.size,
      sessions: state.sessions.size,
      candidates: state.detachedVisitorCandidates.size,
      ...(state.quarantined.size
        ? { quarantined: state.quarantined.size }
        : {}),
    };
    appendWalLineInTransaction(storage, {
      k: "mig",
      s: marker.importedSeq,
      t: now,
      data: marker,
    });
    state.seq = marker.importedSeq;
    writeCheckpointInTransaction(storage, state);
    storage.sql
      .exec(
        "INSERT INTO meta(k,v) VALUES (1,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        JSON.stringify(marker),
      )
      .toArray();
    if (state.quarantined.size)
      currentInvocationLogger()?.warn("do.logdo.migration_quarantined", {
        count: state.quarantined.size,
      });
    return marker;
  });
}
