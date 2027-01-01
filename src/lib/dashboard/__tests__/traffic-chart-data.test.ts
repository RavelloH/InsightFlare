import { describe, expect, it } from "vitest";

import {
  downsampleTrafficData,
  fillMissingTrafficData,
  safeChartCount,
} from "@/lib/dashboard/traffic-chart-data";

import {
  addZonedInterval as productAdd,
  startOfZonedInterval as productStart,
} from "../../../../packages/product-ui/src/charts/time-zone";
import { fillMissingTrafficData as productFill } from "../../../../packages/product-ui/src/charts/traffic-chart-data";

describe("traffic chart data", () => {
  it("normalizes invalid counts", () => {
    expect(safeChartCount(Number.NaN)).toBe(0);
    expect(safeChartCount(-2)).toBe(0);
    expect(safeChartCount(2.6)).toBe(3);
  });

  it("fills missing reporting intervals", () => {
    const data = fillMissingTrafficData(
      [
        { timestampMs: Date.UTC(2026, 7, 1), views: 10, visitors: 5 },
        { timestampMs: Date.UTC(2026, 7, 3), views: 6, visitors: 3 },
      ],
      "day",
      "UTC",
    );

    expect(data).toEqual([
      { timestampMs: Date.UTC(2026, 7, 1), views: 10, visitors: 5 },
      { timestampMs: Date.UTC(2026, 7, 2), views: 0, visitors: 0 },
      { timestampMs: Date.UTC(2026, 7, 3), views: 6, visitors: 3 },
    ]);
  });

  it("starts an all-time chart at its first valid data point without adding a trailing boundary bucket", () => {
    const first = Date.UTC(2026, 7, 1);
    expect(
      fillMissingTrafficData(
        [
          { timestampMs: first, views: 10, visitors: 5 },
          { timestampMs: first + 2 * 86_400_000, views: 6, visitors: 3 },
        ],
        "day",
        "UTC",
        { from: 0, to: Date.UTC(2026, 7, 4) },
      ),
    ).toEqual([
      { timestampMs: first, views: 10, visitors: 5 },
      { timestampMs: first + 86_400_000, views: 0, visitors: 0 },
      { timestampMs: first + 2 * 86_400_000, views: 6, visitors: 3 },
    ]);
    expect(
      fillMissingTrafficData(
        [
          { timestampMs: first, views: 10, visitors: 5 },
          { timestampMs: first + 2 * 86_400_000, views: 6, visitors: 3 },
        ],
        "day",
        "UTC",
        { from: 0, to: Date.UTC(2026, 7, 5) },
      ),
    ).toEqual([
      { timestampMs: first, views: 10, visitors: 5 },
      { timestampMs: first + 86_400_000, views: 0, visitors: 0 },
      { timestampMs: first + 2 * 86_400_000, views: 6, visitors: 3 },
      { timestampMs: first + 3 * 86_400_000, views: 0, visitors: 0 },
    ]);
  });

  it("preserves observed data points when range is narrower than observed timestamps", () => {
    const rows = [
      { timestampMs: Date.UTC(2026, 5, 8), views: 5, visitors: 3 },
      { timestampMs: Date.UTC(2026, 5, 12), views: 9, visitors: 4 },
    ];
    const range = {
      from: Date.UTC(2026, 5, 9),
      to: Date.UTC(2026, 5, 11),
    };
    const rootResult = fillMissingTrafficData(rows, "day", "UTC", range);
    const productResult = productFill(rows, "day", "UTC", range);
    expect(rootResult.map((point) => point.timestampMs)).toEqual([
      Date.UTC(2026, 5, 8),
      Date.UTC(2026, 5, 9),
      Date.UTC(2026, 5, 10),
      Date.UTC(2026, 5, 11),
      Date.UTC(2026, 5, 12),
    ]);
    expect(productResult).toEqual(rootResult);
  });

  it("maintains root and product-ui parity across spring-forward and fall-back DST boundaries", () => {
    const dstRanges = [
      {
        from: Date.UTC(2026, 2, 8, 8, 0, 0),
        to: Date.UTC(2026, 2, 9, 7, 0, 0),
      },
      {
        from: Date.UTC(2026, 10, 1, 7, 0, 0),
        to: Date.UTC(2026, 10, 2, 8, 0, 0),
      },
    ];
    for (const range of dstRanges) {
      const rows = [
        { timestampMs: range.from, views: 7, visitors: 4 },
        { timestampMs: range.to - 3_600_000, views: 2, visitors: 1 },
      ];
      for (const zone of ["UTC", "Asia/Shanghai", "America/Los_Angeles"]) {
        for (const interval of ["hour", "day"] as const) {
          const expected = fillMissingTrafficData(rows, interval, zone, range);
          expect(productFill(rows, interval, zone, range)).toEqual(expected);
          expect(expected.every((point) => point.timestampMs < range.to)).toBe(
            true,
          );
        }
      }
    }
  });

  it("preserves calendar buckets and counts across repeated chart calls, UTC and DST", () => {
    const from = Date.UTC(2026, 2, 6, 12);
    const range = { from, to: Date.UTC(2026, 2, 11, 12) };
    const rows = [
      { timestampMs: from, views: 10, visitors: 5 },
      { timestampMs: range.to, views: 3, visitors: 2 },
    ];
    for (const zone of ["UTC", "Asia/Shanghai", "America/Los_Angeles"]) {
      for (const interval of ["hour", "day", "week", "month"] as const) {
        const expected = fillMissingTrafficData(rows, interval, zone, range);
        expect(productFill(rows, interval, zone, range)).toEqual(expected);
        expect(productFill(rows, interval, zone, range)).toEqual(expected);
      }
    }
    for (const ts of [
      0,
      from,
      Date.UTC(2026, 10, 1, 9),
      Date.UTC(2024, 1, 29, 23, 59, 59, 999),
    ]) {
      for (const interval of [
        "minute",
        "hour",
        "day",
        "week",
        "month",
      ] as const) {
        expect(productStart(ts, interval, "UTC")).toBe(
          productStart(ts, interval, "Etc/UTC"),
        );
        expect(productAdd(ts, interval, "UTC")).toBe(
          productAdd(ts, interval, "Etc/UTC"),
        );
      }
    }
  });

  it("preserves all 25 distinct hourly buckets without merging counts on 2026-11-01 in America/New_York", () => {
    const zone = "America/New_York";
    const from = Date.parse("2026-11-01T04:00:00.000Z"); // 00:00 EDT
    const to = Date.parse("2026-11-02T05:00:00.000Z"); // 00:00 EST
    const edtHour = Date.parse("2026-11-01T05:00:00.000Z"); // 01:00 EDT
    const estHour = Date.parse("2026-11-01T06:00:00.000Z"); // 01:00 EST
    const rows = [
      { timestampMs: edtHour, views: 11, visitors: 7 },
      { timestampMs: estHour, views: 13, visitors: 9 },
    ];

    const rootResult = fillMissingTrafficData(rows, "hour", zone, { from, to });
    const productResult = productFill(rows, "hour", zone, { from, to });

    expect(rootResult).toHaveLength(25);
    expect(productResult).toEqual(rootResult);
    expect(rootResult.find((point) => point.timestampMs === edtHour)).toEqual({
      timestampMs: edtHour,
      views: 11,
      visitors: 7,
    });
    expect(rootResult.find((point) => point.timestampMs === estHour)).toEqual({
      timestampMs: estHour,
      views: 13,
      visitors: 9,
    });

    // Verify product-ui matches root on non-hour offsets and 30-minute DST shifts
    const lhRange = {
      from: Date.parse("2026-04-04T14:00:00.000Z"),
      to: Date.parse("2026-04-04T17:30:00.000Z"),
    };
    const lhRows = [
      {
        timestampMs: Date.parse("2026-04-04T14:00:00.000Z"),
        views: 5,
        visitors: 3,
      },
      {
        timestampMs: Date.parse("2026-04-04T15:00:00.000Z"),
        views: 8,
        visitors: 4,
      },
      {
        timestampMs: Date.parse("2026-04-04T15:30:00.000Z"),
        views: 6,
        visitors: 2,
      },
    ];
    expect(productFill(lhRows, "hour", "Australia/Lord_Howe", lhRange)).toEqual(
      fillMissingTrafficData(lhRows, "hour", "Australia/Lord_Howe", lhRange),
    );
  });

  it("downsamples counts without exceeding the view total", () => {
    expect(
      downsampleTrafficData(
        [
          { timestampMs: 1, views: 2, visitors: 3 },
          { timestampMs: 2, views: 4, visitors: 2 },
          { timestampMs: 3, views: 5, visitors: 4 },
        ],
        2,
      ),
    ).toEqual([
      { timestampMs: 2, views: 6, visitors: 5 },
      { timestampMs: 3, views: 5, visitors: 4 },
    ]);
  });
});
