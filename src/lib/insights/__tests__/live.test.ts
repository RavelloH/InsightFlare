import { describe, expect, it } from "vitest";

import { insightHourBars } from "@/lib/insights/bars";
import type { InsightSignal } from "@/lib/insights/detect";
import {
  analyzeInsightDays,
  type InsightRecord,
} from "@/lib/insights/lifecycle";
import {
  detectSilence,
  detectSpike,
  followLiveInsights,
  HOUR_MS,
  type LiveDay,
  WindowCounter,
} from "@/lib/insights/live";

import { FIRST_DAY, site } from "./fixtures";

const DAY_MS = 24 * HOUR_MS;
const TODAY = 20_500;
const NOW = TODAY * DAY_MS + 12 * HOUR_MS;

/** A visitor of their own at every given minute of a day. */
function dayWith(day: number, minutes: readonly number[]): LiveDay {
  const start = day * DAY_MS;
  const counter = new WindowCounter(start, start + DAY_MS);
  minutes.forEach((minute, index) =>
    counter.add(start + minute * 60_000, `visitor-${index}`),
  );
  return { day, windows: counter.windows() };
}
/** Four weeks with a visitor every so many minutes. */
const history = (every: number, until = TODAY) =>
  Array.from({ length: 28 }, (_, index) =>
    dayWith(
      until - 28 + index,
      Array.from(
        { length: Math.floor(1440 / every) },
        (_unused, step) => step * every,
      ),
    ),
  );

describe("windows of a day", () => {
  it("counts a visitor once in every window", () => {
    const start = 10 * DAY_MS;
    const counter = new WindowCounter(start, start + DAY_MS);
    counter.add(start - 2.6 * HOUR_MS, "evening");
    counter.add(start + 0.1 * HOUR_MS, "first");
    counter.add(start + 0.7 * HOUR_MS, "first");
    counter.add(start + 0.8 * HOUR_MS, "second");
    counter.add(start + 23.9 * HOUR_MS, "last");
    const { one, three, first, last, gap } = counter.windows();
    expect(one).toHaveLength(48);
    expect(one.slice(0, 5)).toEqual([1, 2, 2, 0, 0]);
    // Whoever came in the evening before is in the first windows only.
    expect(three.slice(0, 9)).toEqual([1, 2, 2, 2, 2, 2, 2, 0, 0]);
    expect([one[47], three[47]]).toEqual([1, 1]);
    expect(first).toBe(start + 0.1 * HOUR_MS);
    expect(last).toBe(start + 23.9 * HOUR_MS);
    expect(gap).toBeCloseTo(23.1 * HOUR_MS, 3);
  });

  it("keeps the evening before out of the hours of the day", () => {
    const counter = new WindowCounter(DAY_MS, 2 * DAY_MS);
    counter.add(DAY_MS - HOUR_MS, "evening");
    const windows = counter.windows();
    expect(windows.three.slice(0, 5)).toEqual([1, 1, 1, 1, 0]);
    expect(windows).toMatchObject({ first: null, last: null, gap: 0 });
  });
});

describe("sudden rises", () => {
  const moment = { day: TODAY, slot: 23, slots: 48 };
  it("needs far more visitors than usual, and not only a few", () => {
    const days = history(30);
    // Two in an hour and six in three are usual.
    expect(detectSpike({ one: 40, three: 45 }, moment, days)).toMatchObject({
      metric: "visitors",
      window: "hours",
      value: 45,
      hours: 3,
    });
    expect(detectSpike({ one: 40, three: 41 }, moment, days)).toMatchObject({
      value: 40,
      hours: 1,
    });
    expect(detectSpike({ one: 19, three: 19 }, moment, days)).toBeNull();
    expect(detectSpike({ one: 5, three: 24 }, moment, days)).toBeNull();
  });

  it("is quiet when it is less than three times as many", () => {
    // 60 in an hour, 180 in three.
    expect(
      detectSpike({ one: 150, three: 400 }, moment, history(1)),
    ).toBeNull();
    expect(
      detectSpike({ one: 200, three: 400 }, moment, history(1)),
    ).toMatchObject({ hours: 1, value: 200 });
  });

  it("compares the same time when clocks have changed", () => {
    // Nobody comes before 22:00, and then somebody every minute.
    const evening = Array.from({ length: 120 }, (_, step) => 1320 + step);
    const days = Array.from({ length: 28 }, (_, index) =>
      dayWith(TODAY - 28 + index, evening),
    );
    const counts = { one: 60, three: 90 };
    // 23:30 of a day with 25 hours, and of one with 23.
    for (const slots of [50, 46])
      expect(
        detectSpike(counts, { day: TODAY, slot: slots - 1, slots }, days),
      ).toBeNull();
    // The same number is a lot at 20:00.
    expect(
      detectSpike(counts, { day: TODAY, slot: 41, slots: 50 }, days),
    ).not.toBeNull();
    expect(
      detectSpike(counts, { day: TODAY, slot: 5, slots: 50 }, days),
    ).not.toBeNull();
  });

  it("waits for four weeks of days", () => {
    const days = history(30).slice(1);
    expect(detectSpike({ one: 90, three: 90 }, moment, days)).toBeNull();
    expect(detectSilence(20 * HOUR_MS, moment, days)).toBeNull();
  });
});

