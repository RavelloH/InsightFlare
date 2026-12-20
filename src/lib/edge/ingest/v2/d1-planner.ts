import type { DatabaseStatement } from "@/lib/db";

import { LegacyDictionaryBatch } from "./writers/dictionary-batch";
import {
  M3_BATCH_PAYLOAD_BYTES,
  M3_BATCH_ROWS,
  m3BatchStatements,
  type M3EventRecord,
  M3EventWriter,
  m3RecordFromWal,
} from "./writers/event-writer";
import { buildV1VisitBindingRow, planLogDoVisit } from "./writers/visit-writer";
import { ColdVisitReader } from "./cold-tier";
import { dependencyKey } from "./deps";
import { type EventRecordV4, isEventRecordV4, type LogLine } from "./lines";
import type { ReducerState } from "./state";
import { makeStreamBatchPlan, type StreamBatchPlan } from "./stream-receipt";
import { readWalRange, WalPlanReader, type WalStorage } from "./wal";

const RECEIPT_STATEMENTS = 3;
const DEFAULT_BATCH_STATEMENTS = 100;
const DEFAULT_FLUSH_STATEMENTS = 400;
const DEFAULT_LINE_BUDGET = 256;

export interface PlannedEvent {
  readonly seq: number;
  readonly record: M3EventRecord;
  readonly deferredAnalytics?: EventRecordV4;
}

export interface D1FlushPlan {
  readonly horizon: number;
  readonly batches: readonly StreamBatchPlan[];
  readonly nextSeq: number;
  readonly statements: number;
  /** Every M3 fact written by these batches, for the D1 pre-flight check. */
  readonly events: readonly PlannedEvent[];
  readonly invalidEvent?: { seq: number; eventId: string; error: string };
}

/** Facts of one D1 batch, coalesced into bounded multi-row statements. */
class M3EventBatch {
  readonly records: PlannedEvent[] = [];
  private readonly names = new Set<string>();
  private bytes = 0;

  get cost(): number {
    return m3BatchStatements(this.records.length, this.names.size);
  }

  costWith(record: M3EventRecord): number {
    const name = record.systemId === null && !this.names.has(record.eventName);
    return m3BatchStatements(
      this.records.length + 1,
      this.names.size + (name ? 1 : 0),
    );
  }

  fits(record: M3EventRecord): boolean {
    return (
      this.records.length < M3_BATCH_ROWS &&
      this.bytes + record.payloadBytes <= M3_BATCH_PAYLOAD_BYTES
    );
  }

  add(event: PlannedEvent): void {
    this.records.push(event);
    if (event.record.systemId === null) this.names.add(event.record.eventName);
    this.bytes += event.record.payloadBytes;
  }
}

function affectedVisits(line: LogLine): readonly string[] {
  switch (line.k) {
    case "pv":
      return [line.r.visitId, line.r.previousVisitId];
    case "vis":
    case "id":
      return [line.r.visitId];
    case "ev":
      return line.r.visitId ? [line.r.visitId] : [];
    case "leave":
      return [line.r.visitId, line.r.performanceVisitId];
    case "fin":
      return [...line.ids, ...line.cold];
    default:
      return [];
  }
}

export function updateTime(line: LogLine): number {
  switch (line.k) {
    case "pv":
    case "vis":
    case "leave":
    case "ev":
      return line.k === "pv"
        ? (line.importedUpdatedAt ?? line.r.receivedAt)
        : line.r.receivedAt;
    default:
      return line.t;
  }
}

/** An ack/epoch/checkpoint tail alone is never a reason to schedule a flush. */
export function hasPendingD1Work(state: ReducerState): boolean {
  if (
    state.dirtyWatermark.size > 0 ||
    state.submitPendingThrough > state.cursor
  )
    return true;
  for (const event of state.events.values())
    if (!event.importedClean && event.seq > state.cursor) return true;
  for (const dependency of state.dependencies.values())
    if (dependency.seq > state.cursor) return true;
  return false;
}

