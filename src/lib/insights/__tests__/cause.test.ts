import { describe, expect, it } from "vitest";

import {
  type CausedSignal,
  causeOfSignal,
  causeSplitDays,
  findInsightCause,
} from "@/lib/insights/cause";
import type {
  InsightDay,
  InsightDimension,
  InsightSplits,
} from "@/lib/insights/day-summary";

const DAY = 1000;

const day = (
  at: number,
  visitors: number,
  counts: Partial<Record<InsightDimension, Record<string, number>>> = {},
): InsightDay => ({
  day: at,
  visitors,
  visits: visitors,
  sessions: visitors,
  bounces: 0,
  durationMs: 0,
  counts: {
    source: {},
    page: {},
    country: {},
    campaign: {},
    event: {},
    ...counts,
  },
  clients: {},
  goals: {},
});

/** Four usual weeks, then the day of the change. */
const history = (usual: InsightDay["counts"], now: InsightDay) => [
  ...[4, 3, 2, 1].map((weeks) => day(DAY - weeks * 7, 100, usual)),
  now,
];

const visitors: CausedSignal = {
  metric: "visitors",
  name: "",
  window: "day",
  day: DAY,
};

describe("the cause of a change", () => {
  const usual = day(0, 100, {
    source: { "a.com": 10, "": 60 },
    page: { "/": 80, "/post": 5 },
    country: { US: 50 },
  }).counts;

  it("names what took more of the change than of a usual day", () => {
    const days = history(
      usual,
      day(DAY, 300, {
        source: { "a.com": 200, "": 70 },
        page: { "/": 100, "/post": 185 },
      }),
    );
    expect(findInsightCause(days, new Map(), visitors)).toEqual({
      metric: "visitors",
      name: "",
      day: DAY,
      window: "day",
      items: [
        { metric: "source", name: "a.com", value: 200, expected: 10 },
        { metric: "page", name: "/post", value: 185, expected: 5 },
      ],
    });
    expect(causeSplitDays(days, visitors)).toEqual([]);
    expect(
      findInsightCause(days, new Map(), visitors, (name) => name === "a.com")
        ?.items,
    ).toEqual([{ metric: "page", name: "/post", value: 185, expected: 5 }]);
  });

  it("says nothing when the change is like any day", () => {
    // Direct visits are 60% of a usual day and of the change.
    const days = history(
      usual,
      day(DAY, 300, { source: { "": 180, "a.com": 30 }, page: { "/": 240 } }),
    );
    expect(findInsightCause(days, new Map(), visitors)).toBeNull();
  });

  it("needs weeks to compare with, and a kind of signal with a cause", () => {
    const days = history(usual, day(DAY, 300));
    expect(findInsightCause(days.slice(2), new Map(), visitors)).toBeNull();
    expect(
      findInsightCause(days, new Map(), { ...visitors, metric: "bounceRate" }),
    ).toBeNull();
    expect(
      findInsightCause(history(usual, day(DAY, 100)), new Map(), visitors),
    ).toBeNull();
  });

  it("looks into what a source brought", () => {
    const signal: CausedSignal = {
      ...visitors,
      metric: "source",
      name: "a.com",
    };
    const days = history(usual, day(DAY, 300, { source: { "a.com": 200 } }));
    const splitsOf = (post: number): InsightSplits => ({
      "source>page": { "a.com": { "/post": post, "/": 5 } },
      "source>country": { "a.com": { "": post } },
    });
    const splits = new Map(
      days.map((each) => [each.day, splitsOf(each.day === DAY ? 180 : 2)]),
    );
    expect(causeSplitDays(days, signal).sort()).toEqual(
      days.map((each) => each.day).sort(),
    );
    // The country is unknown, which explains nothing.
    expect(findInsightCause(days, splits, signal)?.items).toEqual([
      { metric: "page", name: "/post", value: 180, expected: 2 },
    ]);
    splits.delete(DAY - 7);
    expect(findInsightCause(days, splits, signal)).toBeNull();
  });

  it("is only of the signal that it was found for", () => {
    const cause = {
      metric: "visitors",
      name: "",
      day: DAY,
      window: "day",
      items: [],
    } as const;
    expect(causeOfSignal(cause, visitors)).toBe(cause);
    expect(
      causeOfSignal(cause, { ...visitors, window: "week" }),
    ).toBeUndefined();
    expect(causeOfSignal(undefined, visitors)).toBeUndefined();
  });
});
