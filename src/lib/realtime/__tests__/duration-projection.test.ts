import { describe, expect, it } from "vitest";

import {
  createDurationProjection,
  MAX_DURATION_TRACKED_VISITS,
} from "@/lib/realtime/duration-projection";

const old = { visitId: "old", startedAt: 10, revision: 3, durationMs: 300 };
const base = {
  fromMs: 0,
  endExclusiveMs: 100,
  totalDurationMs: 1000,
  mutable: [old],
};
describe("duration contribution projection", () => {
  it("preserves the historical sum and applies changes, retractions and replays once", () => {
    const p = createDurationProjection(base);
    expect(p.read()).toBe(1000);
    const revised = {
      ...old,
      revision: 5,
      previousDurationMs: 300,
      durationMs: 450,
    };
    expect(p.revise(revised)).toBe(true);
    expect(p.read()).toBe(1150);
    expect(p.revise(revised)).toBe(true);
    expect(p.revise({ ...old, previousDurationMs: null })).toBe(true);
    expect(p.read()).toBe(1150);
    expect(
      p.revise({
        ...revised,
        revision: 6,
        previousDurationMs: 450,
        durationMs: null,
      }),
    ).toBe(true);
    expect(p.read()).toBe(700);
    const created = {
      visitId: "new",
      startedAt: 110,
      revision: 1,
      durationMs: null,
    };
    expect(p.advanceEnd(120)).toBe(true);
    expect(p.addVisit(created)).toBe(true);
    expect(
      p.revise({
        ...created,
        revision: 2,
        previousDurationMs: null,
        durationMs: 20,
      }),
    ).toBe(true);
    expect(p.addVisit(created)).toBe(true);
    expect(p.read()).toBe(720);
  });
  it("fails closed on unknown old contributions, conflicting revisions and missing preimages", () => {
    for (const fact of [
      {
        ...old,
        visitId: "unknown",
        revision: 4,
        previousDurationMs: null,
        durationMs: 30,
      },
      { ...old, revision: 3, previousDurationMs: 300, durationMs: 301 },
      { ...old, revision: 5, previousDurationMs: 100, durationMs: 450 },
      {
        ...old,
        startedAt: 11,
        revision: 4,
        previousDurationMs: 300,
        durationMs: 450,
      },
    ]) {
      const p = createDurationProjection(base);
      expect(p.revise(fact)).toBe(false);
      expect(p.read()).toBeNull();
    }
  });
  it("rejects malformed baselines and enforces bounded tracking without corrupting sums", () => {
    expect(
      createDurationProjection({ ...base, totalDurationMs: 299 }).read(),
    ).toBeNull();
    expect(
      createDurationProjection({ ...base, mutable: [old, old] }).read(),
    ).toBeNull();
    const p = createDurationProjection({
      ...base,
      mutable: Array.from({ length: MAX_DURATION_TRACKED_VISITS }, (_, i) => ({
        ...old,
        visitId: String(i),
        durationMs: null,
      })),
    });
    expect(p.addVisit({ ...old, visitId: "overflow", durationMs: null })).toBe(
      false,
    );
    expect(p.read()).toBeNull();
  });
});
