import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";
import { ORPHAN_CUSTOM_EVENT_TIMEOUT_MS } from "@/lib/edge/ingest/constants";
import { visitIdentityBindings } from "@/lib/edge/ingest/sql";
import { toUnixSeconds } from "@/lib/edge/ingest/time";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import {
  type ConfirmedDictionaryCache,
  LegacyDictionaryBatch,
} from "./writers/dictionary-batch";
import { M3EventWriter, m3RecordFromWal } from "./writers/event-writer";
import { quarantineInvalidEvent } from "./control";
import {
  type DependencyOutcome,
  dueDependencies,
  isExpiredVisitPatch,
  persistDependencyOutcomes,
} from "./deps";
import { type ExistingEventFact, sameTransportFact } from "./event-preflight";
import type { LegacyEventRecord } from "./lines";
import { noteRevenueConflicts, revenueEventId } from "./revenue-conflicts";
import type { ReducerState } from "./state";
import type { VisitorCandidate } from "./visitor-index";
import { readLegacyEventRecord, readWalRange, type WalStorage } from "./wal";

const MAX_DUE = 40;

interface ParentRow extends Record<string, unknown> {
  visit_id: string;
}

export interface ResolvedDependencyEvent {
  record: LegacyEventRecord;
  parent: ParentRow;
}

export interface DependencyFlushResult {
  resolved: number;
  retried: number;
  orphaned: number;
  statements: number;
  events: ResolvedDependencyEvent[];
}

function persistedCandidate(
  parent: ParentRow,
  lastActivityAt: number,
): VisitorCandidate | undefined {
  if (parent.status !== "open") return undefined;
  const string = (key: string) =>
    typeof parent[key] === "string" ? (parent[key] as string) : "";
  const integer = (key: string) => {
    const value = parent[key];
    return typeof value === "number" && Number.isSafeInteger(value)
      ? value
      : null;
  };
  const startedAt = integer("started_at");
  const siteId = string("site_id");
  const visitorId = string("visitor_id");
  const sessionId = string("session_id");
  const hostname = string("hostname");
  const pathname = string("pathname");
  if (
    startedAt === null ||
    !siteId ||
    !visitorId ||
    !sessionId ||
    !hostname ||
    !pathname
  )
    return undefined;
  return {
    siteId,
    visitorId,
    visitId: parent.visit_id,
    sessionId,
    status: "open",
    lastActivityAt,
    startedAt,
    hostname,
    pathname,
    queryString: string("query_string"),
    hashFragment: string("hash_fragment"),
    country: string("country"),
    source: "persisted",
  };
}

export function nextDependencyAt(state: ReducerState): number | null {
  let at = Infinity;
  for (const dep of state.dependencies.values())
    if (dep.seq <= state.cursor) at = Math.min(at, dep.nextDueAt);
  return Number.isFinite(at) ? at : null;
}

function guard(
  sitePk: number,
  epoch: number,
  cursor: number,
  present: readonly string[],
  absent: readonly string[],
): DatabaseStatement {
  // Keep the checks in the existing fence statement, so they observe the
  // same transaction as patches and the dependency outcome. At most MAX_DUE
  // distinct parent IDs are bound across these predicates.
  const count = (ids: readonly string[]) =>
    `(SELECT COUNT(*) FROM visits WHERE site_pk = ? AND visit_id IN (${ids.map(() => "?").join(",")}))`;
  const predicates: string[] = [];
  const bindings: (number | string)[] = [sitePk, epoch, cursor];
  if (present.length) {
    predicates.push(`${count(present)} = ?`);
    bindings.push(sitePk, ...present, present.length);
  }
  if (absent.length) {
    predicates.push(`${count(absent)} = 0`);
    bindings.push(sitePk, ...absent);
  }
  return {
    sql: `SELECT CASE WHEN EXISTS (
      SELECT 1 FROM ingest_streams WHERE site_pk = ? AND epoch = ? AND to_seq = ?
    ) ${predicates.map((p) => "AND " + p).join(" ")} THEN 1 ELSE json('dependency_fenced') END`,
    bindings,
    tag: "ingest.v2.dependency.guard",
  };
}

/**
 * Must run under the same single-flight owner as the main cursor consumer.
 * Main WAL is already confirmed for every selected dependency. A fenced
 * batch does not advance the main stream. Retry first probes persisted
 * event IDs so a lost response does not repeat dictionary writes.
 */
