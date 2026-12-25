import { describe, expect, it } from "vitest";

import type { InsightCounts, InsightDay } from "@/lib/insights/day-summary";
import {
  detectInsights,
  detectTrends,
  type InsightFinding,
  looksAutomated,
} from "@/lib/insights/detect";

const WEEKDAY_VISITORS = [60, 62, 58, 61, 59, 40, 38];
const VISITOR = JSON.stringify(["Chrome", "Windows", "DE", "Europe/Berlin"]);
const BOT = JSON.stringify(["Chrome", "Linux", "US", "America/New_York"]);

type DayChange = Partial<Omit<InsightDay, "counts" | "day">> & {
  counts?: Partial<Record<keyof InsightDay["counts"], InsightCounts>>;
};

/** An ordinary day; the counts vary a little, but never by chance. */
function ordinaryDay(day: number, change: DayChange = {}): InsightDay {
  const visitors =
    change.visitors ?? WEEKDAY_VISITORS[day % 7]! + ((day * 5) % 7) - 3;
  const google = Math.round(visitors * 0.6);
  const { counts, ...rest } = change;
  return {
    day,
    visitors,
    visits: visitors * 2,
    sessions: visitors,
    bounces: Math.round(visitors * 0.5),
    durationMs: visitors * 60_000,
    clients: { [VISITOR]: visitors },
    goals: {},
    ...rest,
    counts: {
      source: { "google.com": google, "": visitors - google },
      page: { "/": visitors, "/docs": Math.round(visitors / 3) },
      country: { DE: visitors },
      campaign: {},
      event: { signup: 14 + (day % 3) },
      ...counts,
    },
  };
}

const FIRST_DAY = 20_454;
function site(
  length: number,
  changes: (fromEnd: number) => DayChange | undefined = () => undefined,
): InsightDay[] {
  return Array.from({ length }, (_, index) =>
    ordinaryDay(FIRST_DAY + index, changes(length - 1 - index)),
  );
}

const summary = (findings: readonly InsightFinding[]) =>
  findings.map(({ family, direction, lead, important }) => ({
    family,
    direction,
    lead: `${lead.metric}:${lead.name}:${lead.window}`,
    important,
  }));

