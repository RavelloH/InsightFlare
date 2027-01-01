import { describe, expect, it } from "vitest";

import type { InsightDay } from "@/lib/insights/day-summary";
import { analyzeInsightDays } from "@/lib/insights/lifecycle";

import { FIRST_DAY, site } from "./fixtures";

const ANALYZED = 63;

/** 63 usual days, 3 days with this many conversions, then quiet days. */
const goalDays = (converted: number, length: number) =>
  site(length, (fromEnd) => {
    const index = length - 1 - fromEnd;
    const now = index >= ANALYZED - 1 && index < ANALYZED + 2;
    return {
      visitors: 1000,
      goals: {
        buy: {
          visitors: 1000,
          converted: now ? converted : 100,
          fingerprint: "one",
        },
      },
    };
  });

const without = (days: readonly InsightDay[], from: number): InsightDay[] =>
  days.map((day, index) => (index < from ? day : { ...day, goals: {} }));

function follow(
  days: readonly InsightDay[],
  goals?: ReadonlyMap<string, string>,
) {
  const first = analyzeInsightDays({
    days: days.slice(0, ANALYZED),
    firstDay: FIRST_DAY + ANALYZED - 1,
    insights: [],
    levels: [],
    createId: () => "card",
  });
  const next = analyzeInsightDays({
    days,
    firstDay: FIRST_DAY + ANALYZED,
    insights: first.insights,
    levels: first.levels,
    createId: () => "other",
    goals,
  });
  return {
    card: next.insights.find(({ id }) => id === "card")!,
    kinds: next.changes
      .filter(({ insightId }) => insightId === "card")
      .map(({ kind }) => kind),
  };
}

describe("goal tracking", () => {
  it("remembers the condition that was judged", () => {
    const { card } = follow(goalDays(20, ANALYZED));

    expect(card.signals[0]).toMatchObject({
      metric: "goal",
      goalFingerprint: "one",
    });
  });

  it.each([20, 500])(
    "neither ends nor recovers without numbers (%i)",
    (converted) => {
      const days = without(goalDays(converted, ANALYZED + 8), ANALYZED + 3);

      const { card, kinds } = follow(days);

      expect(card.status).toBe("open");
      expect(kinds).not.toContain("recovered");
      expect(kinds).not.toContain("level");
    },
  );

  it("stops without a word after four weeks without numbers", () => {
    const days = without(goalDays(20, ANALYZED + 35), ANALYZED + 3);

    const { card, kinds } = follow(days);

    expect(card).toMatchObject({ status: "level", untracked: true });
    expect(kinds).not.toContain("level");
  });

  it.each([
    ["removed", new Map<string, string>()],
    ["changed", new Map([["buy", "two"]])],
  ])("stops without a word when the goal is %s", (_, goals) => {
    const { card, kinds } = follow(goalDays(20, ANALYZED + 1), goals);

    expect(card).toMatchObject({
      status: "level",
      untracked: true,
      rebased: true,
    });
    expect(kinds).toEqual([]);
  });

  it("goes on with a goal that is as it was", () => {
    const days = goalDays(20, ANALYZED + 8);

    const { card, kinds } = follow(days, new Map([["buy", "one"]]));

    expect(card.untracked).toBeUndefined();
    expect(kinds.at(-1)).toBe("recovered");
  });
});