export async function consumeDependencies(input: {
  db: DatabaseRuntime;
  storage: WalStorage;
  state: ReducerState;
  sitePk: number;
  now: number;
  limit?: number;
  statementBudget?: number;
  allowOversized?: boolean;
  onEventChange?: (id: string) => void;
  confirmQuarantine?: () => Promise<void>;
  dictionaries?: ConfirmedDictionaryCache;
  /** Queue eligible AE/WS effects before attempting the dependency D1 batch. */
  onPreparedEvents?: (
    events: readonly ResolvedDependencyEvent[],
  ) => void | Promise<void>;
  /** Release per-instance effect dedup only after the local dep outcome is durable. */
  onDependencyResolved?: (eventIds: readonly string[]) => void;
  onCandidateChange?: (visitId: string) => void;
  forceKeys?: Set<string>;
}): Promise<DependencyFlushResult> {
  const { db, storage, state, sitePk, now } = input;
  const limit = input.limit ?? MAX_DUE;
  const budget = input.statementBudget ?? 400;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_DUE ||
    !Number.isSafeInteger(budget) ||
    budget < 1
  )
    throw new Error("Invalid LogDO dependency flush budget");
  const result: DependencyFlushResult = {
    resolved: 0,
    retried: 0,
    orphaned: 0,
    statements: 0,
    events: [],
  };
  const due = dueDependencies(
    state,
    input.forceKeys ? Infinity : now,
    limit,
    state.cursor,
    input.forceKeys,
  ).map(([key, dep]) => [key, { ...dep }] as const);
  if (!due.length) return result;
  const epoch = state.epoch;
  const cursor = state.cursor;
  if (epoch < 1) throw new Error("LogDO dependencies lack a stream epoch");

  const ids = [...new Set(due.map(([, dep]) => dep.visitId))];
  const hasEventProbe = due.some(([, dep]) => dep.kind === "event");
  const probeStatements = 1 + (hasEventProbe ? 1 : 0);
  // Count parent/event probes against the maintenance statement budget and
  // leave room for the dependency guard/outcome batch before issuing them.
  if (probeStatements + 1 > budget) return result;
  const parentRows = await db.all<ParentRow>({
    sql: `SELECT * FROM visits WHERE site_pk = ? AND visit_id IN (${ids.map(() => "?").join(",")})`,
    bindings: [sitePk, ...ids],
    tag: "ingest.v2.dependency.parents",
  });
  const parents = new Map(parentRows.results.map((row) => [row.visit_id, row]));
  const eventIds = due
    .filter(([, dep]) => dep.kind === "event")
    .map(([key]) => key.slice("event\u0000".length));
  const existing = new Map<string, ExistingEventFact>();
  if (eventIds.length) {
    const rows = await db.all<ExistingEventFact>({
      sql: `SELECT e.event_id, e.event_name_id, n.name, e.occurred_at, e.sequence, e.source,
          e.visit_id, e.session_id, e.visitor_id, e.user_id, e.properties_json
        FROM events e JOIN event_names n ON n.id = e.event_name_id
        WHERE e.site_pk = ? AND e.event_id IN (${eventIds.map(() => "?").join(",")})`,
      bindings: [sitePk, ...eventIds],
      tag: "ingest.v2.dependency.events",
    });
    for (const row of rows.results) existing.set(row.event_id, row);
  }
  result.statements = probeStatements;

  const writer = new M3EventWriter();
  type Pending = {
    outcome: DependencyOutcome;
    visitId: string;
    business: readonly DatabaseStatement[];
    event?: ResolvedDependencyEvent;
  };
  let pending: Pending[] = [];
  let batchCost = 1;
  let batchStatements = 0;
  const batchBudget = Math.max(0, budget - probeStatements);
  const assertOwnership = () => {
    if (state.epoch !== epoch || state.cursor !== cursor)
      throw new Error("LogDO dependency lost stream ownership");
  };
  const seal = async () => {
    assertOwnership();
    const active = pending.filter(
      ({ outcome }) => state.dependencies.get(outcome.key)?.seq === outcome.seq,
    );
    pending = [];
    batchCost = 1;
    if (!active.length) return;
    const present = [
      ...new Set(
        active
          .filter(
            (p) =>
              p.outcome.action === "resolved" &&
              !p.business.some(
                (s) => s.tag === "ingest.custom_events.parent_guard",
              ),
          )
          .map((p) => p.visitId),
      ),
    ];
    const absent = [
      ...new Set(
        active
          .filter((p) => p.outcome.action === "orphan")
          .map((p) => p.visitId),
      ),
    ];
    // Only merge the still-current revisions after the final ownership
    // check. Keep the conservative pre-seal budget: stale revisions can
    // disappear while preparing a batch.
    const business = new LegacyDictionaryBatch();
    for (const p of active) business.append(p.business);
    const prepared =
      input.dictionaries?.prepare(sitePk, business.statements) ??
      business.statements;
    const statements = [
      guard(sitePk, epoch, cursor, present, absent),
      ...prepared,
    ];
    const preparedEvents = active.flatMap((p) => (p.event ? [p.event] : []));
    if (preparedEvents.length) await input.onPreparedEvents?.(preparedEvents);
    await db.batch(statements);
    result.statements += statements.length;
    batchStatements += statements.length;
    assertOwnership();
    const confirmed = active.filter(
      ({ outcome }) => state.dependencies.get(outcome.key)?.seq === outcome.seq,
    );
    // A parent may have arrived during the D1 await. Never discard its event.
    const outcomes = confirmed.map(({ outcome, visitId }) => {
      if (
        outcome.action === "orphan" &&
        (state.visits.has(visitId) || state.coldDirectory.has(visitId))
      )
        return { ...outcome, action: "retry" as const, candidate: undefined };
      // If the parent arrived locally while the batch was in flight, its local
      // candidate now wins and must not be replaced by a stale D1 projection.
      if (state.visits.has(visitId) || state.coldDirectory.has(visitId))
        return { ...outcome, candidate: undefined };
      return outcome;
    });
    persistDependencyOutcomes(storage, state, outcomes, now);
    input.dictionaries?.confirm(prepared);
    for (const outcome of outcomes)
      if (outcome.candidate)
        input.onCandidateChange?.(outcome.candidate.visitId);
    input.onDependencyResolved?.(
      outcomes
        .filter(
          (outcome) =>
            outcome.action === "resolved" &&
            outcome.key.startsWith("event\u0000"),
        )
        .map((outcome) => outcome.key.slice("event\u0000".length)),
    );
    for (const outcome of outcomes) input.forceKeys?.add(outcome.key);
    for (const outcome of outcomes)
      if (outcome.key.startsWith("event\u0000"))
        input.onEventChange?.(outcome.key.slice(6));
    for (const [i, outcome] of outcomes.entries()) {
      if (outcome.action === "resolved") {
        result.resolved += 1;
        const event = confirmed[i]!.event;
        if (event) result.events.push(event);
      } else if (outcome.action === "orphan") result.orphaned += 1;
      else result.retried += 1;
    }
  };
  for (const [key, dep] of due) {
    if (state.epoch !== epoch || state.cursor !== cursor)
      throw new Error("LogDO dependency lost stream ownership");
    if (state.dependencies.get(key)?.seq !== dep.seq) continue;
    const parent = parents.get(dep.visitId);
    const local =
      state.visits.has(dep.visitId) || state.coldDirectory.has(dep.visitId);
    const dirty = state.dirtyWatermark.get(dep.visitId);
    let outcome: DependencyOutcome["action"] = "retry";
    let record: LegacyEventRecord | undefined;
    let candidate: VisitorCandidate | undefined;
    let business: readonly DatabaseStatement[] = [];
    if (dep.kind === "event") {
      const id = key.slice("event\u0000".length);
      record = readLegacyEventRecord(storage, dep.seq, id);
      if (record.visitId !== dep.visitId)
        throw new Error("LogDO event dependency parent mismatch");
      const converted = m3RecordFromWal(record);
      const persisted = existing.get(id);
      const error = !converted.ok
        ? converted.error
        : persisted && !sameTransportFact(persisted, converted.record)
          ? "conflicting_event_id"
          : null;
      if (!converted.ok || error !== null) {
        // The main receipt covers the deferred line, not its fact. A
        // persisted ID is only proof of a retry when its immutable content
        // matches. Quarantine a proven conflict without emitting effects.
        if (converted.ok)
          await noteRevenueConflicts(db, sitePk, [
            {
              record: converted.record,
              recordedEventId: persisted
                ? revenueEventId(persisted.event_name_id, id)
                : null,
            },
          ]);
        quarantineInvalidEvent(
          storage,
          state,
          dep.seq,
          id,
          now,
          error ?? "invalid_m3_event",
        );
        input.onEventChange?.(id);
        input.onDependencyResolved?.([id]);
        input.forceKeys?.add(key);
        currentInvocationLogger()?.warn("do.logdo.event_quarantined", {
          seq: dep.seq,
        });
        await input.confirmQuarantine?.();
        continue;
      }
      // A pre-M3 event waiting for its Visit: the M3 fact never needs the
      // parent, so persist it on the first attempt. The dependency only
      // remains to enrich effects once the parent is known.
      if (!existing.has(id)) {
        business = writer.planBatch([converted.record], { sitePk });
      }
      if (parent) {
        if (!local && parent.status === "open") {
          const lastActivityAt = integerParentValue(parent, "last_activity_at");
          if (lastActivityAt !== null)
            candidate = persistedCandidate(
              parent,
              existing.has(id)
                ? lastActivityAt
                : Math.max(lastActivityAt, record.occurredAt),
            );
        }
        if (!existing.has(id)) {
          // A D1-only parent is the V1 fallback path. A late event waiting
          // for a newly created local parent does not extend its activity.
          if (!local)
            business = [
              ...business,
              {
                sql: "UPDATE visits SET last_activity_at = ?, updated_at = MAX(updated_at, ?) WHERE site_pk = ? AND visit_id = ? AND status = 'open' AND last_activity_at < ?",
                bindings: [
                  record.occurredAt,
                  toUnixSeconds(record.receivedAt),
                  sitePk,
                  dep.visitId,
                  record.occurredAt,
                ],
                tag: "ingest.v2.dependency.activity",
              },
            ];
        }
        outcome = "resolved";
      } else if (
        !local &&
        record.occurredAt <= now - ORPHAN_CUSTOM_EVENT_TIMEOUT_MS
      ) {
        outcome = "orphan";
      }
    } else if (parent && (dirty === undefined || dirty <= cursor)) {
      if (local) {
        // The parent absorbed this patch when it was created. Its confirmed
        // current state is authoritative; never reapply an older patch.
        outcome = "resolved";
      } else if (dep.kind === "identify") {
        const patch = state.pendingIdentitiesByVisit.get(dep.visitId);
        if (!patch || patch.seq !== dep.seq)
          throw new Error("LogDO missing identity dependency payload");
        business = [
          {
            sql: "UPDATE visits SET user_id = ?, user_name = ? WHERE site_pk = ? AND visit_id = ?",
            bindings: [...visitIdentityBindings(patch), sitePk, dep.visitId],
            tag: "ingest.v2.dependency.identify",
          },
        ];
        outcome = "resolved";
      } else {
        const patch = state.pendingPerformanceByVisit.get(dep.visitId);
        const line = readWalRange(storage, dep.seq, dep.seq, 1).lines[0];
        if (
          !patch ||
          patch.seq !== dep.seq ||
          line?.k !== "leave" ||
          line.r.performanceVisitId !== dep.visitId
        )
          throw new Error("LogDO missing performance dependency payload");
        const perf = patch.performance;
        business = [
          {
            sql: `UPDATE visits SET
            perf_ttfb_ms = ?,
            perf_fcp_ms = ?,
            perf_lcp_ms = ?,
            perf_cls = ?,
            perf_inp_ms = ?,
            updated_at = MAX(updated_at, ?)
            WHERE site_pk = ? AND visit_id = ?`,
            bindings: [
              perf.ttfb ?? null,
              perf.fcp ?? null,
              perf.lcp ?? null,
              perf.cls ?? null,
              perf.inp ?? null,
              toUnixSeconds(line.r.receivedAt),
              sitePk,
              dep.visitId,
            ],
            tag: "ingest.v2.dependency.performance",
          },
        ];
        outcome = "resolved";
      }
    } else if (!parent && !local && isExpiredVisitPatch(dep, now)) {
      // The Visit never reached the DO or D1 within its lifetime, so the
      // patch can no longer apply. Release its WAL pin and pending payload.
      outcome = "orphan";
    }
    // Batch ordinary work with one fence and one WAL outcome record.
    // An indivisible legal large event may exceed the normal budget only
    // when it is the sole batch in an otherwise unused maintenance budget.
    if (
      pending.length &&
      batchCost + business.length > Math.min(100, batchBudget - batchStatements)
    )
      await seal();
    if (state.dependencies.get(key)?.seq !== dep.seq) continue;
    const cost = batchCost + business.length;
    const oversizedEvent = key.startsWith("event\u0000") && cost > 100;
    const mayUseStandaloneOversizedEvent =
      oversizedEvent &&
      input.allowOversized === true &&
      batchStatements === 0 &&
      pending.length === 0;
    if (
      probeStatements + batchStatements + cost > budget &&
      !mayUseStandaloneOversizedEvent
    )
      break;
    pending.push({
      outcome: { key, seq: dep.seq, action: outcome, candidate },
      visitId: dep.visitId,
      business,
      event:
        record &&
        parent &&
        !record.suppressDependencyEffects &&
        !existing.has(record.eventId)
          ? { record, parent }
          : undefined,
    });
    batchCost = cost;
    if (
      batchCost >= 100 ||
      probeStatements + batchStatements + batchCost >= budget
    ) {
      await seal();
      if (result.statements >= budget) break;
    }
  }
  if (pending.length) await seal();
  return result;
}

function integerParentValue(parent: ParentRow, key: string): number | null {
  const value = parent[key];
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : null;
}