describe("detectInsights", () => {
  it("finds nothing on ordinary days, and needs 35 days", () => {
    for (let length = 1; length <= 120; length += 1)
      expect(detectInsights(site(length))).toEqual([]);

    const spike = (fromEnd: number) =>
      fromEnd === 0 ? { visitors: 400 } : undefined;
    expect(detectInsights(site(34, spike))).toEqual([]);
    expect(detectInsights(site(35, spike))).toHaveLength(1);
    // Days before the first visit are no history.
    const empty = {
      visitors: 0,
      counts: { source: {}, page: {}, country: {}, event: {} },
    };
    expect(
      detectInsights(site(80, (n) => (n >= 34 ? empty : spike(n)))),
    ).toEqual([]);
  });

  it("reports a spike once, with what it came from", () => {
    const spike: DayChange = {
      visitors: 240,
      counts: {
        source: { "google.com": 36, "": 24, "news.example": 180 },
        page: { "/": 60, "/docs": 20, "/launch": 180 },
      },
    };
    const [finding, ...others] = detectInsights(
      site(80, (n) => (n === 0 ? spike : undefined)),
    );
    expect(others).toEqual([]);
    expect(summary([finding!])).toEqual([
      {
        family: "traffic",
        direction: "up",
        lead: "visitors::day",
        important: true,
      },
    ]);
    expect(
      finding!.signals.map(({ metric, name }) => `${metric}:${name}`),
    ).toEqual(expect.arrayContaining(["source:news.example", "page:/launch"]));
    expect(finding!.size).toBeGreaterThan(150);

    // Its echo in the last 7 days is not a second change.
    for (const age of [1, 3, 6])
      expect(
        detectInsights(site(80, (n) => (n === age ? spike : undefined))),
      ).toEqual([]);
  });

  it("finds a small change once it lasted for days", () => {
    const more = (fromEnd: number) => (days: number) =>
      fromEnd < days
        ? {
            visitors: Math.round(
              1.5 * ordinaryDay(FIRST_DAY + 79 - fromEnd).visitors,
            ),
          }
        : undefined;
    const findings = detectInsights(site(80, (n) => more(n)(7)));
    expect(summary(findings)).toMatchObject([
      { family: "traffic", direction: "up", important: false },
    ]);
  });

  it("scales the time before a level that became normal", () => {
    const days = site(80, (n) =>
      n < 5 ? { visitors: 3 * ordinaryDay(FIRST_DAY + 79 - n).visitors } : {},
    );
    expect(detectInsights(days)).toHaveLength(1);
    const since = FIRST_DAY + 80 - 5;
    const level = (
      metric: "visitors" | "source" | "page" | "country",
      name = "",
    ) => ({ metric, name, since, factor: 3 });
    expect(
      detectInsights(days, [
        level("visitors"),
        level("source"),
        level("source", "google.com"),
        level("page", "/"),
        level("page", "/docs"),
        level("country", "DE"),
      ]),
    ).toEqual([]);
  });

  it("tells a source that grew from the whole site", () => {
    const visitors = ordinaryDay(FIRST_DAY + 79).visitors;
    const findings = detectInsights(
      site(80, (n) =>
        n === 0
          ? { counts: { source: { "": visitors - 30, "blog.example": 30 } } }
          : undefined,
      ),
    );
    expect(summary(findings)).toEqual(
      expect.arrayContaining([
        {
          family: "traffic",
          direction: "up",
          lead: "source:blog.example:day",
          important: true,
        },
        {
          family: "traffic",
          direction: "down",
          lead: "source:google.com:day",
          important: true,
        },
      ]),
    );
    expect(findings).toHaveLength(2);
  });

  it("finds events that stop or multiply, but not new ones", () => {
    const events = (event: InsightCounts) =>
      detectInsights(site(80, (n) => (n === 0 ? { counts: { event } } : {})));
    expect(summary(events({}))).toEqual([
      {
        family: "event",
        direction: "down",
        lead: "event:signup:day",
        important: false,
      },
    ]);
    expect(summary(events({ signup: 90 }))).toEqual([
      {
        family: "event",
        direction: "up",
        lead: "event:signup:day",
        important: true,
      },
    ]);
    expect(events({ signup: 15, added_today: 300 })).toEqual([]);
  });

  it("reports missing data instead of all that follows from it", () => {
    const stopped = detectInsights(
      site(80, (n) =>
        n === 0
          ? {
              visitors: 0,
              counts: { source: {}, page: {}, country: {}, event: {} },
            }
          : undefined,
      ),
    );
    expect(summary(stopped)).toEqual([
      {
        family: "stopped",
        direction: "down",
        lead: "stopped::day",
        important: true,
      },
    ]);

    const visitors = ordinaryDay(FIRST_DAY + 79).visitors;
    const withoutCountry = detectInsights(
      site(80, (n) =>
        n === 0 ? { counts: { country: { "": visitors } } } : undefined,
      ),
    );
    expect(summary(withoutCountry)).toEqual([
      {
        family: "unknownCountry",
        direction: "up",
        lead: "unknownCountry::day",
        important: true,
      },
    ]);
    expect(withoutCountry[0]!.lead).toMatchObject({ value: 100, expected: 0 });
  });

  it("finds changed behaviour, and adds it to a change of the visitors", () => {
    const quality = (visitors?: number) =>
      detectInsights(
        site(80, (n) => {
          if (n > 0) return undefined;
          const count = visitors ?? ordinaryDay(FIRST_DAY + 79).visitors;
          return {
            visitors: count,
            sessions: count,
            bounces: Math.round(0.95 * count),
            durationMs: 5000 * count,
          };
        }),
      );
    // Day 79 of the made-up site has enough sessions to judge.
    expect(summary(quality(60))).toEqual([
      {
        family: "quality",
        direction: "down",
        lead: expect.stringMatching(/^(bounceRate|duration)::day$/),
        important: false,
      },
    ]);
    const spike = quality(400);
    expect(spike).toHaveLength(1);
    expect(spike[0]!.family).toBe("traffic");
    expect(spike[0]!.signals.map(({ metric }) => metric)).toEqual(
      expect.arrayContaining(["visitors", "bounceRate", "duration"]),
    );
  });

  it("ignores a longer visit that is still only a few seconds", () => {
    const seconds = (value: number) => ({
      sessions: 70,
      bounces: 35,
      durationMs: value * 70_000,
    });
    expect(detectInsights(site(80, (n) => seconds(n === 0 ? 8 : 1)))).toEqual(
      [],
    );
    expect(
      summary(detectInsights(site(80, (n) => seconds(n === 0 ? 40 : 1)))),
    ).toMatchObject([{ family: "quality", direction: "up" }]);
  });

  it("judges goals by the rate and by the number of conversions", () => {
    const goal = (now: (visitors: number) => [number, number]) =>
      detectInsights(
        site(80, (n) => {
          const { visitors } = ordinaryDay(FIRST_DAY + 79 - n);
          const [count, converted] =
            n < 7 ? now(visitors) : [visitors, 6 + (n % 3)];
          return { goals: { "goal-1": { visitors: count, converted } } };
        }),
      );
    expect(summary(goal((visitors) => [visitors, 0]))).toEqual([
      {
        family: "goal",
        direction: "down",
        lead: "goal:goal-1:week",
        important: true,
      },
    ]);
    expect(summary(goal((visitors) => [visitors, 20]))).toMatchObject([
      { family: "goal", direction: "up" },
    ]);
    // Ten times the visitors who do nothing: the goal did not get worse.
    expect(goal((visitors) => [10 * visitors, 7])).toEqual([]);
    expect(goal((visitors) => [100 * visitors, 7])).toEqual([]);
    expect(goal((visitors) => [visitors, 7])).toEqual([]);
  });

  it("sees a rate below one percent, but not in half a week", () => {
    const rare = (counted: number) =>
      detectInsights(
        site(80, (n): DayChange => ({
          visitors: 2000,
          goals:
            n > 0 && n < 7 && n >= counted
              ? {}
              : {
                  rare: { visitors: 2000, converted: n < 7 ? 0 : 9 + (n % 3) },
                },
        })),
      ).filter(({ family }) => family === "goal");
    expect(summary(rare(7))).toMatchObject([
      { direction: "down", important: true },
    ]);
    expect(rare(7)[0]!.lead.change).toBe(-1);
    expect(rare(3).flatMap(({ signals }) => signals)).not.toContainEqual(
      expect.objectContaining({ window: "week" }),
    );
  });

  it("does not take a name that was not kept for one that stopped", () => {
    const many = (amount: number, length: number) =>
      Object.fromEntries(
        Array.from({ length }, (_, index) => [`other-${index}`, amount]),
      );
    const events = (now: InsightCounts) =>
      detectInsights(
        site(80, (n) => ({
          counts: { event: n === 0 ? now : { ...many(99, 199), steady: 100 } },
        })),
      ).flatMap(({ signals }) => signals.map(({ name }) => name));
    expect(events(many(101, 200))).not.toContain("steady");
    expect(events(many(101, 199))).toContain("steady");
  });

  it("reads names that are also properties of every object", () => {
    const days = site(80, (n) =>
      n === 0
        ? { counts: { campaign: { constructor: 40, toString: 5 } } }
        : undefined,
    );
    expect(detectInsights(days)[0]!.lead).toMatchObject({
      metric: "campaign",
      name: "constructor",
      expected: 0,
    });
  });
});

