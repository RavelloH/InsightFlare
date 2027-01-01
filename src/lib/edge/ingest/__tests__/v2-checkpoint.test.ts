import { describe, expect, it } from "vitest";

import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import {
  readCheckpoint,
  shouldCheckpoint,
  writeCheckpoint,
} from "@/lib/edge/ingest/v2/checkpoint";
import type { CoreLine } from "@/lib/edge/ingest/v2/lines";
import { recoverCoreState } from "@/lib/edge/ingest/v2/recovery";
import { applyCoreLine } from "@/lib/edge/ingest/v2/reducer";
import {
  createReducerState,
  serializeReducerState,
} from "@/lib/edge/ingest/v2/state";
import {
  appendWalLine,
  initializeWalMeta,
  initializeWalSchema,
  readLegacyEventRecord,
  readWalMeta,
} from "@/lib/edge/ingest/v2/wal";
import type { NormalizedPageview } from "@/lib/edge/types";

function ready(): DurableSqlHarness {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  return storage;
}

function tick(seq: number): CoreLine {
  return { s: seq, t: seq, k: "fin", ids: [], cold: [], sess: [] };
}

describe("LogDO checkpoint and core recovery", () => {
  it("tracks tail bytes and only checkpoints after the byte threshold", () => {
    const storage = ready();
    try {
      const state = createReducerState();
      expect(shouldCheckpoint(readWalMeta(storage)!, true)).toBe(false);
      const line = tick(1);
      applyCoreLine(state, line);
      const appended = appendWalLine(storage, line);
      expect(appended.tailBytes).toBeGreaterThan(0);
      expect(shouldCheckpoint(appended, false)).toBe(false);
      expect(shouldCheckpoint(appended, true)).toBe(true);
      const due = (tailBytes: number, checkpointBytes: number) =>
        shouldCheckpoint({ ...appended, tailBytes, checkpointBytes }, false);
      // Small sites: a fixed 32 KiB floor, whatever the checkpoint holds.
      expect(due(32 * 1024 - 1, 0)).toBe(false);
      expect(due(32 * 1024, 0)).toBe(true);
      expect(due(32 * 1024, 128 * 1024)).toBe(true);
      // Larger sites: a quarter of the checkpoint they would rewrite.
      expect(due(256 * 1024 - 1, 1024 * 1024)).toBe(false);
      expect(due(256 * 1024, 1024 * 1024)).toBe(true);
      const checkpoint = writeCheckpoint(storage, state);
      const sealed = readWalMeta(storage)!;
      expect(sealed.tailBytes).toBe(0);
      expect(sealed.checkpointBytes).toBe(checkpoint.bytes);
      expect(shouldCheckpoint(sealed, true)).toBe(false);
    } finally {
      storage.close();
    }
  });

  it("switches banks and replays only the post-checkpoint tail", () => {
    const storage = ready();
    try {
      const state = createReducerState();
      for (let s = 1; s <= 3; s += 1) {
        const line = tick(s);
        applyCoreLine(state, line);
        appendWalLine(storage, line);
      }
      expect(writeCheckpoint(storage, state)).toMatchObject({
        seq: 3,
        bank: 1,
      });
      expect(readWalMeta(storage)?.headFirst).toBeNull();
      for (let s = 4; s <= 5; s += 1) {
        const line = tick(s);
        applyCoreLine(state, line);
        appendWalLine(storage, line);
      }
      const recovered = recoverCoreState(storage.restart());
      expect(recovered.state.seq).toBe(5);
      expect(recovered.walLinesRead).toBe(2);
      expect(recovered.walBlocksRead).toBe(1);
      expect(recovered.indexes.nextDeadline()).toBeNull();
      expect(readCheckpoint(storage, readWalMeta(storage)!).seq).toBe(3);
    } finally {
      storage.close();
    }
  });

  it("keeps the previous bank and WAL tail when the metadata switch fails", () => {
    const storage = ready();
    try {
      const state = createReducerState();
      applyCoreLine(state, tick(1));
      appendWalLine(storage, tick(1));
      writeCheckpoint(storage, state);
      applyCoreLine(state, tick(2));
      appendWalLine(storage, tick(2));
      storage.db.exec(`
        CREATE TRIGGER fail_checkpoint BEFORE UPDATE ON meta
        WHEN json_extract(new.v, '$.checkpointSeq') = 2
        BEGIN SELECT RAISE(ABORT, 'checkpoint_fault'); END
      `);
      expect(() => writeCheckpoint(storage, state)).toThrow("checkpoint_fault");
      expect(readWalMeta(storage)).toMatchObject({
        bank: 1,
        checkpointSeq: 1,
        seq: 2,
      });
      expect(recoverCoreState(storage.restart()).state.seq).toBe(2);
    } finally {
      storage.close();
    }
  });

  it("splits a large UTF-8 checkpoint without cutting a character", () => {
    const storage = ready();
    try {
      const state = createReducerState();
      state.quarantined.set(1, "界".repeat(400_000));
      const result = writeCheckpoint(storage, state);
      expect(result.parts).toBe(2);
      expect(
        readCheckpoint(storage, readWalMeta(storage)!).quarantined.get(1),
      ).toBe("界".repeat(400_000));
    } finally {
      storage.close();
    }
  });

  it("streams the exact legacy JSON bytes for 36,000 candidates, including UTF-8 part boundaries", () => {
    const storage = ready();
    try {
      const state = createReducerState();
      for (let i = 0; i < 36_000; i++) {
        const visitId = "visit-" + i;
        state.detachedVisitorCandidates.set(visitId, {
          siteId: "site-1",
          visitorId: "visitor-" + i,
          visitId,
          sessionId: "session-" + i,
          status: "complete",
          lastActivityAt: 1000 + i,
          startedAt: i,
          hostname: "example.com",
          pathname: "/界😀",
          queryString: "?q=\uFEFF",
          hashFragment: "",
          source: "persisted",
        });
      }
      const expected = JSON.stringify(serializeReducerState(state));
      // A BOM exactly at the beginning of a decoded part must not be
      // discarded by TextDecoder. Use an entry large enough to cross it.
      state.quarantined.set(1, "X");
      const prefix =
        JSON.stringify(serializeReducerState(state)).indexOf('[1,"X"]') + 4;
      const bytesBefore = new TextEncoder().encode(
        JSON.stringify(serializeReducerState(state)).slice(0, prefix),
      ).byteLength;
      const padding =
        (1024 * 1024 - (bytesBefore % (1024 * 1024))) % (1024 * 1024);
      state.quarantined.set(1, "a".repeat(padding) + "\uFEFF😀界");
      const full = JSON.stringify(serializeReducerState(state));
      const result = writeCheckpoint(storage, state);
      const payload = storage.db
        .prepare("SELECT p FROM ckpt ORDER BY part")
        .all() as { p: string }[];
      expect(result.parts).toBeGreaterThan(1);
      expect(result.bytes).toBe(new TextEncoder().encode(full).byteLength);
      expect(payload.map((row) => row.p).join("")).toBe(full);
      expect(
        payload.every(
          (row) => new TextEncoder().encode(row.p).byteLength <= 1024 * 1024,
        ),
      ).toBe(true);
      expect(
        readCheckpoint(storage, readWalMeta(storage)!)
          .detachedVisitorCandidates,
      ).toEqual(state.detachedVisitorCandidates);
      expect(expected).toContain("visit-35999");
    } finally {
      storage.close();
    }
  });

  it("stores hot Visit summaries and pvSeq instead of duplicating full context", () => {
    const storage = ready();
    try {
      const state = createReducerState();
      const record = {
        kind: "pageview",
        siteId: "site-1",
        visitId: "one",
        visitorId: "visitor-1",
        sessionId: "session-1",
        previousVisitId: "",
        startedAt: 1,
        receivedAt: 1,
        hostname: "example.com",
        pathname: "/",
        queryString: "",
        hashFragment: "",
        title: "full-context-marker".repeat(1000),
      } as NormalizedPageview;
      const line: CoreLine = { s: 1, t: 1, k: "pv", r: record, w: 30 * 60_000 };
      applyCoreLine(state, line);
      appendWalLine(storage, line);
      const checkpoint = writeCheckpoint(storage, state);
      const checkpointPayload = storage.sql
        .exec("SELECT p FROM ckpt")
        .toArray()[0]?.p;
      expect(String(checkpointPayload)).not.toContain("full-context-marker");
      expect(checkpoint.bytes).toBeLessThan(3000);
      expect(
        recoverCoreState(storage.restart()).state.visits.get("one")?.pvSeq,
      ).toBe(1);
    } finally {
      storage.close();
    }
  });

  it("keeps pending event payload in WAL while checkpointing only its reference", () => {
    const storage = ready();
    try {
      const state = createReducerState();
      const record = {
        siteId: "site-1",
        visitId: "missing",
        eventId: "event-1",
        eventName: "click",
        eventDataJson: JSON.stringify({
          large: "event-payload-marker".repeat(300),
        }),
        sequence: 0,
        occurredAt: 1,
        receivedAt: 1,
        userId: "",
        source: "browser" as const,
        sessionId: null,
        visitorId: null,
      };
      const line: CoreLine = { s: 1, t: 1, k: "ev", r: record };
      applyCoreLine(state, line);
      appendWalLine(storage, line);
      const checkpoint = writeCheckpoint(storage, state);
      const payload = storage.sql.exec("SELECT p FROM ckpt").toArray()[0]?.p;
      expect(String(payload)).not.toContain("event-payload-marker");
      expect(checkpoint.bytes).toBeLessThan(1000);
      const recovered = recoverCoreState(storage.restart());
      expect(recovered.state.events.get("event-1")).toMatchObject({
        seq: 1,
        waitingForVisit: true,
      });
      expect(
        readLegacyEventRecord(storage, 1, "event-1").eventDataJson,
      ).toContain("event-payload-marker");
    } finally {
      storage.close();
    }
  });
});

