import { describe, expect, it, vi } from "vitest";

import { HIDDEN_LEAVE_GRACE_MS } from "@/lib/edge/ingest/constants";
import { LogDoStorageEngine } from "@/lib/edge/ingest/v2/engine-storage";
import type { CoreLine } from "@/lib/edge/ingest/v2/lines";
import { applyCoreLine } from "@/lib/edge/ingest/v2/reducer";
import { serializeReducerState } from "@/lib/edge/ingest/v2/state";
import { appendWalLine } from "@/lib/edge/ingest/v2/wal";
import {
  initializeWalMeta,
  initializeWalSchema,
} from "@/lib/edge/ingest/v2/wal";
import type {
  NormalizedPageview,
  NormalizedVisibility,
} from "@/lib/edge/types";

import { DurableSqlHarness } from "./v2-harness";

const now = 1_000_000;
const idle = 31 * 60_000;
const pv = (id: string) =>
  ({
    kind: "pageview",
    siteId: "site",
    visitId: id,
    visitorId: "visitor",
    sessionId: "session",
    previousVisitId: "",
    previousVisitStartedAt: null,
    startedAt: now,
    receivedAt: now,
    hostname: "example.com",
    pathname: "/",
    queryString: "",
    hashFragment: "",
    userId: "",
    userName: "",
  }) as NormalizedPageview;
const vis = (id: string) =>
  ({
    kind: "visibility",
    siteId: "site",
    visitId: id,
    visibilityState: "hidden",
    eventAt: now + idle,
    receivedAt: now + idle,
  }) as NormalizedVisibility;
function setup() {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const fatal = vi.fn();
  return { storage, fatal, engine: new LogDoStorageEngine(storage, fatal) };
}

