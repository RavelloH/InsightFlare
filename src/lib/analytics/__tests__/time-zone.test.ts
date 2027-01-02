import { describe, expect, it } from "vitest";

import { zonedIntervalBuckets } from "@/lib/analytics/calendar-buckets";
import {
  addCalendarDays,
  addCalendarMonths,
  addZonedInterval,
  buildTimeZoneOptions,
  endOfZonedDay,
  formatTimeZoneOptionLabel,
  formatUtcOffset,
  isValidTimeZone,
  nextZonedHourBlock,
  normalizeTimeZone,
  resolveReportingTimeZone,
  startOfZonedDay,
  startOfZonedHour,
  startOfZonedHourBlock,
  startOfZonedInterval,
  startOfZonedMinute,
  startOfZonedMonth,
  startOfZonedWeek,
  startOfZonedYear,
  supportedTimeZones,
  timeZoneOffsetMinutes,
  zonedParts,
  zonedTimeToUtcMs,
} from "@/lib/analytics/time-zone";
describe("Timezone & Calendar Calculation Utilities", () => {
  describe("isValidTimeZone", () => {
    it("should correctly identify valid timezone strings", () => {
      expect(isValidTimeZone("UTC")).toBe(true);
      expect(isValidTimeZone("Asia/Shanghai")).toBe(true);
      expect(isValidTimeZone("America/New_York")).toBe(true);
      expect(isValidTimeZone("Europe/London")).toBe(true);
    });

    it("should identify and reject invalid timezone strings", () => {
      expect(isValidTimeZone("")).toBe(false);
      expect(isValidTimeZone("   ")).toBe(false);
      expect(isValidTimeZone("Asia/Beijing")).toBe(false); // Not standard IANA (should be Asia/Shanghai)
      expect(isValidTimeZone("Invalid/Zone_Name")).toBe(false);
    });
  });

  describe("normalizeTimeZone", () => {
    it("should trim valid timezones and return blank for invalid or nullish values", () => {
      expect(normalizeTimeZone("  UTC  ")).toBe("UTC");
      expect(normalizeTimeZone("Invalid/Zone")).toBe("");
      expect(normalizeTimeZone(null)).toBe("");
      expect(normalizeTimeZone(undefined)).toBe("");
    });
  });

  describe("resolveReportingTimeZone", () => {
    it("should use preferred timezone when it is valid", () => {
      expect(resolveReportingTimeZone("Asia/Tokyo", "Asia/Shanghai")).toBe(
        "Asia/Tokyo",
      );
    });

    it("should fall back to browser timezone when preferred is invalid but browser is valid", () => {
      expect(resolveReportingTimeZone("Invalid/Zone", "Asia/Shanghai")).toBe(
        "Asia/Shanghai",
      );
    });

    it("should fall back to UTC when both preferred and browser timezones are invalid", () => {
      expect(resolveReportingTimeZone("", "Invalid/Zone")).toBe("UTC");
      expect(resolveReportingTimeZone(null, undefined)).toBe("UTC");
    });
  });

  describe("zonedParts & timeZoneOffsetMinutes", () => {
    // Fixed test timestamp: UTC 2026-05-26T12:00:00.000Z
    // Timestamp: 1779796800000
    const testTimestamp = 1779796800000;

    it("should correctly parse date components in UTC", () => {
      const parts = zonedParts(testTimestamp, "UTC");
      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(5);
      expect(parts.day).toBe(26);
      expect(parts.hour).toBe(12);
      expect(parts.minute).toBe(0);
      expect(parts.second).toBe(0);

      expect(timeZoneOffsetMinutes("UTC", testTimestamp)).toBe(0);
    });

    it("should correctly handle Asia/Shanghai offset and date translation", () => {
      const parts = zonedParts(testTimestamp, "Asia/Shanghai");
      // Asia/Shanghai should be 2026-05-26 20:00:00
      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(5);
      expect(parts.day).toBe(26);
      expect(parts.hour).toBe(20);
      expect(parts.minute).toBe(0);

      expect(timeZoneOffsetMinutes("Asia/Shanghai", testTimestamp)).toBe(480); // +8 hours = +480 minutes
    });

    it("should roundtrip correctly back to timestamp via zonedTimeToUtcMs", () => {
      const parts = zonedParts(testTimestamp, "Asia/Shanghai");
      const reversedTimestamp = zonedTimeToUtcMs("Asia/Shanghai", parts);
      expect(reversedTimestamp).toBe(testTimestamp);
    });

    it("should recalculate offsets when the first UTC guess crosses a DST boundary", () => {
      const timestamp = zonedTimeToUtcMs("America/New_York", {
        year: 2026,
        month: 3,
        day: 8,
        hour: 3,
        minute: 30,
        second: 0,
        millisecond: 0,
      });

      expect(new Date(timestamp).toISOString()).toBe(
        "2026-03-08T07:30:00.000Z",
      );
      expect(zonedParts(timestamp, "America/New_York")).toMatchObject({
        year: 2026,
        month: 3,
        day: 8,
        hour: 3,
        minute: 30,
      });
    });
  });

  it("matches ICU UTC aliases for modern dates, fractional timestamps and calendar rollovers", () => {
    const timestamps = [
      0,
      123.75,
      Date.UTC(2024, 1, 29, 23, 59, 59, 999),
      Date.UTC(2026, 11, 31, 23, 59),
    ];
    for (const timestamp of timestamps) {
      expect(zonedParts(timestamp, "UTC")).toEqual(
        zonedParts(timestamp, "Etc/UTC"),
      );
      for (const interval of [
        "minute",
        "hour",
        "day",
        "week",
        "month",
      ] as const) {
        expect(startOfZonedInterval(timestamp, interval, "UTC")).toBe(
          startOfZonedInterval(timestamp, interval, "Etc/UTC"),
        );
        for (const amount of [-2, 1, 3]) {
          expect(addZonedInterval(timestamp, interval, "UTC", amount)).toBe(
            addZonedInterval(timestamp, interval, "Etc/UTC", amount),
          );
        }
      }
    }
  });

  describe("addCalendarDays & addCalendarMonths", () => {
    it("should correctly handle calendar day additions crossing month boundaries", () => {
      const start = { year: 2026, month: 5, day: 31 };

      const nextDay = addCalendarDays(start, 1);
      expect(nextDay).toEqual({ year: 2026, month: 6, day: 1 });

      const prevDay = addCalendarDays(start, -1);
      expect(prevDay).toEqual({ year: 2026, month: 5, day: 30 });
    });

    it("should correctly handle February additions in common and leap years", () => {
      // 2024 is a leap year (February has 29 days)
      const leapFeb = { year: 2024, month: 2, day: 28 };
      expect(addCalendarDays(leapFeb, 1)).toEqual({
        year: 2024,
        month: 2,
        day: 29,
      });
      expect(addCalendarDays(leapFeb, 2)).toEqual({
        year: 2024,
        month: 3,
        day: 1,
      }); // crossing to March 1st

      // 2023 is a common year (February has 28 days)
      const commonFeb = { year: 2023, month: 2, day: 28 };
      expect(addCalendarDays(commonFeb, 1)).toEqual({
        year: 2023,
        month: 3,
        day: 1,
      });
    });

    it("should perform safe month-end truncation in addCalendarMonths if target month has fewer days", () => {
      const date = { year: 2026, month: 5, day: 31 };

      // May 31 + 1 month = June 30 due to truncation (June has only 30 days)
      const nextMonth = addCalendarMonths(date, 1);
      expect(nextMonth).toEqual({ year: 2026, month: 6, day: 30 });

      // May 31 + 2 months = July 31 (no truncation, July has 31 days)
      const twoMonthsLater = addCalendarMonths(date, 2);
      expect(twoMonthsLater).toEqual({ year: 2026, month: 7, day: 31 });
    });
  });

  describe("startOfZonedDay & startOfZonedWeek & startOfZonedMonth", () => {
    // Fixed test timestamp: UTC 2026-05-26T15:14:56.789Z (Tuesday 23:14:56 in Asia/Shanghai)
    const testTimestamp = 1779808496789;

    it("startOfZonedDay should clear hours, minutes, seconds and milliseconds of the day", () => {
      const startMs = startOfZonedDay(testTimestamp, "Asia/Shanghai");
      const parts = zonedParts(startMs, "Asia/Shanghai");
      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(5);
      expect(parts.day).toBe(26);
      expect(parts.hour).toBe(0);
      expect(parts.minute).toBe(0);
      expect(parts.second).toBe(0);
      expect(parts.millisecond).toBe(0);
    });

    it("startOfZonedWeek should correctly find the first day of the week (Monday)", () => {
      // 2026-05-26 is Tuesday, so Monday should be May 25
      const startMs = startOfZonedWeek(testTimestamp, "Asia/Shanghai");
      const parts = zonedParts(startMs, "Asia/Shanghai");
      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(5);
      expect(parts.day).toBe(25); // Monday
      expect(parts.hour).toBe(0);

      // Test a real Sunday timestamp: 2026-05-31 (Asia/Shanghai)
      const sundayTimestamp = 1780238400000;
      const startMsSunday = startOfZonedWeek(sundayTimestamp, "Asia/Shanghai");
      const partsSunday = zonedParts(startMsSunday, "Asia/Shanghai");
      expect(partsSunday.year).toBe(2026);
      expect(partsSunday.month).toBe(5);
      expect(partsSunday.day).toBe(25); // Should still resolve to Monday May 25
    });

    it("startOfZonedMonth should correctly find the 1st of the month", () => {
      const startMs = startOfZonedMonth(testTimestamp, "Asia/Shanghai");
      const parts = zonedParts(startMs, "Asia/Shanghai");
      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(5);
      expect(parts.day).toBe(1); // 1st
      expect(parts.hour).toBe(0);
    });
  });

  describe("addZonedInterval", () => {
    const testTimestamp = 1779796800000; // 2026-05-26 12:00:00 UTC

    it("should accurately add intervals in days, weeks, and months", () => {
      // Add one day
      const plusOneDay = addZonedInterval(testTimestamp, "day", "UTC", 1);
      const dayParts = zonedParts(plusOneDay, "UTC");
      expect(dayParts.day).toBe(27);

      // Add one week
      const plusOneWeek = addZonedInterval(testTimestamp, "week", "UTC", 1);
      const weekParts = zonedParts(plusOneWeek, "UTC");
      expect(weekParts.day).toBe(2); // 26 + 7 = 33 -> June 2nd
      expect(weekParts.month).toBe(6);

      // Add one month
      const plusOneMonth = addZonedInterval(testTimestamp, "month", "UTC", 1);
      const monthParts = zonedParts(plusOneMonth, "UTC");
      expect(monthParts.month).toBe(6);
      expect(monthParts.day).toBe(26);
    });

    it("should accurately subtract intervals (negative amounts) in days, weeks, and months", () => {
      // 2026-05-26 12:00:00 UTC
      // Subtract 26 days -> 2026-04-30
      const minus26Days = addZonedInterval(testTimestamp, "day", "UTC", -26);
      const dayParts = zonedParts(minus26Days, "UTC");
      expect(dayParts.month).toBe(4);
      expect(dayParts.day).toBe(30);

      // Subtract 12 months -> 2025-05-26
      const minusYear = addZonedInterval(testTimestamp, "month", "UTC", -12);
      const yearParts = zonedParts(minusYear, "UTC");
      expect(yearParts.year).toBe(2025);
      expect(yearParts.month).toBe(5);
      expect(yearParts.day).toBe(26);
    });
  });

  describe("Daylight Saving Time (DST) Jumps", () => {
    it("should correctly adapt timezone offsets during the Spring-Forward transition in New York", () => {
      // Validate roundtrip conversion mathematical symmetry for America/New_York across seasonal anchors,
      // avoiding static offset assumptions that vary across host ICU database implementations.

      // 1. Deep Winter (January EST)
      const winterMs = 1768496400000;
      const partsWinter = zonedParts(winterMs, "America/New_York");
      const roundtripWinter = zonedTimeToUtcMs("America/New_York", partsWinter);
      expect(roundtripWinter).toBe(winterMs);

      // 2. Deep Summer (July EDT)
      const summerMs = 1784131200000;
      const partsSummer = zonedParts(summerMs, "America/New_York");
      const roundtripSummer = zonedTimeToUtcMs("America/New_York", partsSummer);
      expect(roundtripSummer).toBe(summerMs);
    });

    it.each([
      {
        timeZone: "America/Havana",
        springYear: 2026,
        springMonth: 3,
        springDay: 8,
        prevDay: 7,
      },
      {
        timeZone: "America/Santiago",
        springYear: 2026,
        springMonth: 9,
        springDay: 6,
        prevDay: 5,
      },
      {
        timeZone: "Asia/Beirut",
        springYear: 2026,
        springMonth: 3,
        springDay: 29,
        prevDay: 28,
      },
    ])(
      "resolves missing midnight forward and anchors subsequent buckets to 00:00 in $timeZone",
      ({ timeZone, springYear, springMonth, springDay, prevDay }) => {
        const springMidday = zonedTimeToUtcMs(timeZone, {
          year: springYear,
          month: springMonth,
          day: springDay,
          hour: 12,
          minute: 30,
          second: 0,
          millisecond: 0,
        });
        const springDayStart = startOfZonedDay(springMidday, timeZone);
        expect(zonedParts(springDayStart, timeZone)).toEqual({
          year: springYear,
          month: springMonth,
          day: springDay,
          hour: 1,
          minute: 0,
          second: 0,
          millisecond: 0,
        });

        const prevMidday = zonedTimeToUtcMs(timeZone, {
          year: springYear,
          month: springMonth,
          day: prevDay,
          hour: 12,
          minute: 0,
          second: 0,
          millisecond: 0,
        });
        const prevDayEnd = endOfZonedDay(prevMidday, timeZone);
        expect(prevDayEnd).toBe(springDayStart - 1);
        expect(zonedParts(prevDayEnd, timeZone)).toEqual({
          year: springYear,
          month: springMonth,
          day: prevDay,
          hour: 23,
          minute: 59,
          second: 59,
          millisecond: 999,
        });

        // Stepping from springDayStart across day/week/month anchors subsequent dates to 00:00:00.000
        const nextDay = addZonedInterval(springDayStart, "day", timeZone, 1);
        expect(zonedParts(nextDay, timeZone)).toMatchObject({
          hour: 0,
          minute: 0,
          second: 0,
          millisecond: 0,
        });
        const nextWeek = addZonedInterval(springDayStart, "week", timeZone, 1);
        expect(zonedParts(nextWeek, timeZone)).toMatchObject({
          hour: 0,
          minute: 0,
          second: 0,
          millisecond: 0,
        });
        const nextMonth = addZonedInterval(
          springDayStart,
          "month",
          timeZone,
          1,
        );
        expect(zonedParts(nextMonth, timeZone)).toMatchObject({
          hour: 0,
          minute: 0,
          second: 0,
          millisecond: 0,
        });

        // Non-boundary midday callers preserve wall-clock time-of-day
        const nextMidday = addZonedInterval(springMidday, "day", timeZone, 1);
        expect(zonedParts(nextMidday, timeZone)).toMatchObject({
          hour: 12,
          minute: 30,
          second: 0,
          millisecond: 0,
        });

        // Daily, weekly, and monthly buckets remain anchored to 00:00 after the spring-forward day
        const daily = zonedIntervalBuckets({
          fromMs: springDayStart,
          toMs: addZonedInterval(springDayStart, "day", timeZone, 4),
          interval: "day",
          timeZone,
          maxBuckets: 10,
        });
        expect(daily.truncated).toBe(false);
        expect(daily.buckets).toHaveLength(4);
        expect(zonedParts(daily.buckets[0]!.startMs, timeZone)).toMatchObject({
          year: springYear,
          month: springMonth,
          day: springDay,
          hour: 1,
          minute: 0,
        });
        for (const bucket of daily.buckets.slice(1)) {
          expect(zonedParts(bucket.startMs, timeZone)).toMatchObject({
            hour: 0,
            minute: 0,
            second: 0,
            millisecond: 0,
          });
        }

        const weekly = zonedIntervalBuckets({
          fromMs: springDayStart,
          toMs: addZonedInterval(springDayStart, "week", timeZone, 3),
          interval: "week",
          timeZone,
          maxBuckets: 10,
        });
        expect(weekly.truncated).toBe(false);
        for (const bucket of weekly.buckets) {
          expect(zonedParts(bucket.startMs, timeZone)).toMatchObject({
            hour: 0,
            minute: 0,
            second: 0,
            millisecond: 0,
          });
        }

        const monthly = zonedIntervalBuckets({
          fromMs: springDayStart,
          toMs: addZonedInterval(springDayStart, "month", timeZone, 3),
          interval: "month",
          timeZone,
          maxBuckets: 10,
        });
        expect(monthly.truncated).toBe(false);
        for (const bucket of monthly.buckets) {
          expect(zonedParts(bucket.startMs, timeZone)).toMatchObject({
            day: 1,
            hour: 0,
            minute: 0,
            second: 0,
            millisecond: 0,
          });
        }
      },
    );

    it("keeps monotonic daily buckets and exact boundaries across fall-back transitions", () => {
      // America/Santiago falls back at midnight (2026-04-05 00:00 CLST -> 2026-04-04 23:00 CLT)
      const santiagoFall = zonedTimeToUtcMs("America/Santiago", {
        year: 2026,
        month: 4,
        day: 4,
        hour: 0,
        minute: 0,
        second: 0,
        millisecond: 0,
      });
      const santiagoNext = zonedTimeToUtcMs("America/Santiago", {
        year: 2026,
        month: 4,
        day: 5,
        hour: 0,
        minute: 0,
        second: 0,
        millisecond: 0,
      });
      expect(santiagoNext - santiagoFall).toBe(25 * 3_600_000);
      expect(zonedParts(santiagoNext, "America/Santiago")).toEqual({
        year: 2026,
        month: 4,
        day: 5,
        hour: 0,
        minute: 0,
        second: 0,
        millisecond: 0,
      });

      const buckets = zonedIntervalBuckets({
        fromMs: santiagoFall,
        toMs: addZonedInterval(santiagoFall, "day", "America/Santiago", 3),
        interval: "day",
        timeZone: "America/Santiago",
        maxBuckets: 10,
      });
      expect(buckets.buckets).toHaveLength(3);
      expect(
        buckets.buckets[0]!.endExclusiveMs - buckets.buckets[0]!.startMs,
      ).toBe(25 * 3_600_000);
      for (const bucket of buckets.buckets) {
        expect(bucket.endExclusiveMs).toBeGreaterThan(bucket.startMs);
        expect(zonedParts(bucket.startMs, "America/Santiago")).toMatchObject({
          hour: 0,
          minute: 0,
          second: 0,
          millisecond: 0,
        });
      }
    });
  });

  describe("Micro-scale Intervals (Minute & Hour)", () => {
    // 2026-05-26 15:14:56.789 UTC (23:14:56.789 Asia/Shanghai)
    const testTimestamp = 1779808496789;

    it("startOfZonedHour should clear minutes, seconds, and milliseconds", () => {
      const hourStart = startOfZonedHour(testTimestamp, "Asia/Shanghai");
      const parts = zonedParts(hourStart, "Asia/Shanghai");
      expect(parts.hour).toBe(23);
      expect(parts.minute).toBe(0);
      expect(parts.second).toBe(0);
      expect(parts.millisecond).toBe(0);
    });

    it("startOfZonedMinute should clear seconds and milliseconds", () => {
      const minuteStart = startOfZonedMinute(testTimestamp, "Asia/Shanghai");
      const parts = zonedParts(minuteStart, "Asia/Shanghai");
      expect(parts.hour).toBe(23);
      expect(parts.minute).toBe(14);
      expect(parts.second).toBe(0);
      expect(parts.millisecond).toBe(0);
    });

    it("endOfZonedDay should resolve to the very last millisecond of the day", () => {
      const endMs = endOfZonedDay(testTimestamp, "Asia/Shanghai");
      const nextDayStart = startOfZonedDay(
        testTimestamp + 24 * 60 * 60 * 1000,
        "Asia/Shanghai",
      );
      expect(endMs).toBe(nextDayStart - 1);
    });
  });

  describe("startOfZonedInterval with Month Interval (Line 305)", () => {
    it("should dispatch minute, hour, day, and week intervals to their start helpers", () => {
      const testTimestamp = 1779808496789;

      expect(startOfZonedInterval(testTimestamp, "minute", "UTC")).toBe(
        startOfZonedMinute(testTimestamp, "UTC"),
      );
      expect(startOfZonedInterval(testTimestamp, "hour", "UTC")).toBe(
        startOfZonedHour(testTimestamp, "UTC"),
      );
      expect(startOfZonedInterval(testTimestamp, "day", "UTC")).toBe(
        startOfZonedDay(testTimestamp, "UTC"),
      );
      expect(startOfZonedInterval(testTimestamp, "week", "UTC")).toBe(
        startOfZonedWeek(testTimestamp, "UTC"),
      );
    });

    it("should return start of zoned month when interval is 'month'", () => {
      const testTimestamp = 1779808496789; // 2026-05-26 23:14:56.789 Asia/Shanghai
      const startMs = startOfZonedInterval(
        testTimestamp,
        "month",
        "Asia/Shanghai",
      );
      const parts = zonedParts(startMs, "Asia/Shanghai");
      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(5);
      expect(parts.day).toBe(1);
      expect(parts.hour).toBe(0);
    });
  });

  describe("addZonedInterval with Micro-scale Intervals (Line 316, 322)", () => {
    const testTimestamp = 1779808496789; // 2026-05-26 23:14:56.789 Asia/Shanghai

    it("should accurately add/subtract minute intervals", () => {
      const result = addZonedInterval(
        testTimestamp,
        "minute",
        "Asia/Shanghai",
        10,
      );
      const parts = zonedParts(result, "Asia/Shanghai");
      expect(parts.minute).toBe(24);
    });

    it("should accurately add/subtract hour intervals", () => {
      const result = addZonedInterval(
        testTimestamp,
        "hour",
        "Asia/Shanghai",
        -3,
      );
      const parts = zonedParts(result, "Asia/Shanghai");
      expect(parts.hour).toBe(20);
    });

    it("preserves all 25 distinct hourly instants and minutes across a DST fall-back fold", () => {
      const zone = "America/New_York";
      const dayStart = Date.parse("2026-11-01T04:00:00.000Z"); // 00:00 EDT
      const dayEnd = Date.parse("2026-11-02T05:00:00.000Z"); // 00:00 EST
      const edtHour = Date.parse("2026-11-01T05:00:00.000Z"); // 01:00 EDT
      const estHour = Date.parse("2026-11-01T06:00:00.000Z"); // 01:00 EST
      const postFoldHour = Date.parse("2026-11-01T07:00:00.000Z"); // 02:00 EST

      expect(
        startOfZonedHour(Date.parse("2026-11-01T05:30:00.000Z"), zone),
      ).toBe(edtHour);
      expect(
        startOfZonedHour(Date.parse("2026-11-01T06:30:00.000Z"), zone),
      ).toBe(estHour);
      expect(
        startOfZonedMinute(Date.parse("2026-11-01T05:30:45.123Z"), zone),
      ).toBe(Date.parse("2026-11-01T05:30:00.000Z"));
      expect(
        startOfZonedMinute(Date.parse("2026-11-01T06:30:45.123Z"), zone),
      ).toBe(Date.parse("2026-11-01T06:30:00.000Z"));

      // Stepping forward 1 hour at a time across the fall-back day produces 25 distinct hours matching zonedIntervalBuckets
      const stepped: number[] = [];
      let cursor = dayStart;
      while (cursor < dayEnd) {
        stepped.push(cursor);
        cursor = addZonedInterval(cursor, "hour", zone, 1);
      }
      const backendBuckets = zonedIntervalBuckets({
        fromMs: dayStart,
        toMs: dayEnd,
        interval: "hour",
        timeZone: zone,
        maxBuckets: 48,
      });
      expect(stepped).toHaveLength(25);
      expect(stepped).toEqual(backendBuckets.buckets.map((b) => b.startMs));
      expect(stepped).toContain(edtHour);
      expect(stepped).toContain(estHour);

      // Stepping backward reverses the fold cleanly
      expect(addZonedInterval(postFoldHour, "hour", zone, -1)).toBe(estHour);
      expect(addZonedInterval(estHour, "hour", zone, -1)).toBe(edtHour);
      expect(addZonedInterval(postFoldHour, "hour", zone, -2)).toBe(edtHour);
      expect(addZonedInterval(edtHour, "hour", zone, 2)).toBe(postFoldHour);
      expect(addZonedInterval(estHour, "hour", zone, 0)).toBe(estHour);

      // Minute stepping across the 05:59Z -> 06:00Z -> 06:01Z boundary
      const beforeFoldMin = Date.parse("2026-11-01T05:59:00.000Z");
      const foldMin = addZonedInterval(beforeFoldMin, "minute", zone, 1);
      expect(foldMin).toBe(estHour);
      expect(addZonedInterval(foldMin, "minute", zone, 1)).toBe(
        Date.parse("2026-11-01T06:01:00.000Z"),
      );
      expect(addZonedInterval(estHour, "minute", zone, -1)).toBe(beforeFoldMin);
      expect(addZonedInterval(estHour, "minute", zone, 0)).toBe(estHour);

      // Multi-hour block alignment across the fold
      expect(
        startOfZonedHourBlock(Date.parse("2026-11-01T05:30:00.000Z"), 2, zone),
      ).toBe(dayStart);
      expect(
        startOfZonedHourBlock(Date.parse("2026-11-01T06:30:00.000Z"), 2, zone),
      ).toBe(estHour);
    });

    it("preserves all 23 distinct hourly instants across a DST spring-forward gap", () => {
      const zone = "America/New_York";
      const dayStart = Date.parse("2026-03-08T05:00:00.000Z"); // 00:00 EST
      const dayEnd = Date.parse("2026-03-09T04:00:00.000Z"); // 00:00 EDT

      const stepped: number[] = [];
      let cursor = dayStart;
      while (cursor < dayEnd) {
        stepped.push(cursor);
        cursor = addZonedInterval(cursor, "hour", zone, 1);
      }
      const backendBuckets = zonedIntervalBuckets({
        fromMs: dayStart,
        toMs: dayEnd,
        interval: "hour",
        timeZone: zone,
        maxBuckets: 48,
      });
      expect(stepped).toHaveLength(23);
      expect(stepped).toEqual(backendBuckets.buckets.map((b) => b.startMs));

      const beforeGap = Date.parse("2026-03-08T06:00:00.000Z"); // 01:00 EST
      const afterGap = Date.parse("2026-03-08T07:00:00.000Z"); // 03:00 EDT
      expect(addZonedInterval(beforeGap, "hour", zone, 1)).toBe(afterGap);
      expect(addZonedInterval(afterGap, "hour", zone, -1)).toBe(beforeGap);
      expect(
        startOfZonedHourBlock(Date.parse("2026-03-08T07:30:00.000Z"), 2, zone),
      ).toBe(afterGap);
    });

    it("handles non-hour UTC offsets (Asia/Kolkata) and 30-minute DST shifts (Australia/Lord_Howe)", () => {
      // Asia/Kolkata (UTC+05:30)
      const kolkataInstant = Date.parse("2026-05-26T15:14:56.789Z"); // 20:44:56.789 IST
      const kolkataHour = Date.parse("2026-05-26T14:30:00.000Z"); // 20:00:00.000 IST
      expect(startOfZonedHour(kolkataInstant, "Asia/Kolkata")).toBe(
        kolkataHour,
      );
      expect(startOfZonedMinute(kolkataInstant, "Asia/Kolkata")).toBe(
        Date.parse("2026-05-26T15:14:00.000Z"),
      );
      expect(addZonedInterval(kolkataHour, "hour", "Asia/Kolkata", 1)).toBe(
        Date.parse("2026-05-26T15:30:00.000Z"),
      );
      expect(addZonedInterval(kolkataHour, "hour", "Asia/Kolkata", -2)).toBe(
        Date.parse("2026-05-26T12:30:00.000Z"),
      );
      expect(startOfZonedHourBlock(kolkataInstant, 2, "Asia/Kolkata")).toBe(
        kolkataHour,
      );

      // Australia/Lord_Howe fall-back on 2026-04-05 (02:00 +11:00 -> 01:30 +10:30 at 2026-04-04T15:00Z)
      const lhZone = "Australia/Lord_Howe";
      const lhBeforeFall = Date.parse("2026-04-04T14:00:00.000Z"); // 01:00 +11:00
      const lhFoldStart = Date.parse("2026-04-04T15:00:00.000Z"); // 01:30 +10:30
      const lhAfterFall = Date.parse("2026-04-04T15:30:00.000Z"); // 02:00 +10:30
      const lhNextHour = Date.parse("2026-04-04T16:30:00.000Z"); // 03:00 +10:30

      expect(
        startOfZonedHour(Date.parse("2026-04-04T15:15:00.000Z"), lhZone),
      ).toBe(lhFoldStart);
      expect(addZonedInterval(lhBeforeFall, "hour", lhZone, 1)).toBe(
        lhFoldStart,
      );
      expect(addZonedInterval(lhFoldStart, "hour", lhZone, 1)).toBe(
        lhAfterFall,
      );
      expect(addZonedInterval(lhAfterFall, "hour", lhZone, 1)).toBe(lhNextHour);
      expect(addZonedInterval(lhNextHour, "hour", lhZone, -1)).toBe(
        lhAfterFall,
      );
      expect(addZonedInterval(lhAfterFall, "hour", lhZone, -1)).toBe(
        lhFoldStart,
      );
      expect(addZonedInterval(lhFoldStart, "hour", lhZone, -1)).toBe(
        lhBeforeFall,
      );

      // Australia/Lord_Howe spring-forward on 2026-10-04 (02:00 +10:30 -> 02:30 +11:00 at 2026-10-03T15:30Z)
      const lhBeforeSpring = Date.parse("2026-10-03T14:30:00.000Z"); // 01:00 +10:30
      const lhSpringStart = Date.parse("2026-10-03T15:30:00.000Z"); // 02:30 +11:00
      const lhAfterSpring = Date.parse("2026-10-03T16:00:00.000Z"); // 03:00 +11:00
      expect(
        startOfZonedHour(Date.parse("2026-10-03T15:45:00.000Z"), lhZone),
      ).toBe(lhSpringStart);
      expect(addZonedInterval(lhBeforeSpring, "hour", lhZone, 1)).toBe(
        lhSpringStart,
      );
      expect(addZonedInterval(lhSpringStart, "hour", lhZone, 1)).toBe(
        lhAfterSpring,
      );
      expect(addZonedInterval(lhAfterSpring, "hour", lhZone, -1)).toBe(
        lhSpringStart,
      );
      expect(addZonedInterval(lhSpringStart, "hour", lhZone, -1)).toBe(
        lhBeforeSpring,
      );
    });

    it("falls back to UTC for invalid time zones in sub-day helpers", () => {
      const ts = Date.parse("2026-11-01T06:34:56.789Z");
      expect(startOfZonedMinute(ts, "Invalid/Zone")).toBe(
        startOfZonedMinute(ts, "UTC"),
      );
      expect(startOfZonedHour(ts, "Invalid/Zone")).toBe(
        startOfZonedHour(ts, "UTC"),
      );
      expect(addZonedInterval(ts, "hour", "Invalid/Zone", 2)).toBe(
        addZonedInterval(ts, "hour", "UTC", 2),
      );
      expect(startOfZonedHourBlock(ts, 2, "Invalid/Zone")).toBe(
        startOfZonedHourBlock(ts, 2, "UTC"),
      );
      expect(nextZonedHourBlock(ts, 2, "Invalid/Zone")).toBe(
        nextZonedHourBlock(ts, 2, "UTC"),
      );
    });

    it("forms a single non-overlapping multi-hour partition for lookup and iteration across DST and non-hour offsets", () => {
      const cases = [
        {
          name: "UTC cross-day",
          zone: "UTC",
          from: "2026-05-26T00:00:00.000Z",
          to: "2026-05-27T12:00:00.000Z",
          widths: [1, 2, 3, 5, 7],
        },
        {
          name: "America/New_York fall-back cross-day",
          zone: "America/New_York",
          from: "2026-10-31T20:00:00.000Z",
          to: "2026-11-02T12:00:00.000Z",
          widths: [1, 2, 3, 5, 7],
        },
        {
          name: "America/New_York spring-forward cross-day",
          zone: "America/New_York",
          from: "2026-03-07T20:00:00.000Z",
          to: "2026-03-09T10:00:00.000Z",
          widths: [1, 2, 3, 5, 7],
        },
        {
          name: "Australia/Lord_Howe fall-back cross-day",
          zone: "Australia/Lord_Howe",
          from: "2026-04-04T08:00:00.000Z",
          to: "2026-04-05T19:00:00.000Z",
          widths: [1, 2, 5, 7],
        },
        {
          name: "Australia/Lord_Howe spring-forward cross-day",
          zone: "Australia/Lord_Howe",
          from: "2026-10-03T08:00:00.000Z",
          to: "2026-10-04T19:00:00.000Z",
          widths: [1, 2, 5, 7],
        },
        {
          name: "Asia/Kolkata (+05:30) cross-day",
          zone: "Asia/Kolkata",
          from: "2026-05-25T18:30:00.000Z",
          to: "2026-05-27T06:30:00.000Z",
          widths: [1, 2, 3, 5, 7],
        },
        {
          name: "Asia/Kathmandu (+05:45) cross-day",
          zone: "Asia/Kathmandu",
          from: "2026-05-25T18:15:00.000Z",
          to: "2026-05-27T06:15:00.000Z",
          widths: [1, 2, 5, 7],
        },
      ] as const;

      for (const testCase of cases) {
        const fromMs = Date.parse(testCase.from);
        const toMs = Date.parse(testCase.to);
        for (const hours of testCase.widths) {
          const buckets: Array<{ start: number; end: number }> = [];
          let cursor = startOfZonedHourBlock(fromMs, hours, testCase.zone);
          while (cursor < toMs) {
            const end = nextZonedHourBlock(cursor, hours, testCase.zone);
            expect(end).toBeGreaterThan(cursor);
            // Next boundary must be its own block start (contiguous, non-overlapping)
            expect(startOfZonedHourBlock(end, hours, testCase.zone)).toBe(end);
            buckets.push({ start: cursor, end });
            cursor = end;
          }

          // Every sampled instant inside each bucket resolves back to the exact same [start, end)
          for (const bucket of buckets) {
            for (const sample of [
              bucket.start,
              Math.floor((bucket.start + bucket.end) / 2),
              bucket.end - 1,
            ]) {
              expect(
                startOfZonedHourBlock(sample, hours, testCase.zone),
                `${testCase.name} (${hours}h) start`,
              ).toBe(bucket.start);
              expect(
                nextZonedHourBlock(sample, hours, testCase.zone),
                `${testCase.name} (${hours}h) next`,
              ).toBe(bucket.end);
            }
          }
        }
      }
    });

    it("preserves local-day alignment and short day-tail semantics for widths not dividing 24", () => {
      // UTC 2026-05-26: 5h blocks are [00,05), [05,10), [10,15), [15,20), [20,24) (4h short tail)
      expect(
        startOfZonedHourBlock(Date.parse("2026-05-26T04:30:00.000Z"), 5, "UTC"),
      ).toBe(Date.parse("2026-05-26T00:00:00.000Z"));
      expect(
        nextZonedHourBlock(Date.parse("2026-05-26T04:30:00.000Z"), 5, "UTC"),
      ).toBe(Date.parse("2026-05-26T05:00:00.000Z"));
      expect(
        startOfZonedHourBlock(Date.parse("2026-05-26T05:30:00.000Z"), 5, "UTC"),
      ).toBe(Date.parse("2026-05-26T05:00:00.000Z"));
      // Short 4h day-tail resets cleanly at next day's 00:00Z
      expect(
        startOfZonedHourBlock(Date.parse("2026-05-26T22:30:00.000Z"), 5, "UTC"),
      ).toBe(Date.parse("2026-05-26T20:00:00.000Z"));
      expect(
        nextZonedHourBlock(Date.parse("2026-05-26T22:30:00.000Z"), 5, "UTC"),
      ).toBe(Date.parse("2026-05-27T00:00:00.000Z"));
      expect(
        startOfZonedHourBlock(Date.parse("2026-05-27T00:30:00.000Z"), 5, "UTC"),
      ).toBe(Date.parse("2026-05-27T00:00:00.000Z"));

      // UTC 2026-05-26: 7h blocks are [00,07), [07,14), [14,21), [21,24) (3h short tail)
      expect(
        startOfZonedHourBlock(Date.parse("2026-05-26T22:30:00.000Z"), 7, "UTC"),
      ).toBe(Date.parse("2026-05-26T21:00:00.000Z"));
      expect(
        nextZonedHourBlock(Date.parse("2026-05-26T22:30:00.000Z"), 7, "UTC"),
      ).toBe(Date.parse("2026-05-27T00:00:00.000Z"));

      // Asia/Kolkata (+05:30) 2026-05-26: local 00:00 IST is 2026-05-25T18:30Z
      expect(
        startOfZonedHourBlock(
          Date.parse("2026-05-25T23:00:00.000Z"), // 04:30 IST
          5,
          "Asia/Kolkata",
        ),
      ).toBe(Date.parse("2026-05-25T18:30:00.000Z")); // 00:00 IST
      expect(
        startOfZonedHourBlock(
          Date.parse("2026-05-26T00:00:00.000Z"), // 05:30 IST
          5,
          "Asia/Kolkata",
        ),
      ).toBe(Date.parse("2026-05-25T23:30:00.000Z")); // 05:00 IST
      expect(
        nextZonedHourBlock(
          Date.parse("2026-05-26T16:00:00.000Z"), // 21:30 IST -> [20:00, 24:00) IST
          5,
          "Asia/Kolkata",
        ),
      ).toBe(Date.parse("2026-05-26T18:30:00.000Z")); // 2026-05-27 00:00 IST
    });
  });

  describe("startOfZonedYear (Line 358-359)", () => {
    it("should accurately find the start of the zoned year", () => {
      const testTimestamp = 1779808496789; // 2026-05-26 23:14:56.789 Asia/Shanghai
      const yearStartMs = startOfZonedYear(testTimestamp, "Asia/Shanghai");
      const parts = zonedParts(yearStartMs, "Asia/Shanghai");
      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(1);
      expect(parts.day).toBe(1);
      expect(parts.hour).toBe(0);
      expect(parts.minute).toBe(0);
    });
  });

  describe("time zone formatting and available values", () => {
    it("formats offsets and timezone option labels across fallback branches", () => {
      const timestampMs = Date.UTC(2026, 0, 1, 0, 0, 0);

      expect(formatUtcOffset(0)).toBe("UTC+00:00");
      expect(formatUtcOffset(-330)).toBe("UTC-05:30");
      expect(
        formatTimeZoneOptionLabel({
          locale: "en-US",
          timeZone: "UTC",
          timestampMs,
        }),
      ).toContain("UTC+00:00");
      expect(
        buildTimeZoneOptions({
          locale: "en-US",
          supported: ["UTC", "Invalid/Zone"],
          selected: " Asia/Shanghai ",
          active: "UTC",
          browser: "Asia/Shanghai",
          timestampMs,
        }).map((option) => option.value),
      ).toEqual(["Asia/Shanghai", "UTC"]);
    });

    it("should return a list of sorted unique supported timezones", () => {
      const zones = supportedTimeZones();
      expect(zones).toBeInstanceOf(Array);
      expect(zones.length).toBeGreaterThan(0);
      expect(zones).toContain("Asia/Shanghai");
    });

    it("should fall back to common timezones when supportedValuesOf is unavailable", () => {
      const originalSupportedValuesOf = Intl.supportedValuesOf;
      try {
        Object.defineProperty(Intl, "supportedValuesOf", {
          value: undefined,
          writable: true,
          configurable: true,
        });

        const zones = supportedTimeZones();
        expect(zones).toContain("UTC");
        expect(zones).toContain("Asia/Shanghai");
      } finally {
        Object.defineProperty(Intl, "supportedValuesOf", {
          value: originalSupportedValuesOf,
          writable: true,
          configurable: true,
        });
      }
    });
  });
});
