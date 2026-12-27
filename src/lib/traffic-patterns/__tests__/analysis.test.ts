import { describe, expect, it } from "vitest";

import {
  compareToday,
  completeDays,
  completeVisitorDays,
  daySeries,
  type DayValues,
  isWeekend,
  localDay,
  trafficProfile,
  typicalDay,
  weekdayOf,
} from "@/lib/traffic-patterns/analysis";
import { offsetSegments } from "@/lib/traffic-patterns/offsets";

const HOUR = 3_600_000;
// 2026-01-05 is a Monday.
const MONDAY = Date.UTC(2026, 0, 5) / 86_400_000;

function days(
  count: number,
  hoursOf: (day: number, index: number) => number[],
): DayValues[] {
  return Array.from({ length: count }, (_, index) => {
    const hours = hoursOf(MONDAY + index, index);
    return { day: MONDAY + index, hours, total: hours.reduce((a, b) => a + b) };
  });
}

const flat = (value: number) => new Array<number>(24).fill(value);
const morning = (value: number) =>
  flat(1).map((base, hour) => (hour >= 8 && hour < 10 ? value : base));

describe("local days", () => {
  it("counts days in the given zone and starts weeks on Monday", () => {
    expect(weekdayOf(MONDAY)).toBe(0);
    expect(isWeekend(MONDAY + 5)).toBe(true);
    const instant = MONDAY * 86_400_000 - HOUR;
    expect(localDay(instant, "UTC")).toBe(MONDAY - 1);
    expect(localDay(instant, "Asia/Shanghai")).toBe(MONDAY);
  });

  it("leaves out the days that have only partly passed", () => {
    const at = (day: number, hour: number) => day * 86_400_000 + hour * HOUR;
    expect(
      completeDays(at(MONDAY, 12), at(MONDAY + 9, 0), at(MONDAY + 5, 9), "UTC"),
    ).toEqual({ first: MONDAY + 1, end: MONDAY + 5 });
    expect(
      completeDays(
        at(MONDAY, 0),
        at(MONDAY + 2, 0) - 1,
        at(MONDAY + 5, 9),
        "UTC",
      ),
    ).toEqual({ first: MONDAY, end: MONDAY + 2 });
  });

  it("fills quiet days, but not the time before the first visit", () => {
    const series = daySeries(
      [
        [(MONDAY + 1) * 24 + 8, 4, 2],
        [(MONDAY + 3) * 24 + 9, 6, 3],
      ],
      "views",
      MONDAY,
      MONDAY + 5,
    );
    expect(series.map((day) => [day.day - MONDAY, day.total])).toEqual([
      [1, 4],
      [2, 0],
      [3, 6],
      [4, 0],
    ]);
    expect(series[0]!.hours[8]).toBe(4);
  });
});

describe("what a period lets us conclude", () => {
  it("shows the whole week when weekday and hour both repeat", () => {
    const profile = trafficProfile(
      days(56, (day) => morning(isWeekend(day) ? 4 : 12)),
    );
    expect(profile.tier).toBe("weekly");
    expect(profile.busiest.start).toBeGreaterThanOrEqual(6);
    expect(profile.busiest.start).toBeLessThanOrEqual(8);
    expect(profile.weekend.higher).toBe("weekday");
  });

  it("keeps to the hours when weekdays differ from week to week", () => {
    const profile = trafficProfile(
      // A burst morning now and then, on a different weekday each time.
      days(56, (_, index) => morning(index % 9 === 0 ? 200 : 1)),
    );
    expect(profile.tier).toBe("daily");
  });

  it("concludes nothing from noise or from too little", () => {
    let seed = 7;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) % 9;
    const noise = trafficProfile(
      days(56, () => Array.from({ length: 24 }, random)),
    );
    expect(noise.tier).toBe("none");
    expect(trafficProfile(days(10, () => morning(50))).tier).toBe(
      "insufficient",
    );
    expect(trafficProfile(days(28, () => flat(0))).tier).toBe("insufficient");
  });

  it("measures how much the busiest days carry", () => {
    const profile = trafficProfile(
      days(40, (_, index) => flat(index === 3 ? 63 : 1)),
    );
    expect(profile.burst.days).toBe(2);
    expect(profile.burst.share).toBeCloseTo(64 / 102);
    expect(profile.burst.top?.day).toBe(MONDAY + 3);
  });
});

describe("the usual day", () => {
  it("draws no range for a site with mostly empty hours", () => {
    const typical = typicalDay(
      days(28, (_, index) =>
        flat(0).map((_, hour) => (hour === 8 ? index % 2 : 0)),
      ),
      false,
    )!;
    expect(typical[8]).toEqual({ middle: 0.5, low: null, high: null });
  });

  it("compares today only over the hours that have passed", () => {
    const baseline = days(28, (_, index) => flat(10 + (index % 3)));
    const today = { day: MONDAY + 28, hours: flat(30), total: 720 };
    expect(compareToday(baseline, today, 6)).toMatchObject({
      value: 180,
      level: "higher",
    });
    expect(compareToday(baseline, today, 0)).toBeNull();
    expect(compareToday(baseline.slice(0, 2), today, 6)).toBeNull();
  });
});

describe("zone offsets", () => {
  it("splits a range at clock changes", () => {
    const from = Date.UTC(2026, 0, 1);
    const to = Date.UTC(2027, 0, 1);
    expect(offsetSegments("America/New_York", "ny", from, to)).toEqual([
      ["ny", from, Date.UTC(2026, 2, 8, 7), -5 * HOUR],
      ["ny", Date.UTC(2026, 2, 8, 7), Date.UTC(2026, 10, 1, 6), -4 * HOUR],
      ["ny", Date.UTC(2026, 10, 1, 6), to, -5 * HOUR],
    ]);
    expect(offsetSegments("Asia/Kolkata", "", from, to)).toEqual([
      ["", from, to, 5.5 * HOUR],
    ]);
  });
});

describe("edges of zones and clocks", () => {
  it("keeps only days that are whole for every visitor", () => {
    const day = 86_400_000;
    // June 1 to June 30 in UTC: the first and the last day are partial somewhere.
    const from = Date.UTC(2026, 5, 1);
    const to = Date.UTC(2026, 6, 1) - 1;
    expect(completeVisitorDays(from, to, to + 10 * day)).toEqual({
      first: Date.UTC(2026, 5, 2) / day,
      end: Date.UTC(2026, 5, 30) / day,
    });
  });

  it("finds a clock change inside a range of two minutes", () => {
    const change = Date.UTC(2026, 2, 8, 7);
    expect(
      offsetSegments(
        "America/New_York",
        "ny",
        change - 60_000,
        change + 60_000,
      ),
    ).toEqual([
      ["ny", change - 60_000, change, -5 * 3_600_000],
      ["ny", change, change + 60_000, -4 * 3_600_000],
    ]);
  });
});
