import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  browserCrossBreakdownQueryOptions,
  browserRadarQueryOptions,
  browserVersionBreakdownQueryOptions,
  caniuseBrowsersQueryOptions,
} from "@/lib/dashboard/client/data/browser";
import {
  deviceCrossBreakdownQueryOptions,
  deviceScreenBreakdownQueryOptions,
} from "@/lib/dashboard/client/data/devices";
import {
  eventRecordsQueryOptions,
  eventsAnalyticsQueryOptions,
} from "@/lib/dashboard/client/data/events";
import { geoAnalyticsQueryOptions } from "@/lib/dashboard/client/data/geo";
import { pagesListQueryOptions } from "@/lib/dashboard/client/data/pages";
import { performanceQueryOptions } from "@/lib/dashboard/client/data/performance";
import {
  referrerRadarQueryOptions,
  referrerSummaryQueryOptions,
  referrerTrendQueryOptions,
} from "@/lib/dashboard/client/data/referrers";
import {
  type ShareTrendFetcher,
  shareTrendQueryOptions,
} from "@/lib/dashboard/client/data/share-trend";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { BrowserTrendData } from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract";

const FILTERS: FilterDocument = { version: 1, root: null };

const WINDOW: TimeWindow = {
  preset: "24h",
  from: 1_700_000_000_000,
  to: 1_700_086_400_000,
  interval: "hour",
  timeZone: "UTC",
};

const COMPARISON: DashboardComparisonQuery = {
  mode: "previous",
  window: {
    preset: "24h",
    from: 1_699_913_600_000,
    to: 1_699_999_999_999,
    interval: "hour",
    timeZone: "UTC",
  },
  filters: FILTERS,
};

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

function abortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function jsonTransport(
  responder: (path: string, params?: Record<string, unknown>) => unknown,
): PrivateReadTransport {
  return vi.fn(async (path, params) =>
    responder(path, params),
  ) as unknown as PrivateReadTransport;
}

