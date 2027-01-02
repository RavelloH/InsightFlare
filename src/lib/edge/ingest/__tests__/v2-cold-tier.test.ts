import { describe, expect, it, vi } from "vitest";

import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import { VISIT_TIMEOUT_MS } from "@/lib/edge/ingest/constants";
import { writeCheckpoint } from "@/lib/edge/ingest/v2/checkpoint";
import {
  applyDemoteLine,
  ColdVisitReader,
  promoteColdVisit,
  readColdVisit,
  writeColdDemotion,
} from "@/lib/edge/ingest/v2/cold-tier";
import { MemoryIndexes } from "@/lib/edge/ingest/v2/indexes";
import type { CoreLine } from "@/lib/edge/ingest/v2/lines";
import { recoverCoreState } from "@/lib/edge/ingest/v2/recovery";
import { applyCoreLine } from "@/lib/edge/ingest/v2/reducer";
import { createReducerState } from "@/lib/edge/ingest/v2/state";
import {
  appendWalLine,
  initializeWalMeta,
  initializeWalSchema,
  readWalMeta,
} from "@/lib/edge/ingest/v2/wal";
import type { NormalizedPageview } from "@/lib/edge/types";

const T = 1_000_000;
const IDLE = 31 * 60_000;

function pageview(id: string): NormalizedPageview {
  return {
    kind: "pageview",
    siteId: "site",
    visitId: id,
    visitorId: "visitor",
    sessionId: "session",
    previousVisitId: "",
    previousVisitStartedAt: null,
    startedAt: T,
    receivedAt: T,
    hostname: "example.com",
    pathname: "/page",
    queryString: "",
    hashFragment: "",
    userId: "",
    userName: "",
  } as NormalizedPageview;
}

function ready() {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const state = createReducerState();
  const line: CoreLine = {
    s: 1,
    t: T,
    k: "pv",
    r: pageview("visit"),
    w: 30 * 60_000,
  };
  applyCoreLine(state, line);
  appendWalLine(storage, line);
  writeCheckpoint(storage, state);
  return { storage, state };
}

