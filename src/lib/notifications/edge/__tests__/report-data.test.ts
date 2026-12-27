import { beforeEach, describe, expect, it, vi } from "vitest";

import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
const queryOverviewAggregate = vi.hoisted(() => vi.fn());
const queryTrendAggregate = vi.hoisted(() => vi.fn());
const queryTopPagesFromD1 = vi.hoisted(() => vi.fn());
const queryTopReferrersFromD1 = vi.hoisted(() => vi.fn());
vi.mock("@/lib/edge/analytics/providers/d1/internal/overview", () => ({
  queryOverviewAggregate,
  queryTrendAggregate,
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/pages", () => ({
  queryTopPagesFromD1,
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/referrers", () => ({
  queryTopReferrersFromD1,
}));
import {
  createNotificationInvocationCache,
  getOrCreateCachedPromise,
} from "@/lib/notifications/edge/notification-cache";
import {
  loadCumulativeMetricValue,
  loadDailyReportData,
  loadSiteLastSeenAt,
  notificationReportWindowFor,
} from "@/lib/notifications/edge/report-data";
function envWithLastSeen(lastSeenAt: number | null) {
  const bind = vi.fn(() => ({
    first: vi.fn(() => Promise.resolve({ lastSeenAt })),
  }));
  return {
    env: {
      DB: {
        prepare: vi.fn(() => ({ bind })),
      },
    },
    bind,
  };
}
describe("notification report data", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("starts a week at local midnight on both sides of a clock change", () => {
    const window = notificationReportWindowFor({
      reportType: "weekly",
      now: Date.UTC(2026, 2, 31, 12) / 1000,
      timezone: "Europe/Berlin",
    });
    expect(new Date(window.startMs).toISOString()).toBe(
      "2026-03-22T23:00:00.000Z",
    );
    expect(new Date(window.endExclusiveMs).toISOString()).toBe(
      "2026-03-29T22:00:00.000Z",
    );
  });

  it("builds calendar report windows for previous complete periods", () => {
    const now = Date.UTC(2026, 6, 15, 12) / 1000;

    expect(
      notificationReportWindowFor({
        reportType: "weekly",
        now,
        timezone: "UTC",
      }).label,
    ).toBe("2026-07-06 to 2026-07-12");
    expect(
      notificationReportWindowFor({
        reportType: "monthly",
        now,
        timezone: "UTC",
      }).label,
    ).toBe("2026-06");
    expect(
      notificationReportWindowFor({
        reportType: "quarterly",
        now,
        timezone: "UTC",
      }).label,
    ).toBe("2026 Q2");
    expect(
      notificationReportWindowFor({
        reportType: "yearly",
        now,
        timezone: "UTC",
      }).label,
    ).toBe("2025");
  });

  it("loads daily report data from site metadata and aggregate queries", async () => {
    queryOverviewAggregate.mockResolvedValue({
      value: { views: 100, visitors: 40, sessions: 55 },
    });
    queryTopPagesFromD1.mockResolvedValue([
      { pathname: "/pricing", views: 20 },
      { pathname: "", views: 10 },
    ]);
    queryTopReferrersFromD1.mockResolvedValue([
      { referrer: "example.com", sessions: 8 },
      { referrer: "", sessions: 4 },
    ]);
    const env = {
      DB: {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({
            first: vi.fn(() =>
              Promise.resolve({ name: "Demo", domain: "example.test" }),
            ),
          })),
        })),
      },
    };

    const report = await loadDailyReportData(env as never, {
      siteId: "site-1",
      now: Date.UTC(2026, 5, 30, 12) / 1000,
      timezone: "UTC",
    });

    expect(report).toMatchObject({
      siteName: "Demo",
      siteDomain: "example.test",
      range: { label: "2026-06-29" },
      metrics: { views: 100, visitors: 40, sessions: 55 },
      topPages: [
        { path: "/pricing", views: 20 },
        { path: "/", views: 10 },
      ],
      topReferrers: [
        { referrer: "example.com", visits: 8 },
        { referrer: "Direct", visits: 4 },
      ],
    });
    expect(queryTopPagesFromD1).toHaveBeenCalledWith(
      env,
      "site-1",
      expect.objectContaining({ label: "2026-06-29" }),
      5,
      false,
      EMPTY_FILTER_DOCUMENT,
    );
  });

  it("returns null daily report data when the site is missing", async () => {
    const env = {
      DB: {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({
            first: vi.fn(() => Promise.resolve(null)),
          })),
        })),
      },
    };

    await expect(
      loadDailyReportData(env as never, { siteId: "missing", now: 1 }),
    ).resolves.toBeNull();
    expect(queryOverviewAggregate).not.toHaveBeenCalled();
  });

  it("caches reports, cumulative values, and last-seen data", async () => {
    queryOverviewAggregate.mockResolvedValue({
      value: { views: 100, visitors: 40, sessions: 55 },
    });
    queryTopPagesFromD1.mockResolvedValue([]);
    queryTopReferrersFromD1.mockResolvedValue([]);
    const prepare = vi.fn(() => ({
      bind: vi.fn(() => ({
        first: vi.fn(() =>
          Promise.resolve({ name: "Demo", domain: "example.test" }),
        ),
      })),
    }));
    const env = { DB: { prepare } };
    const cache = createNotificationInvocationCache();

    const reportInput = {
      siteId: "site-1",
      now: Date.UTC(2026, 5, 30, 12) / 1000,
      timezone: "UTC",
      cache,
    };
    await Promise.all([
      loadDailyReportData(env as never, reportInput),
      loadDailyReportData(env as never, reportInput),
    ]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(queryTopPagesFromD1).toHaveBeenCalledTimes(1);
    expect(queryTopReferrersFromD1).toHaveBeenCalledTimes(1);

    await Promise.all([
      loadCumulativeMetricValue({} as never, {
        siteId: "site-1",
        metric: "sessions",
        now: 86_400,
        cache,
      }),
      loadCumulativeMetricValue({} as never, {
        siteId: "site-1",
        metric: "views",
        now: 86_400,
        cache,
      }),
    ]);
    // The report and the period before it, and once for both totals.
    expect(queryOverviewAggregate).toHaveBeenCalledTimes(3);

    const lastSeenEnv = envWithLastSeen(1_800_000_123_000).env;
    const lastSeenCache = createNotificationInvocationCache();
    await Promise.all([
      loadSiteLastSeenAt(lastSeenEnv as never, "site-1", lastSeenCache),
      loadSiteLastSeenAt(lastSeenEnv as never, "site-1", lastSeenCache),
    ]);
    expect(lastSeenEnv.DB.prepare).toHaveBeenCalledTimes(1);
  });

  it("does not retain a rejected cache entry", async () => {
    const cache = new Map<string, Promise<number>>();
    const failure = Promise.reject(new Error("temporary"));
    await expect(
      getOrCreateCachedPromise(cache, "key", () => failure),
    ).rejects.toThrow("temporary");
    await Promise.resolve();
    expect(cache).toHaveLength(0);
  });

  it("queries the current visits table when loading site last seen time", async () => {
    const { env, bind } = envWithLastSeen(1_800_000_123_000);

    await expect(loadSiteLastSeenAt(env as never, "site-1")).resolves.toBe(
      1_800_000_123,
    );
    expect(bind).toHaveBeenCalledWith("site-1");
    expect(env.DB.prepare).toHaveBeenCalledWith(
      expect.stringContaining('FROM "visits"'),
    );
    expect(env.DB.prepare).not.toHaveBeenCalledWith(
      expect.stringContaining("visits_archive"),
    );
  });

  it("returns the latest visits timestamp in seconds", async () => {
    const { env } = envWithLastSeen(1_800_000_100_000);

    await expect(loadSiteLastSeenAt(env as never, "site-1")).resolves.toBe(
      1_800_000_100,
    );
  });

  it("returns null when the site has no visits", async () => {
    const { env } = envWithLastSeen(null);

    await expect(
      loadSiteLastSeenAt(env as never, "site-1"),
    ).resolves.toBeNull();
  });

  describe("comparison and course of a report", () => {
    const env = {
      DB: {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({
            first: async () => ({ name: "Demo", domain: "example.test" }),
          })),
        })),
      },
    };
    const load = () =>
      loadDailyReportData(env as never, {
        siteId: "site-1",
        now: Date.UTC(2026, 5, 30, 12) / 1000,
        timezone: "UTC",
      });
    const totals = (visitors: number) => ({
      value: { views: 100, visitors, sessions: 55 },
    });
    const hour = (bucket: number, visitors: number) => ({ bucket, visitors });
    beforeEach(() => {
      env.DB.prepare.mockImplementation(() => ({
        bind: vi.fn(() => ({
          first: async () => ({ name: "Demo", domain: "example.test" }),
        })),
      }));
      queryTopPagesFromD1.mockResolvedValue([]);
      queryTopReferrersFromD1.mockResolvedValue([]);
    });

    it("reads the day before and every hour of both", async () => {
      queryOverviewAggregate
        .mockResolvedValueOnce({ ...totals(40), detailRows: [hour(9, 12)] })
        .mockResolvedValueOnce({ ...totals(30), detailRows: [hour(8, 5)] });
      const report = await load();
      expect(report!.previous).toEqual({
        views: 100,
        visitors: 30,
        sessions: 55,
      });
      const { chart } = report!;
      expect(chart).toMatchObject({
        kind: "lines",
        metric: "visitors",
        interval: "hour",
        timeZone: "UTC",
      });
      expect(chart!.times[0]).toBe(Date.UTC(2026, 5, 29) / 1000);
      expect(chart!.values).toHaveLength(24);
      expect(chart!.values[9]).toBe(12);
      expect(chart!.previous![8]).toBe(5);
      expect(queryOverviewAggregate.mock.calls[1]![2]).toMatchObject({
        startMs: Date.UTC(2026, 5, 28),
        endExclusiveMs: Date.UTC(2026, 5, 29),
      });
      expect(queryTrendAggregate).not.toHaveBeenCalled();
    });

    it("is sent without what could not be read", async () => {
      queryOverviewAggregate
        .mockResolvedValueOnce(totals(40))
        .mockRejectedValueOnce(new Error("busy"));
      queryTrendAggregate.mockResolvedValue({ value: [hour(0, 40)] });
      const alone = await load();
      expect(alone).not.toHaveProperty("previous");
      expect(alone!.chart!.values[0]).toBe(40);
      expect(alone!.chart).not.toHaveProperty("previous");

      queryOverviewAggregate.mockResolvedValue(totals(40));
      queryTrendAggregate.mockRejectedValue(new Error("busy"));
      const numbers = await load();
      expect(numbers!.previous).toMatchObject({ visitors: 40 });
      expect(numbers).not.toHaveProperty("chart");
    });
  });
});
