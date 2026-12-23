import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/edge/analytics/providers/d1/internal/channels", () => ({
  queryChannelAggregate: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/dimensions", () => ({
  decodeDimensionCursor: vi.fn(),
  decodeSessionPathDimensionCursor: vi.fn(),
  queryDimensionPageFromD1: vi.fn(),
  querySessionPathDimensionPageFromD1: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/filter-values", () => ({
  queryFilterValuesFromD1: vi.fn(),
  queryFilterValuesPageFromD1: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/journey-retention", () => ({
  parseRetentionGranularity: vi.fn((value) => value),
  queryRetentionFromD1: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/journeys", () => ({
  queryGeoPointAggregate: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/pages", () => ({
  decodePagesCursor: vi.fn(),
  queryDimensionAggregate: vi.fn(),
  queryPageCardMetricsFromD1: vi.fn(),
  queryPageTabsAggregate: vi.fn(),
  queryPagesAggregate: vi.fn(),
  queryPagesPageFromD1: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/referrers", () => ({
  decodeReferrersCursor: vi.fn(),
  queryReferrerAggregate: vi.fn(),
  queryReferrerSummaryFromD1: vi.fn(),
  queryReferrersPageFromD1: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/pages-dashboard", () => ({
  queryPagesDashboard: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/performance", () => ({
  queryPerformanceDashboardFromD1: vi.fn(),
}));
vi.mock(
  "@/lib/edge/analytics/providers/d1/operations/site-performance",
  () => ({
    readSitePerformanceBreakdown: vi.fn(),
    readSitePerformanceSummary: vi.fn(),
    readSitePerformanceTimeseries: vi.fn(),
  }),
);
import { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import {
  dimensionExpression,
  overviewTabData,
  registerSiteContractProviders,
} from "@/lib/edge/analytics/composition/d1/site";
import {
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { ANALYTICS_DIMENSIONS } from "@/lib/edge/analytics/contract/catalog";
import { queryChannelAggregate } from "@/lib/edge/analytics/providers/d1/internal/channels";
import {
  decodeDimensionCursor,
  decodeSessionPathDimensionCursor,
  queryDimensionPageFromD1,
  querySessionPathDimensionPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/dimensions";
import {
  queryFilterValuesFromD1,
  queryFilterValuesPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/filter-values";
import { queryGeoPointAggregate } from "@/lib/edge/analytics/providers/d1/internal/journeys";
import {
  decodePagesCursor,
  queryDimensionAggregate,
  queryPagesAggregate,
  queryPagesPageFromD1,
  queryPageTabsAggregate,
} from "@/lib/edge/analytics/providers/d1/internal/pages";
import { queryPagesDashboard } from "@/lib/edge/analytics/providers/d1/internal/pages-dashboard";
import { queryPerformanceDashboardFromD1 } from "@/lib/edge/analytics/providers/d1/internal/performance";
import {
  decodeReferrersCursor,
  queryReferrerAggregate,
  queryReferrersPageFromD1,
  queryReferrerSummaryFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/referrers";
import {
  readSitePerformanceBreakdown,
  readSitePerformanceSummary,
  readSitePerformanceTimeseries,
} from "@/lib/edge/analytics/providers/d1/operations/site-performance";
import type { Env } from "@/lib/edge/types";
import { InvalidCursorError } from "@/lib/pagination";
const env = {} as Env;
const siteId = "site-provider";
const time = createQueryTime(0, 100, "UTC", 100);
const context = siteQueryContext(siteId, "public-share");
const dimensionPage = {
  items: [{ value: "Chrome", views: 5, sessions: 3, visitors: 2 }],
  pagination: {
    limit: 1,
    returned: 1,
    hasMore: true,
    nextCursor: "dimension-next",
  },
};
const pathPage = {
  items: [{ value: "/docs", views: 4, sessions: 3, visitors: 2 }],
  pagination: {
    limit: 1,
    returned: 1,
    hasMore: false,
    nextCursor: null,
  },
};
const referrerPage = {
  items: [{ referrer: "google.com", views: 8, sessions: 5, visitors: 4 }],
  pagination: {
    limit: 1,
    returned: 1,
    hasMore: false,
    nextCursor: null,
  },
};
function input(fields: Record<string, unknown> = {}) {
  return {
    context,
    time,
    filters: EMPTY_FILTER_DOCUMENT,
    ...fields,
  } as never;
}
function providers() {
  const registry = new AnalyticsProviderRegistry();
  registerSiteContractProviders(registry, { env, siteId });
  return registry;
}
describe("D1 site contract provider pagination routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(decodeDimensionCursor).mockResolvedValue(null);
    vi.mocked(decodeSessionPathDimensionCursor).mockResolvedValue(null);
    vi.mocked(decodePagesCursor).mockResolvedValue(null);
    vi.mocked(decodeReferrersCursor).mockResolvedValue(null);
    vi.mocked(queryDimensionPageFromD1).mockResolvedValue(dimensionPage);
    vi.mocked(querySessionPathDimensionPageFromD1).mockResolvedValue(pathPage);
    vi.mocked(queryFilterValuesPageFromD1).mockResolvedValue({
      items: [{ value: "US", occurrences: 4 }],
      pagination: pathPage.pagination,
    });
    vi.mocked(queryPagesPageFromD1).mockResolvedValue({
      items: [
        { pathname: "/docs", query: "", hash: "", views: 4, sessions: 3 },
      ],
      pagination: pathPage.pagination,
    });
    vi.mocked(queryReferrersPageFromD1).mockResolvedValue(referrerPage);
    vi.mocked(queryChannelAggregate).mockResolvedValue([
      { channel: "organic_search", views: 5, sessions: 3, visitors: 2 },
    ]);
    vi.mocked(queryFilterValuesFromD1).mockResolvedValue([
      { value: "US", occurrences: 4 },
    ]);
    vi.mocked(queryDimensionAggregate).mockResolvedValue([
      { value: "Chrome", views: 5, sessions: 3, visitors: 2 },
    ]);
    vi.mocked(queryPageTabsAggregate).mockResolvedValue({
      path: [],
      title: [],
      hostname: [],
      entry: [],
      exit: [],
    });
    vi.mocked(queryPagesAggregate).mockResolvedValue([
      { pathname: "/docs", query: "", hash: "", views: 4, sessions: 3 },
    ]);
    vi.mocked(queryReferrerAggregate).mockResolvedValue([
      { referrer: "google.com", views: 4, sessions: 3, visitors: 2 },
    ]);
    vi.mocked(queryReferrerSummaryFromD1).mockResolvedValue({
      totalViews: 5,
      directViews: 1,
      externalViews: 4,
      uniqueDomains: 2,
      uniqueLinks: 2,
      truncated: false,
      topSources: [],
    });
    vi.mocked(queryPagesDashboard).mockResolvedValue({
      interval: "day",
      items: [],
      pagination: {
        limit: 12,
        returned: 0,
        hasMore: false,
        nextCursor: null,
      },
    });
    vi.mocked(queryGeoPointAggregate).mockResolvedValue({
      points: [],
      countryCounts: [],
      regionCounts: [],
      cityCounts: [],
    });
    vi.mocked(queryPerformanceDashboardFromD1).mockResolvedValue({} as never);
    vi.mocked(readSitePerformanceSummary).mockResolvedValue({} as never);
    vi.mocked(readSitePerformanceTimeseries).mockResolvedValue({} as never);
    vi.mocked(readSitePerformanceBreakdown).mockResolvedValue({} as never);
  });

  it("routes overview tabs to the matching paginated reader", async () => {
    const provider = providers().resolve("dimension")!;
    for (const tab of [
      "page.path",
      "page.entry",
      "source.domain",
      "source.link",
      "source.channel",
      "client.browser",
      "geo.country",
    ]) {
      await provider.execute(input({ mode: "overview-tab", tab, limit: 1 }));
    }
    expect(queryDimensionPageFromD1).toHaveBeenCalled();
    expect(querySessionPathDimensionPageFromD1).toHaveBeenCalled();
    expect(queryReferrersPageFromD1).toHaveBeenCalled();
  });

  it("dispatches typed performance modes through one canonical provider", async () => {
    const provider = providers().resolve("performance")!;
    await provider.execute(input({ mode: "summary" }));
    await provider.execute(input({ mode: "timeseries", interval: "day" }));
    await provider.execute(
      input({
        mode: "breakdown",
        dimension: "page.path",
        metric: "lcp",
        limit: 10,
      }),
    );
    await provider.execute(input({ mode: "dashboard", interval: "day" }));

    expect(readSitePerformanceSummary).toHaveBeenCalledWith(
      expect.objectContaining({ env, siteId }),
    );
    expect(readSitePerformanceTimeseries).toHaveBeenCalledWith(
      expect.objectContaining({ interval: "day" }),
    );
    expect(readSitePerformanceBreakdown).toHaveBeenCalledWith(
      expect.objectContaining({ dimension: "page.path", metric: "lcp" }),
    );
    expect(queryPerformanceDashboardFromD1).toHaveBeenCalled();
  });

  it("keeps bounded list and summary requests on their explicit paths", async () => {
    const registry = providers();
    await registry
      .resolve("dimension")!
      .execute(input({ dimension: "country" }));
    await registry
      .resolve("dimension")!
      .execute(input({ dimension: "utm.source", page: { limit: 1 } }));
    await registry.resolve("channels")!.execute(input());
    await registry
      .resolve("channels")!
      .execute(input({ tab: "source.channel" }));
    await registry
      .resolve("filter-values")!
      .execute(input({ field: "country" }));
    await registry
      .resolve("filter-values")!
      .execute(input({ field: "country", search: "us", page: { limit: 1 } }));
    await registry.resolve("pages")!.execute(input({ variant: "tabs" }));
    await registry.resolve("pages")!.execute(input({ includeDetails: true }));
    await registry
      .resolve("pages")!
      .execute(input({ includeDetails: true, page: { limit: 1 } }));
    await registry
      .resolve("referrers")!
      .execute(input({ variant: "summary", topN: 2 }));
    await registry
      .resolve("referrers")!
      .execute(input({ includeFullUrl: true }));
    await registry.resolve("referrers")!.execute(
      input({
        includeFullUrl: true,
        page: { limit: 1 },
        sort: "visitors",
        direction: "asc",
      }),
    );
    await registry
      .resolve("pages-dashboard")!
      .execute(input({ page: { limit: 3 } }));

    expect(queryDimensionPageFromD1).toHaveBeenCalled();
    expect(queryChannelAggregate).toHaveBeenCalled();
    expect(queryFilterValuesPageFromD1).toHaveBeenCalled();
    expect(queryPageTabsAggregate).toHaveBeenCalled();
    expect(queryPagesPageFromD1).toHaveBeenCalled();
    expect(queryReferrerSummaryFromD1).toHaveBeenCalledWith(
      env,
      siteId,
      expect.anything(),
      EMPTY_FILTER_DOCUMENT,
      2,
    );
    expect(queryReferrersPageFromD1).toHaveBeenCalled();
    expect(queryPagesDashboard).toHaveBeenCalled();
  });

  it("uses the audience-bound cursor and rejects malformed page cursors", async () => {
    const registry = providers();
    vi.mocked(decodePagesCursor).mockResolvedValue({
      views: 4,
      sessions: 3,
      pathname: "/docs",
      query: "",
      hash: "",
    });
    await registry
      .resolve("pages")!
      .execute(input({ page: { limit: 1, cursor: "signed" } }));
    expect(queryPagesPageFromD1).toHaveBeenCalledWith(
      env,
      siteId,
      expect.anything(),
      EMPTY_FILTER_DOCUMENT,
      1,
      false,
      expect.objectContaining({ pathname: "/docs" }),
      "public-share",
    );

    vi.mocked(decodeDimensionCursor).mockResolvedValue(null);
    await expect(
      registry
        .resolve("dimension")!
        .execute(
          input({ dimension: "country", page: { limit: 1, cursor: "bad" } }),
        ),
    ).rejects.toThrow("invalid-cursor");
  });

  it("compiles all supported scalar dimensions into executable SQLite expressions", () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(
        "CREATE TABLE visits (" +
          "pathname TEXT, title TEXT, hostname TEXT, query_string TEXT, hash_fragment TEXT," +
          "referrer_host TEXT, referrer_url TEXT," +
          "utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, utm_term TEXT, utm_content TEXT," +
          "browser TEXT, browser_version TEXT, os TEXT, os_version TEXT, device_type TEXT," +
          "language TEXT, screen_width INTEGER, screen_height INTEGER," +
          "country TEXT, region TEXT, region_code TEXT, city TEXT, continent TEXT," +
          "timezone TEXT, as_organization TEXT)",
      );
      for (const dimension of ANALYTICS_DIMENSIONS) {
        if (dimension.startsWith("session.") || dimension === "event.name")
          continue;
        expect(() =>
          sqlite
            .prepare(
              "SELECT " +
                dimensionExpression(dimension) +
                " AS value FROM visits",
            )
            .all(),
        ).not.toThrow();
      }
    } finally {
      sqlite.close();
    }
  });

  it("maps dimension aliases used by API v1 and shared clients", () => {
    expect(dimensionExpression("country")).toBe("country");
    expect(dimensionExpression("page.query")).toContain("query_string");
    expect(dimensionExpression("page.hash")).toContain("hash_fragment");
    expect(dimensionExpression("utm.source")).toContain("utm_source");
    expect(dimensionExpression("geo.country")).toContain("country");
    expect(dimensionExpression("geo.region")).toContain("region_code");
    expect(dimensionExpression("page.path")).toContain("pathname");
    expect(dimensionExpression("referrer.domain")).toContain("referrer_host");
    expect(dimensionExpression("client.browser")).toContain("browser");
    expect(() => dimensionExpression("custom.dimension")).toThrow(
      "unsupported-dimension",
    );
  });
});

