import { describe, expect, it } from "vitest";

import type { InsightDay } from "@/lib/insights/day-summary";
import { detectInsights, type InsightLevel } from "@/lib/insights/detect";
import {
  analyzeInsightDays,
  insightDayValue,
  type InsightHandling,
  type InsightRecord,
} from "@/lib/insights/lifecycle";

import { type DayChange, FIRST_DAY, site } from "./fixtures";

/** Analyzes `days` from the 36th on, in runs of `step` days. */
function follow(days: readonly InsightDay[], step = days.length) {
  let insights: InsightRecord[] = [];
  let levels: InsightLevel[] = [];
  const log: string[] = [];
  let id = 0;
  for (let first = 35; first < days.length; first += step) {
    const result = analyzeInsightDays({
      days: days.slice(0, first + step),
      firstDay: days[first]!.day,
      insights,
      levels,
      createId: () => `insight-${(id += 1)}`,
    });
    ({ insights, levels } = result);
    for (const { insightId, kind, day, lead } of result.changes)
      log.push(
        `${insightId} ${kind} ${day - FIRST_DAY}${lead ? ` ${Math.round(lead.value)}` : ""}`,
      );
  }
  return { insights, levels, log };
}

/** Day by day; the team decides after the day with this number. */
function decide(
  days: readonly InsightDay[],
  decidedOn: number,
  handling: InsightHandling,
) {
  let insights: InsightRecord[] = [];
  let levels: InsightLevel[] = [];
  const log: string[] = [];
  let id = 0;
  for (let index = 35; index < days.length; index += 1) {
    const result = analyzeInsightDays({
      days: days.slice(0, index + 1),
      firstDay: days[index]!.day,
      insights,
      levels,
      createId: () => `insight-${(id += 1)}`,
    });
    ({ insights, levels } = result);
    for (const { insightId, kind, day, handled } of result.changes)
      log.push(
        `${insightId} ${kind} ${day - FIRST_DAY}${handled ? " handled" : ""}`,
      );
    if (index === decidedOn)
      insights = insights.map((insight) => ({
        ...insight,
        handling,
        handledPeak: insight.peak,
      }));
  }
  return { insights, levels, log };
}

/** 80 days of history and then the given visitors per day. */
const then = (visitors: readonly (number | null)[], rest: DayChange = {}) =>
  site(80 + visitors.length, (fromEnd) => {
    const value = visitors[visitors.length - 1 - fromEnd];
    return value == null ? undefined : { visitors: value, ...rest };
  });
const usual = (length: number) => Array<null>(length).fill(null);