describe("LogDO cold tier", () => {
  it("selects idle hot Visits at 30 minutes or 5 minutes above the soft cap", () => {
    const { storage, state } = ready();
    try {
      const normal = new MemoryIndexes(state);
      expect(normal.nextIdleDeadline()).toBe(T + 30 * 60_000);
      expect(normal.dueIdleVisits(T + 5 * 60_000, 1)).toEqual([]);
      expect(normal.dueIdleVisits(T + 30 * 60_000, 1)).toEqual(["visit"]);

      const visit = state.visits.get("visit")!;
      for (let i = 1; i < 20_000; i += 1) {
        const id = `visit-${i}`;
        state.visits.set(id, {
          ...visit,
          pageview: { ...visit.pageview, visitId: id },
        });
      }
      const overflow = new MemoryIndexes(state);
      expect(overflow.nextIdleDeadline()).toBe(T + 5 * 60_000);
      expect(overflow.dueIdleVisits(T + 5 * 60_000 - 1, 1)).toEqual([]);
      expect(overflow.dueIdleVisits(T + 5 * 60_000, 1)).toHaveLength(1);
    } finally {
      storage.close();
    }
  });

  it("commits an immutable segment and demotion atomically, then replays it", () => {
    const { storage, state } = ready();
    try {
      const line = writeColdDemotion(storage, state, ["visit"], T + IDLE)!;
      expect(line.b.visit).toEqual([1, 1]);
      applyDemoteLine(state, line);
      expect(state.visits.size).toBe(0);
      const reference = state.coldDirectory.get("visit")!;
      expect(readColdVisit(storage, "visit", reference).pageview.visitId).toBe(
        "visit",
      );
      const recovered = recoverCoreState(storage.restart());
      expect(recovered.state.coldDirectory.get("visit")).toEqual(reference);
      expect(recovered.indexes.nextDeadline()).toBe(T + 30 * 60_000);
      expect(recovered.indexes.dueVisits(T + VISIT_TIMEOUT_MS - 1, 1)).toEqual(
        [],
      );
      expect(recovered.indexes.dueVisits(T + VISIT_TIMEOUT_MS, 1)).toEqual([
        "visit",
      ]);
      expect(recovered.state.openByVisitor.get("site\u0000visitor")).toBe(1);
      expect(recovered.recoveryTailColdSegmentIds).toEqual(new Set([1]));
      expect(
        recovered.indexes.findVisitor({
          siteId: "site",
          visitorId: "visitor",
          visitId: "next",
          startedAt: T + IDLE,
          sessionWindowMs: 60 * 60_000,
          routePreviousHostname: "example.com",
          routePreviousPathname: "/page",
        }),
      ).toBeTruthy();
      const promoted = readColdVisit(storage, "visit", reference);
      promoteColdVisit(state, "visit", promoted);
      expect(state.coldDirectory.size).toBe(0);
      expect(state.visits.get("visit")?.lastSeq).toBe(1);
    } finally {
      storage.close();
    }
  });

  it("does not leave a cold segment if WAL metadata update fails", () => {
    const { storage, state } = ready();
    try {
      storage.db.exec(`CREATE TRIGGER reject_meta BEFORE UPDATE ON meta
        BEGIN SELECT RAISE(ABORT, 'meta_fault'); END`);
      expect(() =>
        writeColdDemotion(storage, state, ["visit"], T + IDLE),
      ).toThrow("meta_fault");
      expect(
        storage.sql.exec("SELECT segment_id FROM coldv").toArray(),
      ).toEqual([]);
      expect(readWalMeta(storage)?.seq).toBe(1);
      expect(state.visits.has("visit")).toBe(true);
    } finally {
      storage.close();
    }
  });

  it("recovery promotes an exact cold version before replaying a later line", () => {
    const { storage, state } = ready();
    try {
      const demote = writeColdDemotion(storage, state, ["visit"], T + IDLE)!;
      applyDemoteLine(state, demote);
      const visibility: CoreLine = {
        s: 3,
        t: T + IDLE + 1,
        k: "vis",
        r: {
          kind: "visibility",
          siteId: "site",
          visitId: "visit",
          visibilityState: "hidden",
          eventAt: T + IDLE + 1,
          receivedAt: T + IDLE + 1,
        },
      };
      appendWalLine(storage, visibility);
      const recovered = recoverCoreState(storage.restart());
      expect(recovered.state.visits.get("visit")?.status).toBe(
        "hidden_pending",
      );
      expect(recovered.state.coldDirectory.has("visit")).toBe(false);
      expect(recovered.walLinesRead).toBe(2);
      expect(recovered.walBlocksRead).toBe(1);
    } finally {
      storage.close();
    }
  });

  it("reads a shared cold segment once for two tail promotions", () => {
    const { storage, state } = ready();
    try {
      const second: CoreLine = {
        s: 2,
        t: T + 1,
        k: "pv",
        r: pageview("visit-2"),
        w: 30 * 60_000,
      };
      applyCoreLine(state, second);
      appendWalLine(storage, second);
      writeCheckpoint(storage, state);
      const demote = writeColdDemotion(
        storage,
        state,
        ["visit", "visit-2"],
        T + IDLE,
      )!;
      expect(demote.b.visit?.[0]).toBe(demote.b["visit-2"]?.[0]);
      applyDemoteLine(state, demote);
      for (const [i, visitId] of ["visit", "visit-2"].entries()) {
        appendWalLine(storage, {
          s: i + 4,
          t: T + IDLE + i + 1,
          k: "vis",
          r: {
            kind: "visibility",
            siteId: "site",
            visitId,
            visibilityState: "hidden",
            eventAt: T + IDLE + i + 1,
            receivedAt: T + IDLE + i + 1,
          },
        });
      }
      const recovered = recoverCoreState(storage.restart());
      expect(recovered.coldSegmentsRead).toBe(1);
      expect(recovered.coldBytesRead).toBeGreaterThan(0);
      expect(recovered.state.visits.get("visit")?.status).toBe(
        "hidden_pending",
      );
      expect(recovered.state.visits.get("visit-2")?.status).toBe(
        "hidden_pending",
      );
    } finally {
      storage.close();
    }
  });

  it("rejects a malformed multi-visit demotion without partial state changes", () => {
    const { storage, state } = ready();
    try {
      expect(() =>
        applyDemoteLine(state, {
          s: 2,
          t: T + IDLE,
          k: "demote",
          b: { visit: [1, 1], missing: [2, 1] },
        }),
      ).toThrow("Invalid LogDO demote reference missing");
      expect(state.seq).toBe(1);
      expect(state.visits.has("visit")).toBe(true);
      expect(state.coldDirectory.size).toBe(0);
    } finally {
      storage.close();
    }
  });
});