describe("LogDO checkpoint corruption rejection", () => {
  it("refuses a stale checkpoint and verifies the active bank and sequence", () => {
    const storage = ready();
    try {
      const state = createReducerState();
      applyCoreLine(state, tick(1));
      appendWalLine(storage, tick(1));
      const first = writeCheckpoint(storage, state);
      expect(writeCheckpoint(storage, state)).toEqual(first);
      const meta = readWalMeta(storage)!;
      expect(() => readCheckpoint(storage, { ...meta, parts: 0 })).toThrow(
        "incomplete",
      );
      expect(() =>
        readCheckpoint(storage, { ...meta, parts: meta.parts + 1 }),
      ).toThrow("missing or out of order");
      expect(() =>
        readCheckpoint(storage, { ...meta, checkpointSeq: 2 }),
      ).toThrow("sequence mismatch");
      applyCoreLine(state, tick(2));
      expect(() => writeCheckpoint(storage, state)).toThrow("durable WAL head");
      expect(recoverCoreState(storage.restart()).state.seq).toBe(1);
    } finally {
      storage.close();
    }
  });
});

describe("LogDO control tail recovery guards", () => {
  it("retains quarantine entries from the WAL and refuses an uncheckpointed migration marker", () => {
    const storage = ready();
    try {
      appendWalLine(storage, {
        k: "q",
        s: 1,
        t: 1,
        qs: 1,
        err: "invalid historical payload",
      });
      expect(recoverCoreState(storage.restart()).state.quarantined.get(1)).toBe(
        "invalid historical payload",
      );
      appendWalLine(storage, { k: "mig", s: 2, t: 2, data: {} });
      expect(() => recoverCoreState(storage.restart())).toThrow(
        "outside its atomic checkpoint",
      );
    } finally {
      storage.close();
    }
  });
});