describe("dashboard client data query options", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("browser query options", () => {
    it("browserCrossBreakdownQueryOptions fetches current/comparison, falls back on error, and rethrows AbortError", async () => {
      const dim = { columns: ["macOS"], rows: [], totalVisitors: 10 };
      const transport = jsonTransport(() => ({
        ok: true,
        operatingSystem: dim,
        deviceType: dim,
      }));
      const client = createQueryClient();

      const res = await client.fetchQuery(
        browserCrossBreakdownQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport,
          comparisonQuery: COMPARISON,
        }),
      );
      expect(res.current.operatingSystem.totalVisitors).toBe(10);
      expect(res.comparison?.operatingSystem.totalVisitors).toBe(10);

      const noComp = await createQueryClient().fetchQuery(
        browserCrossBreakdownQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport,
          comparisonQuery: null,
        }),
      );
      expect(noComp.comparison).toBeNull();

      const failingTransport = jsonTransport(() => {
        throw new Error("boom");
      });
      const fallback = await createQueryClient().fetchQuery(
        browserCrossBreakdownQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport: failingTransport,
        }),
      );
      expect(fallback.current.operatingSystem.totalVisitors).toBe(0);

      const abortTransport = jsonTransport(() => {
        throw abortError();
      });
      await expect(
        createQueryClient().fetchQuery(
          browserCrossBreakdownQueryOptions({
            siteId: "site-1",
            window: WINDOW,
            filters: FILTERS,
            transport: abortTransport,
          }),
        ),
      ).rejects.toThrow("Aborted");
    });

    it("browserRadarQueryOptions fetches radar arrays, handles non-arrays, falls back, and rethrows AbortError", async () => {
      const transport = jsonTransport(() => ({
        ok: true,
        data: [{ browser: "Chrome", visitors: 12 }],
      }));
      const res = await createQueryClient().fetchQuery(
        browserRadarQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport,
          comparisonQuery: COMPARISON,
        }),
      );
      expect(res.current).toHaveLength(1);
      expect(res.comparison).toHaveLength(1);

      const nonArrayTransport = jsonTransport(() => ({ ok: true, data: null }));
      const nonArrayRes = await createQueryClient().fetchQuery(
        browserRadarQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport: nonArrayTransport,
          comparisonQuery: null,
        }),
      );
      expect(nonArrayRes.current).toEqual([]);
      expect(nonArrayRes.comparison).toBeNull();

      const errorTransport = jsonTransport(() => {
        throw new Error("radar failed");
      });
      const fallback = await createQueryClient().fetchQuery(
        browserRadarQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport: errorTransport,
          comparisonQuery: null,
        }),
      );
      expect(fallback.current).toEqual([]);

      const abortTransport = jsonTransport(() => {
        throw abortError();
      });
      await expect(
        createQueryClient().fetchQuery(
          browserRadarQueryOptions({
            siteId: "site-1",
            window: WINDOW,
            filters: FILTERS,
            transport: abortTransport,
            comparisonQuery: null,
          }),
        ),
      ).rejects.toThrow("Aborted");
    });

    it("browserVersionBreakdownQueryOptions and caniuseBrowsersQueryOptions handle success, errors, and AbortError", async () => {
      const transport = jsonTransport(() => ({
        ok: true,
        data: [{ browser: "Chrome", totalVisitors: 5, versions: [] }],
      }));

      const vb = await createQueryClient().fetchQuery(
        browserVersionBreakdownQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport,
          comparisonQuery: COMPARISON,
        }),
      );
      expect(vb.current.data).toHaveLength(1);
      expect(vb.comparison?.data).toHaveLength(1);

      const vbNoComp = await createQueryClient().fetchQuery(
        browserVersionBreakdownQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport,
          comparisonQuery: null,
        }),
      );
      expect(vbNoComp.comparison).toBeNull();

      const ci = await createQueryClient().fetchQuery(
        caniuseBrowsersQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport,
        }),
      );
      expect(ci.data).toHaveLength(1);

      const errTransport = jsonTransport(() => {
        throw new Error("network");
      });
      const vbFallback = await createQueryClient().fetchQuery(
        browserVersionBreakdownQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport: errTransport,
        }),
      );
      expect(vbFallback.current).toEqual({ ok: true, data: [] });

      const ciFallback = await createQueryClient().fetchQuery(
        caniuseBrowsersQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport: errTransport,
        }),
      );
      expect(ciFallback).toEqual({ ok: true, data: [] });

      const abortTransport = jsonTransport(() => {
        throw abortError();
      });
      await expect(
        createQueryClient().fetchQuery(
          browserVersionBreakdownQueryOptions({
            siteId: "site-1",
            window: WINDOW,
            filters: FILTERS,
            transport: abortTransport,
          }),
        ),
      ).rejects.toThrow("Aborted");
      await expect(
        createQueryClient().fetchQuery(
          caniuseBrowsersQueryOptions({
            siteId: "site-1",
            window: WINDOW,
            filters: FILTERS,
            transport: abortTransport,
          }),
        ),
      ).rejects.toThrow("Aborted");
    });
  });

  describe("devices and share-trend query options", () => {
    it("deviceCrossBreakdownQueryOptions and deviceScreenBreakdownQueryOptions cover comparison, errors, and abort", async () => {
      const dimTransport = jsonTransport(() => ({
        ok: true,
        data: {
          columns: ["Chrome"],
          rows: [],
          totalVisitors: 4,
        },
      }));
      const cross = await createQueryClient().fetchQuery(
        deviceCrossBreakdownQueryOptions(
          {
            siteId: "site-1",
            window: WINDOW,
            filters: FILTERS,
            transport: dimTransport,
            comparisonQuery: COMPARISON,
          },
          "browser",
        ),
      );
      expect(cross.current.totalVisitors).toBe(4);
      expect(cross.comparison?.totalVisitors).toBe(4);

      const crossErr = await createQueryClient().fetchQuery(
        deviceCrossBreakdownQueryOptions(
          {
            siteId: "site-1",
            window: WINDOW,
            filters: FILTERS,
            transport: jsonTransport(() => {
              throw new Error("fail");
            }),
            comparisonQuery: null,
          },
          "operatingSystem",
        ),
      );
      expect(crossErr.current.totalVisitors).toBe(0);
      expect(crossErr.comparison).toBeNull();

      await expect(
        createQueryClient().fetchQuery(
          deviceCrossBreakdownQueryOptions(
            {
              siteId: "site-1",
              window: WINDOW,
              filters: FILTERS,
              transport: jsonTransport(() => {
                throw abortError();
              }),
            },
            "browser",
          ),
        ),
      ).rejects.toThrow("Aborted");

      const trendTransport = jsonTransport(() => ({
        ok: true,
        interval: "hour",
        series: ["1920x1080"],
        data: [],
      }));
      const screen = await createQueryClient().fetchQuery(
        deviceScreenBreakdownQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport: trendTransport,
          comparisonQuery: COMPARISON,
        }),
      );
      expect(screen.current.series).toEqual(["1920x1080"]);
      expect(screen.comparison?.series).toEqual(["1920x1080"]);

      const screenNoComp = await createQueryClient().fetchQuery(
        deviceScreenBreakdownQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport: trendTransport,
          comparisonQuery: null,
        }),
      );
      expect(screenNoComp.comparison).toBeNull();

      const screenFallback = await createQueryClient().fetchQuery(
        deviceScreenBreakdownQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          transport: jsonTransport(() => {
            throw new Error("screen fail");
          }),
        }),
      );
      expect(screenFallback.current.series).toEqual([]);
      expect(screenFallback.comparison).toBeNull();

      await expect(
        createQueryClient().fetchQuery(
          deviceScreenBreakdownQueryOptions({
            siteId: "site-1",
            window: WINDOW,
            filters: FILTERS,
            transport: jsonTransport(() => {
              throw abortError();
            }),
          }),
        ),
      ).rejects.toThrow("Aborted");
    });

    it("shareTrendQueryOptions covers comparison, fallback, and abort", async () => {
      const okData: BrowserTrendData = {
        ok: true,
        interval: "hour",
        series: [],
        data: [],
      };
      const fetchTrend: ShareTrendFetcher = vi.fn(async () => okData);
      const res = await createQueryClient().fetchQuery(
        shareTrendQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          queryKey: ["browsers"],
          fetchTrend,
          comparisonQuery: COMPARISON,
          limit: 8,
        }),
      );
      expect(res.trendData).toEqual(okData);
      expect(res.comparisonTrendData).toEqual(okData);
      expect(res.comparisonDataWindow?.from).toBe(COMPARISON.window.from);

      const failFetch: ShareTrendFetcher = vi.fn(async () => {
        throw new Error("trend fail");
      });
      const fallback = await createQueryClient().fetchQuery(
        shareTrendQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          queryKey: ["browsers"],
          fetchTrend: failFetch,
          comparisonQuery: null,
        }),
      );
      expect(fallback.trendData).toEqual({
        ok: true,
        interval: "hour",
        series: [],
        data: [],
      });
      expect(fallback.comparisonTrendData).toBeNull();

      const abortFetch: ShareTrendFetcher = vi.fn(async () => {
        throw abortError();
      });
      await expect(
        createQueryClient().fetchQuery(
          shareTrendQueryOptions({
            siteId: "site-1",
            window: WINDOW,
            filters: FILTERS,
            queryKey: ["browsers"],
            fetchTrend: abortFetch,
            comparisonQuery: null,
          }),
        ),
      ).rejects.toThrow("Aborted");
    });
  });

  describe("events, geo, pages, performance, and referrers query options", () => {
    it("eventsAnalyticsQueryOptions and eventRecordsQueryOptions cover summary, trend, and records pagination", async () => {
      const transport = jsonTransport((path) => {
        if (path.includes("records")) {
          return {
            ok: true,
            data: {
              items: [{ id: "e-1" }],
              pagination: {
                limit: 50,
                returned: 1,
                hasMore: true,
                nextCursor: "c-2",
              },
            },
          };
        }
        if (path.includes("trend")) {
          return {
            ok: true,
            data: { interval: "hour", series: ["signup"], data: [] },
          };
        }
        return {
          ok: true,
          summary: { totalEvents: 5, uniqueEvents: 1, uniqueVisitors: 3 },
          cards: {
            event: {
              name: [
                { label: "signup", value: 3, kind: "custom" },
                { label: "click", value: 2, kind: "builtin" },
              ],
            },
          },
        };
      });

      const analytics = eventsAnalyticsQueryOptions({
        siteId: "site-1",
        window: WINDOW,
        filters: FILTERS,
        comparisonQuery: COMPARISON,
        transport,
      });
      const summaryRes = await createQueryClient().fetchQuery(
        analytics.summary,
      );
      expect(summaryRes.summary).toBeDefined();
      expect(summaryRes.comparisonSummary).toBeDefined();

      const trendRes = await createQueryClient().fetchQuery(analytics.trend);
      expect(trendRes.trend).toBeDefined();
      expect(trendRes.comparisonTrend).toBeDefined();

      const noCompAnalytics = eventsAnalyticsQueryOptions({
        siteId: "site-1",
        window: WINDOW,
        filters: FILTERS,
        comparisonQuery: null,
        transport,
        enabled: false,
      });
      expect(noCompAnalytics.summary.enabled).toBe(false);
      const summaryNoComp = await createQueryClient().fetchQuery(
        noCompAnalytics.summary,
      );
      expect(summaryNoComp.comparisonSummary).toBeUndefined();
      const trendNoComp = await createQueryClient().fetchQuery(
        noCompAnalytics.trend,
      );
      expect(trendNoComp.comparisonTrend).toBeUndefined();

      const recordsOpts = eventRecordsQueryOptions({
        siteId: "site-1",
        window: WINDOW,
        filters: FILTERS,
        eventName: "signup",
        search: "q",
        transport,
      });
      const recordsRes =
        await createQueryClient().fetchInfiniteQuery(recordsOpts);
      expect(recordsRes.pages).toHaveLength(1);
      expect(
        recordsOpts.getNextPageParam(
          recordsRes.pages[0],
          recordsRes.pages,
          null,
          [null],
        ),
      ).toBe("c-2");
      expect(
        recordsOpts.getNextPageParam(
          {
            ok: true,
            data: {
              items: [],
              pagination: { hasMore: false, nextCursor: null },
            },
          } as never,
          [],
          null,
          [null],
        ),
      ).toBeUndefined();
    });

    it("geoAnalyticsQueryOptions covers points, stats, comparison, and placeholderData", async () => {
      const transport = jsonTransport((path) => {
        if (path.includes("geo-points")) {
          return {
            ok: true,
            data: [],
            countryCounts: [],
            regionCounts: [],
            cityCounts: [],
          };
        }
        return {
          ok: true,
          data: {
            items: [{ value: "US", label: "US", views: 10, visitors: 5 }],
            pagination: {
              limit: 100,
              returned: 1,
              hasMore: false,
              nextCursor: null,
            },
          },
        };
      });

      const opts = geoAnalyticsQueryOptions({
        siteId: "site-1",
        window: WINDOW,
        filters: FILTERS,
        comparisonQuery: COMPARISON,
        locationValue: null,
        transport,
      });
      const pts = await createQueryClient().fetchQuery(opts.points);
      expect(pts.siteId).toBe("site-1");
      const st = await createQueryClient().fetchQuery(opts.stats);
      expect(st.siteId).toBe("site-1");

      const pointsPlaceholder = opts.points.placeholderData as (
        prev: typeof pts | undefined,
      ) => typeof pts | undefined;
      expect(pointsPlaceholder(pts)).toBe(pts);
      expect(pointsPlaceholder({ ...pts, siteId: "other" })).toBeUndefined();

      const statsPlaceholder = opts.stats.placeholderData as (
        prev: typeof st | undefined,
      ) => typeof st | undefined;
      expect(statsPlaceholder(st)).toBe(st);
      expect(statsPlaceholder({ ...st, locationKey: "FR" })).toBeUndefined();

      const noComp = geoAnalyticsQueryOptions({
        siteId: "site-1",
        window: WINDOW,
        filters: FILTERS,
        comparisonQuery: null,
        locationValue: "US",
        transport,
        realtime: false,
      });
      expect(noComp.points.enabled).toBe(true);
    });

    it("pagesListQueryOptions fetches pages and computes next page param", async () => {
      const transport = jsonTransport(() => ({
        ok: true,
        data: {
          items: [{ pathname: "/home", views: 10, visitors: 5 }],
          pagination: {
            limit: 50,
            returned: 1,
            hasMore: true,
            nextCursor: "p-2",
          },
        },
      }));
      const opts = pagesListQueryOptions({
        siteId: "site-1",
        window: WINDOW,
        filters: FILTERS,
        comparisonQuery: COMPARISON,
        transport,
      });
      const res = await createQueryClient().fetchInfiniteQuery(opts);
      expect(res.pages[0].data.items[0].pathname).toBe("/home");
      expect(opts.getNextPageParam(res.pages[0], res.pages, null, [null])).toBe(
        "p-2",
      );
      expect(
        opts.getNextPageParam(
          {
            ...res.pages[0],
            data: {
              items: [],
              pagination: {
                limit: 50,
                returned: 0,
                hasMore: false,
                nextCursor: null,
              },
            },
          } as never,
          [],
          null,
          [null],
        ),
      ).toBeUndefined();
    });

    it("performanceQueryOptions fetches with and without comparisonQuery", async () => {
      const transport = jsonTransport(() => ({
        ok: true,
        summary: {},
        series: [],
      }));
      const withComp = await createQueryClient().fetchQuery(
        performanceQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          comparisonQuery: COMPARISON,
          transport,
        }),
      );
      expect(withComp.comparisonData).not.toBeNull();
      expect(withComp.comparisonDataWindow?.from).toBe(COMPARISON.window.from);

      const withoutComp = await createQueryClient().fetchQuery(
        performanceQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          comparisonQuery: null,
          transport,
        }),
      );
      expect(withoutComp.comparisonData).toBeNull();
      expect(withoutComp.comparisonDataWindow).toBeNull();
    });

    it("referrerRadarQueryOptions, referrerTrendQueryOptions, and referrerSummaryQueryOptions cover comparison, errors, and abort", async () => {
      const radarTransport = jsonTransport(() => ({
        ok: true,
        data: [{ referrer: "google.com", visitors: 5 }],
      }));
      const radar = await createQueryClient().fetchQuery(
        referrerRadarQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          comparisonQuery: COMPARISON,
          transport: radarTransport,
        }),
      );
      expect(radar.current).toHaveLength(1);
      expect(radar.comparison).toHaveLength(1);

      const radarNonArray = await createQueryClient().fetchQuery(
        referrerRadarQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          comparisonQuery: null,
          transport: jsonTransport(() => ({ ok: true, data: null })),
        }),
      );
      expect(radarNonArray.current).toEqual([]);
      expect(radarNonArray.comparison).toBeNull();

      const radarErr = await createQueryClient().fetchQuery(
        referrerRadarQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          comparisonQuery: null,
          transport: jsonTransport(() => {
            throw new Error("radar err");
          }),
        }),
      );
      expect(radarErr.current).toEqual([]);

      await expect(
        createQueryClient().fetchQuery(
          referrerRadarQueryOptions({
            siteId: "site-1",
            window: WINDOW,
            filters: FILTERS,
            comparisonQuery: null,
            transport: jsonTransport(() => {
              throw abortError();
            }),
          }),
        ),
      ).rejects.toThrow("Aborted");

      const trendTransport = jsonTransport(() => ({
        ok: true,
        interval: "hour",
        source: {
          ok: true,
          interval: "hour",
          series: ["google.com"],
          data: [],
        },
        channel: { ok: true, interval: "hour", series: ["Organic"], data: [] },
      }));
      const trend = await createQueryClient().fetchQuery(
        referrerTrendQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          comparisonQuery: COMPARISON,
          transport: trendTransport,
        }),
      );
      expect(trend.trendData.ok).toBe(true);
      expect(trend.comparisonTrendData?.ok).toBe(true);
      expect(trend.comparisonDataWindow?.from).toBe(COMPARISON.window.from);

      const trendFallback = await createQueryClient().fetchQuery(
        referrerTrendQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          comparisonQuery: null,
          transport: jsonTransport(() => {
            throw new Error("trend err");
          }),
        }),
      );
      expect(trendFallback.trendData.source.series).toEqual([]);
      expect(trendFallback.comparisonTrendData).toBeNull();

      await expect(
        createQueryClient().fetchQuery(
          referrerTrendQueryOptions({
            siteId: "site-1",
            window: WINDOW,
            filters: FILTERS,
            comparisonQuery: null,
            transport: jsonTransport(() => {
              throw abortError();
            }),
          }),
        ),
      ).rejects.toThrow("Aborted");

      const summaryTransport = jsonTransport(() => ({
        ok: true,
        summary: {},
        items: [],
      }));
      const summary = await createQueryClient().fetchQuery(
        referrerSummaryQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          comparisonQuery: COMPARISON,
          transport: summaryTransport,
        }),
      );
      expect(summary.current).toBeDefined();
      expect(summary.comparison).toBeDefined();

      const summaryNoComp = await createQueryClient().fetchQuery(
        referrerSummaryQueryOptions({
          siteId: "site-1",
          window: WINDOW,
          filters: FILTERS,
          comparisonQuery: null,
          transport: summaryTransport,
        }),
      );
      expect(summaryNoComp.comparison).toBeNull();
    });
  });
});
