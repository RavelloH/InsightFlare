import { describe, expect, it } from "vitest";

import { createQueryTime } from "@/lib/edge/analytics/contract";
import { compareOptions, options } from "@/lib/mcp/contract";
import {
  projectComparisonTrendBounds,
  projectQueryMeta,
  projectRetentionObservation,
} from "@/lib/mcp/query-result";

const time = createQueryTime(
  Date.parse("2026-12-11T12:00:00Z"),
  Date.parse("2026-12-14T12:00:00Z"),
  "UTC",
  Date.parse("2026-12-13T12:00:00Z"),
);

describe("MCP analytics contract", () => {
  it("leaves out only the time details that a query result states elsewhere", () => {
    const meta = {
      source: "raw",
      approximateVisitors: false,
      filterScope: { requested: "auto", resolved: "event" },
    } as const;
    const kept = {
      source: "raw",
      approximateVisitors: false,
      capturedAtMs: time.capturedAtMs,
    };
    expect(projectQueryMeta({ ...meta, time })).toEqual(kept);
    // A time condition in the filter can evaluate or read another range.
    const coverage = {
      filterRangeEmpty: true,
      readRange: time.range,
      fullHistory: true,
    };
    expect(
      projectQueryMeta({ ...meta, time: { ...time, ...coverage } }),
    ).toEqual({ ...kept, ...coverage });
  });

  it("reports effective comparison bucket bounds without changing calendar edges", () => {
    const plan = createQueryTime(
      Date.parse("2026-12-11T00:00:00Z"),
      Date.parse("2026-12-12T00:00:00Z"),
      "UTC",
      time.capturedAtMs,
    );
    const bucket = {
      fromMs: plan.range.startMs,
      toMs: plan.range.endExclusiveMs,
      metrics: {},
    };
    const response = projectComparisonTrendBounds(
      {
        trend: {
          interval: "day",
          points: [
            { index: 0, current: bucket, reference: bucket, change: {} },
          ],
        },
      },
      time.range,
      plan.range,
    );
    expect(response.trend.points[0]).toMatchObject({
      current: {
        fromMs: bucket.fromMs,
        effectiveFromMs: time.range.startMs,
        partial: true,
      },
      reference: {
        fromMs: bucket.fromMs,
        effectiveFromMs: bucket.fromMs,
        partial: false,
      },
    });
  });

  it("separates sparse observed zero from partial and future retention periods", () => {
    const original = [{ index: 0, visitors: 3, rate: 1 }];
    const response = projectRetentionObservation(
      {
        granularity: "day",
        cohorts: [
          {
            bucket: Date.parse("2026-12-11T00:00:00Z"),
            size: 3,
            periods: original,
          },
        ],
      },
      time,
    );
    expect(response.observation.observedToExclusiveMs).toBe(time.capturedAtMs);
    expect(response.cohorts[0]).toMatchObject({
      periods: original,
      observation: {
        completePeriods: { from: 1, through: 1 },
        partialPeriods: [0, 2],
        missingCompletePeriodMeans: "zero_observed_returns",
      },
    });
  });

  it("uses the canonical sort options and exposes page path performance", () => {
    const query = { dimension: "geo.country" };
    expect(compareOptions["traffic.breakdown"].parse(query).sort).toEqual({
      by: "current.views",
      direction: "desc",
    });
    expect(
      compareOptions["traffic.breakdown"].parse({
        ...query,
        sort: { by: "change.visitors.relative", direction: "asc" },
      }).sort.direction,
    ).toBe("asc");
    expect(
      compareOptions["traffic.breakdown"].safeParse({
        ...query,
        sort: { by: "change.bounceRate.relative" },
      }).success,
    ).toBe(false);
    expect(
      options["performance.breakdown"].parse({
        dimension: "page.path",
        metric: "lcp",
      }).dimension,
    ).toBe("page.path");
    expect(
      options["performance.breakdown"].safeParse({
        dimension: "client.browser",
        metric: "lcp",
      }).success,
    ).toBe(false);
  });
});
