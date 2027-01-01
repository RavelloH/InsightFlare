import { describe, expect, it } from "vitest";

import type { InsightDay } from "@/lib/insights/day-summary";
import { analyzeInsightDays } from "@/lib/insights/lifecycle";
import { findNewReferrers, referrerSince } from "@/lib/insights/referrers";

import { ordinaryDay, site } from "./fixtures";

/** A source that brings these visitors on the last days, the last one last. */
function withSource(
  length: number,
  visitors: readonly number[],
  engaged = 1,
): InsightDay[] {
  return site(length).map((day, index) => {
    const count = visitors[index - (length - visitors.length)];
    return count
      ? {
          ...ordinaryDay(day.day, {
            counts: { source: { ...day.counts.source, "kagi.com": count } },
          }),
          engaged: { "kagi.com": engaged },
        }
      : day;
  });
}

describe("findNewReferrers", () => {
  it("finds a source that the days before did not have", () => {
    const days = withSource(20, [3, 0, 4]);
    expect(findNewReferrers(days)).toMatchObject([
      {
        host: "kagi.com",
        visitors: 7,
        firstDay: days[17]!.day,
        lastDay: days[19]!.day,
      },
    ]);
    expect(findNewReferrers(withSource(13, [3, 4]))).toEqual([]);
  });

  it("asks for enough visitors and visits that did something", () => {
    expect(findNewReferrers(withSource(20, [2, 2]))).toEqual([]);
    expect(findNewReferrers(withSource(20, [9]))).toEqual([]);
  });

  it("does not call a source new that was there before", () => {
    const days = withSource(20, [1, 0, 0, 0, 0, 0, 0, 0, 5, 5]);
    expect(findNewReferrers(days)).toEqual([]);
  });

  it("adds up what a source has brought since a day", () => {
    const days = withSource(20, [3, 0, 4]);
    const { name } = findNewReferrers(days)[0]!;
    expect(referrerSince(days, name, days[18]!.day)?.visitors).toBe(4);
  });
});

describe("new sources in an analysis", () => {
  it("are told once and followed", () => {
    let id = 0;
    const analyze = (
      days: readonly InsightDay[],
      before?: ReturnType<typeof analyzeInsightDays>,
    ) =>
      analyzeInsightDays({
        days,
        firstDay: days.at(-1)!.day,
        insights: before?.insights ?? [],
        levels: before?.levels ?? [],
        createId: () => `insight-${(id += 1)}`,
      });
    const days = withSource(22, [3, 4, 2]);
    const first = analyze(days.slice(0, -1));
    const next = analyze(days, first);
    const found = (result: typeof first) =>
      result.insights.filter(({ family }) => family === "referrer");
    expect(found(first)).toMatchObject([
      { status: "trend", referrer: { host: "kagi.com", days: 21 } },
    ]);
    expect(found(next)).toMatchObject([
      { id: found(first)[0]!.id, signals: [{ value: 9 }] },
    ]);
  });
});
