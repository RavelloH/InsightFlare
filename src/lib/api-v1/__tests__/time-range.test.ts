import { describe, expect, it } from "vitest";

import {
  resolveApiV1ComparisonDatasetTimeRange,
  resolveApiV1PreviousPeriod,
  resolveApiV1TimeRange,
} from "@/lib/api-v1/analytics/time-range";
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

  it("preserves equal-length previous_period across UTC unequal months and DST windows", () => {
    const cases = [
      {
        label: "UTC February (28 days -> Jan 4..Feb 1)",
        current: {
          from: "2026-02-01T00:00:00.000Z",
          to: "2026-03-01T00:00:00.000Z",
          timeZone: "UTC",
        },
        expectedFrom: "2026-01-04T00:00:00.000Z",
      },
      {
        label: "UTC March (31 days -> Jan 29..Mar 1)",
        current: {
          from: "2026-03-01T00:00:00.000Z",
          to: "2026-04-01T00:00:00.000Z",
          timeZone: "UTC",
        },
        expectedFrom: "2026-01-29T00:00:00.000Z",
      },
      {
        label: "23-hour spring-forward day (America/New_York)",
        current: {
          from: "2026-03-08T05:00:00.000Z",
          to: "2026-03-09T04:00:00.000Z",
          timeZone: "America/New_York",
        },
        expectedFrom: "2026-03-07T06:00:00.000Z",
      },
      {
        label: "25-hour fall-back day (America/New_York)",
        current: {
          from: "2026-11-01T04:00:00.000Z",
          to: "2026-11-02T05:00:00.000Z",
          timeZone: "America/New_York",
        },
        expectedFrom: "2026-10-31T03:00:00.000Z",
      },
      {
        label: "midnight spring-forward day (America/Havana)",
        current: {
          from: "2026-03-08T05:00:00.000Z",
          to: "2026-03-09T04:00:00.000Z",
          timeZone: "America/Havana",
        },
        expectedFrom: "2026-03-07T06:00:00.000Z",
      },
      {
        label: "positive-offset midnight spring-forward day (Asia/Beirut)",
        current: {
          from: "2026-03-28T22:00:00.000Z",
          to: "2026-03-29T21:00:00.000Z",
          timeZone: "Asia/Beirut",
        },
        expectedFrom: "2026-03-27T23:00:00.000Z",
      },
      {
        label: "non-DST zone (Asia/Shanghai)",
        current: {
          from: "2026-08-18T16:00:00.000Z",
          to: "2026-08-25T16:00:00.000Z",
          timeZone: "Asia/Shanghai",
        },
        expectedFrom: "2026-08-11T16:00:00.000Z",
      },
    ];

    for (const { current, expectedFrom } of cases) {
      const resolved = resolveApiV1PreviousPeriod(current);
      expect(resolved).toEqual({
        a: current,
        b: {
          from: expectedFrom,
          to: current.from,
          timeZone: current.timeZone,
        },
      });
      expect(Date.parse(resolved!.b.to) - Date.parse(resolved!.b.from)).toBe(
        Date.parse(current.to) - Date.parse(current.from),
      );
    }
  });

  it("resolves presets cleanly across midnight DST spring-forward transitions", () => {
    // 2026-03-09 12:00 EDT in America/Havana -> yesterday is the 23h spring-forward day [01:00 CDT, next 00:00 CDT)
    const havanaYesterday = resolveApiV1TimeRange(
      { kind: "preset", preset: "yesterday", timeZone: "America/Havana" },
      Date.parse("2026-03-09T16:00:00.000Z"),
    );
    expect(havanaYesterday).toEqual({
      from: "2026-03-08T05:00:00.000Z",
      to: "2026-03-09T04:00:00.000Z",
      timeZone: "America/Havana",
    });

    // 2026-03-30 12:00 EEST in Asia/Beirut -> yesterday is the 23h spring-forward day [01:00 EEST, next 00:00 EEST)
    const beirutYesterday = resolveApiV1TimeRange(
      { kind: "preset", preset: "yesterday", timeZone: "Asia/Beirut" },
      Date.parse("2026-03-30T09:00:00.000Z"),
    );
    expect(beirutYesterday).toEqual({
      from: "2026-03-28T22:00:00.000Z",
      to: "2026-03-29T21:00:00.000Z",
      timeZone: "Asia/Beirut",
    });
  });
});