describe("looksAutomated", () => {
  const spike = (change: DayChange) =>
    site(40, (n) =>
      n === 0 ? { visitors: 260, sessions: 260, ...change } : {},
    );

  it("recognizes growth of one kind that leaves after one page", () => {
    expect(
      looksAutomated(
        spike({ bounces: 240, clients: { [VISITOR]: 60, [BOT]: 200 } }),
      ),
    ).toBe(true);
    // Real visitors of the same kind look around.
    expect(
      looksAutomated(
        spike({ bounces: 130, clients: { [VISITOR]: 60, [BOT]: 200 } }),
      ),
    ).toBe(false);
    // Fewer visitors of another kind do not hide what grew.
    const other = JSON.stringify(["Safari", "iOS", "DE", "Europe/Berlin"]);
    expect(
      looksAutomated(
        site(40, (n) => ({
          sessions: n === 0 ? 260 : 60,
          bounces: n === 0 ? 240 : 30,
          clients:
            n === 0
              ? { [VISITOR]: 1, [other]: 1, [BOT]: 200 }
              : { [VISITOR]: 100, [other]: 100 },
        })),
      ),
    ).toBe(true);
    const kinds = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`kind-${index}`, 13]),
    );
    expect(looksAutomated(spike({ bounces: 240, clients: kinds }))).toBe(false);
  });

  it("does not suspect a site that always looks like this", () => {
    const days = site(40, (n) => ({
      visitors: n === 0 ? 260 : 60,
      sessions: n === 0 ? 260 : 60,
      bounces: n === 0 ? 240 : 56,
    }));
    expect(looksAutomated(days)).toBe(false);
  });

  it("needs growth and something to compare with", () => {
    expect(looksAutomated([])).toBe(false);
    expect(looksAutomated(site(1))).toBe(false);
    expect(looksAutomated(site(40))).toBe(false);
  });
});

describe("detectTrends", () => {
  it("finds a change that every week confirms", () => {
    const slower = site(70, (n) => (n < 28 ? { visitors: 30 } : undefined));
    expect(detectTrends(slower)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metric: "visitors",
          direction: "down",
          value: 840,
        }),
        expect.objectContaining({ metric: "source", name: "google.com" }),
      ]),
    );
    const faster = site(70, (n) => (n < 28 ? { visitors: 120 } : undefined));
    expect(detectTrends(faster)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ metric: "visitors", direction: "up" }),
      ]),
    );
  });

  it("ignores one spike, a steady site and a short history", () => {
    expect(
      detectTrends(site(70, (n) => (n === 3 ? { visitors: 2000 } : {}))),
    ).toEqual([]);
    expect(detectTrends(site(70))).toEqual([]);
    expect(
      detectTrends(site(55, (n) => (n < 28 ? { visitors: 120 } : undefined))),
    ).toEqual([]);
  });
});
