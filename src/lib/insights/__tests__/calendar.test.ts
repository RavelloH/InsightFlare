import { describe, expect, it } from "vitest";

import {
  dueInsightDay,
  insightDayAt,
  insightDayStartMs,
  nextInsightRunMs,
  randomInsightSlot,
} from "@/lib/insights/calendar";

const at = Date.parse;
const dayOf = (date: string) => at(date) / 86_400_000;

describe("insight days", () => {
  it("follow the calendar of the site", () => {
    const now = at("2026-12-09T23:30:00Z");
    expect(insightDayAt(now, "UTC")).toBe(dayOf("2026-12-09"));
    expect(insightDayAt(now, "Asia/Tokyo")).toBe(dayOf("2026-12-10"));
    expect(insightDayStartMs(dayOf("2026-12-10"), "Asia/Tokyo")).toBe(
      at("2026-12-09T15:00:00Z"),
    );
  });

  it("have 23 or 25 hours when the clock changes", () => {
    const hours = (date: string) =>
      (insightDayStartMs(dayOf(date) + 1, "Europe/Berlin") -
        insightDayStartMs(dayOf(date), "Europe/Berlin")) /
      3_600_000;
    expect(hours("2026-03-29")).toBe(23);
    expect(hours("2026-10-25")).toBe(25);
    expect(hours("2026-10-26")).toBe(24);
  });
});

describe("the time of the analysis", () => {
  const slot = 7;

  it("makes the day before due once it is reached", () => {
    const due = (now: string) => dueInsightDay(at(now), "Asia/Tokyo", slot);
    // 03:29 and 03:30 in Tokyo.
    expect(due("2026-12-09T18:29:00Z")).toBe(dayOf("2026-12-08"));
    expect(due("2026-12-09T18:30:00Z")).toBe(dayOf("2026-12-09"));
  });

  it("tells when the next one is", () => {
    const next = (now: string) =>
      new Date(nextInsightRunMs(at(now), "Asia/Tokyo", slot)).toISOString();
    expect(next("2026-12-09T18:29:00Z")).toBe("2026-12-09T18:30:00.000Z");
    expect(next("2026-12-09T18:30:00Z")).toBe("2026-12-10T18:30:00.000Z");
  });

  it("still comes on a day whose clock skips it", () => {
    // 02:30 does not exist in Berlin on that day.
    const run = nextInsightRunMs(
      at("2026-03-29T00:10:00Z"),
      "Europe/Berlin",
      5,
    );
    expect(insightDayAt(run, "Europe/Berlin")).toBe(dayOf("2026-03-29"));
    expect(dueInsightDay(run, "Europe/Berlin", 5)).toBe(dayOf("2026-03-28"));
  });

  it("is chosen between 02:00 and 07:30", () => {
    for (let index = 0; index < 200; index += 1) {
      const chosen = randomInsightSlot();
      expect(Number.isInteger(chosen)).toBe(true);
      expect(chosen).toBeGreaterThanOrEqual(4);
      expect(chosen).toBeLessThanOrEqual(15);
    }
  });
});
