import { afterEach, describe, expect, it, vi } from "vitest";

import {
  fetchOverviewGeoDimensionTab,
  fetchOverviewGeoPoints,
  resolveGeoPageRequest,
} from "@/lib/dashboard/client/data/geo";
import { dashboardFilterDocumentFromPresentation } from "@/lib/dashboard/filter-state";
import type { TimeWindow } from "@/lib/dashboard/query-state";
describe("dashboard client geo data helpers", () => {
  const realFetch = globalThis.fetch;
  const realDemoMode = process.env.VITE_DEMO_MODE;
  const window: TimeWindow = {
    preset: "24h",
    from: 1000,
    to: 2000,
    timeZone: "UTC",
    interval: "hour",
  };

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realDemoMode == null) {
      delete process.env.VITE_DEMO_MODE;
    } else {
      process.env.VITE_DEMO_MODE = realDemoMode;
    }
    vi.restoreAllMocks();
  });

  function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
  }

  function geoTabResponse(items: unknown[]): Response {
    return jsonResponse({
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

  function paramsFromCall(fetchMock: ReturnType<typeof vi.fn>, index = 0) {
    const url = String(fetchMock.mock.calls[index][0]);
    return new URLSearchParams(url.split("?")[1] ?? "");
  }

  it("normalizes geo point payload sections and serializes geo options", async () => {
    delete process.env.VITE_DEMO_MODE;
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        ok: true,
        data: [
          {
            latitude: "42.5",
            longitude: undefined,
            timestampMs: "12345",
            country: 99,
            region: null,
            regionCode: "IDF",
            city: "Paris",
          },
        ],
        countryCounts: [{ country: null, views: "8", sessions: "4" }],
        regionCounts: [{ value: 12, label: undefined, visitors: "2" }],
        cityCounts: [{ value: undefined, label: "Paris", views: "7" }],
      }),
    );
    globalThis.fetch = fetchMock;

    const out = await fetchOverviewGeoPoints(
      "geo-site",
      window,
      dashboardFilterDocumentFromPresentation({ geo: "FR" }),
      { limit: 25, applyGeoFilter: true },
    );

    expect(paramsFromCall(fetchMock)).toMatchObject(
      new URLSearchParams({
        siteId: "geo-site",
        from: "1000",
        to: "2000",
        timeZone: "UTC",
        limit: "25",
        applyGeoFilter: "1",
        "filter[geo.country]": "fr",
      }),
    );
    expect(out).toEqual({
      ok: true,
      data: [
        {
          latitude: 42.5,
          longitude: 0,
          timestampMs: 12345,
          country: "99",
          region: "",
          regionCode: "IDF",
          city: "Paris",
          pointCount: 1,
        },
      ],
      countryCounts: [{ country: "", views: 8, sessions: 4, visitors: 0 }],
      regionCounts: [
        { value: "12", label: "", views: 0, sessions: 0, visitors: 2 },
      ],
      cityCounts: [
        { value: "", label: "Paris", views: 7, sessions: 0, visitors: 0 },
      ],
    });
  });

  it("falls back to empty geo points when payload sections are not arrays or fetch fails", async () => {
    delete process.env.VITE_DEMO_MODE;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          data: null,
          countryCounts: "bad",
          regionCounts: undefined,
          cityCounts: {},
        }),
      )
      .mockRejectedValueOnce(new Error("offline"));
    globalThis.fetch = fetchMock;

    await expect(fetchOverviewGeoPoints("geo-empty", window)).resolves.toEqual({
      ok: true,
      data: [],
      countryCounts: [],
      regionCounts: [],
      cityCounts: [],
    });
    await expect(fetchOverviewGeoPoints("geo-fail", window)).resolves.toEqual({
      ok: true,
      data: [],
      countryCounts: [],
      regionCounts: [],
      cityCounts: [],
    });
  });

  it("normalizes geo dimension labels for generic, region, and city tabs", async () => {
    delete process.env.VITE_DEMO_MODE;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        geoTabResponse([
          {
            value: "",
            label: "  United States  ",
            views: "11",
            sessions: "5",
            visitors: "3",
          },
        ]),
      )
      .mockResolvedValueOnce(
        geoTabResponse([
          {
            value: "US::CA::California",
            label: "United States :: CA :: California",
          },
          {
            value: "raw-region",
            label: " ",
            views: "2",
          },
        ]),
      )
      .mockResolvedValueOnce(
        geoTabResponse([
          {
            value: "US::CA::California::San Francisco",
            label: "United States :: CA :: California :: San Francisco",
            sessions: "4",
          },
          {
            value: "raw-city",
            label: "",
            visitors: "6",
          },
        ]),
      );
    globalThis.fetch = fetchMock;

    await expect(
      fetchOverviewGeoDimensionTab("geo-country", window, "country"),
    ).resolves.toEqual([
      {
        value: "United States",
        label: "United States",
        views: 11,
        sessions: 5,
        visitors: 3,
      },
    ]);
    await expect(
      fetchOverviewGeoDimensionTab("geo-region", window, "region"),
    ).resolves.toEqual([
      {
        value: "US::CA::California",
        label: "California",
        views: 0,
        sessions: 0,
        visitors: 0,
      },
      {
        value: "raw-region",
        label: "raw-region",
        views: 2,
        sessions: 0,
        visitors: 0,
      },
    ]);
    await expect(
      fetchOverviewGeoDimensionTab("geo-city", window, "city"),
    ).resolves.toEqual([
      {
        value: "US::CA::California::San Francisco",
        label: "San Francisco",
        views: 0,
        sessions: 4,
        visitors: 0,
      },
      {
        value: "raw-city",
        label: "raw-city",
        views: 0,
        sessions: 0,
        visitors: 6,
      },
    ]);
    expect(paramsFromCall(fetchMock, 0).get("limit")).toBe("100");
  });

  it("returns an empty dimension list when the endpoint fails", async () => {
    delete process.env.VITE_DEMO_MODE;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("offline"));

    await expect(
      fetchOverviewGeoDimensionTab("geo-fallback", window, "timezone"),
    ).resolves.toEqual([]);
  });

  it("reads paginated dimension responses from the overview contract", async () => {
    delete process.env.VITE_DEMO_MODE;
    globalThis.fetch = vi.fn().mockResolvedValue(
      jsonResponse({
        ok: true,
        data: {
          items: [
            {
              value: "US",
              label: "United States",
              views: "12",
              sessions: "7",
              visitors: "5",
            },
          ],
          pagination: {
            limit: 100,
            returned: 1,
            hasMore: false,
            nextCursor: null,
          },
        },
      }),
    );

    await expect(
      fetchOverviewGeoDimensionTab("geo-paginated", window, "country"),
    ).resolves.toEqual([
      {
        value: "US",
        label: "United States",
        views: 12,
        sessions: 7,
        visitors: 5,
      },
    ]);
  });

  it("rejects legacy array dimension responses instead of masking the contract mismatch", async () => {
    delete process.env.VITE_DEMO_MODE;
    globalThis.fetch = vi.fn().mockResolvedValue(
      jsonResponse({
        ok: true,
        data: [
          {
            value: "US",
            label: "United States",
          },
        ],
      }),
    );

    await expect(
      fetchOverviewGeoDimensionTab("geo-legacy", window, "country"),
    ).rejects.toThrow("pagination_contract_violation");
  });

  it("keeps public share geo requests at country level when sub-country drilldown is disabled", () => {
    const filters = dashboardFilterDocumentFromPresentation({});

    const privateCountry = resolveGeoPageRequest(filters, null, "US");
    expect(privateCountry.location?.canonical).toBe("US");
    expect(privateCountry.statsTab).toBe("region");

    const privateRegion = resolveGeoPageRequest(
      filters,
      null,
      "US::CA::California",
    );
    expect(privateRegion.location?.canonical).toBe("US::CA::California");
    expect(privateRegion.statsTab).toBe("city");

    const publicCountry = resolveGeoPageRequest(filters, null, "US", {
      allowSubCountryDrilldown: false,
    });
    expect(publicCountry.location).toBeNull();
    expect(publicCountry.statsTab).toBe("country");

    const publicRegion = resolveGeoPageRequest(
      filters,
      null,
      "US::CA::California",
      { allowSubCountryDrilldown: false },
    );
    expect(publicRegion.location).toBeNull();
    expect(publicRegion.statsTab).toBe("country");
  });
});