describe("LogDO durable storage engine", () => {
  it.each(["fin", "leave"] as const)(
    "clamps new %s terminal facts and replays old unmarked facts unchanged",
    (kind) => {
      const { storage, fatal, engine } = setup();
      try {
        // Use a historically accepted hidden event whose clock is earlier
        // than pageview.startedAt. Keep its visibility watermark unchanged.
        const early = now - 1000;
        engine.append({ k: "pv", t: now, r: pv("old"), w: 30 * 60_000 });
        engine.append({
          k: "vis",
          t: now,
          r: { ...vis("old"), eventAt: early, receivedAt: now },
        });
        const at = now + HIDDEN_LEAVE_GRACE_MS + 1000;
        const terminal = (id: string): CoreLine =>
          kind === "fin"
            ? { k: "fin", s: 0, t: at, ids: [id], cold: [], sess: [] }
            : {
                k: "leave",
                s: 0,
                t: at,
                r: {
                  kind: "leave",
                  siteId: "site",
                  visitId: id,
                  performanceVisitId: id,
                  receivedAt: at,
                  leaveAt: at,
                  durationMs: null,
                  exitReason: "pagehide",
                  performance: null,
                },
              };
        const old = terminal("old");
        old.s = engine.state.seq + 1;
        applyCoreLine(engine.state, old);
        appendWalLine(storage, old);
        expect(old.fz?.[0]?.endedAt).toBe(early);
        const recovered = new LogDoStorageEngine(storage.restart(), fatal);
        expect(recovered.state.visits.get("old")?.endedAt).toBe(early);
        recovered.append({ k: "pv", t: now, r: pv("new"), w: 30 * 60_000 });
        recovered.append({
          k: "vis",
          t: now,
          r: { ...vis("new"), eventAt: early, receivedAt: now },
        });
        const fresh = terminal("new");
        const result = recovered.append(fresh);
        expect(result.line.clampHiddenAt).toBe(true);
        expect(result.result.frozen[0]).toMatchObject({
          endedAt: now,
          lastActivityAt: now,
          finalizedAt: now,
          durationMs: 0,
          durationSource: "hidden",
        });
        const restarted = new LogDoStorageEngine(storage.restart(), fatal);
        expect(restarted.state.visits.get("old")?.endedAt).toBe(early);
        expect(restarted.state.visits.get("new")?.endedAt).toBe(now);
        expect(fatal).not.toHaveBeenCalled();
      } finally {
        storage.close();
      }
    },
  );

  it("recovers live transitions, epoch, demotion and promotion without effects", () => {
    const { storage, fatal, engine } = setup();
    try {
      expect(
        engine.append({ k: "pv", t: now, r: pv("a"), w: 30 * 60_000 }).result
          .effects,
      ).not.toHaveLength(0);
      expect(engine.advanceEpoch(now)).toBe(1);
      expect(engine.demote(["a"], now + idle)).not.toBeNull();
      expect(engine.state.coldDirectory.has("a")).toBe(true);
      engine.append({ k: "vis", t: now + idle, r: vis("a") });
      expect(engine.state.coldDirectory.has("a")).toBe(false);
      expect(engine.state.visits.get("a")?.status).toBe("hidden_pending");
      // The one-row append does not rewrite the checkpoint metadata.
      const stored = storage.db.prepare("SELECT v FROM meta WHERE k=0").get();
      expect(JSON.parse(String(stored?.v))).toMatchObject({
        seq: 0,
        epoch: 0,
        journaled: true,
      });
      const recovered = new LogDoStorageEngine(storage.restart(), fatal);
      expect(serializeReducerState(recovered.state)).toEqual(
        serializeReducerState(engine.state),
      );
      expect(fatal).not.toHaveBeenCalled();
      expect(recovered.recoveryMetrics.walLinesRead).toBe(4);
      expect(recovered.advanceEpoch(now + idle)).toBe(2);
    } finally {
      storage.close();
    }
  });

  it("fails closed after an append rolls back and recovers the prior state", () => {
    const { storage, fatal, engine } = setup();
    try {
      storage.db.exec(
        "CREATE TRIGGER fail_wal BEFORE INSERT ON wal BEGIN SELECT RAISE(ABORT, 'injected'); END",
      );
      expect(() =>
        engine.append({ k: "pv", t: now, r: pv("a"), w: 30 * 60_000 }),
      ).toThrow("injected");
      expect(fatal).toHaveBeenCalledTimes(1);
      expect(() => engine.advanceEpoch(now)).toThrow("requires recovery");
      storage.db.exec("DROP TRIGGER fail_wal");
      const recovered = new LogDoStorageEngine(storage.restart(), fatal);
      expect(recovered.state.seq).toBe(0);
      expect(recovered.state.visits.size).toBe(0);
      expect(
        recovered.append({ k: "pv", t: now, r: pv("a"), w: 30 * 60_000 }).line
          .s,
      ).toBe(1);
    } finally {
      storage.close();
    }
  });

  it("rolls back all coalesced maintenance lines when one block write fails", () => {
    const { storage, fatal, engine } = setup();
    try {
      engine.append({ k: "pv", t: now, r: pv("a"), w: 30 * 60_000 });
      storage.db.exec(
        "CREATE TRIGGER fail_maintenance BEFORE UPDATE ON wal BEGIN SELECT RAISE(ABORT, 'maintenance fault'); END",
      );
      expect(() =>
        engine.batchLocalMaintenance(() => {
          engine.append({ k: "vis", t: now + idle, r: vis("a") });
          engine.append({ k: "pv", t: now + idle, r: pv("b"), w: 30 * 60_000 });
        }),
      ).toThrow("maintenance fault");
      expect(fatal).toHaveBeenCalledOnce();
      const recovered = new LogDoStorageEngine(storage.restart(), fatal);
      expect(recovered.state.seq).toBe(1);
      expect(recovered.state.visits.size).toBe(1);
      expect(recovered.state.visits.get("a")?.status).toBe("open");
    } finally {
      storage.close();
    }
  });

  it("pins cold segments needed by the recovery tail until checkpoint commits", () => {
    const { storage, fatal, engine } = setup();
    try {
      engine.append({ k: "pv", t: now, r: pv("a"), w: 30 * 60_000 });
      engine.demote(["a"], now + idle);
      engine.append({ k: "vis", t: now + idle, r: vis("a") });
      const options = {
        realtimeSeqs: [],
        inFlightRanges: [],
        coldSegmentIds: [],
        walAfter: 0,
        coldAfter: 0,
        limit: 10,
      };
      expect(engine.collect(options).cold.deleted).toBe(0);
      const restarted = new LogDoStorageEngine(storage.restart(), fatal);
      expect(restarted.collect(options).cold.deleted).toBe(0);
      expect(restarted.checkpointIfDue()).toBeNull();
      expect(restarted.checkpoint()).not.toBeNull();
      expect(restarted.collect(options).cold.deleted).toBe(1);
      expect(restarted.checkpointIfDue()).toBeNull();
      expect(new LogDoStorageEngine(storage.restart(), fatal).state.seq).toBe(
        3,
      );
    } finally {
      storage.close();
    }
  });

  it("does not write a checkpoint for an entirely idle engine", () => {
    const { storage, engine } = setup();
    try {
      expect(engine.checkpointIfDue()).toBeNull();
      engine.advanceEpoch(now);
      expect(engine.checkpointIfDue()?.seq).toBe(1);
      expect(engine.checkpointIfDue()).toBeNull();
      expect(engine.demote([], now)).toBeNull();
    } finally {
      storage.close();
    }
  });
});

describe("LogDO GC reference graph reuse", () => {
  it("reuses an unchanged view across pages but rebuilds after a mutation", () => {
    const { storage, engine } = setup();
    try {
      engine.append({ k: "pv", t: now, r: pv("a"), w: 30 * 60_000 });
      engine.demote(["a"], now + idle);
      engine.checkpoint();
      const options = {
        realtimeSeqs: [],
        inFlightRanges: [],
        coldSegmentIds: [],
        walAfter: 0,
        coldAfter: 0,
        limit: 1,
        skipWal: true,
        reuseReferences: true,
      };
      const values = vi.spyOn(engine.state.visits, "values");
      const first = engine.collect(options);
      expect(first.cold.deleted).toBe(0);
      expect(first.cold.nextAfterFirst).not.toBeNull();
      const builds = values.mock.calls.length;
      engine.collect({ ...options, coldAfter: 0 });
      expect(values.mock.calls.length).toBe(builds);
      engine.append({ k: "vis", t: now + idle, r: vis("a") });
      engine.checkpoint();
      expect(engine.collect(options).cold.deleted).toBe(1);
      expect(values.mock.calls.length).toBeGreaterThan(builds);
      values.mockRestore();
    } finally {
      storage.close();
    }
  });
});
