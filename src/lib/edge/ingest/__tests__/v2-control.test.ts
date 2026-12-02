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
import {
  createReducerState,
  restoreReducerState,
  serializeReducerState,
} from "@/lib/edge/ingest/v2/state";
import {
  appendWalLine,
  initializeWalMeta,
  initializeWalSchema,
  readWalMeta,
} from "@/lib/edge/ingest/v2/wal";
import type { NormalizedPageview } from "@/lib/edge/types";

function ready() {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const state = createReducerState();
  return { storage, state };
}

describe("LogDO durable control lines", () => {
  it("clears only Visit revisions covered by the confirmed receipt", () => {
    const state = createReducerState();
    applyCoreLine(state, {
      s: 1,
      t: 1,
      k: "pv",
      w: 30 * 60_000,
      r: {
        kind: "pageview",
        siteId: "site",
        visitId: "visit",
        visitorId: "visitor",
        sessionId: "session",
        previousVisitId: "",
        startedAt: 1,
        receivedAt: 1,
        hostname: "example.com",
        pathname: "/",
        queryString: "",
        hashFragment: "",
      } as NormalizedPageview,
    });
    applyCoreLine(state, {
      s: 2,
      t: 2,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site",
        visitId: "visit",
        visibilityState: "hidden",
        eventAt: 2,
        receivedAt: 2,
      },
    });
    expect(state.dirtyWatermark.get("visit")).toBe(2);
    const recovered = restoreReducerState(serializeReducerState(state));
    applyAckLine(recovered, {
      s: 3,
      t: 3,
      k: "ack",
      from: 1,
      upto: 1,
      deps: [],
      dd: [],
      ew: { name: "legacy", version: 1 },
    });
    expect(recovered.dirtyWatermark.get("visit")).toBe(2);
    applyAckLine(recovered, {
      s: 4,
      t: 4,
      k: "ack",
      from: 2,
      upto: 2,
      deps: [],
      dd: [],
      ew: { name: "legacy", version: 1 },
    });
    expect(recovered.dirtyWatermark.size).toBe(0);
  });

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

describe("LogDO rejects invalid control transitions", () => {
  it("does not advance local epoch or receipt cursor without matching durable state", () => {
    const { storage, state } = ready();
    try {
      expect(() =>
        applyEpochLine(state, { k: "epoch", s: 1, t: 1, e: 2 }),
      ).toThrow("Nonmonotonic");
      expect(state.epoch).toBe(0);
      const epoch = writeEpochLine(storage, state, 1);
      expect(() => writeEpochLine(storage, state, 2)).toThrow("stale WAL");
      applyEpochLine(state, epoch);
      expect(() =>
        applyAckLine(state, {
          k: "ack",
          s: 2,
          t: 2,
          from: 2,
          upto: 1,
          deps: [],
          dd: [],
          ew: { name: "legacy", version: 1 },
        }),
      ).toThrow("Invalid LogDO receipt ack");
      expect(state.cursor).toBe(0);
      expect(() =>
        writeReceiptAck(storage, state, { epoch: 0, to_seq: 1 }, 1, 2),
      ).toThrow("matching D1 receipt");
      const ack = writeReceiptAck(
        storage,
        state,
        { epoch: 1, to_seq: 1 },
        1,
        2,
      );
      expect(() =>
        writeReceiptAck(storage, state, { epoch: 1, to_seq: 1 }, 1, 3),
      ).toThrow("stale WAL");
      applyAckLine(state, ack);
      expect(recoverCoreState(storage.restart()).state.cursor).toBe(1);
    } finally {
      storage.close();
    }
  });
});