describe("silence", () => {
  const moment = { day: TODAY, slot: 23, slots: 48 };
  it("is compared with the longest one so far and with what was missed", () => {
    const days = history(30);
    expect(detectSilence(1.9 * HOUR_MS, moment, days)).toBeNull();
    // Four visitors usually come in that time, and five are needed.
    expect(detectSilence(2 * HOUR_MS, moment, days)).toBeNull();
    expect(detectSilence(3.2 * HOUR_MS, moment, days)).toMatchObject({
      metric: "stopped",
      window: "hours",
      hours: 3,
      value: 0,
      change: -1,
    });
    // A night without anybody makes a longer silence usual.
    const nights = days.map(({ day }) =>
      dayWith(
        day,
        Array.from({ length: 32 }, (_, step) => 480 + step * 30),
      ),
    );
    expect(detectSilence(12 * HOUR_MS, moment, nights)).toBeNull();
    expect(detectSilence(13 * HOUR_MS, moment, nights)).not.toBeNull();
  });

  it("tells who was missed over more than a day", () => {
    const daily = (minutes: number[]) =>
      Array.from({ length: 28 }, (_, index) =>
        dayWith(TODAY - 28 + index, minutes),
      );
    const six = daily([100, 300, 500, 700, 900, 1100]);
    expect(detectSilence(60 * HOUR_MS, moment, six)).toMatchObject({
      hours: 60,
      expected: 15,
    });
    // Two visitors a day are too few to miss them, however long it lasts.
    const two = daily([300, 1000]);
    expect(detectSilence(100 * HOUR_MS, moment, two)).toBeNull();
  });

  it("does not see one in days that are missing or never had visits", () => {
    const quiet = Array.from({ length: 28 }, (_, index) =>
      dayWith(TODAY - 28 + index, []),
    );
    expect(detectSilence(40 * HOUR_MS, moment, quiet)).toBeNull();
    // The day in between was not counted, which is not a silence of a day.
    const days = history(30, TODAY - 1);
    const gapped = [dayWith(TODAY - 31, [600]), ...days.slice(1)];
    expect(detectSilence(6 * HOUR_MS, moment, gapped)).not.toBeNull();
  });
});

const signal = (values: Partial<InsightSignal> = {}): InsightSignal => ({
  metric: "visitors",
  name: "",
  window: "hours",
  hours: 3,
  value: 60,
  expected: 10,
  change: 5,
  strong: true,
  ...values,
});
const stopped = (hours = 6) =>
  signal({ metric: "stopped", hours, value: 0, expected: 3 * hours });

function follower() {
  let insights: InsightRecord[] = [];
  let id = 0;
  return {
    get insights() {
      return insights;
    },
    set(next: InsightRecord[]) {
      insights = next;
    },
    look(
      now: number,
      {
        spike = null,
        silence = null,
        hasVisits = true,
      }: {
        spike?: InsightSignal | null;
        silence?: InsightSignal | null;
        hasVisits?: boolean;
      } = {},
    ) {
      const hourly = { from: now - DAY_MS, values: [1, 2, 3] };
      const found = followLiveInsights({
        now,
        day: Math.floor(now / DAY_MS),
        insights,
        spike: spike && { signal: spike, hourly },
        silence: silence && { signal: silence, hourly },
        hasVisits,
        createId: () => `insight-${(id += 1)}`,
      });
      insights = [
        ...insights.filter(
          (known) => !found.insights.some((other) => other.id === known.id),
        ),
        ...found.insights,
      ];
      return found.changes.map(({ kind }) => kind);
    },
  };
}

