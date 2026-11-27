import { describe, expect, it } from "vitest";

import {
  goalBasis,
  hourlyMatrix,
  performanceMetric,
  performanceStatistic,
  previousWindow,
  projectEvents,
  projectGoal,
  projectPerformance,
  projectTeamTraffic,
} from "@/lib/custom-dashboards/query/domains";

const metric = (total: number, converted: number) => ({
  total,
  converted,
  conversionRate: total ? converted / total : 0,
});

describe("domain projections", () => {
  it("reads event totals and only event counts as a series", () => {
    const summary = (events: number) =>
      ({
        ok: true,
        summary: {
          events,
          eventTypes: 3,
          sessions: 4,
          visitors: 2,
          avgEventsPerSession: 1.5,
        },
        cards: {},
      }) as never;
    const trend = {
      interval: "day",
      series: [],
      data: [{ bucket: 0, timestampMs: 1, totalEvents: 7, eventsBySeries: {} }],
    } as never;
    expect(
      projectEvents("event.count", summary(10), summary(5), trend),
    ).toEqual({
      value: 10,
      reference: 5,
      points: [{ timestampMs: 1, value: 7 }],
    });
    expect(projectEvents("event.types", summary(10), undefined, trend)).toEqual(
      {
        value: 3,
        reference: null,
        points: [],
      },
    );
    expect(
      projectEvents("traffic.views", summary(1), undefined, undefined),
    ).toBeNull();
  });

  it("treats a goal rate with no sessions as missing, not zero", () => {
    const data = (total: number, converted: number) =>
      ({
        ok: true,
        data: {
          goal: {},
          summary: {
            sessions: metric(total, converted),
            visitors: metric(total, converted),
          },
        },
      }) as never;
    const series = {
      ok: true,
      data: {
        goal: {},
        interval: "day",
        timeseries: [
          { timestampMs: 1, sessions: metric(0, 0), visitors: metric(0, 0) },
          { timestampMs: 2, sessions: metric(4, 1), visitors: metric(4, 1) },
        ],
      },
    } as never;
    expect(
      projectGoal(
        "goal.conversion-rate",
        "sessions",
        data(0, 0),
        undefined,
        series,
      ),
    ).toEqual({
      value: null,
      reference: null,
      points: [{ timestampMs: 2, value: 0.25 }],
    });
    expect(
      projectGoal(
        "goal.converted",
        "visitors",
        data(8, 2),
        data(4, 1),
        undefined,
      )?.reference,
    ).toBe(1);
    expect(goalBasis("visitors")).toBe("visitors");
    expect(goalBasis("other")).toBe("sessions");
  });

  it("uses the chosen percentile and skips buckets without samples", () => {
    const stats = (p75: number | null, samples: number) => ({
      avg: 1,
      p50: 1,
      p75,
      p95: 9,
      samples,
    });
    const data = {
      summaries: { lcp: stats(2_500, 10) },
      trends: {
        lcp: [
          { bucket: 0, timestampMs: 1, ...stats(null, 0) },
          { bucket: 1, timestampMs: 2, ...stats(3_000, 4) },
        ],
      },
    } as never;
    expect(
      projectPerformance("performance.lcp", "p75", data, undefined),
    ).toEqual({
      value: 2_500,
      reference: null,
      points: [{ timestampMs: 2, value: 3_000 }],
    });
    expect(performanceMetric("performance.cls")).toBe("cls");
    expect(performanceMetric("traffic.views")).toBeNull();
    expect(performanceStatistic("p95")).toBe("p95");
    expect(performanceStatistic("max")).toBe("p75");
  });

  it("sums team sites and recomputes ratios from the sums", () => {
    const overview = (views: number, sessions: number, bounces: number) => ({
      views,
      sessions,
      visitors: 1,
      bounces,
      totalDurationMs: sessions * 1_000,
      avgDurationMs: 0,
      bounceRate: 0,
      approximateVisitors: false,
    });
    const data = {
      sites: [
        { overview: overview(10, 4, 2), previousOverview: overview(5, 2, 1) },
        { overview: overview(30, 6, 3) },
      ],
      trend: [
        {
          bucket: 0,
          timestampMs: 1,
          sites: [
            { siteId: "a", views: 2, visitors: 1 },
            { siteId: "b", views: 3, visitors: 2 },
          ],
        },
      ],
    } as never;
    expect(projectTeamTraffic("traffic.views", data)).toEqual({
      value: 40,
      reference: 5,
      points: [{ timestampMs: 1, value: 5 }],
    });
    expect(projectTeamTraffic("traffic.bounce-rate", data)?.value).toBeCloseTo(
      0.5,
    );
    expect(projectTeamTraffic("traffic.sessions", data)?.points).toEqual([]);
    expect(projectTeamTraffic("event.count", data)).toBeNull();
  });

  it("builds previous windows and weekday × hour matrices", () => {
    expect(previousWindow({ from: 100, to: 160, interval: "day" })).toEqual({
      from: 40,
      to: 100,
      interval: "day",
    });
    const monday9 = Date.UTC(2024, 0, 1, 9);
    const point = (timestampMs: number, views: number) =>
      ({
        bucket: 0,
        timestampMs,
        views,
        sessions: 1,
        visitors: 1,
        bounces: 0,
        totalDurationMs: 0,
        avgDurationMs: 0,
        source: "detail",
      }) as const;
    const cells = hourlyMatrix(
      [point(monday9, 3), point(monday9 + 7 * 86_400_000, 4)],
      "views",
      "UTC",
    );
    expect(cells).toHaveLength(7 * 24);
    expect(cells.find((cell) => cell.day === 0 && cell.hour === 9)?.value).toBe(
      7,
    );
    expect(cells.reduce((sum, cell) => sum + cell.value, 0)).toBe(7);
  });
});
