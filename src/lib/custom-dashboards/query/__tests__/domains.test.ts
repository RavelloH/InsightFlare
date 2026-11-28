import { describe, expect, it } from "vitest";

import {
  goalBasis,
  hourlyMatrix,
  mergeOverviews,
  performanceMetric,
  performanceStatistic,
  previousWindow,
  projectEvents,
  projectGoal,
  projectPerformance,
  projectTeamTraffic,
  teamSiteRows,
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

  it("merges explicit site sets only when every site answered", () => {
    const metrics = (views: number, sessions: number, avg: number) => ({
      views,
      sessions,
      visitors: 2,
      bounces: 1,
      totalDurationMs: sessions * avg,
      avgDurationMs: avg,
      bounceRate: 0,
    });
    const site = (views: number, avg: number) => ({
      ok: true,
      data: metrics(views, 4, avg),
      previousData: metrics(views / 2, 2, avg),
      detail: {
        interval: "day" as const,
        data: [
          {
            bucket: 0,
            timestampMs: 1,
            ...metrics(views, 4, avg),
            source: "detail" as const,
          },
        ],
      },
    });
    const merged = mergeOverviews([site(10, 1_000), site(30, 3_000)]);
    expect(merged?.data).toMatchObject({
      views: 40,
      sessions: 8,
      visitors: 4,
      bounces: 2,
    });
    // Session-weighted: (4*1000 + 4*3000) / 8.
    expect(merged?.data.avgDurationMs).toBe(2_000);
    expect(merged?.data.bounceRate).toBe(0.25);
    expect(merged?.previousData?.views).toBe(20);
    expect(merged?.detail?.data).toHaveLength(1);
    expect(merged?.detail?.data[0]?.views).toBe(40);
    expect(mergeOverviews([site(10, 1), undefined])).toBeNull();
    expect(mergeOverviews([])).toBeNull();
  });

  it("covers every team metric and missing references", () => {
    const overview = (views: number) => ({
      views,
      sessions: views / 2,
      visitors: 1,
      bounces: 2,
      totalDurationMs: views * 100,
      avgDurationMs: 0,
      bounceRate: 0,
      approximateVisitors: false,
    });
    const data = { sites: [{ overview: overview(10) }], trend: [] } as never;
    const value = (id: string) => projectTeamTraffic(id, data)?.value;
    expect(value("traffic.sessions")).toBe(5);
    expect(value("traffic.visitors")).toBe(1);
    expect(value("traffic.bounces")).toBe(2);
    expect(value("traffic.avg-duration")).toBe(200);
    expect(value("traffic.views-per-session")).toBe(2);
    expect(projectTeamTraffic("traffic.views", data)?.reference).toBeNull();
    expect(projectTeamTraffic("traffic.views", undefined)).toBeNull();
    const empty = {
      sites: [{ overview: { ...overview(0), sessions: 0 } }],
      trend: [],
    } as never;
    expect(projectTeamTraffic("traffic.bounce-rate", empty)?.value).toBeNull();
    expect(projectTeamTraffic("traffic.avg-duration", empty)?.value).toBeNull();
    expect(
      projectTeamTraffic("traffic.views-per-session", empty)?.value,
    ).toBeNull();
    expect(
      projectGoal("goal.total", "sessions", undefined, undefined, undefined),
    ).toBeNull();
    expect(
      projectGoal("nope", "sessions", {} as never, undefined, undefined),
    ).toBeNull();
    expect(
      projectPerformance("performance.lcp", "p75", undefined, undefined),
    ).toBeNull();
    const noSamples = {
      summaries: { lcp: { avg: 1, p50: 1, p75: 1, p95: 1, samples: 0 } },
      trends: {},
    } as never;
    expect(
      projectPerformance("performance.lcp", "p75", noSamples, noSamples),
    ).toEqual({ value: null, reference: null, points: [] });
    expect(
      projectEvents("event.count", undefined, undefined, undefined),
    ).toBeNull();
    const point = {
      bucket: 0,
      timestampMs: Date.UTC(2024, 0, 7, 23),
      views: 1,
      sessions: 4,
      visitors: 1,
      bounces: 0,
      totalDurationMs: 0,
      avgDurationMs: 0,
      source: "detail",
    } as const;
    expect(
      hourlyMatrix([point], "sessions", "Asia/Shanghai").find(
        (cell) => cell.value > 0,
      ),
    ).toMatchObject({ day: 0, hour: 7, value: 4 });
  });
});

describe("team site rows", () => {
  it("ranks member sites by the measure and skips sites without data", () => {
    const site = (id: string, views: number, visitors: number) => ({
      id,
      name: id.toUpperCase(),
      overview: { views, visitors, sessions: visitors + 1 },
    });
    const data = {
      sites: [
        site("a", 10, 5),
        site("b", 30, 2),
        { id: "c", name: "C", overview: undefined },
      ],
      trend: [],
    } as never;
    expect(teamSiteRows(data, "views").map((row) => row.key)).toEqual([
      "b",
      "a",
    ]);
    expect(teamSiteRows(data, "visitors")[0]).toEqual({
      key: "a",
      label: "A",
      views: 10,
      visitors: 5,
      sessions: 6,
    });
    expect(teamSiteRows(undefined, "views")).toEqual([]);
  });
});
