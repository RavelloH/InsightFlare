import { describe, expect, it } from "vitest";

import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import { VISIT_TIMEOUT_MS } from "@/lib/edge/ingest/constants";
import { writeCheckpoint } from "@/lib/edge/ingest/v2/checkpoint";
import {
  applyDemoteLine,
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
