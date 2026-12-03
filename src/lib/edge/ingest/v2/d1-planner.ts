import type { DatabaseStatement } from "@/lib/db";
import { expandCustomEventDataJson } from "@/lib/edge/ingest/custom-event-json";

import { LegacyDictionaryBatch } from "./writers/dictionary-batch";
import { LegacyEventWriter } from "./writers/event-writer";
import { buildV1VisitBindingRow, planLogDoVisit } from "./writers/visit-writer";
import { ColdVisitReader } from "./cold-tier";
import { dependencyKey } from "./deps";
import type { LogLine } from "./lines";
import type { ReducerState } from "./state";
import { makeStreamBatchPlan, type StreamBatchPlan } from "./stream-receipt";
import { readWalRange, WalPlanReader, type WalStorage } from "./wal";

const RECEIPT_STATEMENTS = 3;
const DEFAULT_BATCH_STATEMENTS = 100;
const DEFAULT_FLUSH_STATEMENTS = 400;
const DEFAULT_LINE_BUDGET = 256;

export interface D1FlushPlan {
  readonly horizon: number;
  readonly batches: readonly StreamBatchPlan[];
  readonly nextSeq: number;
  readonly statements: number;
  readonly invalidEvent?: { seq: number; eventId: string };
}

function affectedVisits(line: LogLine): readonly string[] {
  switch (line.k) {
    case "pv":
      return [line.r.visitId, line.r.previousVisitId];
    case "vis":
    case "id":
    case "ev":
      return [line.r.visitId];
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
  if (state.dirtyWatermark.size > 0) return true;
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
 * Unknown parents stay pinned in the durable dependency queue.
 */
export function planD1Flush(input: {
  storage: WalStorage;
  state: ReducerState;
  sitePk: number;
  batchStatements?: number;
  flushStatements?: number;
  lineBudget?: number;
  retireControlTail?: boolean;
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
  const result = (
    nextSeq: number,
    statements: number,
    invalidEvent?: D1FlushPlan["invalidEvent"],
  ): D1FlushPlan =>
    Object.freeze({
      horizon,
      batches: Object.freeze(batches),
      nextSeq,
      statements,
      ...(invalidEvent ? { invalidEvent } : {}),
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
  const writer = new LegacyEventWriter();
  const emittedVisits = new Set<string>();
  let from = start;
  let to = start - 1;
  let business = new LegacyDictionaryBatch();
  let committedCost = 0;

  const seal = () => {
    if (to < from) return;
    const plan = makeStreamBatchPlan({
      sitePk,
      epoch: state.epoch,
      from,
      to,
      business: business.statements,
    });
    batches.push(plan);
    committedCost += plan.statements.length;
    from = to + 1;
    business = new LegacyDictionaryBatch();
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

    if (
      line.k === "ev" &&
      !line.duplicate &&
      !line.importedClean &&
      !state.quarantined.has(line.s)
    ) {
      const event = state.events.get(line.r.eventId);
      if (!event)
        throw new Error("LogDO unconfirmed event lacks a retained reference");
      if (
        event?.seq === line.s &&
        !state.dependencies.has(dependencyKey("event", line.r.eventId))
      ) {
        if (event.waitingForVisit)
          throw new Error("LogDO waiting event lacks a dependency reference");
        const expanded = expandCustomEventDataJson(line.r.eventDataJson);
        if (!expanded.ok) {
          // Discard the uncommitted plan. The coordinator must durably
          // isolate this exact revision before planning any skipped interval.
          return Object.freeze({
            horizon,
            batches: Object.freeze([]),
            nextSeq: start,
            statements: 0,
            invalidEvent: { seq: line.s, eventId: line.r.eventId },
          });
        }
        group.push(...writer.plan(line.r, { sitePk, expanded: expanded.data }));
      }
    }

    // Keep indivisible log groups atomic. In particular a legal LegacyEvent
    // may exceed the ordinary batch budget; execute it in a dedicated batch.
    if (
      to >= from &&
      (group.length + RECEIPT_STATEMENTS > batchLimit ||
        business.statements.length +
          business.additionalCost(group) +
          RECEIPT_STATEMENTS >
          batchLimit)
    )
      seal();
    const nextCost =
      business.statements.length +
      business.additionalCost(group) +
      RECEIPT_STATEMENTS;
    if (
      committedCost + nextCost > flushLimit &&
      (batches.length > 0 || to >= from)
    ) {
      seal();
      break;
    }
    business.append(group);
    for (const id of visitIds) emittedVisits.add(id);
    to = line.s;
    if (nextCost >= batchLimit) seal();
    if (committedCost >= flushLimit) break;
  }
  seal();
  return result(to + 1, committedCost);
}
