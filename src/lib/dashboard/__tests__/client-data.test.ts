import {
  InfiniteQueryObserver,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  decodeHashLabel,
  decodeQueryLabel,
  emptyOverviewClientDimensionTabsData,
  emptyOverviewGeoDimensionTabsData,
  emptyOverviewGeoPointsData,
  fetchBrowserCrossBreakdown,
  fetchBrowserEngineTrend,
  fetchBrowserRadar,
  fetchBrowserTrend,
  fetchBrowserVersionBreakdown,
  fetchClientCrossBreakdown,
  fetchClientDimensionTrend,
  fetchEventRecordDetail,
  fetchEventsRecords,
  fetchEventsSummary,
  fetchEventsTrend,
  fetchEventTypeDetail,
  fetchEventTypeFieldValues,
  fetchEventTypesTab,
  fetchFilterValues,
  fetchFunnelDetail,
  fetchFunnels,
  fetchOverview,
  fetchOverviewClientDimensionTab,
  fetchOverviewGeoDimensionTab,
  fetchOverviewGeoPoints,
  fetchOverviewPageCardTab,
  fetchOverviewSourceCardTab,
  fetchPageCardTabs,
  fetchPageHashTab,
  fetchPageQueryTab,
  fetchPages,
  fetchPagesDashboard,
  fetchPagesShareTrend,
  fetchPerformance,
  fetchReferrerRadar,
  fetchReferrers,
  fetchReferrerTrend,
  fetchRetention,
  fetchSessionDetail,
  fetchSessions,
  fetchTrend,
  fetchUtmDimension,
  fetchUtmTrend,
  fetchVisitorDetail,
  fetchVisitors,
  normalizeOverviewRows,
  toQueryString,
  withFilters,
} from "@/lib/dashboard/client/data";
import { startTechnologyInitialReads } from "@/lib/dashboard/client/data/browser";
import { deviceCrossBreakdownQueryOptions } from "@/lib/dashboard/client/data/devices";
import {
  fetchEventComparisonTab,
  startEventsInitialReads,
} from "@/lib/dashboard/client/data/events";
import { startGeoInitialReads } from "@/lib/dashboard/client/data/geo";
import { startOverviewInitialReads } from "@/lib/dashboard/client/data/overview";
import { pagesListQueryOptions } from "@/lib/dashboard/client/data/pages";
import { startPagesInitialReads } from "@/lib/dashboard/client/data/pages";
import { startPerformanceInitialReads } from "@/lib/dashboard/client/data/performance";
import {
  startCampaignsInitialReads,
  startReferrersInitialReads,
} from "@/lib/dashboard/client/data/referrers";
import {
  sessionDetailQueryOptions,
  sessionsListQueryOptions,
} from "@/lib/dashboard/client/data/sessions";
import { startSessionsInitialReads } from "@/lib/dashboard/client/data/sessions";
import { shareTrendQueryOptions } from "@/lib/dashboard/client/data/share-trend";
import type {
  PrivateReadTransport,
  PrivateRequestParams,
} from "@/lib/dashboard/client/data/types";
import {
  visitorDetailQueryOptions,
  visitorsListQueryOptions,
} from "@/lib/dashboard/client/data/visitors";
import { startVisitorsInitialReads } from "@/lib/dashboard/client/data/visitors";
import {
  createDeferredPrivateReadTransport,
  fetchPrivateJson,
  privateReadIdentity,
} from "@/lib/dashboard/client/request";
import { withComparison } from "@/lib/dashboard/client/utils";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import { dashboardFilterDocumentFromPresentation } from "@/lib/dashboard/filter-state";
import { parseFilterDocumentFromSearchParams } from "@/lib/dashboard/query-state";
import { isErrorEnvelope } from "@/lib/demo/realtime/envelope";
import { handleDemoRequest } from "@/lib/demo/runtime";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract/helpers";
import {
  analyticsFilterRegistry,
  attachFilterScopePreference,
  parseFilterDsl,
} from "@/lib/filter-contract";
describe("Dashboard Client Data Processing Utilities", () => {
  const emptyPaginatedCollection = {
    items: [],
    pagination: {
      limit: 1,
      returned: 0,
      hasMore: false,
      nextCursor: null,
    },
  };

  describe("normalizeOverviewRows", () => {
    it("should correctly normalize standard valid rows", () => {
      const input = [
        { label: "Chrome", views: 120, sessions: 60, visitors: 45 },
        { label: "Firefox", views: 40, sessions: 20, visitors: 15 },
      ];
      const result = normalizeOverviewRows(input);

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        label: "Chrome",
        views: 120,
        sessions: 60,
        visitors: 45,
      });
      expect(result[1]).toEqual({
        label: "Firefox",
        views: 40,
        sessions: 20,
        visitors: 15,
      });
    });

    it("should safely fall back label to value if label is missing", () => {
      const input = [{ value: "Safari", views: 10 }];
      const result = normalizeOverviewRows(input);
      expect(result[0].label).toBe("Safari");
    });

    it("should fall back to value when label is blank", () => {
      const input = [
        { label: "   ", value: "Edge", views: null, sessions: null },
      ];
      const result = normalizeOverviewRows(input as any);
      expect(result[0]).toEqual({
        value: "Edge",
        label: "Edge",
        views: 0,
        sessions: 0,
        visitors: 0,
      });
    });

    it("should handle missing fields and string values gracefully by fallback to zero", () => {
      const input = [{ label: "Opera", views: "50", sessions: undefined }];
      const result = normalizeOverviewRows(input);
      expect(result[0].views).toBe(50);
      expect(result[0].sessions).toBe(0);
      expect(result[0].visitors).toBe(0);
    });

    it("should normalize comparison reference and change metrics", () => {
      const result = normalizeOverviewRows([
        {
          key: "edge",
          value: "Edge",
          label: "Edge",
          views: "10",
          sessions: 5,
          visitors: 4,
          reference: { views: "8", sessions: null, visitors: undefined },
          change: {
            views: { absolute: "2", relative: 0.25 },
            sessions: null,
            visitors: { absolute: 1, relative: null },
          },
        },
      ]);

      expect(result[0]).toEqual({
        key: "edge",
        value: "Edge",
        label: "Edge",
        views: 10,
        sessions: 5,
        visitors: 4,
        reference: { views: 8, sessions: 0, visitors: 0 },
        change: {
          views: { absolute: 2, relative: 0.25 },
          sessions: { absolute: 0, relative: null },
          visitors: { absolute: 1, relative: null },
        },
      });
    });

    it("should return empty array for non-array inputs", () => {
      expect(normalizeOverviewRows(undefined)).toEqual([]);
      expect(normalizeOverviewRows(null as any)).toEqual([]);
      expect(normalizeOverviewRows({} as any)).toEqual([]);
    });
  });

  describe("decodeHashLabel & decodeQueryLabel", () => {
    it("should parse simple hashes and queries adding prefixes if missing", () => {
      expect(decodeHashLabel("pricing")).toBe("#pricing");
      expect(decodeHashLabel("#pricing")).toBe("#pricing");

      expect(decodeQueryLabel("ref=google")).toBe("?ref=google");
      expect(decodeQueryLabel("?ref=google")).toBe("?ref=google");
    });

    it("should decode encoded URL fragments correctly", () => {
      // %E4%B8%AD%E6%96%87 is "中文"
      expect(decodeHashLabel("%E4%B8%AD%E6%96%87")).toBe("#中文");
      expect(decodeQueryLabel("q=%E4%B8%AD%E6%96%87")).toBe("?q=中文");
    });

    it("should gracefully handle malformed URL encoding without crashing", () => {
      const malformed = "%E0%A%AB"; // Invalid URI sequence
      expect(decodeHashLabel(malformed)).toBe(`#${malformed}`);
      expect(decodeQueryLabel(malformed)).toBe(`?${malformed}`);
    });

    it("should return empty string for empty inputs", () => {
      expect(decodeHashLabel("")).toBe("");
      expect(decodeHashLabel("   ")).toBe("");
      expect(decodeQueryLabel(null as any)).toBe("");
    });

    it("should return empty string for bare hash and query prefixes", () => {
      expect(decodeHashLabel("#")).toBe("");
      expect(decodeQueryLabel("?")).toBe("");
    });
  });

  describe("toQueryString & withFilters", () => {
    it("should compile flat objects into valid URI query parameters", () => {
      const params = { siteId: "123", limit: 10 };
      expect(toQueryString(params)).toBe("?siteId=123&limit=10");
      expect(toQueryString({})).toBe("");
      expect(toQueryString(undefined)).toBe("");
    });

    it("should correctly map filters into request parameters object", () => {
      const baseParams = { siteId: "123" };
      const filters = dashboardFilterDocumentFromPresentation({
        country: "US",
        browser: "Chrome",
        path: "/docs",
      });

      const withResult = withFilters(baseParams, filters);
      expect(withResult.siteId).toBe("123");
      expect(withResult["filter[geo.country]"]).toBe("us");
      expect(withResult["filter[client.browser]"]).toBe("Chrome");
      expect(withResult["filter[page.path]"]).toBe("/docs");
    });

    it("passes the resolved scope alongside the filter expression", () => {
      const filters = attachFilterScopePreference(
        dashboardFilterDocumentFromPresentation({ path: "/docs" }),
        "visitor",
      );

      expect(withFilters({ siteId: "123" }, filters)).toMatchObject({
        siteId: "123",
        scope: "visitor",
        "filter[page.path]": "/docs",
      });
      expect(
        withFilters({ siteId: "123", scope: "event" }, filters, "session"),
      ).toMatchObject({ scope: "session" });
    });

    it("should skip mapping filters if filters object is empty or undefined", () => {
      const baseParams = { siteId: "123" };
      expect(withFilters(baseParams, undefined)).toEqual(baseParams);
    });

    it("should omit a scope preference when the filter document is empty", () => {
      const filters = attachFilterScopePreference(
        dashboardFilterDocumentFromPresentation({}),
        "visitor",
      );

      expect(withFilters({ siteId: "123" }, filters)).toEqual({
        siteId: "123",
      });
    });

    it("should serialize comparison filters without leaking stale parameters", () => {
      const filters = dashboardFilterDocumentFromPresentation({
        browser: "Chrome",
        path: "/pricing",
      });
      const result = withComparison(
        {
          siteId: "123",
          "compareFilter[page.path]": "/old",
          compareEvaluationFromMs: 50,
          compareEvaluationToMs: 80,
        },
        {
          mode: "same",
          window: {
            preset: "24h",
            from: 100,
            to: 200,
            timeZone: "UTC",
            interval: "hour",
          },
          filters,
        },
        { metric: "visitors", sortBy: "change" },
      );

      expect(result).toMatchObject({
        siteId: "123",
        compare: "same",
        metric: "visitors",
        sortBy: "change",
        "compareFilter[client.browser]": "Chrome",
        "compareFilter[page.path]": "/pricing",
      });
      expect(result["compareFilter[page.path]"]).toBe("/pricing");
      expect(result).not.toHaveProperty("compareEvaluationFromMs");
      expect(result).not.toHaveProperty("compareEvaluationToMs");
      expect(
        withComparison(
          {
            siteId: "123",
            "compareFilter[page.path]": "/old",
            compareEvaluationFromMs: 50,
            compareEvaluationToMs: 80,
          },
          null,
        ),
      ).toEqual({ siteId: "123" });
    });
  });

  describe("Dashboard demo API contract smoke", () => {
    const realFetch = globalThis.fetch;
    const mockWindow = {
      preset: "24h" as const,
      from: Date.now() - 24 * 60 * 60 * 1000,
      to: Date.now(),
      timeZone: "UTC",
      interval: "hour" as const,
    };

    beforeAll(() => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init) => {
        const url = new URL(String(input), "https://app.test");
        const result = handleDemoRequest({
          path: url.pathname,
          method: init?.method,
          params: Object.fromEntries(url.searchParams),
        });
        return new Response(JSON.stringify(result), {
          status: isErrorEnvelope(result)
            ? result.error.code === "not_found"
              ? 404
              : 400
            : 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof globalThis.fetch;
    });

    afterAll(() => {
      globalThis.fetch = realFetch;
    });

    it(
      "should fetch all dashboard metrics through an HTTP response boundary",
      { timeout: 30000 },
      async () => {
        // 1. Overview
        const overview = await fetchOverview("demo-site-001", mockWindow);
        expect(overview).toBeDefined();

        // 2. Trend
        const trend = await fetchTrend("demo-site-001", mockWindow);
        expect(trend).toBeDefined();

        // 3. Pages
        const pages = await fetchPages("demo-site-001", mockWindow);
        expect(pages).toBeDefined();

        // 4. Visitors & detail
        const visitors = await fetchVisitors("demo-site-001", mockWindow);
        expect(visitors).toBeDefined();
        const visitorDetail = await fetchVisitorDetail(
          "demo-site-001",
          "visitor-1",
        );
        expect(visitorDetail).toBeDefined();

        // 5. Sessions & detail
        const sessions = await fetchSessions("demo-site-001", mockWindow);
        expect(sessions).toBeDefined();
        const sessionDetail = await fetchSessionDetail(
          "demo-site-001",
          "session-1",
        );
        expect(sessionDetail).toBeDefined();

        // 6. Events & Records
        const eventsSummary = await fetchEventsSummary(
          "demo-site-001",
          mockWindow,
        );
        expect(eventsSummary).toBeDefined();
        const eventsTrend = await fetchEventsTrend("demo-site-001", mockWindow);
        expect(eventsTrend).toBeDefined();
        const eventsRecords = await fetchEventsRecords(
          "demo-site-001",
          mockWindow,
        );
        expect(eventsRecords).toBeDefined();
        const eventTypeDetail = await fetchEventTypeDetail(
          "demo-site-001",
          mockWindow,
          "Click",
        );
        expect(eventTypeDetail).toBeDefined();
        const eventTypeFieldValues = await fetchEventTypeFieldValues(
          "demo-site-001",
          mockWindow,
          "Click",
          "btn",
          "string",
        );
        expect(eventTypeFieldValues).toBeDefined();
        const eventRecordDetail = await fetchEventRecordDetail(
          "demo-site-001",
          "event-1",
        );
        expect(eventRecordDetail).toBeDefined();

        // 7. Performance & Retention
        const performance = await fetchPerformance("demo-site-001", mockWindow);
        expect(performance).toBeDefined();
        const retention = await fetchRetention("demo-site-001", mockWindow);
        expect(retention).toBeDefined();

        // 8. Pages & Share Trend & Referrers
        const pagesDashboard = await fetchPagesDashboard(
          "demo-site-001",
          mockWindow,
        );
        expect(pagesDashboard).toBeDefined();
        const pagesShareTrend = await fetchPagesShareTrend(
          "demo-site-001",
          mockWindow,
        );
        expect(pagesShareTrend).toBeDefined();
        const pageCardTabs = await fetchPageCardTabs(
          "demo-site-001",
          mockWindow,
        );
        expect(pageCardTabs).toBeDefined();
        const referrers = await fetchReferrers("demo-site-001", mockWindow);
        expect(referrers).toBeDefined();

        // 9. UTM
        const utmDimension = await fetchUtmDimension(
          "demo-site-001",
          mockWindow,
          "source",
        );
        expect(utmDimension).toBeDefined();
        const utmTrend = await fetchUtmTrend(
          "demo-site-001",
          mockWindow,
          "source",
        );
        expect(utmTrend).toBeDefined();

        // 10. Geo & Maps
        const geoPoints = await fetchOverviewGeoPoints(
          "demo-site-001",
          mockWindow,
        );
        expect(geoPoints).toBeDefined();

        // 11. Overview Tabs
        const overviewPageCardTab = await fetchOverviewPageCardTab(
          "demo-site-001",
          mockWindow,
          "path",
        );
        expect(overviewPageCardTab).toBeDefined();
        const pageHashTab = await fetchPageHashTab("demo-site-001", mockWindow);
        expect(pageHashTab).toBeDefined();
        const pageQueryTab = await fetchPageQueryTab(
          "demo-site-001",
          mockWindow,
        );
        expect(pageQueryTab).toBeDefined();
        const overviewSourceCardTab = await fetchOverviewSourceCardTab(
          "demo-site-001",
          mockWindow,
          "domain",
        );
        expect(overviewSourceCardTab).toBeDefined();
        const eventTypesTab = await fetchEventTypesTab(
          "demo-site-001",
          mockWindow,
        );
        expect(eventTypesTab).toBeDefined();
        const referrerTrend = await fetchReferrerTrend(
          "demo-site-001",
          mockWindow,
        );
        expect(referrerTrend).toBeDefined();

        // 12. Client Dimensions
        const clientDimensionTab = await fetchOverviewClientDimensionTab(
          "demo-site-001",
          mockWindow,
          "browser",
        );
        expect(clientDimensionTab).toBeDefined();
        const geoDimensionTab = await fetchOverviewGeoDimensionTab(
          "demo-site-001",
          mockWindow,
          "country",
        );
        expect(geoDimensionTab).toBeDefined();
        const filterOptions = await fetchFilterValues(
          "demo-site-001",
          mockWindow,
          "geo.country",
        );
        expect(filterOptions).toBeDefined();

        // 13. Advanced breakdowns
        const clientDimensionTrend = await fetchClientDimensionTrend(
          "demo-site-001",
          mockWindow,
          "browser",
        );
        expect(clientDimensionTrend).toBeDefined();
        const clientCrossBreakdown = await fetchClientCrossBreakdown(
          "demo-site-001",
          mockWindow,
          "browser",
          "deviceType",
        );
        expect(clientCrossBreakdown).toBeDefined();
        const browserTrend = await fetchBrowserTrend(
          "demo-site-001",
          mockWindow,
        );
        expect(browserTrend).toBeDefined();
        const browserEngineTrend = await fetchBrowserEngineTrend(
          "demo-site-001",
          mockWindow,
        );
        expect(browserEngineTrend).toBeDefined();
        const browserVersionBreakdown = await fetchBrowserVersionBreakdown(
          "demo-site-001",
          mockWindow,
        );
        expect(browserVersionBreakdown).toBeDefined();
        const browserCrossBreakdown = await fetchBrowserCrossBreakdown(
          "demo-site-001",
          mockWindow,
        );
        expect(browserCrossBreakdown).toBeDefined();
        const browserRadar = await fetchBrowserRadar(
          "demo-site-001",
          mockWindow,
        );
        expect(browserRadar).toBeDefined();
        const referrerRadar = await fetchReferrerRadar(
          "demo-site-001",
          mockWindow,
        );
        expect(referrerRadar).toBeDefined();
      },
    );

    it("should handle empty parameter fallbacks gracefully", async () => {
      // Test invalid inputs resulting in empty return datasets
      const emptyVisDetail = await fetchVisitorDetail("demo-site-001", "");
      expect(emptyVisDetail.data).toBeNull();

      const emptySesDetail = await fetchSessionDetail("demo-site-001", "");
      expect(emptySesDetail.data).toBeNull();

      const emptyEvtDetail = await fetchEventTypeDetail(
        "demo-site-001",
        mockWindow,
        "",
      );
      expect(emptyEvtDetail.summary.events).toBe(0);

      const emptyEvtField = await fetchEventTypeFieldValues(
        "demo-site-001",
        mockWindow,
        "",
        "",
        "string",
      );
      expect(emptyEvtField.data.items).toHaveLength(0);

      const emptyEvtRecord = await fetchEventRecordDetail("demo-site-001", "");
      expect(emptyEvtRecord.data).toBeNull();

      // Call exported empty objects
      expect(emptyOverviewClientDimensionTabsData()).toBeDefined();
      expect(emptyOverviewGeoDimensionTabsData()).toBeDefined();
      expect(emptyOverviewGeoPointsData()).toBeDefined();
    });
  });

  describe("withFilters — comprehensive filter mapping", () => {
    it("should pass through every supported filter dimension into the request params", () => {
      const baseParams = { siteId: "abc" };
      const filters = dashboardFilterDocumentFromPresentation({
        country: "JP",
        device: "mobile",
        browser: "Chrome",
        path: "/docs",
        query: "?ref=x",
        title: "Docs Home",
        hostname: "docs.test",
        entry: "/landing",
        exit: "/checkout",
        sourceDomain: "google.com",
        sourceLink: "https://google.com/search",
        clientBrowser: "Firefox",
        clientOsVersion: "14",
        clientDeviceType: "tablet",
        clientLanguage: "en-US",
        clientScreenSize: "1920x1080",
        geo: "JP::13::Tokyo",
        geoContinent: "AS",
        geoTimezone: "Asia/Tokyo",
        geoOrganization: "AS12345",
      });
      const out = withFilters(baseParams, filters);
      expect(out.siteId).toBe("abc");
      expect(out["filter[geo.country]"]).toBe("jp");
      expect(out["filter[client.deviceType]"]).toBe("tablet");
      expect(out["filter[client.browser]"]).toBe("Firefox");
      expect(out["filter[page.path]"]).toBe("/docs");
      expect(out["filter[page.query]"]).toBe("?ref=x");
      expect(out["filter[referrer.domain]"]).toBe("google.com");
      expect(out["filter[geo.continent]"]).toBe("as");
      expect(out["filter[geo.timeZone]"]).toBe("Asia/Tokyo");
      expect(out["filter[geo.organization]"]).toBe("AS12345");
    });

    it("should skip empty eventPayloadFilters and not serialize them", () => {
      const out = withFilters(
        { siteId: "x" },
        dashboardFilterDocumentFromPresentation({}),
      );
      expect(Object.keys(out)).toEqual(["siteId"]);
    });
  });

  describe("toQueryString — edge cases", () => {
    it("should return empty string for empty params object", () => {
      expect(toQueryString({})).toBe("");
    });

    it("should encode special characters via URLSearchParams semantics", () => {
      const out = toQueryString({ q: "hello world", limit: 5 });
      expect(out).toContain("q=hello+world");
      expect(out).toContain("limit=5");
    });
  });

  describe("Non-demo (network) data fetching with mocked fetch", () => {
    const realFetch = globalThis.fetch;
    const mockWindow = {
      preset: "24h" as const,
      from: 1700000000000,
      to: 1700000000000 + 24 * 60 * 60 * 1000,
      timeZone: "UTC",
      interval: "hour" as const,
    };

    const suppressUnhandled = () => {};

    beforeAll(() => {
      delete process.env.VITE_DEMO_MODE;
      // The dedupe path adds a finally-chain off the in-flight promise. When the
      // primary promise rejects (e.g. on HTTP 500), the secondary chain surfaces
      // as a stray unhandled rejection one tick later. Suppress globally for
      // this suite — the failure assertion itself still owns the primary check.
      process.on("unhandledRejection", suppressUnhandled);
    });

    afterAll(() => {
      globalThis.fetch = realFetch;
      process.off("unhandledRejection", suppressUnhandled);
    });

    it("consumes the exact streamed request once, including concurrent readers, and preserves subsequent network refresh", async () => {
      const params = {
        siteId: "site-stream",
        from: 100,
        to: 200,
        timeZone: "UTC",
        limit: 100,
        sort: "views",
      };
      const path = "/api/private/overview-page-path";
      const key = privateReadIdentity(path, params);
      let finish!: (value: { value: { ok: boolean } }) => void;
      const deferred = new Promise<{ value: { ok: boolean } }>((resolve) => {
        finish = resolve;
      });
      const transport = createDeferredPrivateReadTransport({ [key]: deferred });
      const network = vi.fn(async () => freshJsonResponse({ ok: false }));
      globalThis.fetch = network as typeof fetch;
      const a = fetchPrivateJson(path, params, { transport });
      const b = fetchPrivateJson(path, { ...params }, { transport });
      expect(network).not.toHaveBeenCalled();
      finish({ value: { ok: true } });
      await expect(Promise.all([a, b])).resolves.toEqual([
        { ok: true },
        { ok: true },
      ]);
      expect(network).not.toHaveBeenCalled();
      await expect(
        fetchPrivateJson(path, params, { transport }),
      ).resolves.toEqual({ ok: false });
      expect(network).toHaveBeenCalledTimes(1);
    });

    it("keeps the streamed read and routes only a miss through the caller's batch fallback", async () => {
      const path = "/api/private/dashboards/local";
      const params = { cardId: "a" };
      const handoff = createDeferredPrivateReadTransport({
        [privateReadIdentity(path, params)]: Promise.resolve({
          value: { data: ["streamed"] },
        }),
      });
      const routed = vi.fn(() => ({ data: ["batched"] }));
      const deferredFallback: PrivateReadTransport = async <T>() =>
        routed() as T;
      const signal = new AbortController().signal;
      const options = { transport: handoff, deferredFallback, signal };
      await expect(fetchPrivateJson(path, params, options)).resolves.toEqual({
        data: ["streamed"],
      });
      expect(routed).not.toHaveBeenCalled();
      await expect(
        fetchPrivateJson(path, { cardId: "b" }, options),
      ).resolves.toEqual({
        data: ["batched"],
      });
      expect(routed).toHaveBeenCalledTimes(1);
    });

    it("decodes an opaque JSON handoff without changing map values, and falls back on malformed bodies", async () => {
      const path = "/api/private/overview-geo-points";
      const params = { siteId: "site-stream", from: 100, to: 200 };
      const key = privateReadIdentity(path, params);
      const original = {
        ok: true,
        data: [
          {
            latitude: 35.123456789,
            longitude: -139.987654321,
            timestampMs: 123.456,
            country: "JP",
            city: "</script>東京",
            pointCount: 7,
            unknownField: null,
          },
        ],
        countryCounts: [],
        regionCounts: [],
        cityCounts: [],
      };
      const network = vi.fn(async () => freshJsonResponse({ ok: false }));
      globalThis.fetch = network as typeof fetch;
      const transport = createDeferredPrivateReadTransport({
        [key]: Promise.resolve({ json: JSON.stringify(original) }),
      });
      await expect(
        fetchPrivateJson(path, params, { transport }),
      ).resolves.toEqual(original);
      expect(network).not.toHaveBeenCalled();
      await expect(
        fetchPrivateJson(path, params, { transport }),
      ).resolves.toEqual({ ok: false });
      for (const json of ["{bad", "null", "[]", "123"]) {
        const invalid = createDeferredPrivateReadTransport({
          [key]: Promise.resolve({ json }),
        });
        await expect(
          fetchPrivateJson(path, params, { transport: invalid }),
        ).resolves.toEqual({ ok: false });
      }
      expect(network).toHaveBeenCalledTimes(5);
    });

    it("never consumes a stale or cancelled streamed result; different filters and cursors fall through", async () => {
      const path = "/api/private/overview-page-path";
      const params = {
        siteId: "site-stream",
        from: 100,
        to: 200,
        scope: "session",
        "filter[page.path]": "/home",
      };
      const key = privateReadIdentity(path, params);
      let finish!: (value: { value: { ok: boolean } }) => void;
      const deferred = new Promise<{ value: { ok: boolean } }>((resolve) => {
        finish = resolve;
      });
      const transport = createDeferredPrivateReadTransport({ [key]: deferred });
      const network = vi.fn(async () => freshJsonResponse({ ok: false }));
      globalThis.fetch = network as typeof fetch;
      const controller = new AbortController();
      const aborted = fetchPrivateJson(path, params, {
        transport,
        signal: controller.signal,
      });
      controller.abort();
      await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
      await expect(
        fetchPrivateJson(
          path,
          { ...params, "filter[page.path]": "/other" },
          { transport },
        ),
      ).resolves.toEqual({ ok: false });
      await expect(
        fetchPrivateJson(path, { ...params, cursor: "next" }, { transport }),
      ).resolves.toEqual({ ok: false });
      finish({ value: { ok: true } });
      await expect(
        fetchPrivateJson(path, params, { transport }),
      ).resolves.toEqual({ ok: true });
      expect(network).toHaveBeenCalledTimes(2);
      const failed = createDeferredPrivateReadTransport({
        [key]: Promise.resolve(null),
      });
      await expect(
        fetchPrivateJson(path, params, { transport: failed }),
      ).resolves.toEqual({ ok: false });
      expect(network).toHaveBeenCalledTimes(3);
    });

    it("falls back to the network when a streamed promise rejects with or without an observer signal", async () => {
      const path = "/api/private/overview-page-path";
      const params = { siteId: "site-rejection", from: 100, to: 200 };
      const key = privateReadIdentity(path, params);
      const network = vi.fn(async () => freshJsonResponse({ ok: true }));
      globalThis.fetch = network as typeof fetch;
      for (const signal of [undefined, new AbortController().signal]) {
        const transport = createDeferredPrivateReadTransport({
          [key]: Promise.reject(new Error("stream disconnected")),
        });
        await expect(
          fetchPrivateJson(path, params, { transport, signal }),
        ).resolves.toEqual({ ok: true });
      }
      expect(network).toHaveBeenCalledTimes(2);
    });

    it("does not leave unhandled rejections when an overview read or its batch fails", async () => {
      const transport: PrivateReadTransport = async () => {
        throw new Error("read unavailable");
      };
      const batch = vi.fn(async () => {
        throw new Error("batch unavailable");
      });
      expect(() =>
        startOverviewInitialReads(
          "site-stream",
          mockWindow,
          new URLSearchParams(),
          transport,
          batch,
        ),
      ).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(batch).toHaveBeenCalledTimes(1);
    });

    it("expires unused settled handoffs without resetting the deadline when recreated", async () => {
      const path = "/api/private/overview-page-path";
      const params = { siteId: "site-stream", from: 100, to: 200 };
      const reads = {
        [privateReadIdentity(path, params)]: Promise.resolve({
          value: { ok: true },
        }),
      };
      const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
      try {
        createDeferredPrivateReadTransport(reads);
        await Promise.resolve();
        clock.mockReturnValue(16000);
        const network = vi.fn(async () => freshJsonResponse({ ok: false }));
        globalThis.fetch = network as typeof fetch;
        const transport = createDeferredPrivateReadTransport(reads);
        await expect(
          fetchPrivateJson(path, params, { transport }),
        ).resolves.toEqual({ ok: false });
        expect(network).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
    });

    it("joins a pending normalized page-list prefetch and retains fresh data without another HTTP read", async () => {
      const client = new QueryClient({
        defaultOptions: { queries: { staleTime: 15000, retry: false } },
      });
      const filters = parseFilterDocumentFromSearchParams(
        new URLSearchParams("scope=session&filter[page.path]=/home"),
      );
      const input = {
        siteId: "site-stream",
        window: mockWindow,
        filters,
        comparisonQuery: null,
      };
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const network = vi.fn(async () => {
        await gate;
        return freshJsonResponse({
          ok: true,
          data: {
            items: [],
            pagination: {
              limit: 25,
              returned: 0,
              hasMore: false,
              nextCursor: null,
            },
          },
        });
      });
      globalThis.fetch = network as typeof fetch;
      try {
        const options = pagesListQueryOptions(input);
        const prefetch = client.prefetchInfiniteQuery(options);
        const mounted = client.fetchInfiniteQuery(
          pagesListQueryOptions({
            ...input,
            search: "",
            sort: { key: "views", direction: "desc" },
          }),
        );
        expect(network).toHaveBeenCalledTimes(1);
        finish();
        await prefetch;
        await expect(mounted).resolves.toMatchObject({ pages: [{ ok: true }] });
        await client.prefetchInfiniteQuery(options);
        expect(network).toHaveBeenCalledTimes(1);
        expect(
          pagesListQueryOptions({ ...input, search: "other" }).queryKey,
        ).not.toEqual(options.queryKey);
        expect(
          pagesListQueryOptions({
            ...input,
            window: { ...mockWindow, timeZone: "Asia/Tokyo" },
          }).queryKey,
        ).not.toEqual(options.queryKey);
      } finally {
        finish();
        client.clear();
      }
    });

    it.each(["visitors", "sessions"] as const)(
      "reuses the normalized %s list prefetch without prefetching more pages",
      async (kind) => {
        const client = new QueryClient({
          defaultOptions: { queries: { staleTime: 15000, retry: false } },
        });
        const filters = parseFilterDocumentFromSearchParams(
          new URLSearchParams("scope=visitor&filter[page.path]=/home"),
        );
        const input = { siteId: "site-stream", window: mockWindow, filters };
        const network = vi.fn(async () =>
          freshJsonResponse({
            ok: true,
            data: {
              items: [],
              pagination: {
                limit: 50,
                returned: 0,
                hasMore: true,
                nextCursor: "next",
              },
            },
          }),
        );
        globalThis.fetch = network as typeof fetch;
        try {
          if (kind === "visitors") {
            const options = visitorsListQueryOptions(input);
            await client.prefetchInfiniteQuery(options);
            await client.fetchInfiniteQuery(visitorsListQueryOptions(input));
            expect(client.getQueryData(options.queryKey)?.pages).toHaveLength(
              1,
            );
            expect(
              visitorsListQueryOptions({ ...input, search: "other" }).queryKey,
            ).not.toEqual(options.queryKey);
          } else {
            const options = sessionsListQueryOptions(input);
            await client.prefetchInfiniteQuery(options);
            await client.fetchInfiniteQuery(sessionsListQueryOptions(input));
            expect(client.getQueryData(options.queryKey)?.pages).toHaveLength(
              1,
            );
            expect(
              sessionsListQueryOptions({ ...input, search: "other" }).queryKey,
            ).not.toEqual(options.queryKey);
          }
          expect(network).toHaveBeenCalledTimes(1);
        } finally {
          client.clear();
        }
      },
    );

    it("plans only the visible overview reads and opens one batch scope for the cards and the map", async () => {
      const calls: {
        path: string;
        params?: PrivateRequestParams;
        inBatch: boolean;
      }[] = [];
      let inBatch = false;
      const transport: PrivateReadTransport = async <T>(
        path: string,
        params?: PrivateRequestParams,
      ) => {
        calls.push({ path, params, inBatch });
        return {
          ok: true,
          data: {
            items: [],
            pagination: {
              limit: 100,
              returned: 0,
              hasMore: false,
              nextCursor: null,
            },
          },
        } as T;
      };
      const batch = vi.fn(async (action: () => Promise<unknown>) => {
        inBatch = true;
        const result = action();
        inBatch = false;
        return result;
      });
      startOverviewInitialReads(
        "site-stream",
        mockWindow,
        new URLSearchParams("scope=session&filter[page.path]=/home"),
        transport,
        batch,
      );
      expect(calls).toHaveLength(6);
      expect(batch).toHaveBeenCalledOnce();
      expect(
        calls.filter((call) => call.inBatch).map((call) => call.path),
      ).toEqual([
        "/api/private/overview-source-domain",
        "/api/private/overview-geo-points",
        "/api/private/overview-page-path",
        "/api/private/overview-client-browser",
        "/api/private/overview-geo-country",
      ]);
      expect(
        calls
          .filter(
            (call) =>
              call.inBatch && !call.path.endsWith("overview-geo-points"),
          )
          .every(
            (call) =>
              call.params?.limit === 100 &&
              call.params?.sort === "views" &&
              call.params?.direction === "desc",
          ),
      ).toBe(true);
      expect(
        calls.find((call) => call.path.endsWith("overview"))?.params,
      ).toMatchObject({ includeChange: 1, includeDetail: 1 });
      expect(
        calls.find((call) => call.path.endsWith("overview-geo-points"))?.params
          ?.limit,
      ).toBe(5000);
    });

    it("reads the first cards and the map together when nothing is filtered", () => {
      const inBatch: string[] = [];
      let batching = false;
      startOverviewInitialReads(
        "site-stream",
        mockWindow,
        new URLSearchParams(),
        async <T>(path: string) => {
          if (batching) inBatch.push(path.replace("/api/private/", ""));
          return {} as T;
        },
        async (action) => {
          batching = true;
          const result = action();
          batching = false;
          return result;
        },
      );
      expect(inBatch).toEqual([
        "overview-source-domain",
        "overview-geo-points",
        "overview-page-path",
        "overview-client-browser",
        "overview-geo-country",
      ]);
    });

    it("plans the page list with its default previous comparison and the separate current-only share trend", () => {
      const calls: Array<{ path: string; params?: PrivateRequestParams }> = [];
      const transport: PrivateReadTransport = async <T>(
        path: string,
        params?: PrivateRequestParams,
      ) => {
        calls.push({ path, params });
        return {} as T;
      };
      startPagesInitialReads(
        "site-stream",
        mockWindow,
        new URLSearchParams("scope=session&filter[page.path]=/home"),
        transport,
      );
      expect(calls).toHaveLength(3);
      expect(calls[0]).toMatchObject({
        path: "/api/private/pages-dashboard",
        params: {
          limit: 25,
          sort: "views",
          direction: "desc",
          compare: "previous",
          metric: "views",
          sortBy: "current",
          scope: "session",
          "filter[page.path]": "/home",
        },
      });
      expect(calls[1]).toMatchObject({
        path: "/api/private/pages-dashboard",
        params: { limit: 5, scope: "session", "filter[page.path]": "/home" },
      });
      expect(calls[1]?.params).not.toHaveProperty("compare");
      expect(calls[2]).toMatchObject({
        path: "/api/private/trend",
        params: {
          scope: "session",
          "filter[page.path]": "/home",
          interval: mockWindow.interval,
        },
      });
      expect(
        calls.every(
          (call) =>
            call.params?.siteId === "site-stream" &&
            call.params?.timeZone === mockWindow.timeZone,
        ),
      ).toBe(true);
    });

    it("plans explicit comparison share reads with the reference window and filters", () => {
      const calls: Array<{ path: string; params?: PrivateRequestParams }> = [];
      const transport: PrivateReadTransport = async <T>(
        path: string,
        params?: PrivateRequestParams,
      ) => {
        calls.push({ path, params });
        return {} as T;
      };
      startPagesInitialReads(
        "site-stream",
        mockWindow,
        new URLSearchParams(
          "compare=previous&filter[page.path]=/home&compareFilter[page.path]=/docs",
        ),
        transport,
      );
      expect(calls).toHaveLength(5);
      expect(calls[0]?.params).toMatchObject({
        limit: 25,
        compare: "previous",
        "compareFilter[page.path]": "/docs",
      });
      expect(calls[3]?.params).toMatchObject({
        limit: 5,
        to: mockWindow.from,
        "filter[page.path]": "/docs",
      });
      expect(calls[4]?.params).toMatchObject({
        to: mockWindow.from,
        "filter[page.path]": "/docs",
      });
      expect(calls[3]?.params?.from).toBe(calls[4]?.params?.from);
    });

    it.each([false, true])(
      "plans only default referrer reads, comparison=%s",
      (compare) => {
        const batches: number[] = [];
        const calls: Array<{ path: string; params?: PrivateRequestParams }> =
          [];
        const transport: PrivateReadTransport = async <T>(
          path: string,
          params?: PrivateRequestParams,
        ) => {
          calls.push({ path, params });
          return {
            ok: true,
            data: {
              items: [],
              pagination: {
                limit: 100,
                returned: 0,
                hasMore: false,
                nextCursor: null,
              },
            },
          } as T;
        };
        startReferrersInitialReads(
          "site-stream",
          mockWindow,
          new URLSearchParams(
            "scope=session&filter[page.path]=/home" +
              (compare
                ? "&compare=previous&compareFilter[page.path]=/docs"
                : ""),
          ),
          transport,
          (reads) => {
            batches.push(reads.length);
            return Promise.all(reads.map((read) => read()));
          },
        );
        // The tables that compare periods cannot share the statement.
        expect(batches).toEqual([calls.length - (compare ? 2 : 0)]);
        expect(calls).toHaveLength(compare ? 8 : 5);
        expect(calls.slice(0, 3).map((call) => call.path)).toEqual([
          "/api/private/referrer-summary",
          "/api/private/referrer-channel-dimension-trend",
          "/api/private/referrer-radar",
        ]);
        expect(calls[0]?.params).toMatchObject({
          topN: 5,
          scope: "session",
          "filter[page.path]": "/home",
        });
        expect(calls[1]?.params).toMatchObject({
          limit: 5,
          interval: mockWindow.interval,
        });
        expect(calls[2]?.params).toMatchObject({ limit: 24 });
        if (compare) {
          for (const call of calls.slice(3, 6))
            expect(call.params).toMatchObject({
              to: mockWindow.from,
              "filter[page.path]": "/docs",
            });
        }
        const tables = calls.slice(-2);
        expect(tables.map((call) => call.path)).toEqual([
          "/api/private/overview-source-domain",
          "/api/private/overview-source-channel",
        ]);
        for (const call of tables) {
          expect(call.params).toMatchObject({
            limit: 100,
            sort: "views",
            direction: "desc",
            scope: "session",
            "filter[page.path]": "/home",
          });
          if (compare)
            expect(call.params).toMatchObject({
              compare: "previous",
              metric: "views",
              sortBy: "current",
              "compareFilter[page.path]": "/docs",
            });
          else expect(call.params).not.toHaveProperty("compare");
        }
        expect(
          calls.every(
            (call) =>
              call.params?.siteId === "site-stream" &&
              call.params?.timeZone === mockWindow.timeZone,
          ),
        ).toBe(true);
      },
    );

    it.each([false, true])(
      "plans only default campaign tables and five independent trends, comparison=%s",
      (compare) => {
        const batches: number[] = [];
        const calls: Array<{ path: string; params?: PrivateRequestParams }> =
          [];
        const transport: PrivateReadTransport = async <T>(
          path: string,
          params?: PrivateRequestParams,
        ) => {
          calls.push({ path, params });
          return {
            ok: true,
            data: {
              items: [],
              pagination: {
                limit: 100,
                returned: 0,
                hasMore: false,
                nextCursor: null,
              },
            },
          } as T;
        };
        startCampaignsInitialReads(
          "site-stream",
          mockWindow,
          new URLSearchParams(
            "scope=session&filter[page.path]=/home" +
              (compare
                ? "&compare=previous&compareFilter[page.path]=/docs"
                : ""),
          ),
          transport,
          (reads) => {
            batches.push(reads.length);
            return Promise.all(reads.map((read) => read()));
          },
        );
        // The tables that compare periods cannot share the statement.
        expect(batches).toEqual([calls.length - (compare ? 2 : 0)]);
        expect(calls).toHaveLength(compare ? 12 : 7);
        const trends = calls.filter(
          (x) => x.path === "/api/private/utm-dimension-trend",
        );
        expect(
          trends
            .filter((x) => x.params?.from === mockWindow.from)
            .map((x) => x.params?.dimension),
        ).toEqual(["source", "medium", "campaign", "term", "content"]);
        expect(
          trends.every(
            (x) =>
              x.params?.limit === 5 &&
              x.params?.interval === mockWindow.interval,
          ),
        ).toBe(true);
        if (compare)
          expect(
            trends
              .filter((x) => x.params?.to === mockWindow.from)
              .map((x) => x.params?.["filter[page.path]"]),
          ).toEqual(Array(5).fill("/docs"));
        const tables = calls.slice(-2);
        expect(tables.map((x) => x.path)).toEqual([
          "/api/private/utm-source",
          "/api/private/utm-term",
        ]);
        for (const call of tables) {
          expect(call.params).toMatchObject({
            limit: 100,
            sort: "views",
            direction: "desc",
            scope: "session",
            "filter[page.path]": "/home",
          });
          if (compare)
            expect(call.params).toMatchObject({
              compare: "previous",
              metric: "views",
              sortBy: "current",
              "compareFilter[page.path]": "/docs",
            });
          else expect(call.params).not.toHaveProperty("compare");
        }
        expect(
          calls.every(
            (x) =>
              x.params?.siteId === "site-stream" &&
              x.params?.timeZone === mockWindow.timeZone,
          ),
        ).toBe(true);
      },
    );

    it.each(["browsers", "devices"] as const)(
      "plans distinct technology reads for %s without duplicating overview trends",
      (page) => {
        const calls: Array<{ path: string; params?: PrivateRequestParams }> =
          [];
        const batches: number[] = [];
        const transport: PrivateReadTransport = async <T>(
          path: string,
          params?: PrivateRequestParams,
        ) => {
          calls.push({ path, params });
          return { ok: true, data: [], series: [] } as T;
        };
        for (const compare of [false, true]) {
          calls.length = 0;
          startTechnologyInitialReads(
            page,
            "site-stream",
            mockWindow,
            new URLSearchParams(
              "scope=session&filter[page.path]=/home" +
                (compare
                  ? "&compare=previous&compareFilter[page.path]=/docs"
                  : ""),
            ),
            transport,
            (reads) => {
              batches.push(reads.length);
              return Promise.all(reads.map((read) => read()));
            },
          );
          // All of them start together, so that they can share a statement.
          expect(batches.splice(0)).toEqual([calls.length]);
          expect(calls).toHaveLength(
            page === "browsers" ? (compare ? 11 : 6) : compare ? 10 : 5,
          );
          expect(
            new Set(calls.map((x) => privateReadIdentity(x.path, x.params)))
              .size,
          ).toBe(calls.length);
          expect(
            calls.every(
              (x) =>
                x.params?.siteId === "site-stream" &&
                x.params?.timeZone === mockWindow.timeZone,
            ),
          ).toBe(true);
          if (compare)
            expect(
              calls.filter((x) => x.params?.to === mockWindow.from),
            ).toHaveLength(5);
          if (page === "browsers") {
            expect(
              calls
                .filter((x) => x.path.endsWith("browser-version-breakdown"))
                .map((x) => [x.params?.versionLimit, x.params?.minorVersions]),
            ).toEqual([
              [5, undefined],
              ...(compare ? [[5, undefined]] : []),
              // The read of the Can I use card.
              [0, 1],
            ]);
          } else {
            expect(
              calls
                .filter(
                  (x) =>
                    x.path.endsWith("client-dimension-trend") &&
                    x.params?.from === mockWindow.from,
                )
                .map((x) => [x.params?.dimension, x.params?.limit]),
            ).toEqual([
              ["deviceType", 5],
              ["operatingSystem", 5],
              ["screenSize", 10],
            ]);
          }
        }
      },
    );

    it("shares the same cancellable trend query between overview and chart and isolates other identities", async () => {
      const client = new QueryClient({
        defaultOptions: { queries: { staleTime: 15000, retry: false } },
      });
      const document = parseFilterDocumentFromSearchParams(
        new URLSearchParams("scope=session&filter[page.path]=/home"),
      );
      const result = {
        ok: true as const,
        interval: mockWindow.interval,
        series: [],
        data: [],
      };
      const fetchTrend = vi.fn(async () => result);
      const input = {
        siteId: "site-stream",
        window: mockWindow,
        filters: document,
        queryKey: ["browser"],
        fetchTrend,
        comparisonQuery: null,
      };
      try {
        const a = shareTrendQueryOptions(input);
        const b = shareTrendQueryOptions({ ...input, queryKey: ["browser"] });
        expect(a.queryKey).toEqual(b.queryKey);
        await Promise.all([client.fetchQuery(a), client.fetchQuery(b)]);
        await client.fetchQuery(b);
        expect(fetchTrend).toHaveBeenCalledTimes(1);
        await client.fetchQuery(
          shareTrendQueryOptions({ ...input, queryKey: ["browser-engine"] }),
        );
        await client.fetchQuery(
          shareTrendQueryOptions({
            ...input,
            window: { ...mockWindow, timeZone: "Asia/Shanghai" },
          }),
        );
        expect(fetchTrend).toHaveBeenCalledTimes(3);
      } finally {
        client.clear();
      }
    });

    it("retains a shared trend until its last observer leaves and then cancels it", async () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const filters = parseFilterDocumentFromSearchParams(
        new URLSearchParams(),
      );
      let signalSeen: AbortSignal | undefined;
      const fetchTrend = vi.fn(
        async (
          _siteId: string,
          _window: Parameters<typeof fetchBrowserTrend>[1],
          _filters?: typeof filters,
          options?: { signal?: AbortSignal },
        ) => {
          signalSeen = options?.signal;
          return new Promise<Awaited<ReturnType<typeof fetchBrowserTrend>>>(
            (_resolve, reject) => {
              signalSeen?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            },
          );
        },
      );
      const opts = shareTrendQueryOptions({
        siteId: "site-stream",
        window: mockWindow,
        filters,
        queryKey: ["browser"],
        fetchTrend,
        comparisonQuery: null,
      });
      const a = new QueryObserver(client, opts);
      const b = new QueryObserver(client, opts);
      const unsubA = a.subscribe(() => {});
      const unsubB = b.subscribe(() => {});
      try {
        await vi.waitFor(() => expect(signalSeen).toBeDefined());
        expect(fetchTrend).toHaveBeenCalledTimes(1);
        unsubA();
        expect(signalSeen?.aborted).toBe(false);
        unsubB();
        expect(signalSeen?.aborted).toBe(true);
      } finally {
        unsubA();
        unsubB();
        client.clear();
      }
    });
    it("allows the device browser cross card to finish while the OS card is still pending and fail independently", async () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      let rejectOs!: (error: Error) => void;
      const gate = new Promise<never>((_resolve, reject) => {
        rejectOs = reject;
      });
      const transport: PrivateReadTransport = async <T>(
        _path: string,
        params?: PrivateRequestParams,
      ) => {
        if (params?.secondaryDimension === "operatingSystem") return gate;
        return {
          ok: true,
          data: { columns: [], rows: [], totalVisitors: 42 },
        } as T;
      };
      const input = {
        siteId: "site-stream",
        window: mockWindow,
        filters: parseFilterDocumentFromSearchParams(new URLSearchParams()),
        transport,
        comparisonQuery: null,
      };
      try {
        const browser = deviceCrossBreakdownQueryOptions(input, "browser");
        const os = deviceCrossBreakdownQueryOptions(input, "operatingSystem");
        const slow = client.fetchQuery(os);
        await expect(client.fetchQuery(browser)).resolves.toMatchObject({
          current: { totalVisitors: 42 },
        });
        expect(client.getQueryState(os.queryKey)?.fetchStatus).toBe("fetching");
        rejectOs(new Error("failed OS query"));
        await expect(slow).resolves.toMatchObject({
          current: { totalVisitors: 0 },
        });
        expect(client.getQueryData(browser.queryKey)).toMatchObject({
          current: { totalVisitors: 42 },
        });
      } finally {
        client.clear();
      }
    });

    it.each([
      [null, "country", 400],
      ["JP", "region", 400],
      ["JP::13::Tokyo", "city", 600],
      ["JP::13::Tokyo::Shinjuku", "city", 600],
    ] as const)(
      "preserves the geo page drill-down request %s",
      (location, tab, limit) => {
        const calls: Array<{ path: string; params?: PrivateRequestParams }> =
          [];
        const transport: PrivateReadTransport = async <T>(
          path: string,
          params?: PrivateRequestParams,
        ) => {
          calls.push({ path, params });
          return {
            ok: true,
            data: {
              items: [],
              pagination: {
                limit: 100,
                returned: 0,
                hasMore: false,
                nextCursor: null,
              },
            },
          } as T;
        };
        const search = new URLSearchParams(
          "scope=session&filter[page.path]=/home&filter[geo.country]=de&compare=previous&compareFilter[page.path]=/docs&compareFilter[geo.country]=us",
        );
        if (location) search.set("location", location);
        startGeoInitialReads("site-stream", mockWindow, search, transport);
        expect(calls).toHaveLength(2);
        expect(calls.map((x) => x.path)).toEqual([
          "/api/private/overview-geo-points",
          "/api/private/overview-geo-" + tab,
        ]);
        expect(calls[0]?.params).toMatchObject({
          limit: 5000,
          scope: "session",
          "filter[page.path]": "/home",
          "filter[geo.country]": location ? "jp" : "de",
        });
        expect(calls[1]?.params).toMatchObject({
          limit,
          scope: "session",
          "filter[page.path]": "/home",
          "filter[geo.country]": location ? "jp" : "de",
          compare: "previous",
          metric: "views",
          sortBy: "current",
          "compareFilter[geo.country]": location ? "jp" : "us",
          "compareFilter[page.path]": "/docs",
        });
        if (location) expect(calls[0]?.params?.applyGeoFilter).toBe(1);
        else expect(calls[0]?.params).not.toHaveProperty("applyGeoFilter");
        expect(calls[0]?.params).not.toHaveProperty("compare");
        expect(
          calls.every(
            (x) =>
              x.params?.siteId === "site-stream" &&
              x.params?.timeZone === mockWindow.timeZone,
          ),
        ).toBe(true);
      },
    );

    it.each([false, true])(
      "reads the composite RUM endpoint once per requested period, comparison=%s",
      (compare) => {
        const calls: Array<{ path: string; params?: PrivateRequestParams }> =
          [];
        const transport: PrivateReadTransport = async <T>(
          path: string,
          params?: PrivateRequestParams,
        ) => {
          calls.push({ path, params });
          return { ok: true } as T;
        };
        startPerformanceInitialReads(
          "site-stream",
          mockWindow,
          new URLSearchParams(
            "scope=session&filter[page.path]=/home" +
              (compare
                ? "&compare=previous&compareFilter[page.path]=/docs"
                : ""),
          ),
          transport,
        );
        expect(calls).toHaveLength(compare ? 2 : 1);
        expect(
          calls.every(
            (x) =>
              x.path === "/api/private/performance" &&
              x.params?.siteId === "site-stream" &&
              x.params?.timeZone === mockWindow.timeZone &&
              x.params?.interval === mockWindow.interval,
          ),
        ).toBe(true);
        expect(calls[0]?.params).toMatchObject({
          from: mockWindow.from,
          to: mockWindow.to,
          scope: "session",
          "filter[page.path]": "/home",
        });
        if (compare)
          expect(calls[1]?.params).toMatchObject({
            to: mockWindow.from,
            "filter[page.path]": "/docs",
          });
      },
    );

    it.each([false, true])(
      "plans independent event summary, trend and only the first record page, compare=%s",
      (compare) => {
        const calls: Array<{ path: string; params?: PrivateRequestParams }> =
          [];
        const transport: PrivateReadTransport = async <T>(
          path: string,
          params?: PrivateRequestParams,
        ) => {
          calls.push({ path, params });
          return { ok: true } as T;
        };
        const search = new URLSearchParams(
          "scope=session&filter[page.path]=/home" +
            (compare
              ? "&compare=previous&compareFilter[page.path]=/docs"
              : "") +
            "&detail=click&eventId=private-record",
        );
        startEventsInitialReads("site-stream", mockWindow, search, transport);
        expect(calls).toHaveLength(compare ? 7 : 3);
        expect(calls.slice(0, 3).map((x) => x.path)).toEqual([
          "/api/private/events-summary",
          "/api/private/events-trend",
          "/api/private/events-records",
        ]);
        expect(calls[1]?.params).toMatchObject({
          limit: 18,
          interval: mockWindow.interval,
        });
        expect(calls[2]?.params).toMatchObject({
          limit: 50,
          sortBy: "occurredAt",
          sortDir: "desc",
        });
        expect(
          calls
            .slice(0, 3)
            .every(
              (x) =>
                x.params?.scope === "session" &&
                x.params?.["filter[page.path]"] === "/home",
            ),
        ).toBe(true);
        expect(
          calls.every(
            (x) =>
              x.params?.siteId === "site-stream" &&
              x.params?.timeZone === mockWindow.timeZone &&
              x.params?.cursor === undefined &&
              x.params?.eventName === undefined &&
              x.params?.eventId === undefined,
          ),
        ).toBe(true);
        if (compare) {
          expect(calls.slice(3, 5).map((x) => x.path)).toEqual([
            "/api/private/events-compare-name",
            "/api/private/events-compare-path",
          ]);
          for (const call of calls.slice(3, 5))
            expect(call.params).toMatchObject({
              limit: 100,
              sort: "views",
              direction: "desc",
              compare: "previous",
              metric: "views",
              sortBy: "current",
              scope: "session",
              "filter[page.path]": "/home",
              "compareFilter[page.path]": "/docs",
            });
          expect(
            calls.slice(5).map((x) => x.params?.["filter[page.path]"]),
          ).toEqual(["/docs", "/docs"]);
        }
      },
    );
    it.each([
      ["visitors", startVisitorsInitialReads, "lastSeenAt"],
      ["sessions", startSessionsInitialReads, "startedAt"],
    ] as const)(
      "plans only the first %s page with the existing sort",
      (page, start, sortBy) => {
        const calls: Array<{ path: string; params?: PrivateRequestParams }> =
          [];
        const transport: PrivateReadTransport = async <T>(
          path: string,
          params?: PrivateRequestParams,
        ) => {
          calls.push({ path, params });
          return { ok: true } as T;
        };
        start(
          "site-stream",
          mockWindow,
          new URLSearchParams(
            "scope=visitor&filter[page.path]=/home&compare=previous&detail=private-id&cursor=untrusted&search=other&sortBy=views",
          ),
          transport,
        );
        expect(calls).toHaveLength(1);
        expect(calls[0]).toEqual({
          path: "/api/private/" + page,
          params: {
            siteId: "site-stream",
            from: mockWindow.from,
            to: mockWindow.to,
            timeZone: mockWindow.timeZone,
            limit: 50,
            sortBy,
            sortDir: "desc",
            scope: "visitor",
            "filter[page.path]": "/home",
          },
        });
      },
    );

    function freshJsonResponse(body: unknown, status = 200): Response {
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }

    it("starts independent visitor and session detail collections before their summaries resolve", async () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementation(async (input) => {
          const url = new URL(String(input), "https://test.invalid");
          if (url.pathname.endsWith("-detail")) {
            await gate;
            return freshJsonResponse({ ok: true, data: {} });
          }
          const next = url.searchParams.has("cursor") ? null : "next-cursor";
          return freshJsonResponse({
            ok: true,
            data: {
              items: [],
              pagination: {
                limit: 100,
                returned: 0,
                hasMore: next !== null,
                nextCursor: next,
              },
            },
          });
        });
      globalThis.fetch = fetchMock;
      const visitorInput = {
        siteId: "journey-site",
        visitorId: " visitor-a ",
        window: mockWindow,
        queryReady: true,
      };
      const sessionInput = {
        siteId: "journey-site",
        sessionId: " session-a ",
        window: mockWindow,
        queryReady: true,
      };
      const visitor = visitorDetailQueryOptions(visitorInput);
      const session = sessionDetailQueryOptions(sessionInput);
      for (const disabled of [
        visitorDetailQueryOptions({ ...visitorInput, queryReady: false }),
        visitorDetailQueryOptions({ ...visitorInput, visitorId: " " }),
        sessionDetailQueryOptions({ ...sessionInput, queryReady: false }),
        sessionDetailQueryOptions({ ...sessionInput, siteId: "" }),
      ]) {
        expect(disabled.detail.enabled).toBe(false);
        expect(disabled.events.enabled).toBe(false);
        if ("sessions" in disabled)
          expect(disabled.sessions.enabled).toBe(false);
      }
      const vd = new QueryObserver(client, visitor.detail);
      const vs = new InfiniteQueryObserver(client, visitor.sessions);
      const ve = new InfiniteQueryObserver(client, visitor.events);
      const sd = new QueryObserver(client, session.detail);
      const se = new InfiniteQueryObserver(client, session.events);
      const unsub = [
        vd.subscribe(() => {}),
        vs.subscribe(() => {}),
        ve.subscribe(() => {}),
        sd.subscribe(() => {}),
        se.subscribe(() => {}),
      ];
      try {
        await vi.waitFor(
          () => {
            expect(vs.getCurrentResult().isSuccess).toBe(true);
            expect(ve.getCurrentResult().isSuccess).toBe(true);
            expect(se.getCurrentResult().isSuccess).toBe(true);
          },
          { timeout: 5000 },
        );
        expect(vd.getCurrentResult().isPending).toBe(true);
        expect(sd.getCurrentResult().isPending).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(5);
        const endpoints = fetchMock.mock.calls.map(
          ([url]) => new URL(String(url), "https://test.invalid"),
        );
        expect(
          endpoints.map((url) => url.pathname.split("/").pop()).sort(),
        ).toEqual([
          "session-detail",
          "session-events",
          "visitor-detail",
          "visitor-events",
          "visitor-sessions",
        ]);
        for (const url of endpoints) {
          expect(url.searchParams.get("siteId")).toBe("journey-site");
          expect(url.searchParams.get("from")).toBe(String(mockWindow.from));
          expect(url.searchParams.get("to")).toBe(String(mockWindow.to));
          expect(url.searchParams.get("timeZone")).toBe(mockWindow.timeZone);
          if (url.pathname.includes("visitor-"))
            expect(url.searchParams.get("visitorId")).toBe("visitor-a");
          else expect(url.searchParams.get("sessionId")).toBe("session-a");
        }
        await Promise.all([
          vs.fetchNextPage(),
          ve.fetchNextPage(),
          se.fetchNextPage(),
        ]);
        expect(fetchMock).toHaveBeenCalledTimes(8);
        for (const [url] of fetchMock.mock.calls.slice(5))
          expect(
            new URL(String(url), "https://test.invalid").searchParams.get(
              "cursor",
            ),
          ).toBe("next-cursor");
        expect(vs.getCurrentResult().hasNextPage).toBe(false);
        expect(ve.getCurrentResult().hasNextPage).toBe(false);
        expect(se.getCurrentResult().hasNextPage).toBe(false);
        release();
        await vi.waitFor(
          () => {
            expect(vd.getCurrentResult().isSuccess).toBe(true);
            expect(sd.getCurrentResult().isSuccess).toBe(true);
          },
          { timeout: 5000 },
        );
      } finally {
        release();
        unsub.forEach((unsubscribe) => unsubscribe());
        client.clear();
      }
    });

    function geoTabResponse(items: unknown[]): Response {
      return freshJsonResponse({
        ok: true,
        data: {
          items,
          pagination: {
            limit: 100,
            returned: items.length,
            hasMore: false,
            nextCursor: null,
          },
        },
      });
    }

    function paramsFromCall(fetchMock: any, callIndex = 0): URLSearchParams {
      const calledUrl = String(fetchMock.mock.calls[callIndex][0]);
      return new URLSearchParams(calledUrl.split("?")[1] ?? "");
    }

    it("should call fetch and parse JSON response in non-demo mode", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(freshJsonResponse({ ok: true, data: { views: 42 } })),
        );
      globalThis.fetch = fetchMock as any;

      const out = await fetchOverview("real-site-1", mockWindow);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = fetchMock.mock.calls[0] as [
        string,
        RequestInit,
      ];
      expect(calledUrl).toContain("/api/private/overview");
      expect(calledUrl).toContain("siteId=real-site-1");
      expect(init.method).toBe("GET");
      expect(init.credentials).toBe("include");
      expect((out as any).data.views).toBe(42);
    });

    it("forwards query cancellation signals for overview and trend requests", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation((url: string) =>
          Promise.resolve(
            freshJsonResponse(
              url.includes("/api/private/pages-dashboard") ||
                url.includes("/api/private/event-types")
                ? { ok: true, data: emptyPaginatedCollection }
                : { ok: true, data: [] },
            ),
          ),
        );
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await Promise.all([
        fetchOverview("signal-overview", mockWindow, undefined, {
          signal: controller.signal,
        }),
        fetchTrend("signal-trend", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls).toEqual(
        expect.arrayContaining([
          [
            expect.any(String),
            expect.objectContaining({ signal: controller.signal }),
          ],
        ]),
      );
    });

    it("names system events in the list of events, never a custom one", async () => {
      const item = (label: string, kind: string) => ({
        label,
        value: label,
        kind,
        views: 2,
        sessions: 1,
        visitors: 1,
      });
      globalThis.fetch = vi.fn(async () =>
        freshJsonResponse({
          ok: true,
          data: {
            items: [item("#copy", "observation"), item("#copy", "custom")],
            pagination: {
              limit: 100,
              returned: 2,
              hasMore: false,
              nextCursor: null,
            },
          },
        }),
      ) as any;
      const { items } = await fetchEventComparisonTab(
        "site",
        mockWindow,
        "name",
        EMPTY_FILTER_DOCUMENT,
      );
      expect(items.map(({ label }) => label)).toEqual([
        eventDisplayLabel("#copy", "observation"),
        "#copy",
      ]);
      expect(items[0]!.label).not.toBe("#copy");
    });

    it("forwards query cancellation signals for share trend data sources", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation((url: string) =>
          Promise.resolve(
            freshJsonResponse(
              url.includes("/api/private/pages-dashboard") ||
                url.includes("/api/private/event-types")
                ? { ok: true, data: emptyPaginatedCollection }
                : { ok: true, data: [] },
            ),
          ),
        );
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();
      const options = { limit: 5, signal: controller.signal };

      await Promise.all([
        fetchClientDimensionTrend(
          "signal-client-dimension",
          mockWindow,
          "browser",
          undefined,
          options,
        ),
        fetchClientCrossBreakdown(
          "signal-client-cross",
          mockWindow,
          "deviceType",
          "browser",
          undefined,
          options,
        ),
        fetchBrowserTrend("signal-browser", mockWindow, undefined, options),
        fetchBrowserEngineTrend(
          "signal-browser-engine",
          mockWindow,
          undefined,
          options,
        ),
        fetchUtmTrend("signal-utm", mockWindow, "source", undefined, options),
        fetchReferrerTrend("signal-referrer", mockWindow, undefined, options),
        fetchReferrerRadar("signal-referrer-radar", mockWindow, undefined, {
          limit: 24,
          signal: controller.signal,
        }),
        fetchEventTypesTab("signal-event-types", mockWindow, undefined, {
          limit: 100,
          signal: controller.signal,
        }),
        fetchPagesShareTrend("signal-pages", mockWindow, undefined, options),
      ]);

      expect(fetchMock).toHaveBeenCalledTimes(10);
      for (const [, init] of fetchMock.mock.calls) {
        expect((init as RequestInit).signal).toBe(controller.signal);
      }
    });

    it("should propagate non-OK HTTP responses as thrown errors", async () => {
      globalThis.fetch = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(new Response("server boom", { status: 500 })),
        ) as any;

      await expect(fetchTrend("error-site", mockWindow)).rejects.toThrow(
        /Request failed \(500/,
      );
    });

    it("should deduplicate concurrent GET requests for the same URL into a single fetch", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(freshJsonResponse({ ok: true, data: { views: 1 } })),
        );
      globalThis.fetch = fetchMock as any;

      const [a, b] = await Promise.all([
        fetchOverview("dedupe-site", mockWindow),
        fetchOverview("dedupe-site", mockWindow),
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(a).toBeDefined();
      expect(b).toBeDefined();
    });

    it("batches eligible browser overview reads without changing page size", async () => {
      vi.stubGlobal("window", {});
      try {
        const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
          freshJsonResponse({
            ok: true,
            items: [
              { status: 200, body: { data: "page" } },
              { status: 200, body: { data: "browser" } },
            ],
          }),
        );
        globalThis.fetch = fetchMock as typeof fetch;
        const params = {
          siteId: "batch-site",
          from: 100,
          to: 200,
          limit: 100,
          scope: "session",
          "filter[page.path]": "/docs",
        };
        const options = { batchOverview: true };
        const results = await Promise.all([
          fetchPrivateJson("/api/private/overview-page-path", params, options),
          fetchPrivateJson(
            "/api/private/overview-client-browser",
            params,
            options,
          ),
        ]);
        expect(results).toEqual([{ data: "page" }, { data: "browser" }]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]![0]).toBe(
          "/api/private/query-batch?siteId=batch-site",
        );
        const init = fetchMock.mock.calls[0]![1]!;
        expect(init.method).toBe("POST");
        const body = JSON.parse(String(init.body));
        expect(body.items).toHaveLength(2);
        expect(new URLSearchParams(body.items[0].query).get("limit")).toBe(
          "100",
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("falls back to individual reads when the batch route is unavailable", async () => {
      vi.stubGlobal("window", {});
      try {
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
          init?.method === "POST"
            ? freshJsonResponse({}, 404)
            : freshJsonResponse({ data: "single" }),
        );
        globalThis.fetch = fetchMock as typeof fetch;
        const params = {
          siteId: "fallback-batch",
          from: 100,
          to: 200,
          limit: 100,
          scope: "visitor",
          "filter[page.path]": "/docs",
        };
        const results = await Promise.all([
          fetchPrivateJson("/api/private/overview-page-path", params, {
            batchOverview: true,
          }),
          fetchPrivateJson("/api/private/overview-client-browser", params, {
            batchOverview: true,
          }),
        ]);
        expect(results).toEqual([{ data: "single" }, { data: "single" }]);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual([
          "POST",
          "GET",
          "GET",
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("isolates cancelled batch items and avoids batching a lone remaining item", async () => {
      vi.stubGlobal("window", {});
      try {
        const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
          freshJsonResponse({ data: "single" }),
        );
        globalThis.fetch = fetchMock as typeof fetch;
        const params = {
          siteId: "abort-batch",
          from: 100,
          to: 200,
          limit: 100,
          scope: "session",
          "filter[page.path]": "/docs",
        };
        const controller = new AbortController();
        const first = fetchPrivateJson(
          "/api/private/overview-page-path",
          params,
          { batchOverview: true, signal: controller.signal },
        );
        const second = fetchPrivateJson(
          "/api/private/overview-client-browser",
          params,
          { batchOverview: true },
        );
        const settled = Promise.allSettled([first, second]);
        controller.abort();
        expect(await settled).toEqual([
          {
            status: "rejected",
            reason: expect.objectContaining({ name: "AbortError" }),
          },
          { status: "fulfilled", value: { data: "single" } },
        ]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]![1]?.method).toBe("GET");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("keeps remaining cards alive when one in-flight batch item is cancelled", async () => {
      vi.stubGlobal("window", {});
      try {
        let complete!: (response: Response) => void;
        let started!: () => void;
        const sent = new Promise<void>((resolve) => {
          started = resolve;
        });
        const fetchMock = vi.fn((_url: string, _init?: RequestInit) => {
          started();
          return new Promise<Response>((resolve) => {
            complete = resolve;
          });
        });
        globalThis.fetch = fetchMock as typeof fetch;
        const params = {
          siteId: "inflight-abort-batch",
          from: 100,
          to: 200,
          limit: 100,
          scope: "session",
          "filter[page.path]": "/docs",
        };
        const firstController = new AbortController();
        const secondController = new AbortController();
        const first = fetchPrivateJson(
          "/api/private/overview-page-path",
          params,
          { batchOverview: true, signal: firstController.signal },
        );
        const second = fetchPrivateJson(
          "/api/private/overview-client-browser",
          params,
          { batchOverview: true, signal: secondController.signal },
        );
        const firstResult = expect(first).rejects.toMatchObject({
          name: "AbortError",
        });
        await sent;
        firstController.abort();
        await firstResult;
        expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(false);
        complete(
          freshJsonResponse({
            ok: true,
            items: [
              { status: 200, body: { data: "cancelled" } },
              { status: 200, body: { data: "browser" } },
            ],
          }),
        );
        await expect(second).resolves.toEqual({ data: "browser" });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("keeps a successful batch item when another item returns an error", async () => {
      vi.stubGlobal("window", {});
      try {
        const fetchMock = vi.fn(async () =>
          freshJsonResponse({
            ok: true,
            items: [
              { status: 400, body: { ok: false } },
              { status: 200, body: { data: "browser" } },
            ],
          }),
        );
        globalThis.fetch = fetchMock as typeof fetch;
        const params = {
          siteId: "mixed-result-batch",
          from: 100,
          to: 200,
          limit: 100,
          scope: "visitor",
          "filter[page.path]": "/docs",
        };
        const results = await Promise.allSettled([
          fetchPrivateJson("/api/private/overview-page-path", params, {
            batchOverview: true,
          }),
          fetchPrivateJson("/api/private/overview-client-browser", params, {
            batchOverview: true,
          }),
        ]);
        expect(results).toEqual([
          { status: "rejected", reason: expect.any(Error) },
          { status: "fulfilled", value: { data: "browser" } },
        ]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each(["event", "auto", undefined])(
      "collects legacy Event facts with %s scope",
      async (scope) => {
        vi.stubGlobal("window", {});
        try {
          const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
            freshJsonResponse({
              ok: true,
              items: [
                { status: 200, body: { data: "path" } },
                { status: 200, body: { data: "browser" } },
              ],
            }),
          );
          globalThis.fetch = fetchMock as typeof fetch;
          const params = {
            siteId: "event-fact-batch",
            from: 100,
            to: 200,
            limit: 100,
            ...(scope ? { scope } : {}),
            "filter[event.name]": "purchase",
          };
          const results = await Promise.all([
            fetchPrivateJson("/api/private/overview-page-path", params, {
              batchOverview: true,
            }),
            fetchPrivateJson("/api/private/overview-client-browser", params, {
              batchOverview: true,
            }),
          ]);
          expect(results).toEqual([{ data: "path" }, { data: "browser" }]);
          expect(fetchMock).toHaveBeenCalledTimes(1);
          expect(fetchMock.mock.calls[0]![1]?.method).toBe("POST");
        } finally {
          vi.unstubAllGlobals();
        }
      },
    );

    it("collects serialized legacy Payload filters in automatic scope", async () => {
      vi.stubGlobal("window", {});
      try {
        const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
          freshJsonResponse({
            ok: true,
            items: [
              { status: 200, body: { data: "path" } },
              { status: 200, body: { data: "browser" } },
            ],
          }),
        );
        globalThis.fetch = fetchMock as typeof fetch;
        const params = withFilters(
          { siteId: "event-payload-batch", from: 100, to: 200, limit: 100 },
          parseFilterDsl(
            'event.payload("/id") exists',
            analyticsFilterRegistry,
          ),
        );
        await Promise.all([
          fetchPrivateJson("/api/private/overview-page-path", params, {
            batchOverview: true,
          }),
          fetchPrivateJson("/api/private/overview-client-browser", params, {
            batchOverview: true,
          }),
        ]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]![1]?.method).toBe("POST");
      } finally {
        vi.unstubAllGlobals();
      }
    });
    it("does not collect interactive or differing overview reads into batches", async () => {
      vi.stubGlobal("window", {});
      try {
        const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
          freshJsonResponse({ data: "single" }),
        );
        globalThis.fetch = fetchMock as typeof fetch;
        const params = {
          siteId: "excluded-batch",
          from: 100,
          to: 200,
          limit: 100,
          scope: "session",
          "filter[page.path]": "/docs",
        };
        await Promise.all([
          fetchPrivateJson(
            "/api/private/overview-page-path",
            { ...params, scope: "event" },
            { batchOverview: true },
          ),
          fetchPrivateJson("/api/private/overview-client-browser", params, {
            batchOverview: true,
          }),
          fetchPrivateJson(
            "/api/private/overview-page-path",
            { ...params, search: "docs" },
            { batchOverview: true },
          ),
          fetchPrivateJson(
            "/api/private/overview-client-browser",
            { ...params, cursor: "cursor" },
            { batchOverview: true },
          ),
          fetchPrivateJson(
            "/api/private/overview-page-path",
            {
              siteId: params.siteId,
              from: 100,
              to: 200,
              limit: 100,
              scope: "session",
            },
            { batchOverview: true },
          ),
        ]);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual([
          "GET",
          "GET",
          "GET",
          "GET",
          "GET",
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should NOT dedupe distinct URLs", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(freshJsonResponse({ ok: true, data: {} })),
        );
      globalThis.fetch = fetchMock as any;

      await Promise.all([
        fetchOverview("siteA", mockWindow),
        fetchOverview("siteB", mockWindow),
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("should propagate filter mapping into the URL query string", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(freshJsonResponse({ ok: true, data: {} })),
        );
      globalThis.fetch = fetchMock as any;

      await fetchPages(
        "filter-site-unique",
        mockWindow,
        dashboardFilterDocumentFromPresentation({
          country: "DE",
          browser: "Safari",
        }),
      );
      const [calledUrl] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toContain("filter%5Bgeo.country%5D=de");
      expect(calledUrl).toContain("filter%5Bclient.browser%5D=Safari");
    });

    it("should serialize optional request params for overview, lists, events, and details", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation((url: string) =>
          Promise.resolve(
            freshJsonResponse(
              url.includes("/api/private/events-trend")
                ? { ok: true, data: { interval: "day", series: [], data: [] } }
                : url.includes("/api/private/events-records")
                  ? { ok: true, data: emptyPaginatedCollection }
                  : { ok: true, data: [] },
            ),
          ),
        );
      globalThis.fetch = fetchMock as any;

      await fetchOverview("option-overview", mockWindow, undefined, {
        includeChange: true,
        includeDetail: true,
      });
      let params = paramsFromCall(fetchMock, 0);
      expect(params.get("includeChange")).toBe("1");
      expect(params.get("includeDetail")).toBe("1");
      expect(params.get("interval")).toBe("hour");

      await fetchVisitors("option-visitors", mockWindow, undefined, {
        cursor: "visitor-cursor",
        limit: 7,
        sortBy: "lastSeenAt",
        sortDir: "asc",
        search: "  alice  ",
      });
      params = paramsFromCall(fetchMock, 1);
      expect(params.get("cursor")).toBe("visitor-cursor");
      expect(params.get("limit")).toBe("7");
      expect(params.get("sortBy")).toBe("lastSeenAt");
      expect(params.get("sortDir")).toBe("asc");
      expect(params.get("search")).toBe("alice");

      await fetchVisitors("option-visitors-pagesize", mockWindow, undefined, {
        limit: 25,
        search: "   ",
      });
      params = paramsFromCall(fetchMock, 2);
      expect(params.get("limit")).toBe("25");
      expect(params.has("search")).toBe(false);

      await fetchSessions("option-sessions", mockWindow, undefined, {
        cursor: "session-cursor",
        limit: 9,
        sortBy: "durationMs",
        sortDir: "desc",
        search: "  session  ",
      });
      params = paramsFromCall(fetchMock, 3);
      expect(params.get("cursor")).toBe("session-cursor");
      expect(params.get("limit")).toBe("9");
      expect(params.get("sortBy")).toBe("durationMs");
      expect(params.get("sortDir")).toBe("desc");
      expect(params.get("search")).toBe("session");

      await fetchSessions("option-sessions-pagesize", mockWindow, undefined, {
        limit: 30,
        search: "   ",
      });
      params = paramsFromCall(fetchMock, 4);
      expect(params.get("limit")).toBe("30");
      expect(params.has("search")).toBe(false);

      await fetchEventsTrend("option-events-trend", mockWindow, undefined, {
        limit: 3,
        eventName: "  Signup  ",
      });
      params = paramsFromCall(fetchMock, 5);
      expect(params.get("limit")).toBe("3");
      expect(params.get("eventName")).toBe("Signup");

      await fetchEventsRecords("option-events-records", mockWindow, undefined, {
        cursor: "event-cursor",
        limit: 15,
        sortBy: "pathname",
        sortDir: "desc",
        search: "  /pricing  ",
        eventName: "  Purchase  ",
      });
      params = paramsFromCall(fetchMock, 6);
      expect(params.get("cursor")).toBe("event-cursor");
      expect(params.has("page")).toBe(false);
      expect(params.get("limit")).toBe("15");
      expect(params.get("sortBy")).toBe("pathname");
      expect(params.get("sortDir")).toBe("desc");
      expect(params.get("search")).toBe("/pricing");
      expect(params.get("eventName")).toBe("Purchase");

      await fetchVisitorDetail(
        "option-detail",
        "  visitor-a  ",
        "Asia/Tokyo",
        mockWindow,
        { signal: new AbortController().signal },
      );
      params = paramsFromCall(fetchMock, 7);
      expect(params.get("visitorId")).toBe("visitor-a");
      expect(params.get("from")).toBe(String(mockWindow.from));
      expect(params.get("to")).toBe(String(mockWindow.to));
      expect(params.get("timeZone")).toBe("Asia/Tokyo");

      await fetchSessionDetail(
        "option-detail",
        "  session-a  ",
        "Europe/Paris",
        mockWindow,
        { signal: new AbortController().signal },
      );
      params = paramsFromCall(fetchMock, 8);
      expect(params.get("sessionId")).toBe("session-a");
      expect(params.get("from")).toBe(String(mockWindow.from));
      expect(params.get("to")).toBe(String(mockWindow.to));
      expect(params.get("timeZone")).toBe("Europe/Paris");

      await fetchEventRecordDetail("option-detail", "  event-a  ", mockWindow);
      params = paramsFromCall(fetchMock, 9);
      expect(params.get("eventId")).toBe("event-a");
      expect(params.get("from")).toBe(String(mockWindow.from));
      expect(params.get("to")).toBe(String(mockWindow.to));
    });

    it("should apply list and event defaults while omitting blank optional params", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation((url: string) =>
          Promise.resolve(
            freshJsonResponse(
              url.includes("/api/private/events-trend")
                ? { ok: true, data: { interval: "day", series: [], data: [] } }
                : url.includes("/api/private/events-records")
                  ? { ok: true, data: emptyPaginatedCollection }
                  : { ok: true, data: [] },
            ),
          ),
        );
      globalThis.fetch = fetchMock as any;

      await fetchVisitors("default-visitors", mockWindow);
      let params = paramsFromCall(fetchMock, 0);
      expect(params.get("limit")).toBe("100");
      expect(params.has("page")).toBe(false);
      expect(params.has("pageSize")).toBe(false);

      await fetchSessions("default-sessions", mockWindow);
      params = paramsFromCall(fetchMock, 1);
      expect(params.get("limit")).toBe("100");
      expect(params.has("page")).toBe(false);
      expect(params.has("pageSize")).toBe(false);

      await fetchEventsTrend("default-events-trend", mockWindow, undefined, {
        eventName: "   ",
      });
      params = paramsFromCall(fetchMock, 2);
      expect(params.get("limit")).toBe("8");
      expect(params.has("eventName")).toBe(false);

      await fetchEventsRecords(
        "default-events-records",
        mockWindow,
        undefined,
        {
          search: "   ",
          eventName: "   ",
        },
      );
      params = paramsFromCall(fetchMock, 3);
      expect(params.get("limit")).toBe("80");
      expect(params.has("cursor")).toBe(false);
      expect(params.has("search")).toBe(false);
      expect(params.has("eventName")).toBe(false);
    });

    it("should omit optional detail params when not provided", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(freshJsonResponse({ ok: true, data: null })),
        );
      globalThis.fetch = fetchMock as any;

      await fetchVisitorDetail("detail-minimal", "visitor-a");
      let params = paramsFromCall(fetchMock, 0);
      expect(params.get("visitorId")).toBe("visitor-a");
      expect(params.has("from")).toBe(false);
      expect(params.has("to")).toBe(false);
      expect(params.has("timeZone")).toBe(false);

      await fetchSessionDetail("detail-minimal", "session-a");
      params = paramsFromCall(fetchMock, 1);
      expect(params.get("sessionId")).toBe("session-a");
      expect(params.has("from")).toBe(false);
      expect(params.has("to")).toBe(false);
      expect(params.has("timeZone")).toBe(false);

      await fetchEventRecordDetail("detail-minimal", "event-a");
      params = paramsFromCall(fetchMock, 2);
      expect(params.get("eventId")).toBe("event-a");
      expect(params.has("from")).toBe(false);
      expect(params.has("to")).toBe(false);
    });

    it("should not dedupe detail requests that carry abort signals", async () => {
      const resolveResponses: Array<(response: Response) => void> = [];
      const fetchMock = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveResponses.push(resolve);
          }),
      );
      globalThis.fetch = fetchMock as any;
      const signal = new AbortController().signal;

      const first = fetchVisitorDetail(
        "signal-detail",
        "visitor-a",
        "UTC",
        mockWindow,
        { signal },
      );
      const second = fetchVisitorDetail(
        "signal-detail",
        "visitor-a",
        "UTC",
        mockWindow,
        { signal },
      );

      expect(fetchMock).toHaveBeenCalledTimes(2);
      resolveResponses.forEach((resolve) =>
        resolve(freshJsonResponse({ ok: true, data: null })),
      );
      await expect(first).resolves.toEqual({ ok: true, data: null });
      await expect(second).resolves.toEqual({ ok: true, data: null });
    });

    it("should serialize option limits for referrer and dimension endpoints", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(freshJsonResponse({ ok: true, data: [] })),
        );
      globalThis.fetch = fetchMock as any;

      await fetchReferrers("option-referrers", mockWindow, undefined, {
        fullUrl: true,
        limit: 12,
      });
      let params = paramsFromCall(fetchMock, 0);
      expect(params.get("fullUrl")).toBe("1");
      expect(params.get("limit")).toBe("12");

      await fetchUtmTrend("option-utm", mockWindow, "campaign", undefined, {
        limit: 9,
      });
      params = paramsFromCall(fetchMock, 1);
      expect(params.get("dimension")).toBe("campaign");
      expect(params.get("limit")).toBe("9");

      await fetchOverviewGeoPoints("option-geo-points", mockWindow, undefined, {
        limit: 25,
        applyGeoFilter: true,
      });
      params = paramsFromCall(fetchMock, 2);
      expect(params.get("limit")).toBe("25");
      expect(params.get("applyGeoFilter")).toBe("1");

      await fetchClientDimensionTrend(
        "option-client-trend",
        mockWindow,
        "screenSize",
        undefined,
        { limit: 11 },
      );
      params = paramsFromCall(fetchMock, 3);
      expect(params.get("dimension")).toBe("screenSize");
      expect(params.get("limit")).toBe("11");

      await fetchClientCrossBreakdown(
        "option-client-cross",
        mockWindow,
        "browser",
        "language",
        undefined,
        { primaryLimit: 4, secondaryLimit: 8 },
      );
      params = paramsFromCall(fetchMock, 4);
      expect(params.get("primaryDimension")).toBe("browser");
      expect(params.get("secondaryDimension")).toBe("language");
      expect(params.get("primaryLimit")).toBe("4");
      expect(params.get("secondaryLimit")).toBe("8");

      await fetchBrowserTrend("option-browser-trend", mockWindow, undefined, {
        limit: 6,
      });
      params = paramsFromCall(fetchMock, 5);
      expect(params.get("limit")).toBe("6");

      await fetchBrowserEngineTrend(
        "option-browser-engine",
        mockWindow,
        undefined,
        { limit: 7 },
      );
      params = paramsFromCall(fetchMock, 6);
      expect(params.get("limit")).toBe("7");

      await fetchBrowserVersionBreakdown(
        "option-browser-version",
        mockWindow,
        undefined,
        { browserLimit: 3, versionLimit: 4, minorVersions: true },
      );
      params = paramsFromCall(fetchMock, 7);
      expect(params.get("browserLimit")).toBe("3");
      expect(params.get("versionLimit")).toBe("4");
      expect(params.get("minorVersions")).toBe("1");

      await fetchBrowserCrossBreakdown(
        "option-browser-cross",
        mockWindow,
        undefined,
        { browserLimit: 3, osLimit: 4, deviceTypeLimit: 5 },
      );
      params = paramsFromCall(fetchMock, 8);
      expect(params.get("browserLimit")).toBe("3");
      expect(params.get("osLimit")).toBe("4");
      expect(params.get("deviceTypeLimit")).toBe("5");

      await fetchReferrerRadar("option-referrer-radar", mockWindow, undefined, {
        limit: 13,
      });
      params = paramsFromCall(fetchMock, 9);
      expect(params.get("limit")).toBe("13");

      await fetchPagesDashboard(
        "option-pages-dashboard",
        mockWindow,
        undefined,
        {
          limit: 14,
          cursor: "pages-cursor",
        },
      );
      params = paramsFromCall(fetchMock, 10);
      expect(params.get("limit")).toBe("14");
      expect(params.get("cursor")).toBe("pages-cursor");

      await fetchRetention("option-retention", mockWindow, undefined, {
        granularity: "day",
      });
      params = paramsFromCall(fetchMock, 11);
      expect(params.get("granularity")).toBe("day");
    });

    it("forwards cancellation signals for overview geo point requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(freshJsonResponse({ ok: true, data: [] }));
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchOverviewGeoPoints("geo-points-signal", mockWindow, undefined, {
        signal: controller.signal,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("forwards cancellation signals for overview source tabs", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          freshJsonResponse({ ok: true, data: emptyPaginatedCollection }),
        );
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchOverviewSourceCardTab(
        "source-tab-signal",
        mockWindow,
        "domain",
        undefined,
        { signal: controller.signal },
      );

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted overview source tab requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchOverviewSourceCardTab(
          "source-tab-aborted",
          mockWindow,
          "domain",
          undefined,
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for session list requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          freshJsonResponse({ ok: true, data: emptyPaginatedCollection }),
        );
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchSessions("sessions-signal", mockWindow, undefined, {
        signal: controller.signal,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted session list requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchSessions("sessions-aborted", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for visitor list requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          freshJsonResponse({ ok: true, data: emptyPaginatedCollection }),
        );
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchVisitors("visitors-signal", mockWindow, undefined, {
        signal: controller.signal,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted visitor list requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchVisitors("visitors-aborted", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for event overview requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(freshJsonResponse({ ok: true, data: [] }));
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await Promise.all([
        fetchEventsSummary("events-summary-signal", mockWindow, undefined, {
          signal: controller.signal,
        }),
        fetchEventsTrend("events-trend-signal", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted event overview requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchEventsSummary("events-summary-aborted", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      await expect(
        fetchEventsTrend("events-trend-aborted", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for event record requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          freshJsonResponse({ ok: true, data: emptyPaginatedCollection }),
        );
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchEventsRecords("event-records-signal", mockWindow, undefined, {
        signal: controller.signal,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted event record requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchEventsRecords("event-records-aborted", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for event type detail requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(freshJsonResponse({ ok: true, data: {} }));
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchEventTypeDetail(
        "event-type-detail-signal",
        mockWindow,
        "Signup",
        undefined,
        { signal: controller.signal },
      );

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted event type detail requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchEventTypeDetail(
          "event-type-detail-aborted",
          mockWindow,
          "Signup",
          undefined,
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for event field values", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          freshJsonResponse({ ok: true, data: emptyPaginatedCollection }),
        );
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchEventTypeFieldValues(
        "event-field-values-signal",
        mockWindow,
        "Signup",
        "payload.plan",
        "string",
        undefined,
        { signal: controller.signal },
      );

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("forwards cancellation signals for UTM dimension requests", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        freshJsonResponse({
          ok: true,
          data: {
            items: [],
            pagination: {
              limit: 100,
              returned: 0,
              hasMore: false,
              nextCursor: null,
            },
          },
        }),
      );
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchUtmDimension(
        "utm-dimension-signal",
        mockWindow,
        "campaign",
        undefined,
        { signal: controller.signal },
      );

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted UTM dimension requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchUtmDimension(
          "utm-dimension-aborted",
          mockWindow,
          "campaign",
          undefined,
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for retention requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(freshJsonResponse({ ok: true, data: [] }));
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchRetention("retention-signal", mockWindow, undefined, {
        signal: controller.signal,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted retention requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchRetention("retention-aborted", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for funnel requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(freshJsonResponse({ ok: true, funnels: [] }));
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchFunnels("funnels-signal", { signal: controller.signal });

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted funnel requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchFunnels("funnels-aborted", { signal: controller.signal }),
      ).rejects.toMatchObject({ name: "AbortError" });
      await expect(
        fetchFunnelDetail(
          "funnel-detail-aborted",
          "funnel-1",
          mockWindow,
          undefined,
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for browser radar requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(freshJsonResponse({ ok: true, data: [] }));
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchBrowserRadar("browser-radar-signal", mockWindow, undefined, {
        signal: controller.signal,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted browser radar requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchBrowserRadar("browser-radar-aborted", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for browser version requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(freshJsonResponse({ ok: true, data: [] }));
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchBrowserVersionBreakdown(
        "browser-version-signal",
        mockWindow,
        undefined,
        { signal: controller.signal },
      );

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted browser version requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchBrowserVersionBreakdown(
          "browser-version-aborted",
          mockWindow,
          undefined,
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for browser cross breakdown requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(freshJsonResponse({ ok: true, data: [] }));
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchBrowserCrossBreakdown(
        "browser-cross-signal",
        mockWindow,
        undefined,
        { signal: controller.signal },
      );

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted browser cross breakdown requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchBrowserCrossBreakdown(
          "browser-cross-aborted",
          mockWindow,
          undefined,
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for overview geo dimension requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          freshJsonResponse({ ok: true, data: emptyPaginatedCollection }),
        );
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchOverviewGeoDimensionTab(
        "geo-dimension-signal",
        mockWindow,
        "country",
        undefined,
        { signal: controller.signal },
      );

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted overview geo dimension requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchOverviewGeoDimensionTab(
          "geo-dimension-aborted",
          mockWindow,
          "country",
          undefined,
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for performance requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(freshJsonResponse({ ok: true, data: [] }));
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchPerformance("performance-signal", mockWindow, undefined, {
        signal: controller.signal,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted performance requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchPerformance("performance-aborted", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("forwards cancellation signals for overview page tab requests", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          freshJsonResponse({ ok: true, data: emptyPaginatedCollection }),
        );
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();

      await fetchOverviewPageCardTab(
        "page-tab-signal",
        mockWindow,
        "title",
        undefined,
        { signal: controller.signal },
      );

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("preserves aborted overview page tab requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchOverviewPageCardTab(
          "page-tab-aborted",
          mockWindow,
          "title",
          undefined,
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("preserves aborted overview geo point requests", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchOverviewGeoPoints("geo-points-aborted", mockWindow, undefined, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("should return empty fallback payloads when recoverable endpoints fail", async () => {
      const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
      globalThis.fetch = fetchMock as any;

      await expect(
        fetchVisitors("fallback-visitors", mockWindow),
      ).resolves.toEqual({
        ok: true,
        data: {
          items: [],
          pagination: {
            limit: 1,
            returned: 0,
            hasMore: false,
            nextCursor: null,
          },
        },
      });
      await expect(
        fetchSessions("fallback-sessions", mockWindow),
      ).resolves.toEqual({
        ok: true,
        data: {
          items: [],
          pagination: {
            limit: 1,
            returned: 0,
            hasMore: false,
            nextCursor: null,
          },
        },
      });

      const eventsSummary = await fetchEventsSummary(
        "fallback-events-summary",
        mockWindow,
      );
      expect(eventsSummary.summary.events).toBe(0);
      expect(eventsSummary.cards.event.name).toEqual([]);

      const eventsTrend = await fetchEventsTrend(
        "fallback-events-trend",
        mockWindow,
      );
      expect(eventsTrend).toMatchObject({
        ok: true,
        interval: "hour",
        series: [],
        data: [],
      });

      const eventsRecords = await fetchEventsRecords(
        "fallback-events-records",
        mockWindow,
        undefined,
        { limit: 33 },
      );
      expect(eventsRecords.data.pagination.limit).toBe(33);
      expect(eventsRecords.data.items).toEqual([]);

      const eventTypeDetail = await fetchEventTypeDetail(
        "fallback-event-type",
        mockWindow,
        "  Signup  ",
      );
      expect(eventTypeDetail.eventName).toBe("Signup");
      expect(eventTypeDetail.summary.eventTypes).toBe(1);
      expect(eventTypeDetail.cards.page.path).toEqual([]);

      const fieldValues = await fetchEventTypeFieldValues(
        "fallback-field-values",
        mockWindow,
        "Signup",
        "payload.plan",
        "string",
      );
      expect(fieldValues).toEqual({
        ok: true,
        fieldPath: "payload.plan",
        fieldValueType: "string",
        data: {
          items: [],
          pagination: {
            limit: 1,
            returned: 0,
            hasMore: false,
            nextCursor: null,
          },
        },
      });

      const recordDetail = await fetchEventRecordDetail(
        "fallback-record-detail",
        "event-1",
      );
      expect(recordDetail.data).toBeNull();

      const performance = await fetchPerformance(
        "fallback-performance",
        mockWindow,
      );
      expect(performance.interval).toBe("hour");
      expect(performance.summaries.ttfb.samples).toBe(0);
      expect(performance.trends.lcp).toEqual([]);

      const shareTrend = await fetchPagesShareTrend(
        "fallback-share-trend",
        mockWindow,
        undefined,
        { limit: 0 },
      );
      expect(shareTrend).toMatchObject({
        ok: true,
        interval: "hour",
        series: [],
        data: [],
      });

      await expect(
        fetchOverviewGeoPoints("fallback-geo-points", mockWindow),
      ).resolves.toEqual({
        ok: true,
        data: [],
        countryCounts: [],
        regionCounts: [],
        cityCounts: [],
      });
      await expect(
        fetchOverviewPageCardTab("fallback-page-tab", mockWindow, "path"),
      ).resolves.toEqual(emptyPaginatedCollection);
      await expect(
        fetchPageHashTab("fallback-hash", mockWindow),
      ).resolves.toEqual(emptyPaginatedCollection);
      await expect(
        fetchOverviewSourceCardTab("fallback-source", mockWindow, "link"),
      ).resolves.toEqual(emptyPaginatedCollection);
      await expect(
        fetchEventTypesTab("fallback-types", mockWindow),
      ).resolves.toEqual(emptyPaginatedCollection);
      await expect(
        fetchOverviewClientDimensionTab(
          "fallback-client-tab",
          mockWindow,
          "language",
        ),
      ).resolves.toEqual(emptyPaginatedCollection);
      await expect(
        fetchOverviewGeoDimensionTab("fallback-geo-tab", mockWindow, "country"),
      ).resolves.toEqual([]);
      await expect(
        fetchFilterValues("fallback-filter-options", mockWindow, "geo.country"),
      ).resolves.toEqual(emptyPaginatedCollection);
    });

    it("should normalize geo point and count payloads", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          freshJsonResponse({
            ok: true,
            data: [
              {
                latitude: "10.5",
                longitude: null,
                timestampMs: "123",
                country: 77,
                region: null,
                regionCode: "CA",
                city: undefined,
              },
            ],
            countryCounts: [
              {
                country: undefined,
                views: "3",
                sessions: null,
                visitors: undefined,
              },
            ],
            regionCounts: [
              {
                value: undefined,
                label: null,
                views: "4",
                sessions: "2",
                visitors: null,
              },
            ],
            cityCounts: [
              {
                value: null,
                label: "San Francisco",
                views: undefined,
                sessions: "1",
                visitors: "5",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          freshJsonResponse({
            ok: true,
            data: null,
            countryCounts: null,
            regionCounts: null,
            cityCounts: null,
          }),
        );
      globalThis.fetch = fetchMock as any;

      const mapped = await fetchOverviewGeoPoints(
        "geo-points-normalize",
        mockWindow,
      );
      expect(mapped.data[0]).toEqual({
        latitude: 10.5,
        longitude: 0,
        timestampMs: 123,
        country: "77",
        region: "",
        regionCode: "CA",
        city: "",
        pointCount: 1,
      });
      expect(mapped.countryCounts[0]).toEqual({
        country: "",
        views: 3,
        sessions: 0,
        visitors: 0,
      });
      expect(mapped.regionCounts[0]).toEqual({
        value: "",
        label: "",
        views: 4,
        sessions: 2,
        visitors: 0,
      });
      expect(mapped.cityCounts[0]).toEqual({
        value: "",
        label: "San Francisco",
        views: 0,
        sessions: 1,
        visitors: 5,
      });

      const emptySections = await fetchOverviewGeoPoints(
        "geo-points-non-array",
        mockWindow,
      );
      expect(emptySections).toEqual({
        ok: true,
        data: [],
        countryCounts: [],
        regionCounts: [],
        cityCounts: [],
      });
    });

    it("should format geo dimension labels for region and city hierarchies", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          geoTabResponse([
            {
              value: "US::CA::California",
              label: "United States :: CA :: California",
              views: "4",
              sessions: null,
              visitors: undefined,
            },
            {
              value: "JP::13::Tokyo",
              label: "  ",
              views: 1,
              sessions: 2,
              visitors: 3,
            },
            {
              value: "raw-region",
              label: "",
              views: 0,
            },
          ]),
        )
        .mockResolvedValueOnce(
          geoTabResponse([
            {
              value: "US::CA::California::San Francisco",
              label: "United States :: CA :: California :: San Francisco",
              views: "9",
            },
            {
              value: "raw-city",
              label: "",
              sessions: "2",
            },
          ]),
        )
        .mockResolvedValueOnce(
          geoTabResponse([
            {
              value: "  ",
              label: "Canada",
              views: "6",
              sessions: "3",
              visitors: "2",
            },
          ]),
        )
        .mockResolvedValueOnce(freshJsonResponse({ ok: true, data: null }));
      globalThis.fetch = fetchMock as any;

      const regions = await fetchOverviewGeoDimensionTab(
        "geo-region-format",
        mockWindow,
        "region",
      );
      expect(regions.map((row) => row.label)).toEqual([
        "California",
        "Tokyo",
        "raw-region",
      ]);
      expect(regions[0]).toMatchObject({
        value: "US::CA::California",
        views: 4,
        sessions: 0,
        visitors: 0,
      });

      const cities = await fetchOverviewGeoDimensionTab(
        "geo-city-format",
        mockWindow,
        "city",
      );
      expect(cities.map((row) => row.label)).toEqual([
        "San Francisco",
        "raw-city",
      ]);
      expect(cities[1]).toMatchObject({
        value: "raw-city",
        sessions: 2,
        visitors: 0,
      });

      const countries = await fetchOverviewGeoDimensionTab(
        "geo-country-format",
        mockWindow,
        "country",
      );
      expect(countries[0]).toEqual({
        value: "Canada",
        label: "Canada",
        views: 6,
        sessions: 3,
        visitors: 2,
      });

      await expect(
        fetchOverviewGeoDimensionTab("geo-non-array", mockWindow, "country"),
      ).rejects.toThrow("pagination_contract_violation");
    });

    it("should fall back to empty page card tabs when tabs are omitted", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(freshJsonResponse({ ok: true, data: [] }));
      globalThis.fetch = fetchMock as any;

      await expect(
        fetchPageCardTabs("page-card-no-tabs", mockWindow),
      ).resolves.toEqual({
        path: [],
        title: [],
        hostname: [],
        entry: [],
        exit: [],
      });
    });

    it("should build page share trend without other series when top pages cover totals", async () => {
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/api/private/pages-dashboard")) {
          return Promise.resolve(
            freshJsonResponse({
              ok: true,
              interval: "hour",
              data: {
                items: [
                  {
                    pathname: "/docs",
                    metrics: { views: 8, sessions: 2 },
                    trend: [{ timestampMs: 2000, views: 8 }, { views: null }],
                  },
                  {
                    pathname: "/blog",
                    metrics: { views: 3, sessions: 1 },
                    trend: [{ timestampMs: 1000, views: 3 }],
                  },
                ],
                pagination: {
                  limit: 12,
                  returned: 2,
                  hasMore: false,
                  nextCursor: null,
                },
              },
            }),
          );
        }
        return Promise.resolve(
          freshJsonResponse({
            ok: true,
            interval: "hour",
            data: [
              { timestampMs: 1000, views: 2 },
              { timestampMs: 2000, views: 5 },
              { timestampMs: 0, views: 0 },
            ],
          }),
        );
      });
      globalThis.fetch = fetchMock as any;

      const trend = await fetchPagesShareTrend(
        "share-no-other",
        mockWindow,
        undefined,
        { limit: 20 },
      );

      expect(paramsFromCall(fetchMock, 0).get("limit")).toBe("12");
      expect(trend.series).toEqual([
        {
          key: "page_0",
          label: "/docs",
          views: 8,
          visitors: 8,
          sessions: 2,
        },
        {
          key: "page_1",
          label: "/blog",
          views: 3,
          visitors: 3,
          sessions: 1,
        },
      ]);
      expect(trend.data.map((point) => point.timestampMs)).toEqual([
        0, 1000, 2000,
      ]);
      expect(trend.data[0]).toMatchObject({
        totalVisitors: 0,
        visitorsBySeries: { page_0: 0 },
      });
      expect(trend.data[2]).toMatchObject({
        totalVisitors: 8,
        visitorsBySeries: { page_0: 8 },
      });
    });

    it("should reject aborted detail requests before fetch", async () => {
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetchVisitorDetail("aborted-detail", "visitor-1", "UTC", mockWindow, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({
        name: "AbortError",
        message: "Aborted",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("routes demo detail requests through the local Worker transport", async () => {
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as any;
      const controller = new AbortController();
      const transport = await import("@/lib/demo/transport/client");
      const local = vi
        .spyOn(transport, "fetchDemoBrowserJson")
        .mockResolvedValue({ ok: true, data: null });
      process.env.VITE_DEMO_MODE = "1";
      try {
        await expect(
          fetchVisitorDetail(
            "demo-site-001",
            "visitor-1",
            undefined,
            undefined,
            { signal: controller.signal },
          ),
        ).resolves.toMatchObject({ ok: true, data: null });
        expect(local).toHaveBeenCalledWith(
          expect.stringContaining(
            "/api/private/visitor-detail?siteId=demo-site-001",
          ),
          controller.signal,
        );
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        local.mockRestore();
        delete process.env.VITE_DEMO_MODE;
      }
    });

    it("should return empty field values when the field path is nullish", async () => {
      const out = await fetchEventTypeFieldValues(
        "empty-field-path",
        mockWindow,
        "Signup",
        null as any,
        "string",
      );
      expect(out).toEqual({
        ok: true,
        fieldPath: "",
        fieldValueType: "string",
        data: {
          items: [],
          pagination: {
            limit: 1,
            returned: 0,
            hasMore: false,
            nextCursor: null,
          },
        },
      });
    });
  });
});
