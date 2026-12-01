import type { ControlLine } from "@/lib/edge/ingest/v2/lines";
import type { ReducerState } from "@/lib/edge/ingest/v2/state";
import type { StreamReceipt } from "@/lib/edge/ingest/v2/stream-receipt";
import {
  appendWalLineInTransaction,
  readWalMeta,
  type WalStorage,
  walTransaction,
} from "@/lib/edge/ingest/v2/wal";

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
    line.ew.name !== "legacy" ||
    line.ew.version !== 1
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
      ew: { name: "legacy", version: 1 },
    };
    appendWalLineInTransaction(storage, line);
    return line;
  });
}
