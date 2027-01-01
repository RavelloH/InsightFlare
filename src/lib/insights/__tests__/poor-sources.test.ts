import { describe, expect, it } from "vitest";

import type { InsightDay } from "@/lib/insights/day-summary";
import type { InsightRecord } from "@/lib/insights/lifecycle";
import {
  findPoorSources,
  followPoorSources,
} from "@/lib/insights/poor-sources";

import { site } from "./fixtures";

/** Sessions and engaged ones of "junk.example" on a day. */
type Junk = readonly [number, number] | undefined;

function daysOf(length: number, junk: (index: number) => Junk): InsightDay[] {
  return site(length).map((day, index) => {
    const found = junk(index);
    return {
      ...day,
      landed: {
        "news.example": [10, 6],
        ...(found ? { "www.junk.example": found } : {}),
      },
    };
  });
}

function follow(days: readonly InsightDay[]) {
  const insights: InsightRecord[] = [];
  const changes: string[] = [];
  let newSources = 0;
  for (let end = 1; end <= days.length; end += 1)
    newSources = followPoorSources({
      days: days.slice(0, end),
      insights,
      newSources,
      createId: () => `id-${insights.length}`,
      log: (_record, kind) => changes.push(kind),
    });
  return { insights, changes };
}

describe("findPoorSources", () => {
  it("finds a source that nearly everyone left at once", () => {
    expect(findPoorSources(daysOf(7, () => [10, 0]))).toEqual([
      {
        name: "junk.example",
        host: "www.junk.example",
        hosts: ["www.junk.example"],
        value: 0,
        expected: 60,
      },
    ]);
  });

  it("does not judge a few sessions or an ordinary share", () => {
    expect(findPoorSources(daysOf(7, () => [4, 0]))).toEqual([]);
    expect(findPoorSources(daysOf(7, () => [10, 2]))).toEqual([]);
  });

  it("does not judge a source without enough others", () => {
    const days = daysOf(7, () => [10, 0]).map((day) => ({
      ...day,
      landed: { "junk.example": [10, 0] as const },
    }));
    expect(findPoorSources(days)).toEqual([]);
  });
});

describe("followPoorSources", () => {
  it("tells once and then that it is over", () => {
    const { insights, changes } = follow(
      daysOf(35, (index) => (index < 14 ? [10, 0] : [10, 6])),
    );
    expect(insights).toHaveLength(1);
    expect(insights[0]).toMatchObject({
      family: "poorSource",
      status: "recovered",
      referrer: { host: "www.junk.example" },
    });
    expect(changes).toEqual(["new", "recovered"]);
  });

  it("closes a source that stopped sending without a word", () => {
    const { insights, changes } = follow(
      daysOf(35, (index) => (index < 14 ? [10, 0] : undefined)),
    );
    expect(insights[0]!.status).toBe("recovered");
    expect(changes).toEqual(["new"]);
  });

  it("does not call it over while only the others got worse", () => {
    const days = daysOf(35, () => [10, 1]).map((day, index) =>
      index < 14
        ? day
        : {
            ...day,
            landed: { ...day.landed, "news.example": [10, 1] as const },
          },
    );
    const { insights, changes } = follow(days);
    expect(insights[0]!.status).toBe("open");
    expect(changes).toEqual(["new"]);
  });

  it("takes a quick return for the same matter", () => {
    const { insights, changes } = follow(
      daysOf(40, (index) => (index < 10 || index >= 20 ? [10, 0] : [10, 6])),
    );
    expect(insights).toHaveLength(1);
    expect(changes).toEqual(["new", "recovered", "returned"]);
  });
});
