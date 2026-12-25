import { describe, expect, it } from "vitest";

import {
  resolveApiV1ComparisonDatasetTimeRange,
  resolveApiV1PreviousPeriod,
  resolveApiV1TimeRange,
} from "@/lib/api-v1/analytics/time-range";
import {
  buildCalendarBucketPlan,
  createTimeRange,
  normalizeReportingTimeZone,
} from "@/lib/edge/analytics/contract/helpers";
describe("API v1 typed time ranges", () => {
  const capturedAtMs = Date.parse("2026-08-19T12:34:56.000Z");

  it("resolves preset ranges from one captured clock", () => {
    const first = resolveApiV1TimeRange(
      { kind: "preset", preset: "today", timeZone: "UTC" },
      capturedAtMs,
    );
    const second = resolveApiV1TimeRange(
      { kind: "preset", preset: "today", timeZone: "UTC" },
      capturedAtMs,
    );
    expect(first).toEqual(second);
    expect(first).toEqual({
      from: "2026-08-19T00:00:00.000Z",
      to: "2026-08-19T12:34:56.000Z",
      timeZone: "UTC",
    });
  });

  it("uses calendar semantics across DST boundaries", () => {
    const range = resolveApiV1TimeRange(
      {
        kind: "preset",
        preset: "last_7_days",
        timeZone: "America/New_York",
      },
      Date.parse("2026-03-10T12:00:00.000Z"),
    );
    expect(range?.timeZone).toBe("America/New_York");
    expect(Date.parse(range!.to) - Date.parse(range!.from)).toBeGreaterThan(
      6 * 24 * 60 * 60 * 1000,
    );
  });

  it("rejects reversed absolute ranges", () => {
    expect(
      resolveApiV1TimeRange(
        {
          kind: "absolute",
          from: "2026-08-02T00:00:00Z",
          to: "2026-08-01T00:00:00Z",
        },
        capturedAtMs,
      ),
    ).toBeNull();
  });

  it.each([
    "yesterday",
    "last_30_days",
    "this_week",
    "last_week",
    "this_month",
    "last_month",
  ] as const)("resolves %s with a non-empty half-open range", (preset) => {
    const range = resolveApiV1TimeRange(
      { kind: "preset", preset, timeZone: "Asia/Shanghai" },
      capturedAtMs,
    );
    expect(range).not.toBeNull();
    expect(Date.parse(range!.to)).toBeGreaterThan(Date.parse(range!.from));
  });

  it("preserves absolute ranges in canonical UTC form and supports leap boundaries", () => {
    expect(
      resolveApiV1TimeRange(
        {
          kind: "absolute",
          from: "2024-02-29T00:00:00+08:00",
          to: "2024-03-01T00:00:00+08:00",
          timeZone: "Asia/Shanghai",
        },
        capturedAtMs,
      ),
    ).toEqual({
      from: "2024-02-28T16:00:00.000Z",
      to: "2024-02-29T16:00:00.000Z",
      timeZone: "Asia/Shanghai",
    });
  });

  it("resolves explicit comparison datasets under one captured timezone", () => {
    const range = resolveApiV1ComparisonDatasetTimeRange(
      { kind: "preset", preset: "today" },
      "Asia/Shanghai",
      capturedAtMs,
    );
    expect(range).toEqual({
      from: "2026-08-18T16:00:00.000Z",
      to: "2026-08-19T12:34:56.000Z",
      timeZone: "Asia/Shanghai",
    });
  });

  it("derives previous period from exact milliseconds, including DST windows", () => {
    const current = {
      from: "2026-03-08T05:00:00.000Z",
      to: "2026-03-10T04:00:00.000Z",
      timeZone: "America/New_York",
    };
    expect(resolveApiV1PreviousPeriod(current)).toEqual({
      a: current,
      b: {
        from: "2026-03-06T06:00:00.000Z",
        to: "2026-03-08T05:00:00.000Z",
        timeZone: "America/New_York",
      },
    });
  });

  it("derives UTC unequal-month previous_period using the requested granularity", () => {
    const marchUtc = {
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-04-01T00:00:00.000Z",
      timeZone: "UTC",
    };
    // Default (summary-only / no granularity): equal-length 31-day preceding period
    expect(resolveApiV1PreviousPeriod(marchUtc)).toEqual({
      a: marchUtc,
      b: {
        from: "2026-01-29T00:00:00.000Z",
        to: "2026-03-01T00:00:00.000Z",
        timeZone: "UTC",
      },
    });
    // Hourly trend: equal-length 744 hours (31 days)
    expect(resolveApiV1PreviousPeriod(marchUtc, "hour")).toEqual({
      a: marchUtc,
      b: {
        from: "2026-01-29T00:00:00.000Z",
        to: "2026-03-01T00:00:00.000Z",
        timeZone: "UTC",
      },
    });
    // Daily trend: 31 calendar days (not 28-day February)
    expect(resolveApiV1PreviousPeriod(marchUtc, "day")).toEqual({
      a: marchUtc,
      b: {
        from: "2026-01-29T00:00:00.000Z",
        to: "2026-03-01T00:00:00.000Z",
        timeZone: "UTC",
      },
    });
    // Monthly trend: preceding calendar month (February, 1 monthly bucket)
    expect(resolveApiV1PreviousPeriod(marchUtc, "month")).toEqual({
      a: marchUtc,
      b: {
        from: "2026-02-01T00:00:00.000Z",
        to: "2026-03-01T00:00:00.000Z",
        timeZone: "UTC",
      },
    });
  });

  it("aligns multi-day previous periods on calendar boundaries when day granularity is requested", () => {
    const current = {
      from: "2026-03-08T05:00:00.000Z",
      to: "2026-03-10T04:00:00.000Z",
      timeZone: "America/New_York",
    };
    const resolved = resolveApiV1PreviousPeriod(current, "day");
    expect(resolved).toEqual({
      a: current,
      b: {
        from: "2026-03-06T05:00:00.000Z",
        to: "2026-03-08T05:00:00.000Z",
        timeZone: "America/New_York",
      },
    });
    const currentPlan = buildCalendarBucketPlan({
      range: createTimeRange(
        Date.parse(resolved!.a.from),
        Date.parse(resolved!.a.to),
      ),
      granularity: "day",
      reportingTimeZone: normalizeReportingTimeZone(current.timeZone),
    });
    const referencePlan = buildCalendarBucketPlan({
      range: createTimeRange(
        Date.parse(resolved!.b.from),
        Date.parse(resolved!.b.to),
      ),
      granularity: "day",
      reportingTimeZone: normalizeReportingTimeZone(current.timeZone),
    });
    expect(currentPlan.buckets).toHaveLength(2);
    expect(referencePlan.buckets).toHaveLength(2);
  });

  it.each([
    {
      label:
        "23-hour spring-forward day with day granularity (America/New_York)",
      current: {
        from: "2026-03-08T05:00:00.000Z",
        to: "2026-03-09T04:00:00.000Z",
        timeZone: "America/New_York",
      },
      expectedFrom: "2026-03-07T05:00:00.000Z",
      granularity: "day" as const,
      expectedBuckets: 1,
    },
    {
      label:
        "23-hour spring-forward day with hour granularity (America/New_York)",
      current: {
        from: "2026-03-08T05:00:00.000Z",
        to: "2026-03-09T04:00:00.000Z",
        timeZone: "America/New_York",
      },
      expectedFrom: "2026-03-07T06:00:00.000Z",
      granularity: "hour" as const,
      expectedBuckets: 23,
    },
    {
      label: "25-hour fall-back day with day granularity (America/New_York)",
      current: {
        from: "2026-11-01T04:00:00.000Z",
        to: "2026-11-02T05:00:00.000Z",
        timeZone: "America/New_York",
      },
      expectedFrom: "2026-10-31T04:00:00.000Z",
      granularity: "day" as const,
      expectedBuckets: 1,
    },
    {
      label: "25-hour fall-back day with hour granularity (America/New_York)",
      current: {
        from: "2026-11-01T04:00:00.000Z",
        to: "2026-11-02T05:00:00.000Z",
        timeZone: "America/New_York",
      },
      expectedFrom: "2026-10-31T03:00:00.000Z",
      granularity: "hour" as const,
      expectedBuckets: 25,
    },
    {
      label: "23-hour positive-offset spring-forward day (Europe/Berlin)",
      current: {
        from: "2026-03-28T23:00:00.000Z",
        to: "2026-03-29T22:00:00.000Z",
        timeZone: "Europe/Berlin",
      },
      expectedFrom: "2026-03-27T23:00:00.000Z",
      granularity: "day" as const,
      expectedBuckets: 1,
    },
    {
      label: "25-hour positive-offset fall-back day (Europe/Berlin)",
      current: {
        from: "2026-10-24T22:00:00.000Z",
        to: "2026-10-25T23:00:00.000Z",
        timeZone: "Europe/Berlin",
      },
      expectedFrom: "2026-10-23T22:00:00.000Z",
      granularity: "day" as const,
      expectedBuckets: 1,
    },
    {
      label: "midnight spring-forward day (America/Havana)",
      current: {
        from: "2026-03-08T05:00:00.000Z",
        to: "2026-03-09T04:00:00.000Z",
        timeZone: "America/Havana",
      },
      expectedFrom: "2026-03-07T05:00:00.000Z",
      granularity: "day" as const,
      expectedBuckets: 1,
    },
    {
      label: "day after midnight spring-forward (America/Havana)",
      current: {
        from: "2026-03-09T04:00:00.000Z",
        to: "2026-03-10T04:00:00.000Z",
        timeZone: "America/Havana",
      },
      expectedFrom: "2026-03-08T05:00:00.000Z",
      granularity: "day" as const,
      expectedBuckets: 1,
    },
    {
      label: "positive-offset midnight spring-forward day (Asia/Beirut)",
      current: {
        from: "2026-03-28T22:00:00.000Z",
        to: "2026-03-29T21:00:00.000Z",
        timeZone: "Asia/Beirut",
      },
      expectedFrom: "2026-03-27T22:00:00.000Z",
      granularity: "day" as const,
      expectedBuckets: 1,
    },
    {
      label: "week spanning spring-forward (America/New_York)",
      current: {
        from: "2026-03-02T05:00:00.000Z",
        to: "2026-03-09T04:00:00.000Z",
        timeZone: "America/New_York",
      },
      expectedFrom: "2026-02-23T05:00:00.000Z",
      granularity: "week" as const,
      expectedBuckets: 1,
    },
    {
      label:
        "month spanning spring-forward with month granularity (America/New_York)",
      current: {
        from: "2026-03-01T05:00:00.000Z",
        to: "2026-04-01T04:00:00.000Z",
        timeZone: "America/New_York",
      },
      expectedFrom: "2026-02-01T05:00:00.000Z",
      granularity: "month" as const,
      expectedBuckets: 1,
    },
    {
      label:
        "month spanning spring-forward with day granularity (America/New_York)",
      current: {
        from: "2026-03-01T05:00:00.000Z",
        to: "2026-04-01T04:00:00.000Z",
        timeZone: "America/New_York",
      },
      expectedFrom: "2026-01-29T05:00:00.000Z",
      granularity: "day" as const,
      expectedBuckets: 31,
    },
    {
      label: "non-DST zone (Asia/Shanghai)",
      current: {
        from: "2026-08-18T16:00:00.000Z",
        to: "2026-08-25T16:00:00.000Z",
        timeZone: "Asia/Shanghai",
      },
      expectedFrom: "2026-08-11T16:00:00.000Z",
      granularity: "day" as const,
      expectedBuckets: 7,
    },
  ])(
    "aligns previous period with equal bucket counts for $label",
    ({ current, expectedFrom, granularity, expectedBuckets }) => {
      const resolved = resolveApiV1PreviousPeriod(current, granularity);
      expect(resolved).toEqual({
        a: current,
        b: {
          from: expectedFrom,
          to: current.from,
          timeZone: current.timeZone,
        },
      });
      const reportingTimeZone = normalizeReportingTimeZone(current.timeZone);
      const planA = buildCalendarBucketPlan({
        range: createTimeRange(
          Date.parse(resolved!.a.from),
          Date.parse(resolved!.a.to),
        ),
        granularity,
        reportingTimeZone,
      });
      const planB = buildCalendarBucketPlan({
        range: createTimeRange(
          Date.parse(resolved!.b.from),
          Date.parse(resolved!.b.to),
        ),
        granularity,
        reportingTimeZone,
      });
      expect(planA.buckets).toHaveLength(expectedBuckets);
      expect(planB.buckets).toHaveLength(expectedBuckets);
    },
  );

  it("keeps equal daily bucket counts for partial-day rolling presets across DST and non-DST zones", () => {
    const cases = [
      {
        preset: "last_7_days" as const,
        timeZone: "America/New_York",
        // 2026-11-02 23:30 EST (day after 25-hour fall-back day)
        nowMs: Date.parse("2026-11-03T04:30:00.000Z"),
        expectedDays: 7,
      },
      {
        preset: "last_7_days" as const,
        timeZone: "America/New_York",
        // 2026-11-01 23:30 EST (24.5h into the 25-hour fall-back day)
        nowMs: Date.parse("2026-11-02T04:30:00.000Z"),
        expectedDays: 7,
      },
      {
        preset: "last_30_days" as const,
        timeZone: "America/Havana",
        // 2026-03-10 15:00 EDT (across midnight spring-forward)
        nowMs: Date.parse("2026-03-10T19:00:00.000Z"),
        expectedDays: 30,
      },
      {
        preset: "this_week" as const,
        timeZone: "Europe/Berlin",
        // 2026-03-29 18:00 CEST (Sunday of spring-forward week)
        nowMs: Date.parse("2026-03-29T16:00:00.000Z"),
        expectedDays: 7,
      },
      {
        preset: "today" as const,
        timeZone: "America/New_York",
        // 2026-11-01 23:30 EST (24.5h into 25-hour fall-back day)
        nowMs: Date.parse("2026-11-02T04:30:00.000Z"),
        expectedDays: 1,
      },
      {
        preset: "today" as const,
        timeZone: "America/New_York",
        // 2026-03-09 23:30 EDT (23.5h into day after 23-hour spring-forward day)
        nowMs: Date.parse("2026-03-10T03:30:00.000Z"),
        expectedDays: 1,
      },
      {
        preset: "last_7_days" as const,
        timeZone: "UTC",
        nowMs: capturedAtMs,
        expectedDays: 7,
      },
    ];

    for (const testCase of cases) {
      const current = resolveApiV1TimeRange(
        {
          kind: "preset",
          preset: testCase.preset,
          timeZone: testCase.timeZone,
        },
        testCase.nowMs,
      );
      expect(current).not.toBeNull();
      const previous = resolveApiV1PreviousPeriod(current!, "day");
      expect(previous).not.toBeNull();

      const reportingTimeZone = normalizeReportingTimeZone(testCase.timeZone);
      const planA = buildCalendarBucketPlan({
        range: createTimeRange(
          Date.parse(previous!.a.from),
          Date.parse(previous!.a.to),
        ),
        granularity: "day",
        reportingTimeZone,
      });
      const planB = buildCalendarBucketPlan({
        range: createTimeRange(
          Date.parse(previous!.b.from),
          Date.parse(previous!.b.to),
        ),
        granularity: "day",
        reportingTimeZone,
      });
      expect(planA.buckets).toHaveLength(testCase.expectedDays);
      expect(planB.buckets).toHaveLength(testCase.expectedDays);
    }

    // In non-DST UTC, partial-day rolling previous period matches exact elapsed ms
    const utcRolling = resolveApiV1TimeRange(
      { kind: "preset", preset: "last_7_days", timeZone: "UTC" },
      capturedAtMs,
    )!;
    const utcPrev = resolveApiV1PreviousPeriod(utcRolling, "day")!;
    expect(Date.parse(utcPrev.b.to) - Date.parse(utcPrev.b.from)).toBe(
      Date.parse(utcRolling.to) - Date.parse(utcRolling.from),
    );
  });

  it("preserves exact millisecond duration semantics for sub-day windows", () => {
    const subDay = {
      from: "2026-03-08T10:00:00.000Z",
      to: "2026-03-08T14:30:00.000Z",
      timeZone: "America/New_York",
    };
    expect(resolveApiV1PreviousPeriod(subDay)).toEqual({
      a: subDay,
      b: {
        from: "2026-03-08T05:30:00.000Z",
        to: "2026-03-08T10:00:00.000Z",
        timeZone: "America/New_York",
      },
    });
    expect(resolveApiV1PreviousPeriod(subDay, "hour")).toEqual({
      a: subDay,
      b: {
        from: "2026-03-08T05:30:00.000Z",
        to: "2026-03-08T10:00:00.000Z",
        timeZone: "America/New_York",
      },
    });

    const today = resolveApiV1TimeRange(
      { kind: "preset", preset: "today", timeZone: "America/New_York" },
      Date.parse("2026-03-08T14:30:00.000Z"),
    )!;
    const prevToday = resolveApiV1PreviousPeriod(today, "day")!;
    expect(Date.parse(prevToday.b.to) - Date.parse(prevToday.b.from)).toBe(
      Date.parse(today.to) - Date.parse(today.from),
    );
  });
});