describe("what the team decided", () => {
  const high = (length: number, value = 300) =>
    Array.from({ length }, (_, index) => value + (index % 5));

  it("is kept for an ignored change, but not when it doubles", () => {
    const same = decide(then([...high(4), ...usual(12)]), 80, "ignored");
    expect(same.log).toEqual([
      "insight-1 new 80",
      expect.stringMatching(/^insight-1 recovered \d+ handled$/u),
    ]);
    expect(same.insights).toMatchObject([{ handling: "ignored" }]);
    const grown = decide(then([...high(3), 900, ...usual(3)]), 80, "ignored");
    expect(grown.log).toEqual(["insight-1 new 80", "insight-1 bigger 83"]);
    expect(grown.insights).toMatchObject([{ handling: null }]);
  });

  it("compares with the size at that time, not with the day before", () => {
    // Each day grows by less than half.
    const { log } = decide(
      then([300, 400, 540, 740, ...usual(3)]),
      80,
      "ignored",
    );
    expect(log[1]).toBe("insight-1 bigger 82");
  });

  it("compares a later decision with the size it was about", () => {
    const days = then([300, 480, 510]);
    const until = (count: number, insights: InsightRecord[]) =>
      analyzeInsightDays({
        days: days.slice(0, count),
        firstDay: days[count - 1]!.day,
        insights,
        levels: [],
        createId: () => "insight",
      }).insights;
    const decided = (insights: InsightRecord[]) =>
      insights.map((insight) => ({
        ...insight,
        handling: "normal" as const,
        handledPeak: insight.peak,
      }));
    const grown = until(82, decided(until(81, [])));
    expect(grown).toMatchObject([{ handling: "normal" }]);
    expect(grown[0]!.peak).toBeGreaterThan(grown[0]!.handledPeak!);
    // Taken back and decided again.
    expect(until(83, decided(grown))).toMatchObject([
      { handling: "normal", handledPeak: grown[0]!.peak },
    ]);
  });

  it("is asked again when a first main source appears", () => {
    // Many small sources, and then one that brings half of the visitors.
    const days = site(82, (fromEnd) =>
      fromEnd === 1
        ? { visitors: 300 }
        : fromEnd === 0
          ? { visitors: 300, counts: { source: { "new.example": 200 } } }
          : undefined,
    );
    const { insights, log } = decide(days, 80, "ignored");
    expect(log).toContain("insight-1 cause 81");
    expect(insights[0]).toMatchObject({ handling: null, handledPeak: null });
  });

  it("does not tell a normal change again the day after", () => {
    const { insights, log } = decide(
      then([...high(5), ...usual(20)]),
      80,
      "normal",
    );
    expect(log).toEqual(["insight-1 new 80", "insight-1 recovered 86 handled"]);
    expect(insights).toHaveLength(1);
  });

  it("moves the usual level after a steady week, not after two", () => {
    const { insights, levels, log } = decide(then(high(20)), 82, "normal");
    expect(log).toEqual(["insight-1 new 80", "insight-1 level 87 handled"]);
    expect(insights).toMatchObject([{ status: "level", rebased: true }]);
    expect(levels[0]).toMatchObject({
      metric: "visitors",
      since: FIRST_DAY + 80,
    });
  });

  it("keeps normal days out of what is usual", () => {
    // Without the decision ten high days raise what is usual afterwards.
    const days = then([...high(6), ...usual(4), 300]);
    const expectedOn = (handling: InsightHandling | null) => {
      const { signals } = detectInsights(
        days,
        [],
        handling
          ? [
              {
                family: "traffic",
                names: [],
                from: FIRST_DAY + 80,
                to: FIRST_DAY + 85,
              },
            ]
          : [],
      )[0]!;
      return signals.find(({ metric }) => metric === "visitors")!.expected;
    };
    expect(expectedOn("normal")).toBeLessThan(expectedOn(null));

    // Nor do they hide what is small next to them.
    const quiet = site(90, (fromEnd) =>
      fromEnd >= 4 && fromEnd <= 9
        ? { visitors: 40_000 }
        : fromEnd === 0
          ? { counts: { source: { "new.example": 80 } } }
          : undefined,
    );
    const names = (from: number) =>
      detectInsights(
        quiet,
        [],
        [{ family: "traffic", names: [], from, to: FIRST_DAY + 85 }],
      ).flatMap(({ signals }) => signals.map(({ name }) => name));
    expect(names(FIRST_DAY + 85)).not.toContain("new.example");
    expect(names(FIRST_DAY + 80)).toContain("new.example");
  });
});