describe("following what goes on", () => {
  it("tells of a spike once, and that it is over", () => {
    const site = follower();
    expect(site.look(NOW, { spike: signal() })).toEqual(["live"]);
    expect(site.insights[0]).toMatchObject({
      family: "traffic",
      direction: "up",
      status: "open",
      important: true,
      startDay: TODAY,
      live: { active: true, peak: 50 },
      hourly: { values: [1, 2, 3] },
    });
    // It grows, but not on another day.
    expect(site.look(NOW + HOUR_MS, { spike: signal({ value: 200 }) })).toEqual(
      [],
    );
    expect(site.insights[0]).toMatchObject({
      peak: 190,
      signals: [{ value: 200 }],
    });
    expect(site.look(NOW + 3.5 * HOUR_MS)).toEqual([]);
    expect(site.insights[0]!.status).toBe("open");
    expect(site.look(NOW + 4 * HOUR_MS)).toEqual(["ended"]);
    expect(site.insights[0]).toMatchObject({
      status: "recovered",
      live: { active: false },
    });
    expect(site.look(NOW + 5 * HOUR_MS)).toEqual([]);

    // Coming back the next day it is known, unless it is twice as large.
    const next = NOW + DAY_MS + 2 * HOUR_MS;
    expect(site.look(next, { spike: signal({ value: 150 }) })).toEqual([]);
    expect(site.insights).toHaveLength(1);
    expect(site.insights[0]).toMatchObject({
      status: "open",
      lastDay: TODAY + 1,
      signals: [{ value: 200 }],
    });
    expect(site.look(next + 4 * HOUR_MS)).toEqual([]);
    expect(site.insights[0]!.status).toBe("recovered");
    expect(
      site.look(next + 5 * HOUR_MS, { spike: signal({ value: 500 }) }),
    ).toEqual(["live"]);
    expect(site.look(next + 9 * HOUR_MS)).toEqual(["ended"]);

    // After some days it is another matter.
    expect(site.look(NOW + 6 * DAY_MS, { spike: signal() })).toEqual(["live"]);
    expect(site.insights).toHaveLength(2);
  });

  it("follows a silence until there is a visit", () => {
    const site = follower();
    const quiet = { hasVisits: false };
    expect(site.look(NOW, { ...quiet, silence: stopped() })).toEqual(["live"]);
    expect(site.look(NOW + HOUR_MS, { ...quiet, silence: stopped(7) })).toEqual(
      [],
    );
    expect(site.insights[0]).toMatchObject({
      family: "stopped",
      direction: "down",
      signals: [{ hours: 7, value: 0 }],
    });
    // Not found again, but nobody has come either.
    expect(site.look(NOW + 2 * HOUR_MS, quiet)).toEqual([]);
    expect(site.look(NOW + 3 * HOUR_MS)).toEqual(["ended"]);
    // Another one is told, also a day later.
    expect(site.look(NOW + DAY_MS, { ...quiet, silence: stopped() })).toEqual([
      "live",
    ]);
    expect(site.insights).toHaveLength(1);
  });

  it("does not take seeing something for telling it", () => {
    const site = follower();
    site.look(NOW, { spike: signal() });
    const { live: _live, hourly: _hourly, ...found } = site.insights[0]!;
    const evidence = [{ ...signal({ window: "day" }), day: TODAY }];
    site.set([{ ...found, signals: evidence, peak: 100 }]);
    // Less than the day before had, so nobody hears of it.
    expect(site.look(NOW, { spike: signal({ value: 60 }) })).toEqual([]);
    expect(site.insights[0]!.live).toMatchObject({ toldAt: null, peak: 50 });
    const later = NOW + HOUR_MS;
    expect(site.look(later, { spike: signal({ value: 310 }) })).toEqual([
      "live",
    ]);
    expect(site.insights[0]!.live).toMatchObject({ toldAt: later, peak: 300 });
    expect(
      site.look(later + HOUR_MS, { spike: signal({ value: 900 }) }),
    ).toEqual([]);
  });

  it("respects a decision until it is twice as large", () => {
    const site = follower();
    site.look(NOW, { spike: signal() });
    site.set([{ ...site.insights[0]!, handling: "ignored", handledPeak: 50 }]);
    const next = NOW + DAY_MS;
    expect(site.look(next, { spike: signal({ value: 100 }) })).toEqual([]);
    expect(site.insights[0]!.handling).toBe("ignored");
    expect(
      site.look(next + HOUR_MS, { spike: signal({ value: 112 }) }),
    ).toEqual(["live"]);
    expect(site.insights[0]).toMatchObject({
      handling: null,
      handledPeak: null,
    });
  });
});

