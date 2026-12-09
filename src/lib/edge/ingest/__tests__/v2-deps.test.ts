import { describe, expect, it } from "vitest";

import { ORPHAN_VISIT_PATCH_TIMEOUT_MS } from "@/lib/edge/ingest/constants";
import {
  dependencyKey,
  dueDependencies,
  enqueueDependency,
  markDependencyFailure,
  wakeVisitDependencies,
} from "@/lib/edge/ingest/v2/deps";
import {
  createReducerState,
  restoreReducerState,
  serializeReducerState,
} from "@/lib/edge/ingest/v2/state";

describe("LogDO dependency queue", () => {
  it("persists WAL references and retries without blocking other work", () => {
    const state = createReducerState();
    enqueueDependency(state, "event", "event", "visit", 4, 1_000);
    enqueueDependency(state, "identify", "visit", "visit", 5, 1_000);
    const restarted = restoreReducerState(serializeReducerState(state));
    expect(dueDependencies(restarted, 1_000, 10)).toEqual([]);
    wakeVisitDependencies(restarted, "visit", ["event"], 2_000);
    expect(dueDependencies(restarted, 2_000, 10).map(([key]) => key)).toEqual([
      dependencyKey("event", "event"),
      dependencyKey("identify", "visit"),
    ]);
    markDependencyFailure(restarted, dependencyKey("event", "event"), 2_000);
    expect(
      restarted.dependencies.get(dependencyKey("event", "event")),
    ).toMatchObject({ attempts: 1, nextDueAt: 62_000, seq: 4 });
    expect(dueDependencies(restarted, 2_000, 10).map(([key]) => key)).toEqual([
      dependencyKey("identify", "visit"),
    ]);
  });

  it("replaces an older identity revision without retaining its WAL pin", () => {
    const state = createReducerState();
    enqueueDependency(state, "identify", "visit", "visit", 1, 100);
    enqueueDependency(state, "identify", "visit", "visit", 2, 200);
    expect([...state.dependencies.values()]).toEqual([
      {
        kind: "identify",
        visitId: "visit",
        seq: 2,
        firstAt: 200,
        attempts: 0,
        nextDueAt: 60_200,
      },
    ]);
  });
});

describe("LogDO dependency revision rejection", () => {
  it("does not discard a newer revision or an unconfirmed identity patch", async () => {
    const { applyDependencyLine, persistDependencyOutcomes } =
      await import("@/lib/edge/ingest/v2/deps");
    const { DurableSqlHarness } = await import("./v2-harness");
    const { initializeWalSchema, initializeWalMeta } =
      await import("@/lib/edge/ingest/v2/wal");
    const storage = new DurableSqlHarness();
    try {
      initializeWalSchema(storage);
      initializeWalMeta(storage);
      const state = createReducerState();
      const key = dependencyKey("identify", "visit");
      enqueueDependency(state, "identify", "visit", "visit", 1, 100);
      expect(() => markDependencyFailure(state, "absent", 100)).toThrow(
        "Unknown LogDO dependency",
      );
      expect(() => dueDependencies(state, 100, 0)).toThrow(
        "Invalid LogDO dependency budget",
      );
      expect(() =>
        applyDependencyLine(state, { k: "dep", s: 2, t: 100, outcomes: [] }),
      ).toThrow("Noncontiguous");
      persistDependencyOutcomes(
        storage,
        state,
        [{ key, seq: 0, action: "resolved" }],
        100,
      );
      expect(state.seq).toBe(0);
      expect(() =>
        applyDependencyLine(state, {
          k: "dep",
          s: 1,
          t: 100,
          outcomes: [{ key, seq: 1, action: "orphan" }],
        }),
      ).toThrow("Cannot discard");
      expect(state.dependencies.has(key)).toBe(true);
      state.pendingIdentitiesByVisit.set("visit", {
        seq: 1,
        userId: "u",
        userName: "",
      });
      const expiredAt = 100 + ORPHAN_VISIT_PATCH_TIMEOUT_MS;
      applyDependencyLine(state, {
        k: "dep",
        s: 1,
        t: expiredAt,
        outcomes: [{ key, seq: 1, action: "orphan" }],
      });
      expect(state.dependencies.has(key)).toBe(false);
      expect(state.pendingIdentitiesByVisit.has("visit")).toBe(false);
      enqueueDependency(state, "identify", "visit", "visit", 1, 100);
      state.seq = 2;
      expect(() =>
        persistDependencyOutcomes(
          storage,
          state,
          [{ key, seq: 1, action: "resolved" }],
          100,
        ),
      ).toThrow("stale WAL head");
      expect(state.dependencies.has(key)).toBe(true);
    } finally {
      storage.close();
    }
  });
});
