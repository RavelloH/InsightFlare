import { describe, expect, it } from "vitest";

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