describe("the analysis of the day", () => {
  const day = FIRST_DAY + 69;
  const analyze = (
    record: InsightRecord,
    spike = 300,
    lastDay = 69,
  ): ReturnType<typeof analyzeInsightDays> =>
    analyzeInsightDays({
      days: site(lastDay + 1, (fromEnd) =>
        fromEnd === 0 ? { visitors: spike } : undefined,
      ),
      firstDay: FIRST_DAY + lastDay,
      insights: [record],
      levels: [],
      createId: () => "other",
    });
  const seen = (values: Partial<InsightRecord> = {}): InsightRecord => {
    const now = (values.startDay ?? day) * DAY_MS + 12 * HOUR_MS;
    const live = follower();
    live.look(now, { spike: signal() });
    return { ...live.insights[0]!, ...values };
  };

  it("knows what was told of a change that the days had found before", () => {
    const known = seen();
    const evidence = [{ ...signal({ window: "day" }), day: day - 1 }];
    const bigger = (peak: number, toldAt: number | null) =>
      analyze({
        ...known,
        signals: evidence,
        startDay: day - 1,
        peak: 50,
        live: { ...known.live!, toldAt, peak },
      }).changes.map(({ kind, live }) => [kind, live]);
    expect(bigger(180, NOW)).toEqual([["bigger", true]]);
    // Seen, but nobody was told; or the day was much more than that.
    expect(bigger(180, null)).toEqual([["bigger", undefined]]);
    expect(bigger(60, NOW)).toEqual([["bigger", undefined]]);
  });

  it("goes on with the same insight, without telling it twice", () => {
    const { insights, changes } = analyze(
      seen({ handling: "ignored", handledPeak: 50 }),
    );
    expect(insights).toHaveLength(1);
    expect(insights[0]).toMatchObject({
      id: "insight-1",
      status: "open",
      startDay: day,
      handling: "ignored",
      series: { values: expect.any(Array) },
    });
    expect(insights[0]!.signals[0]).toMatchObject({
      metric: "visitors",
      window: "day",
      value: 300,
    });
    expect(insights[0]!.hourly).toBeUndefined();
    expect(insights[0]!.handledPeak).toBe(insights[0]!.peak);
    expect(changes).toMatchObject([{ kind: "new", live: true, handled: true }]);
  });

  it("closes what was nothing special for a whole day", () => {
    const { insights, changes } = analyze(seen(), 60);
    expect(insights[0]).toMatchObject({
      status: "recovered",
      live: { active: false },
      signals: [{ window: "hours" }],
    });
    expect(insights[0]!.series).toBeUndefined();
    expect(changes).toMatchObject([{ kind: "ended", live: true }]);
    // Whoever knows that is not told again.
    const known = seen();
    known.live = { ...known.live!, isEndTold: true };
    expect(analyze(known, 60).changes).toEqual([]);
  });

  it("leaves alone what has started since then", () => {
    const { insights, changes } = analyze(
      seen({ startDay: day + 1, lastDay: day + 1 }),
      60,
    );
    expect(insights[0]).toMatchObject({ status: "open", startDay: day + 1 });
    expect(changes).toEqual([]);
    // The evening before was a part of it.
    expect(
      analyze(seen({ startDay: day + 1, lastDay: day + 1 })).insights,
    ).toMatchObject([{ startDay: day, lastDay: day + 1 }]);
  });
});

describe("the hours before", () => {
  it("are drawn with those of the change marked", () => {
    const { expected, bars, range } = insightHourBars(signal(), {
      from: NOW,
      values: [1, 2, 20, 21, 22],
    });
    expect(expected).toBeCloseTo(10 / 3);
    expect(range).toEqual([2, 4]);
    expect(bars.map(({ changed }) => changed)).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
    expect(bars[1]).toEqual({ at: NOW + HOUR_MS, value: 2, changed: false });
    // A silence can be longer than what is shown.
    expect(
      insightHourBars(stopped(30), { from: NOW, values: [0, 0] }).range,
    ).toEqual([0, 1]);
  });
});
