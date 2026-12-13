import { expandCustomEventDataJson } from "@/lib/edge/ingest/custom-event-json";
import type { ControlLine } from "@/lib/edge/ingest/v2/lines";
import type { ReducerState } from "@/lib/edge/ingest/v2/state";
import type { StreamReceipt } from "@/lib/edge/ingest/v2/stream-receipt";
import {
  appendWalLineInTransaction,
  readWalMeta,
  readWalRange,
  type WalStorage,
  walTransaction,
} from "@/lib/edge/ingest/v2/wal";

import { dependencyKey } from "./deps";

/** Quarantine only an exactly identified event rejected by a deterministic
 * validator: the local payload/M3 record checks, or a conflict proven by
 * reading the immutable existing D1 fact. Never infer it from D1 errors. */
export function applyQuarantineLine(
  state: ReducerState,
  line: Extract<ControlLine, { k: "q" }>,
): void {
  if (line.s !== state.seq + 1)
    throw new Error("Invalid LogDO quarantine interval");
  // Legacy q records can describe their own sequence. New event
  // isolation always refers to an earlier, exactly identified record.
  if (line.eventId !== undefined) {
    if (!Number.isSafeInteger(line.qs) || line.qs < 1 || line.qs >= line.s)
      throw new Error("Invalid LogDO quarantine interval");
    const event = state.events.get(line.eventId);
    if (!event || event.seq !== line.qs || event.importedClean)
      throw new Error("LogDO quarantine event revision mismatch");
    const key = dependencyKey("event", line.eventId);
    const dep = state.dependencies.get(key);
    if (dep && (dep.seq !== line.qs || dep.visitId !== event.visitId))
      throw new Error("LogDO quarantine dependency revision mismatch");
    state.dependencies.delete(key);
    const pending = state.pendingEventsByVisit.get(event.visitId);
    if (pending) {
      const remaining = pending.filter((id) => id !== line.eventId);
      if (remaining.length)
        state.pendingEventsByVisit.set(event.visitId, remaining);
      else state.pendingEventsByVisit.delete(event.visitId);
    }
    // Keep the original event ID for the ordinary dedup retention window.
    event.waitingForVisit = false;
  }
  state.quarantined.set(line.qs, line.err);
  state.seq = line.s;
}

export function quarantineInvalidEvent(
  storage: WalStorage,
  state: ReducerState,
  seq: number,
  eventId: string,
  now: number,
  /** A proven M3 rejection; omitted for the legacy payload validator. */
  proven?: string,
): boolean {
  const event = state.events.get(eventId);
  if (!event || event.seq !== seq || event.importedClean)
    throw new Error("LogDO quarantine event reference mismatch");
  if (state.quarantined.has(seq)) return false;
  const dep = state.dependencies.get(dependencyKey("event", eventId));
  if (dep && (dep.seq !== seq || dep.visitId !== event.visitId))
    throw new Error("LogDO quarantine dependency revision mismatch");
  if (
    seq <= state.cursor &&
    state.dependencies.get(dependencyKey("event", eventId))?.seq !== seq
  )
    throw new Error("Cannot quarantine a confirmed LogDO event");
  const original = readWalRange(storage, seq, seq, 1).lines[0];
  if (
    original?.k !== "ev" ||
    original.r.eventId !== eventId ||
    (original.r.visitId ?? "") !== event.visitId ||
    original.duplicate ||
    original.importedClean
  )
    throw new Error("LogDO quarantine WAL reference mismatch");
  let err = proven;
  if (err === undefined) {
    const expanded = expandCustomEventDataJson(original.r.eventDataJson);
    if (expanded.ok)
      throw new Error("Cannot quarantine valid LogDO event payload");
    err = expanded.error;
  }
  const line: Extract<ControlLine, { k: "q" }> = {
    s: state.seq + 1,
    t: now,
    k: "q",
    qs: seq,
    err,
    eventId,
  };
  walTransaction(storage, () => {
    const meta = readWalMeta(storage);
    if (!meta || meta.seq !== state.seq || meta.epoch !== state.epoch)
      throw new Error("LogDO quarantine has stale WAL head");
    storage.sql
      .exec(
        "INSERT INTO quarantine(s,p,err) VALUES(?,?,?)",
        seq,
        JSON.stringify(original),
        line.err,
      )
      .toArray();
    appendWalLineInTransaction(storage, line);
  });
  applyQuarantineLine(state, line);
  return true;
}

export function applyEpochLine(
  state: ReducerState,
  line: Extract<ControlLine, { k: "epoch" }>,
): void {
  if (line.s !== state.seq + 1 || line.e !== state.epoch + 1) {
    throw new Error("Nonmonotonic LogDO epoch");
  }
  state.epoch = line.e;
  state.seq = line.s;
}

/** Persist the fence before registering it with D1. */
export function writeEpochLine(
  storage: WalStorage,
  state: ReducerState,
  now: number,
): Extract<ControlLine, { k: "epoch" }> {
  return walTransaction(storage, () => {
    const meta = readWalMeta(storage);
    if (!meta || meta.seq !== state.seq || meta.epoch !== state.epoch) {
      throw new Error("LogDO epoch has stale WAL metadata");
    }
    const line: Extract<ControlLine, { k: "epoch" }> = {
      s: state.seq + 1,
      t: now,
      k: "epoch",
      e: meta.epoch + 1,
    };
    appendWalLineInTransaction(storage, line, (next) => {
      next.epoch = line.e;
    });
    return line;
  });
}

export function applyAckLine(
  state: ReducerState,
  line: Extract<ControlLine, { k: "ack" }>,
): void {
  if (
    line.s !== state.seq + 1 ||
    line.from !== state.cursor + 1 ||
    line.upto < line.from ||
    line.upto >= line.s ||
    line.deps.length > 0 ||
    line.dd.length > 0 ||
    // Pre-M3 acks name the legacy writer; new acks name the M3 writer.
    !(
      (line.ew.name === "legacy" && line.ew.version === 1) ||
      (line.ew.name === "m3" && line.ew.version === 4)
    )
  ) {
    throw new Error("Invalid LogDO receipt ack");
  }
  state.cursor = line.upto;
  for (const [visitId, watermark] of state.dirtyWatermark) {
    if (watermark <= line.upto) state.dirtyWatermark.delete(visitId);
  }
  state.seq = line.s;
}

/** Return an ack only for an interval proven committed by the D1 receipt. */
export function writeReceiptAck(
  storage: WalStorage,
  state: ReducerState,
  receipt: StreamReceipt,
  upto: number,
  now: number,
): Extract<ControlLine, { k: "ack" }> {
  if (
    receipt.epoch !== state.epoch ||
    !Number.isSafeInteger(upto) ||
    upto < state.cursor + 1 ||
    upto > receipt.to_seq ||
    upto > state.seq
  ) {
    throw new Error("LogDO ack lacks a matching D1 receipt");
  }
  return walTransaction(storage, () => {
    const meta = readWalMeta(storage);
    if (!meta || meta.seq !== state.seq || meta.epoch !== state.epoch) {
      throw new Error("LogDO ack has stale WAL metadata");
    }
    const line: Extract<ControlLine, { k: "ack" }> = {
      s: state.seq + 1,
      t: now,
      k: "ack",
      from: state.cursor + 1,
      upto,
      deps: [],
      dd: [],
      ew: { name: "m3", version: 4 },
    };
    appendWalLineInTransaction(storage, line);
    return line;
  });
}
