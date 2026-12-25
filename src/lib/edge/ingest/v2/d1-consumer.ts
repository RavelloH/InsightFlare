import type { DatabaseRuntime } from "@/lib/db";

import { applyAckLine, writeReceiptAck } from "./control";
import type { ReducerState } from "./state";
import {
  commitStreamBatch,
  readStreamReceipt,
  resolveStreamReceipt,
  type StreamBatchPlan,
  StreamEpochFencedError,
  type StreamReceipt,
} from "./stream-receipt";
import type { WalStorage } from "./wal";

/** Serializes commits while allowing new WAL appends during the D1 await. */
export class D1CursorConsumer {
  private inFlight = false;

  async commit(input: {
    db: DatabaseRuntime;
    storage: WalStorage;
    state: ReducerState;
    plan: StreamBatchPlan;
    now: () => number;
    onInsertedEventIds?: (ids: readonly string[]) => void;
  }): Promise<"committed" | "receipt_recovered"> {
    if (this.inFlight) throw new Error("LogDO D1 flush is already in flight");
    const { db, storage, state, plan, now, onInsertedEventIds } = input;
    const insertedEventIds: string[] | undefined = onInsertedEventIds
      ? []
      : undefined;
    if (
      plan.epoch !== state.epoch ||
      plan.from !== state.cursor + 1 ||
      plan.to > state.seq
    ) {
      throw new Error("LogDO D1 plan no longer matches local cursor");
    }
    this.inFlight = true;
    try {
      let receipt: StreamReceipt;
      let outcome: "committed" | "receipt_recovered" = "committed";
      try {
        receipt = await commitStreamBatch(db, plan, insertedEventIds);
      } catch (cause) {
        // Default D1 reads use the primary. A configured replica must use a
        // D1 Session bookmark here before treating a missing receipt as retryable.
        const remote = await readStreamReceipt(db, plan.sitePk);
        if (!remote) throw cause;
        const resolution = resolveStreamReceipt(plan, remote);
        if (resolution.kind === "fenced")
          throw new StreamEpochFencedError(
            "LogDO D1 stream epoch was fenced",
            {
              sitePk: plan.sitePk,
              localEpoch: plan.epoch,
              remoteEpoch: remote.epoch,
              remoteSeq: remote.to_seq,
            },
            { cause },
          );
        if (resolution.kind === "partial")
          throw new Error("LogDO D1 receipt partially covers immutable plan", {
            cause,
          });
        if (resolution.kind !== "covered") throw cause;
        receipt = remote;
        outcome = "receipt_recovered";
      }
      if (state.epoch !== plan.epoch || state.cursor !== plan.from - 1) {
        throw new Error("LogDO local cursor changed during D1 batch");
      }
      const ack = writeReceiptAck(storage, state, receipt, plan.to, now());
      applyAckLine(state, ack);
      if (outcome === "committed" && insertedEventIds?.length)
        onInsertedEventIds?.(insertedEventIds);
      return outcome;
    } finally {
      this.inFlight = false;
    }
  }
}
