import { describe, expect, it } from "vitest";

import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import {
  checkpointColdSegmentIds,
  collectColdSegments,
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
        checkpointColdSegmentIds: [],
        recoveryTailColdSegmentIds: [],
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
    const state = createReducerState();
    state.dependencies.set("event\u0000orphan", {
      kind: "event",
      visitId: "missing",
      seq: 2,
      firstAt: 0,
      attempts: 0,
      nextDueAt: 60_000,
    });
    const refs = new ReferenceGraph(state, {
      checkpointSeq: 10,
      cursor: 8,
      headFirst: 20,
      checkpointColdSegmentIds: [],
      recoveryTailColdSegmentIds: [],
      inFlightRanges: [{ from: 3, to: 5 }],
    });
    expect(refs.blockPins(3, 4)).toContain("in_flight_plan");
    expect(refs.blockPins(9, 10)).toContain("d1_cursor");
    expect(refs.blockPins(11, 12)).toContain("recovery_tail");
    expect(refs.blockPins(20, 20)).toContain("active_head");
    expect(refs.canCollectBlock(1, 1)).toBe(true);
    expect(refs.blockPins(2, 2)).toContain("exact_reference");
  });

  it("retains cold segments referenced by the live or committed checkpoint generation", () => {
    const storage = new DurableSqlHarness();
    try {
      initializeWalSchema(storage);
      for (let id = 1; id <= 4; id += 1)
        storage.sql
          .exec("INSERT INTO coldv (segment_id, p) VALUES (?, ?)", id, "{}")
          .toArray();
      const state = createReducerState();
      state.coldDirectory.set("live", {
        segmentId: 2,
        dseq: 2,
        deadline: 10,
        pvSeq: 1,
        candidate: {
          siteId: "s",
          visitorId: "v",
          visitId: "live",
          sessionId: "session",
          status: "open",
          lastActivityAt: 0,
          startedAt: 0,
          hostname: "h",
          pathname: "/",
          queryString: "",
          hashFragment: "",
          source: "local",
        },
      });
      const refs = new ReferenceGraph(state, {
        checkpointSeq: 4,
        cursor: 4,
        headFirst: null,
        checkpointColdSegmentIds: [3],
        recoveryTailColdSegmentIds: [4],
      });
      expect(checkpointColdSegmentIds(state)).toEqual(new Set([2]));
      expect(collectColdSegments(storage, refs, 0, 4)).toMatchObject({
        scanned: 4,
        deleted: 1,
      });
      expect(
        storage.sql
          .exec("SELECT segment_id FROM coldv ORDER BY segment_id")
          .toArray(),
      ).toEqual([{ segment_id: 2 }, { segment_id: 3 }, { segment_id: 4 }]);
      const afterCheckpoint = new ReferenceGraph(state, {
        checkpointSeq: 5,
        cursor: 5,
        headFirst: null,
        checkpointColdSegmentIds: [],
        recoveryTailColdSegmentIds: [],
      });
      expect(collectColdSegments(storage, afterCheckpoint, 0, 4).deleted).toBe(
        2,
      );
      expect(
        storage.sql.exec("SELECT segment_id FROM coldv").toArray(),
      ).toEqual([{ segment_id: 2 }]);
    } finally {
      storage.close();
    }
  });
});

describe("LogDO confirmed prefix compaction", () => {
  it("preserves suffix bytes, skips pinned and active blocks, and rolls back a failed rewrite", () => {
    const storage = new DurableSqlHarness();
    try {
      initializeWalSchema(storage);
      initializeWalMeta(storage);
      for (let s = 1; s <= 4; s++)
        appendWalLine(storage, { k: "q", s, t: s, qs: s, err: "payload-" + s });
      const original = storage.db.prepare("SELECT first,p FROM wal").get() as {
        first: number;
        p: string;
      };
      const refs = (headFirst: number | null, pins: number[] = []) =>
        new ReferenceGraph(createReducerState(), {
          checkpointSeq: 4,
          cursor: 2,
          headFirst,
          checkpointColdSegmentIds: [],
          recoveryTailColdSegmentIds: [],
          realtimeSeqs: pins,
        });
      collectWalBlocks(storage, refs(1), 0, 32);
      collectWalBlocks(storage, refs(null, [1]), 0, 32);
      expect(storage.db.prepare("SELECT first,p FROM wal").get()).toEqual(
        original,
      );
      storage.db.exec(
        "CREATE TRIGGER fail_compact BEFORE UPDATE ON wal BEGIN SELECT RAISE(ABORT,'compact failure'); END",
      );
      expect(() => collectWalBlocks(storage, refs(null), 0, 32)).toThrow(
        "compact failure",
      );
      expect(storage.db.prepare("SELECT first,p FROM wal").get()).toEqual(
        original,
      );
      storage.db.exec("DROP TRIGGER fail_compact");
      collectWalBlocks(storage, refs(null), 0, 32);
      expect(storage.db.prepare("SELECT first,p FROM wal").get()).toEqual({
        first: 3,
        p: original.p.split("\n").slice(2).join("\n"),
      });
      expect(readWalRange(storage, 3, 4, 2).lines.map((l) => l.s)).toEqual([
        3, 4,
      ]);
      expect(collectWalBlocks(storage, refs(null), 0, 32).scanned).toBe(0);
    } finally {
      storage.close();
    }
  });
});