/**
 * Construct an immutable, bounded set of batches before the first D1 await.
 * Each Visit is coalesced at the captured horizon, as V1 flushes dirty current
 * rows before events. A write can cover state newer than its physical batch,
 * but the receipt/ack only confirms the actual log interval; its dirty
 * watermark remains pending until that sequence is consumed.
 * M3 facts never wait for a parent Visit; only pre-M3 WAL events still pinned
 * in the durable dependency queue are written by the dependency consumer.
 * `skip` lists event sequences already proven present in D1 (transport or
 * business duplicates): their lines are acknowledged without a write.
 */
export function planD1Flush(input: {
  storage: WalStorage;
  state: ReducerState;
  sitePk: number;
  batchStatements?: number;
  flushStatements?: number;
  lineBudget?: number;
  retireControlTail?: boolean;
  skip?: ReadonlySet<number>;
}): D1FlushPlan {
  const { storage, state, sitePk } = input;
  const batchLimit = input.batchStatements ?? DEFAULT_BATCH_STATEMENTS;
  const flushLimit = input.flushStatements ?? DEFAULT_FLUSH_STATEMENTS;
  const lineBudget = input.lineBudget ?? DEFAULT_LINE_BUDGET;
  if (
    !Number.isSafeInteger(batchLimit) ||
    batchLimit <= RECEIPT_STATEMENTS ||
    !Number.isSafeInteger(flushLimit) ||
    flushLimit < batchLimit ||
    !Number.isSafeInteger(lineBudget) ||
    lineBudget < 1 ||
    lineBudget > 4096
  )
    throw new Error("Invalid LogDO flush planning budget");

  const horizon = state.seq;
  const start = state.cursor + 1;
  const batches: StreamBatchPlan[] = [];
  const planned: PlannedEvent[] = [];
  const result = (nextSeq: number, statements: number): D1FlushPlan =>
    Object.freeze({
      horizon,
      batches: Object.freeze(batches),
      nextSeq,
      statements,
      events: Object.freeze(planned),
    });
  if (!hasPendingD1Work(state) && !input.retireControlTail)
    return result(start, 0);
  if (start > horizon && input.retireControlTail) return result(start, 0);
  if (state.epoch < 1 || start > horizon)
    throw new Error("LogDO pending work lacks a valid stream interval");

  const reader = new WalPlanReader(storage);
  const window = readWalRange(storage, start, horizon, lineBudget, reader);
  const cache = new Map(window.lines.map((line) => [line.s, line]));
  const readLine = (seq: number): LogLine => {
    // Window lines are already decoded; out-of-window references often
    // share the same old PV or latest-mutation block.
    const line = cache.get(seq) ?? reader.read(seq);
    cache.set(seq, line);
    return line;
  };
  const cold = new ColdVisitReader(storage);
  const writer = new M3EventWriter();
  const emittedVisits = new Set<string>();
  let from = start;
  let to = start - 1;
  let business = new LegacyDictionaryBatch();
  let events = new M3EventBatch();
  let committedCost = 0;

  const seal = () => {
    if (to < from) return;
    // Facts follow the batch's Visit rows; both commit with the receipt.
    const statements = events.records.length
      ? [
          ...business.statements,
          ...writer.planBatch(
            events.records.map((event) => event.record),
            {
              sitePk,
              returningEventIds: new Set(
                events.records.flatMap(({ deferredAnalytics }) =>
                  deferredAnalytics ? [deferredAnalytics.eventId] : [],
                ),
              ),
            },
          ),
        ]
      : business.statements;
    const plan = makeStreamBatchPlan({
      sitePk,
      epoch: state.epoch,
      from,
      to,
      business: statements,
    });
    batches.push(plan);
    planned.push(...events.records);
    committedCost += plan.statements.length;
    from = to + 1;
    business = new LegacyDictionaryBatch();
    events = new M3EventBatch();
  };

  for (const line of window.lines) {
    // Migration marker has no D1 business effect; its imported records
    // are planned independently from their normal pv/ev context lines.
    const group: DatabaseStatement[] = [];
    const visitIds: string[] = [];
    for (const id of new Set(affectedVisits(line))) {
      const watermark = state.dirtyWatermark.get(id);
      if (
        !id ||
        emittedVisits.has(id) ||
        watermark === undefined ||
        watermark < line.s
      )
        continue;
      const reference = state.coldDirectory.get(id);
      const visit =
        state.visits.get(id) ??
        (reference ? cold.read(id, reference) : undefined);
      if (!visit || visit.lastSeq !== watermark || watermark > horizon)
        throw new Error("LogDO dirty Visit lacks a consistent state");
      // A pending patch can precede the actual parent pageview. Do not
      // materialize a Visit before its own creation has entered the interval.
      if (visit.pvSeq > line.s) continue;
      const pv = readLine(visit.pvSeq);
      if (pv.k !== "pv" || pv.r.visitId !== id)
        throw new Error("Invalid LogDO Visit pageview reference");
      group.push(
        ...planLogDoVisit(
          buildV1VisitBindingRow({
            pageview: pv.r,
            visit,
            updateReceivedAt: updateTime(readLine(watermark)),
            batchTo: horizon,
          }),
          sitePk,
        ),
      );
      visitIds.push(id);
    }

    let event: PlannedEvent | undefined;
    if (
      line.k === "ev" &&
      !line.duplicate &&
      !line.importedClean &&
      !state.quarantined.has(line.s) &&
      !input.skip?.has(line.s)
    ) {
      const retained = state.events.get(line.r.eventId);
      if (!retained)
        throw new Error("LogDO unconfirmed event lacks a retained reference");
      if (
        retained.seq === line.s &&
        !state.dependencies.has(dependencyKey("event", line.r.eventId))
      ) {
        if (retained.waitingForVisit)
          throw new Error("LogDO waiting event lacks a dependency reference");
        const converted = m3RecordFromWal(line.r);
        let error = converted.ok ? null : converted.error;
        if (converted.ok) {
          try {
            writer.planBatch([converted.record], { sitePk });
          } catch (cause) {
            error = cause instanceof Error ? cause.message : "invalid_m3_event";
          }
        }
        if (error !== null || !converted.ok) {
          // Discard the uncommitted plan. The coordinator must durably
          // isolate this exact revision before planning any skipped interval.
          return Object.freeze({
            horizon,
            batches: Object.freeze([]),
            nextSeq: start,
            statements: 0,
            events: Object.freeze([]),
            invalidEvent: {
              seq: line.s,
              eventId: line.r.eventId,
              error: error ?? "invalid_m3_event",
            },
          });
        }
        event = {
          seq: line.s,
          record: converted.record,
          ...(isEventRecordV4(line.r) && line.r.deferStandaloneAnalytics
            ? { deferredAnalytics: line.r }
            : {}),
        };
      }
    }
    const eventCost = (batch: M3EventBatch) =>
      event ? batch.costWith(event.record) - batch.cost : 0;

    // Keep indivisible log groups atomic. In particular a legal LegacyEvent
    // may exceed the ordinary batch budget; execute it in a dedicated batch.
    if (
      to >= from &&
      (group.length + RECEIPT_STATEMENTS > batchLimit ||
        (event !== undefined && !events.fits(event.record)) ||
        business.statements.length +
          business.additionalCost(group) +
          events.cost +
          eventCost(events) +
          RECEIPT_STATEMENTS >
          batchLimit)
    )
      seal();
    const nextCost =
      business.statements.length +
      business.additionalCost(group) +
      events.cost +
      eventCost(events) +
      RECEIPT_STATEMENTS;
    if (
      committedCost + nextCost > flushLimit &&
      (batches.length > 0 || to >= from)
    ) {
      seal();
      break;
    }
    business.append(group);
    if (event) events.add(event);
    for (const id of visitIds) emittedVisits.add(id);
    to = line.s;
    if (nextCost >= batchLimit) seal();
    if (committedCost >= flushLimit) break;
  }
  seal();
  return result(to + 1, committedCost);
}