describe("LogDO cold directory corruption guards", () => {
  it("rejects premature demotion, stale heads and damaged segment references", () => {
    const { storage, state } = ready();
    try {
      expect(writeColdDemotion(storage, state, [], T)).toBeNull();
      expect(() =>
        writeColdDemotion(storage, state, ["missing"], T + IDLE),
      ).toThrow("Unknown LogDO demote Visit");
      expect(() => writeColdDemotion(storage, state, ["visit"], T)).toThrow(
        "not cold eligible",
      );
      expect(() =>
        applyDemoteLine(state, { k: "demote", s: 3, t: T, b: {} }),
      ).toThrow("Noncontiguous");
      state.seq++;
      expect(() =>
        writeColdDemotion(storage, state, ["visit"], T + IDLE),
      ).toThrow("stale WAL head");
      state.seq--;
      const line = writeColdDemotion(storage, state, ["visit"], T + IDLE)!;
      const original = state.visits.get("visit")!;
      applyDemoteLine(state, line);
      const ref = state.coldDirectory.get("visit")!;
      expect(() =>
        promoteColdVisit(state, "visit", { ...original, lastSeq: 999 }),
      ).toThrow("Invalid LogDO cold promotion");
      expect(() =>
        readColdVisit(storage, "visit", { ...ref, dseq: 999 }),
      ).toThrow("Stale LogDO cold Visit");
      const payload = (
        storage.db
          .prepare("SELECT p FROM coldv WHERE segment_id=?")
          .get(ref.segmentId) as { p: string }
      ).p;
      storage.db
        .prepare("UPDATE coldv SET p=? WHERE segment_id=?")
        .run('{"items":[]}', ref.segmentId);
      expect(() => readColdVisit(storage, "visit", ref)).toThrow(
        "Invalid LogDO cold segment",
      );
      storage.db
        .prepare("DELETE FROM coldv WHERE segment_id=?")
        .run(ref.segmentId);
      expect(() => readColdVisit(storage, "visit", ref)).toThrow(
        "Missing LogDO cold segment",
      );
      storage.db
        .prepare("INSERT INTO coldv VALUES(?,?)")
        .run(ref.segmentId, payload);
      expect(readColdVisit(storage, "visit", ref)).toEqual(original);
    } finally {
      storage.close();
    }
  });
});