describe("analyzeInsightDays", () => {
  it("tells one spike once and that it went back", () => {
    const days = then([400, ...usual(12)]);
    const { insights, levels, log } = follow(days);
    expect(log).toEqual(["insight-1 new 80 400", "insight-1 recovered 82"]);
    expect(insights).toMatchObject([
      {
        family: "traffic",
        direction: "up",
        status: "recovered",
        important: true,
        startDay: FIRST_DAY + 80,
        lastDay: FIRST_DAY + 80,
        weekly: false,
        rebased: false,
      },
    ]);
    expect(insights[0]!.signals[0]).toMatchObject({
      metric: "visitors",
      value: 400,
      day: FIRST_DAY + 80,
    });
    expect(levels).toEqual([]);
  });

  it("finds the same however many days it looks at together", () => {
    const days = then([130, 400, ...usual(5), 380, ...usual(12), 5, 4]);
    expect(follow(days, 1)).toEqual(follow(days));
    expect(follow(days, 3)).toEqual(follow(days));
  });

  it("tells a much bigger day within a small change", () => {
    const { insights, log } = follow(then([130, 135, 600, ...usual(3)]));
    expect(log.slice(0, 2)).toEqual([
      "insight-1 new 80 130",
      "insight-1 bigger 82 600",
    ]);
    expect(insights).toHaveLength(1);
    expect(insights[0]).toMatchObject({ important: true });
    expect(insights[0]!.signals[0]).toMatchObject({ value: 600 });
  });

  it("tells that a change becomes important also when it grows", () => {
    // For those who have not heard of it because it was small.
    expect(follow(then([110, 600])).log).toEqual([
      "insight-1 new 80 110",
      "insight-1 bigger 81 600",
      "insight-1 important 81 600",
    ]);
  });

  it("tells when a change becomes important without growing twofold", () => {
    const { log } = follow(then([110, 122, 124, 126, 128]));
    const kinds = log.map((line) => line.split(" ")[1]);
    expect(kinds).toEqual(["new", "important"]);
  });

  it("tells another source behind a change that goes on", () => {
    const from = (source: string) => ({
      visitors: 300,
      counts: { source: { "google.com": 38, "": 22, [source]: 240 } },
    });
    const days = site(84, (fromEnd) =>
      fromEnd > 3
        ? undefined
        : fromEnd > 1
          ? from("a.example")
          : from("b.example"),
    );
    const { insights, log } = follow(days);
    expect(log).toEqual([
      "insight-1 new 80 300",
      // What the source brought, not all visitors.
      "insight-1 cause 82 240",
    ]);
    expect(insights[0]!.signals.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["a.example", "b.example"]),
    );
  });

  it("goes on with a change that comes back within a week", () => {
    const { log } = follow(then([400, ...usual(6), 380, ...usual(3)]));
    expect(log).toEqual([
      "insight-1 new 80 400",
      "insight-1 recovered 82",
      "insight-1 returned 87 380",
      "insight-1 recovered 89",
    ]);
    // The first spike does not hide the second for the next four weeks.
    const later = follow(then([400, ...usual(12), 380, ...usual(3)]));
    expect(later.insights.map(({ id }) => id)).toEqual([
      "insight-1",
      "insight-2",
    ]);
  });

  it("does not take the end of a rise for a loss", () => {
    const { insights } = follow(then([...Array(9).fill(260), ...usual(14)]));
    expect(insights.map(({ direction }) => direction)).toEqual(["up"]);
  });

  it("turns two steady weeks into the usual level", () => {
    const high = Array.from({ length: 30 }, (_, index) => 300 + (index % 5));
    const { insights, levels, log } = follow(then(high));
    expect(log).toEqual(["insight-1 new 80 300", "insight-1 level 94"]);
    expect(insights).toMatchObject([{ status: "level", rebased: true }]);
    const visitors = levels.find(({ metric }) => metric === "visitors")!;
    expect(visitors.since).toBe(FIRST_DAY + 80);
    expect(visitors.factor).toBeGreaterThan(2);
    expect(levels.map(({ metric }) => metric)).toContain("source");

    // From there on, twice as many again is something new.
    const again = follow(then([...high, 900]));
    expect(again.log.at(-1)).toBe("insight-2 new 110 900");
  });

  it("does not call a change over that has only become usual", () => {
    // Too restless for a new level, but it never goes back.
    const restless = Array.from(
      { length: 24 },
      (_, index) => [90, 210, 130, 260, 100, 230, 140][index % 7]!,
    );
    const { insights, log } = follow(then(restless));
    expect(log.some((line) => line.includes("recovered"))).toBe(false);
    expect(insights.every(({ status }) => status !== "recovered")).toBe(true);
  });

  it("tells a small change that stays from one that went back", () => {
    const rate = (length: number, bounces: (fromEnd: number) => number) =>
      follow(
        site(length, (fromEnd) => ({
          visitors: 1000,
          bounces: bounces(fromEnd) + ((fromEnd * 7) % 11),
        })),
      ).insights.filter(({ family }) => family === "quality");
    // From 60 to 71 percent, for good.
    const [stays] = rate(100, (fromEnd) => (fromEnd < 20 ? 710 : 600));
    expect(stays).toMatchObject({ status: "level" });
    const [back] = rate(100, (fromEnd) =>
      fromEnd < 20 && fromEnd > 16 ? 710 : 600,
    );
    expect(back).toMatchObject({ status: "recovered" });
  });

  it("scales only the days before a level when a second one follows", () => {
    const steady = (value: number, length: number) =>
      Array.from({ length }, (_, index) => value + (index % 5));
    const { levels } = follow(then([...steady(300, 45), ...steady(1200, 20)]));
    const factors = levels
      .filter(({ metric }) => metric === "visitors")
      .map(({ factor }) => factor);
    expect(factors).toHaveLength(2);
    expect(factors[1]).toBeGreaterThan(3.8);
    expect(factors[1]).toBeLessThan(4.2);
  });

  it("follows events of a steady rise as well", () => {
    const days = site(110, (fromEnd) =>
      fromEnd < 25 ? { counts: { event: { signup: 90 } } } : undefined,
    );
    const { insights, levels } = follow(days);
    expect(insights).toMatchObject([
      { family: "event", status: "level", rebased: true },
    ]);
    expect(levels).toMatchObject([{ metric: "event", name: "signup" }]);
  });

  it("tells missing data and that it is still missing", () => {
    const { insights, log } = follow(then(Array(40).fill(0)));
    expect(log[0]).toBe("insight-1 new 80 0");
    expect(insights[0]).toMatchObject({ family: "stopped", important: true });
    expect(log.filter((line) => line.includes("recovered"))).toEqual([]);

    const back = follow(then([0, 0, ...usual(4)]));
    expect(back.log).toEqual(["insight-1 new 80 0", "insight-1 recovered 83"]);
  });

  it("marks growth that looks automated", () => {
    const bots = JSON.stringify(["Chrome", "Linux", "US", "UTC"]);
    const { insights } = follow(
      then([400], { bounces: 380, clients: { [bots]: 400 } }),
    );
    expect(insights).toMatchObject([{ automated: true, status: "open" }]);
  });

  it("tells a trend once, and not after a change of the same kind", () => {
    // Slow enough that no single day or week stands out.
    const growing = site(150, (fromEnd) => ({
      visitors: Math.round(200 * 1.01 ** (149 - fromEnd)),
    }));
    const { insights } = follow(growing);
    const trends = insights.filter(({ family }) => family === "trend");
    expect(trends.length).toBeGreaterThan(0);
    expect(trends[0]).toMatchObject({
      direction: "up",
      status: "trend",
      important: false,
    });
    expect(trends[0]!.signals[0]).toMatchObject({
      metric: "visitors",
      window: "month",
    });
    trends.slice(1).forEach(({ startDay }, index) => {
      expect(startDay - trends[index]!.startDay).toBeGreaterThanOrEqual(28);
    });
  });

  it("tells a trend of AI visitors beside a change of all traffic", () => {
    const days = site(150, (fromEnd) => ({
      ai: fromEnd < 40 ? 5 : 0,
      // All traffic jumps shortly before, and stays.
      ...(fromEnd < 40 ? { visitors: 400 } : {}),
    }));
    const { insights } = follow(days);
    expect(insights.some(({ family }) => family === "traffic")).toBe(true);
    const trends = insights.filter(
      ({ signals }) => signals[0]!.metric === "ai",
    );
    expect(trends).toHaveLength(1);
    expect(trends[0]).toMatchObject({ family: "trend", direction: "up" });
    expect(trends[0]!.signals).toHaveLength(1);
  });

  it("forgets levels that no longer scale any day", () => {
    const level = (since: number): InsightLevel => ({
      metric: "visitors",
      name: "",
      since,
      factor: 2,
    });
    const days = site(40);
    const { levels } = analyzeInsightDays({
      days,
      firstDay: days.at(-1)!.day,
      insights: [],
      levels: [level(FIRST_DAY - 5), level(FIRST_DAY + 5)],
      createId: () => "x",
    });
    expect(levels).toEqual([level(FIRST_DAY + 5)]);
  });
});

