import { describe, expect, it } from "vitest";

import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import {
  applyAckLine,
  applyEpochLine,
  writeEpochLine,
  writeReceiptAck,
} from "@/lib/edge/ingest/v2/control";
import { recoverCoreState } from "@/lib/edge/ingest/v2/recovery";
import { applyCoreLine } from "@/lib/edge/ingest/v2/reducer";
import { createReducerState } from "@/lib/edge/ingest/v2/state";
import {
  appendWalLine,
  initializeWalMeta,
  initializeWalSchema,
  readWalMeta,
} from "@/lib/edge/ingest/v2/wal";

function ready() {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const state = createReducerState();
  return { storage, state };
}

describe("LogDO durable control lines", () => {
  it("persists an epoch before D1 registration and replays a receipt ack", () => {
    const { storage, state } = ready();
    try {
      applyEpochLine(state, writeEpochLine(storage, state, 1));
      expect(readWalMeta(storage)?.epoch).toBe(1);
      const work = {
        s: 2,
        t: 2,
        k: "fin" as const,
        ids: [],
        cold: [],
        sess: [],
      };
      applyCoreLine(state, work);
      appendWalLine(storage, work);
      const ack = writeReceiptAck(
        storage,
        state,
        { epoch: 1, to_seq: 2 },
        2,
        3,
      );
      // A crash before the in-memory transition still replays the durable ack.
      const recovered = recoverCoreState(storage.restart());
      expect(recovered.state).toMatchObject({ seq: 3, epoch: 1, cursor: 2 });
      applyAckLine(state, ack);
      expect(state.cursor).toBe(2);
      expect(() =>
        writeReceiptAck(storage, state, { epoch: 0, to_seq: 3 }, 3, 4),
      ).toThrow("matching D1 receipt");
    } finally {
      storage.close();
    }
  });

  it("rolls back a failed ack append without advancing the local cursor", () => {
    const { storage, state } = ready();
    try {
      applyEpochLine(state, writeEpochLine(storage, state, 1));
      const work = {
        s: 2,
        t: 2,
        k: "fin" as const,
        ids: [],
        cold: [],
        sess: [],
      };
      applyCoreLine(state, work);
      appendWalLine(storage, work);
      storage.db.exec(`CREATE TRIGGER reject_ack BEFORE UPDATE ON meta
        WHEN json_extract(new.v, '$.seq') = 3
        BEGIN SELECT RAISE(ABORT, 'ack_fault'); END`);
      expect(() =>
        writeReceiptAck(storage, state, { epoch: 1, to_seq: 2 }, 2, 3),
      ).toThrow("ack_fault");
      expect(readWalMeta(storage)?.seq).toBe(2);
      expect(state.cursor).toBe(0);
      expect(recoverCoreState(storage.restart()).state.cursor).toBe(0);
      storage.db.exec("DROP TRIGGER reject_ack");
      applyAckLine(
        state,
        writeReceiptAck(storage, state, { epoch: 1, to_seq: 2 }, 2, 4),
      );
      expect(state.cursor).toBe(2);
    } finally {
      storage.close();
    }
  });
});