describe("D1 site providers with a cursor they did not issue", () => {
  const env = {
    DAILY_SALT_SECRET: "test-secret",
    MAIN_SECRET: "test-secret",
  } as unknown as Env;
  const options = { env, siteId };
  const read = (tab: string, fields: Record<string, unknown> = {}) =>
    overviewTabData(
      options,
      input({
        mode: "overview-tab",
        tab,
        limit: 1,
        cursor: "forged",
        ...fields,
      }),
    );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(decodeDimensionCursor).mockResolvedValue(null);
    vi.mocked(decodeSessionPathDimensionCursor).mockResolvedValue(null);
    vi.mocked(decodePagesCursor).mockResolvedValue(null);
    vi.mocked(decodeReferrersCursor).mockResolvedValue(null);
  });

  it.each([
    "page.path",
    "page.title",
    "page.entry",
    "page.exit",
    "source.domain",
    "source.link",
    "source.channel",
    "client.browser",
    "client.deviceType",
    "utm.source",
    "geo.country",
    "geo.city",
  ])("rejects it for the %s overview tab", async (tab) => {
    await expect(read(tab)).rejects.toThrow(InvalidCursorError);
    expect(queryDimensionPageFromD1).not.toHaveBeenCalled();
    expect(querySessionPathDimensionPageFromD1).not.toHaveBeenCalled();
    expect(queryReferrersPageFromD1).not.toHaveBeenCalled();
  });

  it.each(["page.entry", "page.exit", "client.browser"])(
    "rejects it for the compared %s tab",
    async (tab) => {
      const side = { time, filters: EMPTY_FILTER_DOCUMENT };
      await expect(
        read(tab, {
          comparison: { metric: "views", sortBy: "current", direction: "desc" },
          current: side,
          reference: side,
        }),
      ).rejects.toThrow(InvalidCursorError);
    },
  );

  it.each([
    ["session.entryPath", "session-dimension"],
    ["client.browser", "dimension"],
  ])("rejects it when paging the %s dimension", async (dimension) => {
    await expect(
      providers()
        .resolve("dimension")!
        .execute(
          input({
            dimension,
            page: { limit: 1, cursor: "forged" },
            limit: 1,
            cursor: "forged",
          }),
        ),
    ).rejects.toThrow(InvalidCursorError);
  });
});
