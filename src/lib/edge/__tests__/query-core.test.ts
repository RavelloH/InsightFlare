import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  attachFilterScopePreference,
  attachSavedFilterScopePreference,
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
  filterScopePreferenceFromDocument,
  prepareScopedQuery,
  savedFilterScopePreferenceFromDocument,
  scopedFilterMetadata,
} from "@/lib/edge/analytics/contract";
import { type QueryWindow } from "@/lib/edge/analytics/contract";
import {
  parseBooleanFlag,
  parseEventFieldPath,
  parseEventFieldValueType,
  parseEventId,
  parseEventName,
  parseEventRecordSort,
  parseFilterOptionKey,
  parseInterval,
  parseLimit,
  parseListSearch,
  parseQueryLimit,
  parseSessionListSort,
  parseVisitorListSort,
  parseWindow,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/parsers";
import {
  addDimensionValue,
  addGeoDimensionValue,
  appendSqlConditions,
  buildEventFilterSql,
  buildTimeBuckets,
  buildVisitFilterSql,
  buildVisitSourceCte,
  clientDimensionDefinition,
  compileScopedDatasetSql,
  customEventJsonTypeCode,
  customEventJsonTypeLabel,
  dedupeFilterOptions,
  DIRECT_REFERRER_FILTER_VALUE,
  emptyOverviewAggregateRow,
  emptyPerformanceRouteMetrics,
  eventRecordOrderBy,
  finalizeDimensionBuckets,
  finalizeGeoDimensionBuckets,
  formatPageLabel,
  geoTabLabel,
  intervalBucketMs,
  mapDimensionRowsToFilterOptions,
  mapEventAnalyticsContextCards,
  mapEventFieldValue,
  mapEventRecord,
  mapGeoRowsToFilterOptions,
  mapGeoTabs,
  mapOverviewAggregate,
  mapPages,
  mapReferrerRowsToFilterOptions,
  mapReferrers,
  mapTabs,
  mapTrendRows,
  mapVisitors,
  mapVisitPerformanceMetrics,
  performanceMetricColumn,
  scopedDatasetFor,
  shareTrendSeriesKey,
  sourceLabel,
  timeBucketCase,
  timeBucketTimestamp,
  visitSourceBindings,
  withoutFilterKey,
  withoutGeoFilter,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import { parseGeoFilterValue } from "@/lib/edge/analytics/providers/d1/internal/core-filters";
import { sqlTrimExpression } from "@/lib/edge/analytics/providers/d1/internal/filter-sql-scalar-compare";
import { fetchPublicSite } from "@/lib/edge/auth/site-access";
import type { Env } from "@/lib/edge/types";

import { filterFixture } from "./filter-fixtures";
const fixedNow = Date.UTC(2026, 4, 26, 8);
function url(search = "") {
  return new URL(`https://edge.test/query${search}`);
}
describe("edge query core parsers", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses valid windows, defaults, and invalid ranges", () => {
    expect(
      parseWindow(
        url("?from=1700000000123.9&to=1700003600999.5&timeZone=Asia/Tokyo"),
      ),
    ).toEqual({
      startMs: 1_700_000_000_123,
      endExclusiveMs: 1_700_003_600_999,
      nowMs: fixedNow,
      timeZone: "Asia/Tokyo",
    });

    expect(parseWindow(url("?timeZone=Bad/Zone"))).toEqual({
      startMs: fixedNow - 86_400_000,
      endExclusiveMs: fixedNow,
      nowMs: fixedNow,
      timeZone: "UTC",
    });

    expect(parseWindow(url("?from=nope&to=wat"))).toBeNull();
    expect(parseWindow(url("?from=-1&to=10"))).toBeNull();
    expect(parseWindow(url("?from=20&to=10"))).toBeNull();
    expect(parseWindow(url("?from=10&to=10"))).toBeNull();
  });

  it("ignores legacy evaluation-range parameters", () => {
    expect(
      parseWindow(
        url(
          "?from=100&to=200&evaluationFromMs=10&evaluationToMs=90&compareEvaluationFromMs=20&compareEvaluationToMs=80",
        ),
      ),
    ).toEqual({
      startMs: 100,
      endExclusiveMs: 200,
      nowMs: fixedNow,
      timeZone: "UTC",
    });
  });

  it("parses intervals and clamps limits", () => {
    expect(parseInterval(url("?interval=HOUR"))).toBe("hour");
    expect(parseInterval(url("?interval=minute"))).toBe("minute");
    expect(parseInterval(url("?interval=bad"))).toBe("day");

    expect(parseLimit(url("?limit=12.9"), 20, 50)).toBe(12);
    expect(parseLimit(url("?limit=0"), 20, 50)).toBe(20);
    expect(parseLimit(url("?limit=250"), 20, 50)).toBe(50);

    expect(parseQueryLimit(url("?pageSize=12.9"), "pageSize", 20, 5, 50)).toBe(
      12,
    );
    expect(parseQueryLimit(url("?pageSize=1"), "pageSize", 20, 5, 50)).toBe(5);
    expect(parseQueryLimit(url("?pageSize=500"), "pageSize", 20, 5, 50)).toBe(
      50,
    );
    expect(parseQueryLimit(url("?pageSize=nope"), "pageSize", 20, 5, 50)).toBe(
      20,
    );
  });

  it("parses list sort keys and falls back to defaults", () => {
    expect(
      parseVisitorListSort(url("?sortBy=firstSeenAt&sortDir=asc")),
    ).toEqual({ key: "firstSeenAt", direction: "asc" });
    expect(parseVisitorListSort(url("?sortBy=unknown&sortDir=asc"))).toEqual({
      key: "lastSeenAt",
      direction: "desc",
    });

    expect(parseSessionListSort(url("?sortBy=durationMs"))).toEqual({
      key: "durationMs",
      direction: "desc",
    });
    expect(parseSessionListSort(url("?sortBy=lastSeenAt&sortDir=asc"))).toEqual(
      {
        key: "startedAt",
        direction: "desc",
      },
    );

    expect(parseEventRecordSort(url("?sortBy=pathname&sortDir=asc"))).toEqual({
      key: "pathname",
      direction: "asc",
    });
    expect(parseEventRecordSort(url("?sortBy=views&sortDir=asc"))).toEqual({
      key: "occurredAt",
      direction: "desc",
    });
  });

  it("parses focused query params and filter option helpers", () => {
    expect(parseListSearch(url("?search=%20checkout%20"))).toBe("checkout");
    expect(parseListSearch(url("?search=%20%20"))).toBeUndefined();
    expect(parseListSearch(url())).toBeUndefined();
    expect(parseEventName(url("?eventName=%20signup%20"))).toBe("signup");
    expect(parseEventName(url("?eventName=%20%20"))).toBeUndefined();
    expect(parseEventFieldPath(url("?fieldPath=/payload/plan"))).toBe(
      "/payload/plan",
    );
    expect(parseEventFieldPath(url("?fieldPath="))).toBeUndefined();
    expect(parseEventFieldPath(url())).toBeUndefined();
    expect(parseEventFieldValueType(url("?fieldValueType=Object"))).toBe(
      "object",
    );
    expect(parseEventFieldValueType(url("?fieldValueType=unsupported"))).toBe(
      undefined,
    );
    expect(parseEventId(url("?eventId=%20evt_123%20"))).toBe("evt_123");
    expect(parseEventId(url("?eventId=%20%20"))).toBeUndefined();
    expect(parseFilterOptionKey(url("?filterKey=geo.timeZone"))).toBe(
      "geo.timeZone",
    );
    expect(parseFilterOptionKey(url("?filterKey=unknown"))).toBeNull();
    expect(parseBooleanFlag(url("?includeDetail=yes"), "includeDetail")).toBe(
      true,
    );
    expect(
      withoutFilterKey(
        filterFixture({ country: "US", browser: "Chrome" }),
        "geo.country",
      ),
    ).toEqual(filterFixture({ browser: "Chrome" }));

    const scoped = attachSavedFilterScopePreference(
      attachFilterScopePreference(
        filterFixture({ country: "US", browser: "Chrome" }),
        "visitor",
      ),
      "session",
    );
    const stripped = withoutFilterKey(scoped, "geo.country");
    expect(filterScopePreferenceFromDocument(stripped)).toBe("visitor");
    expect(savedFilterScopePreferenceFromDocument(stripped)).toBe("session");

    const nestedNot = withoutFilterKey(
      {
        version: 1,
        root: {
          kind: "not",
          child: filterFixture({ country: "US" }).root!,
        },
      },
      "geo.country",
    );
    expect(nestedNot.root).toBeNull();

    const preservedNot = withoutFilterKey(
      {
        version: 1,
        root: {
          kind: "not",
          child: filterFixture({ path: "/private" }).root!,
        },
      },
      "geo.country",
    );
    expect(preservedNot.root).toEqual({
      kind: "not",
      child: filterFixture({ path: "/private" }).root,
    });

    const reducedAnd = withoutFilterKey(
      {
        version: 1,
        root: {
          kind: "and",
          children: [
            filterFixture({ country: "US" }).root!,
            filterFixture({ path: "/docs" }).root!,
          ],
        },
      },
      "geo.country",
    );
    expect(reducedAnd.root).toEqual(filterFixture({ path: "/docs" }).root);

    const preservedAnd = withoutFilterKey(
      {
        version: 1,
        root: {
          kind: "and",
          children: [
            filterFixture({ country: "US" }).root!,
            filterFixture({ path: "/docs" }).root!,
            filterFixture({ browser: "Chrome" }).root!,
          ],
        },
      },
      "geo.country",
    );
    expect(preservedAnd.root).toMatchObject({
      kind: "and",
      children: [
        filterFixture({ browser: "Chrome" }).root,
        filterFixture({ path: "/docs" }).root,
      ],
    });

    const emptiedAnd = withoutFilterKey(
      {
        version: 1,
        root: {
          kind: "and",
          children: [
            filterFixture({ country: "US" }).root!,
            filterFixture({ country: "CA" }).root!,
          ],
        },
      },
      "geo.country",
    );
    expect(emptiedAnd.root).toBeNull();
  });
});
describe("edge public site lookup", () => {
  function envWithPublicSite(row: Record<string, unknown> | null) {
    const all = vi.fn().mockResolvedValue({ results: row ? [row] : [] });
    const bind = vi.fn(() => ({ all }));
    const prepare = vi.fn((_sql: string) => ({ bind }));
    const env = { DB: { prepare } } as unknown as Env;
    return { env, prepare, bind, all };
  }

  it("requires enabled public sharing for slug lookup", async () => {
    const { env, prepare, bind } = envWithPublicSite({
      id: "site-1",
      name: "Blog",
      domain: "blog.test",
    });

    const site = await fetchPublicSite(
      env,
      new URL("https://edge.test/api/public/blog/site"),
    );

    expect(site).toMatchObject({ id: "site-1" });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0]?.[0]).toContain('FROM "sites"');
    expect(prepare.mock.calls[0]?.[0]).toContain('"public_enabled"');
    expect(prepare.mock.calls[0]?.[0]).toContain('"public_slug"');
    expect(bind).toHaveBeenCalledWith(1, "blog", 1);
  });

  it("returns 404 for disabled, deleted, old, empty, or malformed slugs", async () => {
    const { env, all } = envWithPublicSite(null);

    for (const path of [
      "/api/public/disabled/site",
      "/api/public/old-slug/overview",
      "/api/public/deleted/pages",
    ]) {
      const response = await fetchPublicSite(
        env,
        new URL(`https://edge.test${path}`),
      );
      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status, path).toBe(404);
    }
    expect(all).toHaveBeenCalledTimes(3);

    const empty = await fetchPublicSite(
      env,
      new URL("https://edge.test/api/public/%20/site"),
    );
    expect((empty as Response).status).toBe(404);

    const malformed = await fetchPublicSite(
      env,
      new URL("https://edge.test/api/public/%E0%A4%A/site"),
    );
    expect((malformed as Response).status).toBe(404);
  });
});
describe("edge query core dimensions", () => {
  it("formats page labels with optional query and hash details", () => {
    expect(formatPageLabel("", "", "", false)).toBe("/");
    expect(formatPageLabel("/docs", "?tab=api", "", true)).toBe(
      "/docs?tab=api",
    );
    expect(formatPageLabel("/docs", "", "#install", true)).toBe(
      "/docs#install",
    );
  });

  it("emits aliased and unaliased client dimension expressions", () => {
    expect(clientDimensionDefinition("browser")).toEqual({
      labelExpr: "TRIM(COALESCE(browser, ''))",
      fallbackKeyBase: "browser",
    });
    expect(clientDimensionDefinition("deviceType")).toEqual({
      labelExpr: "TRIM(COALESCE(device_type, ''))",
      fallbackKeyBase: "device",
    });
    expect(clientDimensionDefinition("language")).toEqual({
      labelExpr: "TRIM(COALESCE(language, ''))",
      fallbackKeyBase: "language",
    });
    expect(clientDimensionDefinition("browser", "v").labelExpr).toBe(
      "TRIM(COALESCE(v.browser, ''))",
    );
  });
});
describe("edge query core time helpers", () => {
  const nowMs = Date.UTC(2026, 4, 26);

  function window(startMs: number, endExclusiveMs: number): QueryWindow {
    return { startMs, endExclusiveMs, nowMs, timeZone: "UTC" };
  }

  it("labels query windows as detail data", () => {
    expect(sourceLabel(window(0, nowMs))).toBe("detail");
  });

  it("builds zoned buckets and SQL bucket cases", () => {
    const queryWindow: QueryWindow = {
      startMs: Date.UTC(2026, 0, 2, 1, 30),
      endExclusiveMs: Date.UTC(2026, 0, 2, 3, 5),
      nowMs,
      timeZone: "UTC",
    };

    const buckets = buildTimeBuckets(queryWindow, "hour");

    expect(buckets).toEqual([
      {
        index: 0,
        timestampMs: Date.UTC(2026, 0, 2, 1),
        startMs: Date.UTC(2026, 0, 2, 1),
        endExclusiveMs: Date.UTC(2026, 0, 2, 2),
      },
      {
        index: 1,
        timestampMs: Date.UTC(2026, 0, 2, 2),
        startMs: Date.UTC(2026, 0, 2, 2),
        endExclusiveMs: Date.UTC(2026, 0, 2, 3),
      },
      {
        index: 2,
        timestampMs: Date.UTC(2026, 0, 2, 3),
        startMs: Date.UTC(2026, 0, 2, 3),
        endExclusiveMs: Date.UTC(2026, 0, 2, 4),
      },
    ]);

    expect(timeBucketTimestamp(buckets, 1)).toBe(Date.UTC(2026, 0, 2, 2));
    expect(timeBucketTimestamp(buckets, 99)).toBe(0);

    expect(timeBucketCase(buckets.slice(0, 2), "started_at")).toEqual({
      sql:
        `CASE WHEN started_at >= ${Date.UTC(2026, 0, 2, 1)} ` +
        `AND started_at < ${Date.UTC(2026, 0, 2, 2)} THEN 0 ` +
        `WHEN started_at >= ${Date.UTC(2026, 0, 2, 2)} ` +
        `AND started_at < ${Date.UTC(2026, 0, 2, 3)} THEN 1 ELSE NULL END`,
      bindings: [],
    });
  });

  it("compacts only contiguous equal-width calendar buckets and preserves exact SQL boundaries", () => {
    const from = Date.UTC(2026, 2, 1, 1, 30);
    const to = from + 30 * 86400000;
    const queryWindow: QueryWindow = {
      startMs: from,
      endExclusiveMs: to,
      nowMs: to,
      timeZone: "UTC",
    };
    const buckets = buildTimeBuckets(queryWindow, "hour");
    const old = timeBucketCase(buckets, "ts");
    const compact = timeBucketCase(buckets, "ts", { compactUniform: true });
    expect(compact.sql.length).toBeLessThan(200);
    expect(compact.bindings).toEqual([]);
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE observations(ts INTEGER)");
      const insert = db.prepare("INSERT INTO observations VALUES (?)");
      insert.run(null);
      for (const bucket of buckets) {
        for (const value of [
          bucket.startMs - 1,
          bucket.startMs - 0.25,
          bucket.startMs,
          bucket.startMs + 0.25,
          bucket.endExclusiveMs - 1,
          bucket.endExclusiveMs - 0.25,
          bucket.endExclusiveMs,
        ]) {
          insert.run(value);
        }
      }
      expect(
        db.prepare(`SELECT ts, ${old.sql} AS bucket FROM observations`).all(),
      ).toEqual(
        db
          .prepare(`SELECT ts, ${compact.sql} AS bucket FROM observations`)
          .all(),
      );
    } finally {
      db.close();
    }
    for (const irregular of [
      buckets.slice(0, 15),
      buckets.filter((_, i) => i !== 10),
      buckets.map((b, i) => (i === 1 ? { ...b, index: 2 } : b)),
      buckets.map((b, i) =>
        i === 1 ? { ...b, endExclusiveMs: b.endExclusiveMs - 1 } : b,
      ),
      buckets.map((b) => ({
        ...b,
        startMs: b.startMs - from - 7200000,
        endExclusiveMs: b.endExclusiveMs - from - 7200000,
      })),
      buildTimeBuckets({ ...queryWindow, timeZone: "America/New_York" }, "day"),
      buildTimeBuckets(
        { ...queryWindow, endExclusiveMs: from + 730 * 86400000 },
        "month",
      ),
    ]) {
      expect(timeBucketCase(irregular, "ts", { compactUniform: true })).toEqual(
        timeBucketCase(irregular, "ts"),
      );
    }
  });

  it("keeps calendar-day boundaries across daylight saving changes", () => {
    const buckets = buildTimeBuckets(
      {
        startMs: Date.UTC(2026, 2, 7, 12),
        endExclusiveMs: Date.UTC(2026, 2, 10, 12),
        nowMs,
        timeZone: "America/New_York",
      },
      "day",
    );

    expect(
      buckets.map((bucket) => [bucket.startMs, bucket.endExclusiveMs]),
    ).toEqual([
      [Date.UTC(2026, 2, 7, 5), Date.UTC(2026, 2, 8, 5)],
      [Date.UTC(2026, 2, 8, 5), Date.UTC(2026, 2, 9, 4)],
      [Date.UTC(2026, 2, 9, 4), Date.UTC(2026, 2, 10, 4)],
      [Date.UTC(2026, 2, 10, 4), Date.UTC(2026, 2, 11, 4)],
    ]);
  });

  it("maps interval widths and rejects empty query windows", () => {
    expect(intervalBucketMs("minute")).toBe(60_000);
    expect(intervalBucketMs("hour")).toBe(3_600_000);
    expect(intervalBucketMs("day")).toBe(86_400_000);
    expect(intervalBucketMs("week")).toBe(7 * 86_400_000);
    expect(intervalBucketMs("month")).toBe(30 * 86_400_000);

    expect(() =>
      buildTimeBuckets(
        {
          startMs: Date.UTC(2026, 0, 2, 1, 30),
          endExclusiveMs: Date.UTC(2026, 0, 2, 1, 30),
          nowMs,
          timeZone: "UTC",
        },
        "hour",
      ),
    ).toThrow("half-open");
  });

  it("uses a start-inclusive, end-exclusive source window", () => {
    const queryWindow = window(100, 200);
    expect(buildVisitSourceCte()).toContain(
      "started_at >= ? AND started_at < ?",
    );
    expect(visitSourceBindings("site-1", queryWindow)).toEqual([
      "site-1",
      100,
      200,
    ]);
  });
});
describe("edge query core mappers", () => {
  it("maps overview aggregate rows with derived rates", () => {
    expect(
      mapOverviewAggregate(
        {
          views: 10,
          sessions: 4,
          visitors: 3,
          bounces: 1,
          totalDuration: 1_001,
          durationViews: 2,
        },
        { approximateVisitors: true },
      ),
    ).toEqual({
      views: 10,
      sessions: 4,
      visitors: 3,
      bounces: 1,
      totalDurationMs: 1_001,
      avgDurationMs: 250,
      bounceRate: 0.25,
      approximateVisitors: true,
    });
  });

  it("maps trend rows and tab rows", () => {
    expect(
      mapTrendRows(
        [
          {
            bucket: 2,
            timestampMs: 123,
            views: 8,
            visitors: 5,
            sessions: 2,
            bounces: 1,
            totalDuration: 999,
            durationViews: 0,
          },
        ],
        "detail",
      ),
    ).toEqual([
      {
        bucket: 2,
        timestampMs: 123,
        views: 8,
        visitors: 5,
        sessions: 2,
        bounces: 1,
        totalDurationMs: 999,
        avgDurationMs: 500,
        source: "detail",
      },
    ]);

    expect(
      mapTabs([
        { value: "/docs", views: 7, sessions: 4, visitors: 3 },
        { value: "", views: 1, sessions: 1, visitors: 1 },
      ]),
    ).toEqual([
      { label: "/docs", views: 7, sessions: 4, visitors: 3 },
      { label: "", views: 1, sessions: 1, visitors: 1 },
    ]);
  });

  it("maps core rows, filter options, and geo dimension buckets", () => {
    expect(emptyOverviewAggregateRow()).toEqual({
      views: 0,
      sessions: 0,
      visitors: 0,
      bounces: 0,
      totalDuration: 0,
      durationViews: 0,
    });
    expect(
      mapPages([
        { pathname: "/docs", query: "a=1", hash: "top", views: 3, sessions: 2 },
      ]),
    ).toEqual([
      { pathname: "/docs", query: "a=1", hash: "top", views: 3, sessions: 2 },
    ]);
    expect(
      mapGeoTabs([
        {
          value: "US",
          label: "United States",
          views: 3,
          sessions: 2,
          visitors: 1,
        },
      ]),
    ).toEqual([
      {
        value: "US",
        label: "United States",
        views: 3,
        sessions: 2,
        visitors: 1,
      },
    ]);
    expect(
      mapReferrers([
        { referrer: "news.example", views: 4, sessions: 2, visitors: 2 },
      ]),
    ).toEqual([{ referrer: "news.example", views: 4, sessions: 2 }]);
    expect(
      mapVisitors([
        {
          visitorId: "visitor-1",
          userId: "",
          userName: "",
          firstSeenAt: 1,
          lastSeenAt: 2,
          views: 3,
          sessions: 1,
        },
      ]),
    ).toEqual([
      {
        visitorId: "visitor-1",
        userId: "",
        userName: "",
        sessionId: "",
        firstSeenAt: 1,
        lastSeenAt: 2,
        views: 3,
        sessions: 1,
        events: 0,
        country: "",
        region: "",
        regionCode: "",
        city: "",
        referrerHost: "",
        referrerUrl: "",
        browser: "",
        browserVersion: "",
        os: "",
        osVersion: "",
        deviceType: "",
        screenWidth: null,
        screenHeight: null,
      },
    ]);

    expect(
      dedupeFilterOptions([
        { value: "", label: "skip" },
        { value: " alpha ", label: " " },
        { value: "alpha", label: "duplicate" },
        { value: "beta", label: "Beta", group: "country" },
      ]),
    ).toEqual([
      { value: "alpha", label: "alpha" },
      { value: "beta", label: "Beta", group: "country" },
    ]);
    expect(
      mapDimensionRowsToFilterOptions([
        { value: " Chrome ", views: 2, sessions: 1, visitors: 1 },
        { value: "Chrome", views: 1, sessions: 1, visitors: 1 },
      ]),
    ).toEqual([{ value: "Chrome", label: "Chrome" }]);

    const geoBuckets = new Map();
    addGeoDimensionValue(geoBuckets, " US ", "session-a", "visitor-a");
    addGeoDimensionValue(geoBuckets, "US", "session-b", "visitor-b");
    addGeoDimensionValue(geoBuckets, "CA", "session-c", "visitor-c");
    addGeoDimensionValue(geoBuckets, " ", "session-d", "visitor-d");
    expect(
      finalizeGeoDimensionBuckets(geoBuckets, 2, (value) => `Label ${value}`),
    ).toEqual([
      { value: "US", label: "Label US", views: 2, sessions: 2, visitors: 2 },
      { value: "CA", label: "Label CA", views: 1, sessions: 1, visitors: 1 },
    ]);
  });

  it("maps defensive event values, filter options, geo labels, and tab ordering", () => {
    expect([
      mapEventFieldValue({
        valueType: 1,
        events: 3,
        occurrences: 4,
        firstSeenAt: 10,
        lastSeenAt: 20,
        stringValue: "pro",
        numberValue: null,
        booleanValue: null,
      }),
      mapEventFieldValue({
        valueType: 2,
        events: 1,
        occurrences: 2,
        firstSeenAt: 30,
        lastSeenAt: 40,
        stringValue: null,
        numberValue: 12.5,
        booleanValue: null,
      }),
      mapEventFieldValue({
        valueType: 3,
        events: 5,
        occurrences: 6,
        firstSeenAt: 50,
        lastSeenAt: 60,
        stringValue: null,
        numberValue: null,
        booleanValue: 0,
      }),
      mapEventFieldValue({
        valueType: 0,
        events: null as unknown as number,
        occurrences: undefined as unknown as number,
        firstSeenAt: null as unknown as number,
        lastSeenAt: undefined as unknown as number,
        stringValue: "ignored",
        numberValue: 99,
        booleanValue: 1,
      }),
    ]).toEqual([
      {
        value: "pro",
        events: 3,
        occurrences: 4,
        firstSeenAt: 10,
        lastSeenAt: 20,
      },
      {
        value: 12.5,
        events: 1,
        occurrences: 2,
        firstSeenAt: 30,
        lastSeenAt: 40,
      },
      {
        value: false,
        events: 5,
        occurrences: 6,
        firstSeenAt: 50,
        lastSeenAt: 60,
      },
      {
        value: null,
        events: 0,
        occurrences: 0,
        firstSeenAt: 0,
        lastSeenAt: 0,
      },
    ]);

    expect(
      dedupeFilterOptions([
        { value: null as unknown as string, label: "empty" },
        { value: " alpha ", label: undefined as unknown as string },
        { value: "alpha", label: "duplicate" },
        { value: " beta ", label: " " },
      ]),
    ).toEqual([
      { value: "alpha", label: "alpha" },
      { value: "beta", label: "beta" },
    ]);
    expect(
      mapReferrerRowsToFilterOptions([
        { referrer: "", views: 1, sessions: 1, visitors: 1 },
        { referrer: "   ", views: 1, sessions: 1, visitors: 1 },
        { referrer: " news.example ", views: 1, sessions: 1, visitors: 1 },
        { referrer: "news.example", views: 1, sessions: 1, visitors: 1 },
      ]),
    ).toEqual([
      {
        value: DIRECT_REFERRER_FILTER_VALUE,
        label: DIRECT_REFERRER_FILTER_VALUE,
      },
      { value: "news.example", label: "news.example" },
    ]);

    expect(
      mapGeoRowsToFilterOptions(
        [
          { value: "US", views: 1, sessions: 1, visitors: 1 },
          { value: "::::", views: 1, sessions: 1, visitors: 1 },
        ],
        "country",
      ),
    ).toEqual([
      { value: "US", label: "US", group: "country" },
      { value: "::::", label: "::::", group: "country" },
    ]);
    expect(
      mapGeoRowsToFilterOptions(
        [
          { value: "US::CA", views: 1, sessions: 1, visitors: 1 },
          { value: "US::CA::California", views: 1, sessions: 1, visitors: 1 },
        ],
        "region",
      ),
    ).toEqual([
      { value: "US::CA", label: "US", group: "region" },
      {
        value: "US::CA::California",
        label: "California",
        group: "region",
      },
    ]);
    expect(
      mapGeoRowsToFilterOptions(
        [
          { value: "US::Austin", views: 1, sessions: 1, visitors: 1 },
          {
            value: "US::CA::California::San Francisco",
            views: 1,
            sessions: 1,
            visitors: 1,
          },
        ],
        "city",
      ),
    ).toEqual([
      { value: "US::Austin", label: "Austin", group: "city" },
      {
        value: "US::CA::California::San Francisco",
        label: "San Francisco",
        group: "city",
      },
    ]);
    expect(geoTabLabel("US::CA", "region")).toBe("US");
    expect(geoTabLabel("US::Austin", "city")).toBe("Austin");
    expect(geoTabLabel("unknown", "timezone")).toBe("unknown");

    const buckets = new Map();
    addDimensionValue(buckets, "beta", "session-a", "visitor-a");
    addDimensionValue(buckets, "alpha", "session-b", "visitor-b");
    addDimensionValue(buckets, "gamma", "session-c", "visitor-c");
    addDimensionValue(buckets, "gamma", "session-c", "visitor-c");
    addDimensionValue(buckets, "gamma", "session-d", "visitor-c");
    addDimensionValue(buckets, "   ", "session-e", "visitor-e");

    expect(finalizeDimensionBuckets(buckets, 10)).toEqual([
      { value: "gamma", views: 3, sessions: 2, visitors: 1 },
      { value: "alpha", views: 1, sessions: 1, visitors: 1 },
      { value: "beta", views: 1, sessions: 1, visitors: 1 },
    ]);
  });

  it("maps event records and analytics context cards", () => {
    expect(
      mapEventRecord({
        eventId: "event-1",
        eventName: "signup",
        occurredAt: 10,
        receivedAt: 12,
        sequence: 2,
        visitId: "visit-1",
        sessionId: "session-1",
        visitorId: "visitor-1",
        pathname: "/signup",
        title: "Signup",
        hostname: "example.com",
        referrerHost: "news.example",
        country: "US",
        region: "CA",
        city: "San Francisco",
        browser: "Chrome",
        browserVersion: "124",
        os: "macOS",
        osVersion: "14",
        deviceType: "desktop",
        nodeCount: 3,
        valueCount: 4,
      }),
    ).toEqual({
      eventId: "event-1",
      eventName: "signup",
      kind: "custom",
      eventKey: "custom:signup",
      occurredAt: 10,
      receivedAt: 12,
      sequence: 2,
      visitId: "visit-1",
      sessionId: "session-1",
      visitorId: "visitor-1",
      pathname: "/signup",
      title: "Signup",
      hostname: "example.com",
      referrerHost: "news.example",
      country: "US",
      region: "CA",
      city: "San Francisco",
      browser: "Chrome",
      browserVersion: "124",
      os: "macOS",
      osVersion: "14",
      deviceType: "desktop",
      nodeCount: 3,
      valueCount: 4,
    });

    const dim = [{ value: "A", views: 1, sessions: 1, visitors: 1 }];
    const geo = [
      {
        value: "US",
        label: "United States",
        views: 1,
        sessions: 1,
        visitors: 1,
      },
    ];
    expect(
      mapEventAnalyticsContextCards({
        page: {
          path: dim,
          query: [],
          title: [],
          hostname: [],
          entry: [],
          exit: [],
        },
        source: { domain: dim, link: [] },
        client: {
          browser: dim,
          osVersion: [],
          deviceType: [],
          language: [],
          screenSize: [],
        },
        geo: {
          country: geo,
          region: [],
          city: [],
          continent: [],
          timezone: [],
          organization: [],
        },
      }),
    ).toMatchObject({
      page: { path: [{ label: "A", views: 1, sessions: 1, visitors: 1 }] },
      source: { domain: [{ label: "A", views: 1, sessions: 1, visitors: 1 }] },
      client: { browser: [{ label: "A", views: 1, sessions: 1, visitors: 1 }] },
      geo: {
        country: [
          {
            value: "US",
            label: "United States",
            views: 1,
            sessions: 1,
            visitors: 1,
          },
        ],
      },
    });
  });
});
describe("edge query core share trend keys", () => {
  it("normalizes labels and avoids collisions", () => {
    const usedKeys = new Set<string>();

    expect(shareTrendSeriesKey("Chrome 124", usedKeys, "series")).toBe(
      "chrome-124",
    );
    expect(shareTrendSeriesKey("Chrome/124", usedKeys, "series")).toBe(
      "chrome-124-2",
    );
    expect(shareTrendSeriesKey("   !!!   ", usedKeys, "series")).toBe("series");
    expect(shareTrendSeriesKey("", usedKeys, "series")).toBe("series-2");
    expect([...usedKeys]).toEqual([
      "chrome-124",
      "chrome-124-2",
      "series",
      "series-2",
    ]);
  });
});
describe("edge query core SQL helpers", () => {
  it("appends SQL conditions without dropping existing clauses", () => {
    expect(
      appendSqlConditions("", ["", " started_at >= ? ", "site_id = ?"]),
    ).toBe("WHERE started_at >= ? AND site_id = ?");
    expect(
      appendSqlConditions("WHERE status = 'active'", [
        "started_at >= ?",
        "  ",
        "started_at < ?",
      ]),
    ).toBe("WHERE status = 'active' AND started_at >= ? AND started_at < ?");
    expect(appendSqlConditions("SELECT * FROM t", ["  ", "\t"])).toBe(
      "SELECT * FROM t",
    );
  });

  it("builds visit filters for direct traffic, client dimensions, and geo values", () => {
    const filter = buildVisitFilterSql(
      filterFixture({
        country: "US",
        sourceDomain: DIRECT_REFERRER_FILTER_VALUE,
        sourceLink: "HTTPS://REF.EXAMPLE/POST",
        clientOsVersion: "macOS 14",
        clientScreenSize: "1440x900",
        geo: "US::CA::California::San Francisco",
      }),
      "v",
    );

    expect(filter.clause).toContain(
      `LOWER(${sqlTrimExpression("v.country")}) = ?`,
    );
    expect(filter.clause).toContain(
      "SELECT attribution_entry.referrer_host FROM visits attribution_entry",
    );
    expect(filter.clause).toContain(
      "SELECT attribution_entry.referrer_url FROM visits attribution_entry",
    );
    expect(filter.clause).toContain("v.os || ' ' || v.os_version");
    expect(filter.clause).toContain(
      "CAST(v.screen_width AS TEXT) || 'x' || CAST(v.screen_height AS TEXT)",
    );
    expect(filter.clause).toContain(
      `LOWER(${sqlTrimExpression("v.region")}) = ?`,
    );
    expect(filter.clause).toContain(
      `LOWER(${sqlTrimExpression("v.city")}) = ?`,
    );
    expect(filter.bindings).toEqual(
      expect.arrayContaining([
        "us",
        "https://ref.example/post",
        "macOS 14",
        "1440x900",
        "ca",
        "san francisco",
      ]),
    );
  });

  it("parses geo filter values and removes geo filters without mutating other keys", () => {
    expect(parseGeoFilterValue("US::CA::California::San Francisco")).toEqual({
      country: "US",
      regionCode: "CA",
      regionName: "California",
      city: "San Francisco",
    });
    expect(parseGeoFilterValue("bad")).toBeNull();
    expect(
      withoutGeoFilter(filterFixture({ geo: "US", browser: "Chrome" })),
    ).toEqual(filterFixture({ browser: "Chrome" }));
  });

  it("builds visit filters for page metadata, session edges, and direct source links", () => {
    const filter = buildVisitFilterSql(
      filterFixture({
        title: "Docs",
        entry: "/",
        exit: "/pricing",
        sourceDomain: "News.Example",
        sourceLink: DIRECT_REFERRER_FILTER_VALUE,
        clientLanguage: "en-US",
        geoTimezone: "America/Los_Angeles",
      }),
    );

    expect(filter.clause).toContain(
      `${sqlTrimExpression("visit_source.title")} = ?`,
    );
    expect(filter.clause).toContain(
      "(visit_source.site_pk, visit_source.session_id) IN",
    );
    expect(filter.clause).toContain(
      "ORDER BY edge.started_at ASC, edge.visit_id ASC",
    );
    expect(filter.clause).toContain(
      "ORDER BY edge.started_at DESC, edge.visit_id DESC",
    );
    expect(filter.clause).toContain(
      "SELECT attribution_entry.referrer_host FROM visits attribution_entry",
    );
    expect(filter.clause).toContain(
      "SELECT attribution_entry.referrer_url FROM visits attribution_entry",
    );
    expect(filter.clause).toContain(
      `${sqlTrimExpression("visit_source.language")} = ?`,
    );
    expect(filter.clause).toContain(
      `${sqlTrimExpression("visit_source.timezone")} = ?`,
    );
    expect(filter.bindings).toEqual(
      expect.arrayContaining([
        "Docs",
        "/",
        "/pricing",
        "news.example",
        "en-US",
        "America/Los_Angeles",
      ]),
    );

    expect(buildVisitFilterSql(EMPTY_FILTER_DOCUMENT)).toEqual({
      clause: "",
      bindings: [],
    });
  });

  it("uses canonical scoped datasets and keeps observation fallback semantics", () => {
    const context = {
      subject: { kind: "site", siteId: "site-1" },
      policy: {
        revision: "test",
        audience: "api-v1",
        allowedOperations: new Set(),
        allowedDimensions: new Set(),
        allowedFilters: new Set(),
        allowedDetails: new Set(),
        limits: {},
        allowedPagination: new Set(),
      },
    } as never;
    const time = createQueryTime(100, 200, "UTC", 200);
    const prepared = prepareScopedQuery("overview", {
      context,
      time,
      filters: filterFixture({ path: "/docs", browser: "Chrome" }),
      scopePreference: "session",
    } as never);

    const visit = buildVisitFilterSql(prepared.filters!, "v");
    expect(visit.clause).not.toContain("scope_universe");
    expect(visit.clause).toContain("v.browser");
    expect(visit.bindings).toEqual(expect.arrayContaining(["/docs", "Chrome"]));

    const sessionDataset = scopedDatasetFor(
      "site-1",
      { startMs: 100, endExclusiveMs: 200, nowMs: 200, timeZone: "UTC" },
      prepared.filters!,
    );
    expect(sessionDataset).not.toBeNull();
    expect(sessionDataset!.ctes).toContain(
      "matching_entities.entity_id = rv.session_id",
    );
    expect(sessionDataset!.ctes).toContain("scope_membership_");
    expect(sessionDataset!.ctes).toContain("scope_final_visits");
    expect(sessionDataset!.ctes).toContain("scope_final_events");
    expect(sessionDataset!.bindings.map((binding) => binding.value)).toEqual(
      expect.arrayContaining(["site-1", 100, 200, "/docs", "Chrome"]),
    );
    const sessionMetadata = scopedFilterMetadata(prepared.filters!);
    expect(sessionMetadata).toBeDefined();
    expect(
      compileScopedDatasetSql({
        filters: prepared.filters!,
        plan: sessionMetadata!.plan,
        siteIds: ["site-1"],
        window: {
          startMs: 100,
          endExclusiveMs: 200,
          nowMs: 200,
          timeZone: "UTC",
        },
      }),
    ).toEqual(sessionDataset);

    const event = buildEventFilterSql(prepared.filters!, "e", {
      eventName: "Signup",
      search: "50%",
    });
    expect(event.clause).toContain("e.browser");
    expect(event.clause).toContain("event_name");
    expect(event.bindings).toEqual(
      expect.arrayContaining(["Signup", "%50\\%%"]),
    );

    const visitorPrepared = prepareScopedQuery("overview", {
      context,
      time,
      filters: filterFixture({ path: "/docs" }),
      scopePreference: "visitor",
    } as never);
    expect(
      buildEventFilterSql(visitorPrepared.filters!, "e").clause,
    ).not.toContain("scope_universe");
    expect(buildEventFilterSql(visitorPrepared.filters!, "e").clause).toContain(
      "e.pathname",
    );
    const visitorDataset = scopedDatasetFor(
      "site-1",
      { startMs: 100, endExclusiveMs: 200, nowMs: 200, timeZone: "UTC" },
      visitorPrepared.filters!,
    );
    expect(visitorDataset).not.toBeNull();
    expect(visitorDataset!.ctes).toContain(
      "matching_entities.entity_id = rv.visitor_id",
    );
    expect(visitorDataset!.ctes).toContain("scope_final_visitors");

    const payloadPrepared = prepareScopedQuery("overview", {
      context,
      time,
      filters: {
        version: 1,
        root: {
          kind: "condition",
          target: { kind: "event-payload", path: "/plan" } as never,
          operator: "eq",
          value: "pro",
        },
      },
      scopePreference: "session",
    } as never);
    expect(
      buildVisitFilterSql(payloadPrepared.filters!, "v").clause,
    ).not.toContain("scope_universe");
    expect(buildVisitFilterSql(payloadPrepared.filters!, "v").clause).toContain(
      "root.properties_json",
    );
    const payloadDataset = scopedDatasetFor(
      "site-1",
      { startMs: 100, endExclusiveMs: 200, nowMs: 200, timeZone: "UTC" },
      payloadPrepared.filters!,
    );
    expect(payloadDataset).not.toBeNull();
    expect(payloadDataset!.ctes).toContain("root.properties_json");
    expect(payloadDataset!.ctes).toContain("scope_final_events");

    const logicalPrepared = prepareScopedQuery("overview", {
      context,
      time,
      filters: {
        version: 1,
        root: {
          kind: "or",
          children: [
            {
              kind: "not",
              child: filterFixture({ path: "/private" }).root!,
            },
            filterFixture({ browser: "Safari" }).root!,
          ],
        },
      },
      scopePreference: "visitor",
    } as never);
    const logicalVisit = buildVisitFilterSql(logicalPrepared.filters!, "v");
    expect(logicalVisit.clause).toContain("NOT");
    expect(logicalVisit.clause).toContain("OR");
    const logicalDataset = scopedDatasetFor(
      "site-1",
      { startMs: 100, endExclusiveMs: 200, nowMs: 200, timeZone: "UTC" },
      logicalPrepared.filters!,
    );
    expect(logicalDataset).not.toBeNull();
    expect(logicalDataset!.ctes).toContain("scope_membership_evidence AS");
    expect(logicalDataset!.ctes).toContain(
      "HAVING (NOT (MAX(evidence_0) = 1) OR MAX(evidence_1) = 1)",
    );
    expect(logicalDataset!.ctes).toContain("UNION ALL");
    expect(logicalDataset!.ctes).toContain(
      "matching_entities.entity_id = rv.visitor_id",
    );

    const eventPrepared = prepareScopedQuery("overview", {
      context,
      time,
      filters: {
        version: 1,
        root: {
          kind: "condition",
          target: { kind: "field", field: "event.name" },
          operator: "eq",
          value: "Signup",
        },
      },
      scopePreference: "event",
    } as never);
    const eventVisit = buildVisitFilterSql(eventPrepared.filters!, "v");
    expect(eventVisit.clause).toContain("occurred_at >= ?");
  });

  it("maps custom event JSON type labels and codes", () => {
    expect(customEventJsonTypeLabel(0)).toBe("null");
    expect(customEventJsonTypeLabel(4)).toBe("object");
    expect(customEventJsonTypeLabel(5)).toBe("array");
    expect(customEventJsonTypeCode("null")).toBe(0);
    expect(customEventJsonTypeCode("object")).toBe(4);
    expect(customEventJsonTypeCode("array")).toBe(5);
    expect(customEventJsonTypeCode("unknown")).toBeNull();
  });

  it("builds deterministic event ordering clauses", () => {
    expect(eventRecordOrderBy({ key: "eventName", direction: "asc" })).toBe(
      "eventName ASC, occurredAt DESC, eventId DESC, eventPk DESC",
    );
    expect(eventRecordOrderBy({ key: "pathname", direction: "desc" })).toBe(
      "pathname DESC, occurredAt DESC, eventId DESC, eventPk DESC",
    );
    expect(eventRecordOrderBy({ key: "occurredAt", direction: "asc" })).toBe(
      "occurredAt ASC, eventId ASC, eventPk ASC",
    );
  });
});
describe("edge query core performance helpers", () => {
  it("maps visit performance metrics with nullable and rounded values", () => {
    expect(
      mapVisitPerformanceMetrics({
        perfTtfbMs: "125.1234",
        perfFcpMs: "",
        perfLcpMs: "-1",
        perfCls: 0.12345,
        perfInpMs: Number.NaN,
      }),
    ).toEqual({
      ttfb: 125.123,
      fcp: null,
      lcp: null,
      cls: 0.123,
      inp: null,
    });
  });

  it("returns known performance metric columns and empty route metrics", () => {
    expect(performanceMetricColumn("lcp")).toBe("perf_lcp_ms");
    expect(emptyPerformanceRouteMetrics()).toEqual({
      ttfb: { avg: null, p50: null, p75: null, p95: null, samples: 0 },
      fcp: { avg: null, p50: null, p75: null, p95: null, samples: 0 },
      lcp: { avg: null, p50: null, p75: null, p95: null, samples: 0 },
      cls: { avg: null, p50: null, p75: null, p95: null, samples: 0 },
      inp: { avg: null, p50: null, p75: null, p95: null, samples: 0 },
    });
  });
});
