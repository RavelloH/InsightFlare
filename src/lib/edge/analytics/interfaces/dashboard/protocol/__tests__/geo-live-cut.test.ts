import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/lib/edge/analytics/composition", () => ({
  createEdgeSiteAnalyticsRuntime: () => ({ execute: mocks.execute }),
}));

import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { handleOverviewGeoPointsContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/overview-extras";
import type { Env } from "@/lib/edge/types";

const now = Date.UTC(2026, 10, 30, 12, 0, 15);
const end = now + 30_000;
const url = (extra = "") =>
  new URL(
    "https://example.test/api/private/overview-geo-points?from=" +
      (now - 86400000) +
      "&to=" +
      end +
      "&liveGeoCut=1" +
      extra,
  );
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv("DEV", false);
  vi.stubEnv("VITE_DEMO_MODE", "0");
  mocks.execute.mockReset().mockResolvedValue({
    ok: true,
    data: { points: [], countryCounts: [], regionCounts: [], cityCounts: [] },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
describe("private geo exact cutoff", () => {
  it("uses one server cut for both map and country aggregate and opts out of cache", async () => {
    const res = await handleOverviewGeoPointsContract({} as Env, "site", url());
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toMatchObject({
      ok: true,
      liveCutMs: now,
      countryCounts: [],
    });
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.execute).toHaveBeenCalledWith(
      "geo-points",
      expect.objectContaining({
        time: expect.objectContaining({
          range: expect.objectContaining({ endExclusiveMs: now }),
        }),
      }),
    );
  });
  it.each(["&applyGeoFilter=1", "&filter[geo.country]=us"])(
    "does not alter filtered queries %s",
    async (extra) => {
      const res = await handleOverviewGeoPointsContract(
        {} as Env,
        "site",
        url(extra),
      );
      expect(await res.json()).not.toHaveProperty("liveCutMs");
      expect(mocks.execute).toHaveBeenCalledWith(
        "geo-points",
        expect.objectContaining({
          time: expect.objectContaining({
            range: expect.objectContaining({ endExclusiveMs: end }),
          }),
        }),
      );
    },
  );
  it("does not expose a precise private cut, coordinates, or sub-country counts on public shares", async () => {
    mocks.execute.mockResolvedValueOnce({
      ok: true,
      data: {
        points: [
          {
            latitude: 37.775,
            longitude: -122.419,
            timestampMs: now - 1000,
            country: "US",
            region: "California",
            regionCode: "CA",
            city: "San Francisco",
            pointCount: 2,
          },
        ],
        countryCounts: [{ country: "US", views: 2, sessions: 1, visitors: 1 }],
        regionCounts: [
          {
            value: "US::CA::California",
            label: "California",
            views: 2,
            sessions: 1,
            visitors: 1,
          },
        ],
        cityCounts: [
          {
            value: "US::CA::California::San Francisco",
            label: "San Francisco",
            views: 2,
            sessions: 1,
            visitors: 1,
          },
        ],
      },
    });
    const res = await handleOverviewGeoPointsContract(
      {} as Env,
      "site",
      url(),
      undefined,
      siteQueryContext("site", "public-share"),
    );
    const body = await res.json();
    expect(body).not.toHaveProperty("liveCutMs");
    expect(body).toEqual({
      ok: true,
      countryCounts: [{ country: "US", views: 2, sessions: 1, visitors: 1 }],
      regionCounts: [],
      cityCounts: [],
      data: [],
    });
  });
});