describe("the days around a change", () => {
  it("are kept with it, from four weeks before to one week after", () => {
    const days = then([400, ...usual(12)]);
    const [{ series, startDay }] = follow(days, 1).insights as [InsightRecord];
    expect(series!.first).toBe(startDay - 28);
    expect(series!.values).toHaveLength(28 + 1 + 7);
    expect(series!.values[28]).toBe(400);
    // The same as when all days are looked at together.
    expect(follow(days).insights[0]!.series).toEqual(series);
  });

  it("stay when the counted days are gone", () => {
    const { insights, levels } = follow(then([400, ...usual(12)]));
    const later = site(200);
    const { insights: after } = analyzeInsightDays({
      days: later.slice(150),
      firstDay: later.at(-1)!.day,
      insights,
      levels,
      createId: () => "later",
    });
    expect(after[0]!.series).toEqual(insights[0]!.series);
  });
});

describe("insightDayValue", () => {
  const [day] = site(1, () => ({
    visitors: 40,
    sessions: 20,
    bounces: 5,
    durationMs: 600_000,
    goals: { bought: { visitors: 40, converted: 2 } },
    counts: { country: { "": 10, DE: 30 } },
  }));
  const signal = (metric: string, name = "") =>
    ({ metric, name }) as Parameters<typeof insightDayValue>[1];

  it("reads what a signal counts", () => {
    expect(insightDayValue(day!, signal("visitors"))).toBe(40);
    expect(insightDayValue(day!, signal("stopped"))).toBe(40);
    expect(insightDayValue(day!, signal("country", "DE"))).toBe(30);
    expect(insightDayValue(day!, signal("bounceRate"))).toBe(25);
    expect(insightDayValue(day!, signal("duration"))).toBe(30);
    expect(insightDayValue(day!, signal("goal", "bought"))).toBe(5);
    expect(insightDayValue(day!, signal("unknownCountry"))).toBe(25);
  });

  it("knows no share of nothing", () => {
    const [empty] = site(1, () => ({ visitors: 0 }));
    expect(insightDayValue(empty!, signal("bounceRate"))).toBeNull();
    expect(insightDayValue(empty!, signal("unknownCountry"))).toBeNull();
    expect(insightDayValue(day!, signal("goal", "gone"))).toBeNull();
    expect(insightDayValue(empty!, signal("visitors"))).toBe(0);
  });
});