describe("LogDO cold tier incremental sizing and indexed lookups", () => {
  const SEGMENT_TARGET_BYTES = 128 * 1024;
  const encoder = new TextEncoder();

  function setupVisits(
    specs: Array<{
      id: string;
      startedAt?: number;
      pathname?: string;
      userName?: string;
    }>,
  ) {
    const storage = new DurableSqlHarness();
    initializeWalSchema(storage);
    initializeWalMeta(storage);
    const state = createReducerState();
    for (const [index, spec] of specs.entries()) {
      const startedAt = spec.startedAt ?? T + index;
      const pv = pageview(spec.id);
      pv.startedAt = startedAt;
      pv.receivedAt = startedAt;
      if (spec.pathname !== undefined) pv.pathname = spec.pathname;
      if (spec.userName !== undefined) pv.userName = spec.userName;
      const line: CoreLine = {
        s: index + 1,
        t: startedAt,
        k: "pv",
        r: pv,
        w: 30 * 60_000,
      };
      applyCoreLine(state, line);
      appendWalLine(storage, line);
    }
    writeCheckpoint(storage, state);
    return { storage, state };
  }

  it("writes cold segments byte-for-byte identical to JSON.stringify({ bucket, items })", () => {
    const specs = Array.from({ length: 6 }, (_, i) => ({
      id: `v-${i}`,
      startedAt: T + (i >= 3 ? 15 * 60_000 : 0) + i,
      pathname: `/path/${i}`,
      userName: `user-${i}`,
    }));
    const { storage, state } = setupVisits(specs);
    try {
      const ids = specs.map((s) => s.id);
      const line = writeColdDemotion(
        storage,
        state,
        ids,
        T + 20 * 60_000 + IDLE,
      )!;
      const rows = storage.sql
        .exec("SELECT segment_id, p FROM coldv ORDER BY segment_id ASC")
        .toArray() as unknown as Array<{ segment_id: number; p: string }>;
      expect(rows.length).toBe(2);
      for (const row of rows) {
        const parsed = JSON.parse(row.p) as {
          bucket: number;
          items: unknown[];
        };
        expect(row.p).toBe(
          JSON.stringify({ bucket: parsed.bucket, items: parsed.items }),
        );
      }
      expect(Object.keys(line.b)).toHaveLength(ids.length);
    } finally {
      storage.close();
    }
  });

  it("splits multi-byte UTF-8 payloads using UTF-8 byte length rather than string length", () => {
    // Each CJK char is 1 UTF-16 code unit but 3 UTF-8 bytes; emoji is 2 UTF-16 code units and 4 UTF-8 bytes.
    // ~15,000 CJK chars => ~15,000 JS chars, ~45,000 UTF-8 bytes per visit.
    // 3 visits => ~45,000 JS chars (< 128 KiB if measured by .length), but ~135,000 UTF-8 bytes (> 128 KiB).
    const utf8Path = `/${"測".repeat(14_000)}${"🚀".repeat(800)}`;
    const utf8User = "日本語ユーザー🎉".repeat(20);
    const specs = [
      { id: "utf8-1", pathname: utf8Path, userName: utf8User },
      { id: "utf8-2", pathname: utf8Path, userName: utf8User },
      { id: "utf8-3", pathname: utf8Path, userName: utf8User },
    ];
    const { storage, state } = setupVisits(specs);
    try {
      const line = writeColdDemotion(
        storage,
        state,
        specs.map((s) => s.id),
        T + IDLE,
      )!;
      const rows = storage.sql
        .exec("SELECT segment_id, p FROM coldv ORDER BY segment_id ASC")
        .toArray() as unknown as Array<{ segment_id: number; p: string }>;
      // First two visits fit (~90 KiB UTF-8), third pushes past 128 KiB UTF-8 so must split into segment 2.
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(encoder.encode(row.p).byteLength).toBeLessThanOrEqual(
          SEGMENT_TARGET_BYTES,
        );
        const parsed = JSON.parse(row.p) as {
          bucket: number;
          items: unknown[];
        };
        expect(row.p).toBe(
          JSON.stringify({ bucket: parsed.bucket, items: parsed.items }),
        );
      }
      expect(line.b["utf8-1"]?.[0]).toBe(1);
      expect(line.b["utf8-2"]?.[0]).toBe(1);
      expect(line.b["utf8-3"]?.[0]).toBe(2);
    } finally {
      storage.close();
    }
  });

  it("flushes an existing segment before writing a single visit larger than 128 KiB alone", () => {
    const oversizedPath = `/${"a".repeat(SEGMENT_TARGET_BYTES + 1024)}`;
    const specs = [
      { id: "small-before", startedAt: T + 1, pathname: "/before" },
      { id: "oversized", startedAt: T + 2, pathname: oversizedPath },
      { id: "small-after", startedAt: T + 3, pathname: "/after" },
    ];
    const { storage, state } = setupVisits(specs);
    try {
      const line = writeColdDemotion(
        storage,
        state,
        specs.map((s) => s.id),
        T + IDLE,
      )!;
      expect(line.b["small-before"]?.[0]).toBe(1);
      expect(line.b["oversized"]?.[0]).toBe(2);
      expect(line.b["small-after"]?.[0]).toBe(3);

      const rows = storage.sql
        .exec("SELECT segment_id, p FROM coldv ORDER BY segment_id ASC")
        .toArray() as unknown as Array<{ segment_id: number; p: string }>;
      expect(rows).toHaveLength(3);
      expect(encoder.encode(rows[1]!.p).byteLength).toBeGreaterThan(
        SEGMENT_TARGET_BYTES,
      );

      applyDemoteLine(state, line);
      const reader = new ColdVisitReader(storage);
      for (const spec of specs) {
        const ref = state.coldDirectory.get(spec.id)!;
        const loaded = reader.read(spec.id, ref);
        expect(loaded.pageview.visitId).toBe(spec.id);
      }
      expect(reader.segmentsRead).toBe(3);
    } finally {
      storage.close();
    }
  });

  it("serves indexed ColdVisitReader lookups from cache, returns clones, and keeps first duplicate ID", () => {
    const specs = Array.from({ length: 16 }, (_, i) => ({
      id: `indexed-${i}`,
      startedAt: T + i,
    }));
    const { storage, state } = setupVisits(specs);
    try {
      const line = writeColdDemotion(
        storage,
        state,
        specs.map((s) => s.id),
        T + IDLE,
      )!;
      applyDemoteLine(state, line);

      const reader = new ColdVisitReader(storage);
      for (const spec of specs) {
        const ref = state.coldDirectory.get(spec.id)!;
        const first = reader.read(spec.id, ref);
        first.pageview.pathname = "/mutated";
        const second = reader.read(spec.id, ref);
        expect(second.pageview.pathname).toBe("/page");
      }
      expect(reader.segmentsRead).toBe(1);
      expect(reader.bytesRead).toBeGreaterThan(0);

      // Verify duplicate IDs within a segment keep the first entry (matching Array.prototype.find).
      const targetRef = state.coldDirectory.get("indexed-0")!;
      const rawRow = storage.db
        .prepare("SELECT p FROM coldv WHERE segment_id = ?")
        .get(targetRef.segmentId) as { p: string };
      const parsed = JSON.parse(rawRow.p) as {
        bucket: number;
        items: Array<{ id: string; dseq: number; visit: unknown }>;
      };
      const firstEntry = parsed.items.find((item) => item.id === "indexed-0")!;
      parsed.items.push({
        id: "indexed-0",
        dseq: 999_999,
        visit: firstEntry.visit,
      });
      storage.db
        .prepare("UPDATE coldv SET p = ? WHERE segment_id = ?")
        .run(JSON.stringify(parsed), targetRef.segmentId);

      const dupReader = new ColdVisitReader(storage);
      const loaded = dupReader.read("indexed-0", targetRef);
      expect(loaded.pageview.visitId).toBe("indexed-0");
      expect(loaded.lastSeq).toBe(targetRef.dseq);
    } finally {
      storage.close();
    }
  });

  it("scales JSON.stringify and TextEncoder.encode linearly with demoted visit count", () => {
    function measure(count: number) {
      const specs = Array.from({ length: count }, (_, i) => ({
        id: `scale-${i}`,
        startedAt: T + i,
        pathname: `/page/${i}`,
      }));
      const { storage, state } = setupVisits(specs);
      let stringifyCalls = 0;
      let stringifyChars = 0;
      let encodeCalls = 0;
      let encodeBytes = 0;
      const origStringify = JSON.stringify;
      const origEncode = TextEncoder.prototype.encode;
      const stringifySpy = vi
        .spyOn(JSON, "stringify")
        .mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
          const result = origStringify.apply(JSON, args);
          stringifyCalls += 1;
          stringifyChars += result ? result.length : 0;
          return result;
        });
      const encodeSpy = vi
        .spyOn(TextEncoder.prototype, "encode")
        .mockImplementation(function (this: TextEncoder, input?: string) {
          const result = origEncode.call(this, input);
          encodeCalls += 1;
          encodeBytes += result.byteLength;
          return result;
        });
      try {
        writeColdDemotion(
          storage,
          state,
          specs.map((s) => s.id),
          T + count + IDLE,
        );
        return { stringifyCalls, stringifyChars, encodeCalls, encodeBytes };
      } finally {
        stringifySpy.mockRestore();
        encodeSpy.mockRestore();
        storage.close();
      }
    }

    const small = measure(20);
    const large = measure(80);
    // 4x visits should scale call counts and total serialized/encoded payload linearly (~4x, well below quadratic 16x).
    expect(small.stringifyCalls).toBeLessThanOrEqual(25);
    expect(large.stringifyCalls).toBeLessThanOrEqual(85);
    expect(large.stringifyCalls / small.stringifyCalls).toBeLessThan(5);
    expect(large.encodeCalls / small.encodeCalls).toBeLessThan(5);
    expect(large.stringifyChars / small.stringifyChars).toBeLessThan(5);
    expect(large.encodeBytes / small.encodeBytes).toBeLessThan(5);
  });
});
