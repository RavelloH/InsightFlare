import { describe, expect, it } from "vitest";

import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import {
  collectWalBlocks,
  ReferenceGraph,
} from "@/lib/edge/ingest/v2/references";
import { createReducerState } from "@/lib/edge/ingest/v2/state";
import {
  appendWalLine,
  initializeWalMeta,
  initializeWalSchema,
  readWalRange,
} from "@/lib/edge/ingest/v2/wal";

describe("LogDO unified references", () => {
  it("collects nonadjacent sealed blocks while preserving exact and active pins", () => {
    const storage = new DurableSqlHarness();
    try {
      initializeWalSchema(storage);
      initializeWalMeta(storage);
      for (let s = 1; s <= 4; s += 1) {
        appendWalLine(storage, {
          s,
          t: s,
          k: "q",
          qs: s,
          err: "x".repeat(70_000),
        });
      }
      const refs = new ReferenceGraph(createReducerState(), {
        checkpointSeq: 4,
        cursor: 4,
        headFirst: 4,
        coldVisitPvSeqs: [2],
        coldSegmentIds: [9],
      });
      expect(refs.blockPins(2, 2)).toEqual(["exact_reference"]);
      expect(refs.canCollectColdSegment(9)).toBe(false);
      expect(refs.canCollectColdSegment(10)).toBe(true);
      expect(collectWalBlocks(storage, refs, 0, 4)).toMatchObject({
        scanned: 4,
        deleted: 2,
      });
      expect(
        storage.sql.exec("SELECT first FROM wal ORDER BY first").toArray(),
      ).toEqual([{ first: 2 }, { first: 4 }]);
      expect(readWalRange(storage, 2, 2, 1).lines[0]?.s).toBe(2);
      expect(readWalRange(storage, 4, 4, 1).lines[0]?.s).toBe(4);
    } finally {
      storage.close();
    }
  });

  it("pins recovery, unacknowledged and in-flight intervals", () => {
    const refs = new ReferenceGraph(createReducerState(), {
      checkpointSeq: 10,
      cursor: 8,
      headFirst: 20,
      inFlightRanges: [{ from: 3, to: 5 }],
    });
    expect(refs.blockPins(3, 4)).toContain("in_flight_plan");
    expect(refs.blockPins(9, 10)).toContain("d1_cursor");
    expect(refs.blockPins(11, 12)).toContain("recovery_tail");
    expect(refs.blockPins(20, 20)).toContain("active_head");
    expect(refs.canCollectBlock(1, 2)).toBe(true);
  });
});
