import { describe, expect, it } from "vitest";

import type { InsightRecord } from "@/lib/insights/lifecycle";
import {
  findSlowdowns,
  type InsightPerf,
  PerfCounter,
  type PerfDay,
} from "@/lib/insights/performance";
import { followSlowdowns } from "@/lib/insights/slowdowns";

interface Traffic {
  readonly lcp: number;
  readonly count?: number;
  readonly device?: string;
  readonly country?: string;
  readonly page?: string;
}

function perfOf(day: number, traffic: readonly Traffic[]): InsightPerf {
  const counter = new PerfCounter();
  for (const [
    group,
    { lcp, count = 20, device = "desktop", country = "US", page = "/" },
  ] of traffic.entries())
    for (let index = 0; index < count; index += 1)
      counter.add({
        page,
        visitor: `${day}-${group}-${index}`,
        country,
        browser: "Chrome",
        device,
        values: { lcp, inp: null, ttfb: null, cls: null },
      });
  return counter.result();
}

const daysOf = (
  length: number,
  traffic: (day: number) => readonly Traffic[],
): PerfDay[] =>
  Array.from({ length }, (_, day) => ({
    day,
    perf: perfOf(day, traffic(day)),
  }));

const slowerFrom =
  (from: number, until = Infinity) =>
  (day: number): Traffic[] => [
    { lcp: day >= from && day < until ? 5000 : 1800 },
  ];

function follow(days: readonly PerfDay[]) {
  const insights: InsightRecord[] = [];
  const changes: [number, string][] = [];
  let newPages = 0;
  for (let end = 35; end <= days.length; end += 1)
    newPages = followSlowdowns({
      days: days.slice(0, end),
      insights,
      newPages,
      createId: () => `insight-${insights.length}`,
      log: (_, kind) => changes.push([end - 1, kind]),
    });
  return { insights, changes };
}

describe("findSlowdowns", () => {
  it("tells of pages that are slower than in the weeks before", () => {
    const found = findSlowdowns(daysOf(35, slowerFrom(28)));
    expect(found.map(({ name, metric }) => [name, metric])).toEqual([
      ["", "lcp"],
      ["/", "lcp"],
    ]);
    expect(found[0]!.expected).toBeLessThan(2000);
    expect(found[0]!.value).toBeGreaterThan(4500);
  });

  it("needs 5 weeks of days", () => {
    expect(findSlowdowns(daysOf(34, slowerFrom(27)))).toEqual([]);
  });

  it("says nothing of what is still fast or hardly measured", () => {
    const fast = daysOf(35, (day) => [{ lcp: day >= 28 ? 2300 : 900 }]);
    expect(findSlowdowns(fast)).toEqual([]);
    const few = daysOf(35, (day) => [
      { lcp: day >= 28 ? 5000 : 1800, count: 5 },
    ]);
    expect(findSlowdowns(few)).toEqual([]);
  });

  it("does not take other visitors for a slower site", () => {
    const days = daysOf(35, (day) => [
      { lcp: 1800, count: day >= 28 ? 5 : 20 },
      { lcp: 5000, count: day >= 28 ? 40 : 3, country: "BR" },
    ]);
    expect(findSlowdowns(days)).toEqual([]);
  });

  it("does not take more phones for a slower site", () => {
    const days = daysOf(35, (day) => [
      { lcp: 1800, count: day >= 28 ? 10 : 20 },
      { lcp: 5000, count: day >= 28 ? 20 : 5, device: "mobile" },
    ]);
    expect(findSlowdowns(days)).toEqual([]);
  });

  it("names the device that the slowdown is in", () => {
    const days = daysOf(35, (day) => [
      { lcp: 1800, count: 10 },
      { lcp: day >= 28 ? 6000 : 1800, count: 10, device: "mobile" },
    ]);
    expect(findSlowdowns(days)[0]!.segment).toEqual({
      by: "device",
      name: "mobile",
    });
  });
});

describe("followSlowdowns", () => {
  it("tells once, for the site, and sees it recover", () => {
    const { insights, changes } = follow(daysOf(70, slowerFrom(35, 45)));
    expect(insights).toHaveLength(1);
    expect(insights[0]).toMatchObject({
      family: "performance",
      status: "recovered",
    });
    expect(insights[0]!.signals[0]!.name).toBe("");
    expect(changes.map(([, kind]) => kind)).toEqual(["new", "recovered"]);
  });

  it("takes a slowdown that stays for how the site is", () => {
    const { insights, changes } = follow(daysOf(90, slowerFrom(35)));
    expect(insights).toHaveLength(1);
    expect(insights[0]!.status).toBe("level");
    expect(changes.map(([, kind]) => kind)).toEqual(["new", "level"]);
  });

  it("tells of what is still slow next to what is not measured", () => {
    const signal = {
      name: "",
      window: "week",
      value: 5000,
      expected: 1800,
      change: 1.8,
      strong: false,
      day: 28,
    } as const;
    const insights: InsightRecord[] = [
      {
        id: "a",
        family: "performance",
        direction: "down",
        status: "open",
        important: false,
        startDay: 0,
        lastDay: 28,
        // Nothing measured INP.
        signals: [
          { ...signal, metric: "inp" },
          { ...signal, metric: "lcp" },
        ],
        peak: 1.8,
        automated: false,
        weekly: true,
        rebased: false,
        handling: null,
        handledPeak: null,
      },
    ];
    const changes: string[] = [];
    followSlowdowns({
      days: daysOf(60, () => [{ lcp: 5000 }]),
      insights,
      newPages: 0,
      createId: () => "b",
      log: (_, kind) => changes.push(kind),
    });
    expect(insights[0]!.status).toBe("level");
    expect(changes).toEqual(["level"]);
  });

  it("does not call usual what can no longer be measured", () => {
    const { insights, changes } = follow(
      daysOf(75, (day) => [
        { lcp: day >= 35 ? 5000 : 1800, count: day >= 45 ? 1 : 20 },
      ]),
    );
    expect(insights[0]!.status).toBe("level");
    expect(changes.map(([, kind]) => kind)).toEqual(["new"]);
  });

  it("gives a slow page a card of its own", () => {
    const { insights } = follow(
      daysOf(45, (day) => [
        { lcp: 1800, count: 60 },
        { lcp: day >= 35 ? 6000 : 1800, count: 10, page: "/docs" },
      ]),
    );
    expect(insights.map(({ signals }) => signals[0]!.name)).toEqual(["/docs"]);
  });
});