describe("LogDO checkpoint bank reuse", () => {
  it("overwrites existing parts once, deletes only obsolete parts and preserves both banks on failure", () => {
    const storage = ready();
    try {
      const state = createReducerState();
      const advance = () => {
        const line = tick(state.seq + 1);
        applyCoreLine(state, line);
        appendWalLine(storage, line);
      };
      advance();
      state.quarantined.set(1, "界".repeat(400_000));
      expect(writeCheckpoint(storage, state)).toMatchObject({
        bank: 1,
        parts: 2,
      });
      advance();
      expect(writeCheckpoint(storage, state)).toMatchObject({
        bank: 0,
        parts: 2,
      });
      advance();
      state.quarantined.clear();
      const before = storage.db
        .prepare("SELECT part,p FROM ckpt ORDER BY part")
        .all();
      const meta = readWalMeta(storage);
      storage.db.exec(
        "CREATE TRIGGER fail_bank_switch BEFORE UPDATE ON meta WHEN json_extract(new.v,'$.checkpointSeq')=3 BEGIN SELECT RAISE(ABORT,'bank switch fault'); END",
      );
      expect(() => writeCheckpoint(storage, state)).toThrow(
        "bank switch fault",
      );
      expect(
        storage.db.prepare("SELECT part,p FROM ckpt ORDER BY part").all(),
      ).toEqual(before);
      expect(readWalMeta(storage)).toEqual(meta);
      storage.db.exec("DROP TRIGGER fail_bank_switch");
      const start = storage.counters.rowsWritten;
      expect(writeCheckpoint(storage, state)).toMatchObject({
        bank: 1,
        parts: 1,
      });
      expect(storage.counters.rowsWritten - start).toBe(3); // one overwrite, one obsolete part, meta
      expect(
        storage.db.prepare("SELECT part FROM ckpt ORDER BY part").all(),
      ).toEqual([{ part: 0 }, { part: 1 }, { part: 1000 }]);
      expect(
        readCheckpoint(storage, readWalMeta(storage)!).quarantined.size,
      ).toBe(0);
      advance();
      expect(writeCheckpoint(storage, state)).toMatchObject({
        bank: 0,
        parts: 1,
      });
      advance();
      const sameSize = storage.counters.rowsWritten;
      expect(writeCheckpoint(storage, state)).toMatchObject({
        bank: 1,
        parts: 1,
      });
      expect(storage.counters.rowsWritten - sameSize).toBe(2);
      const recovered = recoverCoreState(storage.restart());
      expect(recovered.state.seq).toBe(5);
      expect(recovered.state.quarantined.size).toBe(0);
      expect(recovered.walLinesRead).toBe(0);
    } finally {
      storage.close();
    }
  });
});
