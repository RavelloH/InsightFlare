import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/lib/edge/analytics/composition", () => ({
  createEdgeSiteAnalyticsRuntime: () => ({ execute: mocks.execute }),
}));

import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { handleOverviewGeoPointsContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/overview-extras";
import { handleBrowserTrendContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/technology";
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
  vi.stubEnv("VITE_REALTIME_OBSERVATION_MODE", "1");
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
  it("does not expose a precise private cut on public shares or when disabled", async () => {
    const res = await handleOverviewGeoPointsContract(
      {} as Env,
      "site",
      url(),
      undefined,
      siteQueryContext("site", "public-share"),
    );
    expect(await res.json()).not.toHaveProperty("liveCutMs");
    vi.stubEnv("VITE_REALTIME_OBSERVATION_MODE", "0");
    const disabled = await handleOverviewGeoPointsContract(
      {} as Env,
      "site",
      url(),
    );
    expect(await disabled.json()).not.toHaveProperty("liveCutMs");
  });
});

describe("private browser trend exact cutoff", () => {
  const trendUrl = (extra = "", to = end) =>
    new URL(
      "https://example.test/api/private/browser-trend?from=" +
        (now - 86400000) +
        "&to=" +
        to +
        "&interval=hour&liveShareCut=1" +
        extra,
    );
  const seed = {
    point: {
      bucket: 24,
      timestampMs: now - 15000,
      totalVisitors: 0,
      visitorsBySeries: {},
    },
    identities: [],
  };
  beforeEach(() => {
    mocks.execute.mockResolvedValue({
      ok: true,
      data: { series: [], data: [], partialSeed: seed },
    });
  });
  it("captures the actual server cut and returns the optional fragment only for direct reads", async () => {
    const res = await handleBrowserTrendContract(
      {} as Env,
      "site",
      trendUrl(),
      undefined,
      siteQueryContext("site", "private-dashboard"),
      true,
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("vary")).toBe("authorization, cookie");
    expect(await res.json()).toMatchObject({
      ok: true,
      liveCutMs: now,
      partialSeed: seed,
    });
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.execute).toHaveBeenCalledWith(
      "share-trend",
      expect.objectContaining({
        variant: "browser",
        capturePartialSeed: true,
        time: expect.objectContaining({
          range: expect.objectContaining({ endExclusiveMs: now }),
        }),
      }),
    );
  });
  it.each(["&filter[geo.country]=us", "&compare=previous", ""])(
    "keeps ordinary statistics for ineligible requests %s",
    async (extra) => {
      const to = extra ? end : now - 120000;
      const res = await handleBrowserTrendContract(
        {} as Env,
        "site",
        trendUrl(extra, to),
        undefined,
        siteQueryContext("site", "private-dashboard"),
        true,
      );
      expect(await res.json()).toEqual({
        ok: true,
        interval: "hour",
        series: [],
        data: [],
      });
      const input = mocks.execute.mock.calls[0][1];
      expect(input).not.toHaveProperty("capturePartialSeed");
      expect(input.time.range.endExclusiveMs).toBe(to);
    },
  );
  it("does not expose the fragment on ordinary adapters, public shares or disabled builds", async () => {
    const run = (
      audience: "private-dashboard" | "public-share",
      direct: boolean,
    ) =>
      handleBrowserTrendContract(
        {} as Env,
        "site",
        trendUrl(),
        undefined,
        siteQueryContext("site", audience),
        direct,
      );
    for (const res of [
      await run("private-dashboard", false),
      await run("public-share", true),
    ]) {
      expect(await res.json()).toEqual({
        ok: true,
        interval: "hour",
        series: [],
        data: [],
      });
    }
    vi.stubEnv("VITE_REALTIME_OBSERVATION_MODE", "0");
    expect(
      await (await run("private-dashboard", true)).json(),
    ).not.toHaveProperty("partialSeed");
    expect(
      mocks.execute.mock.calls.every(
        ([, input]) => !("capturePartialSeed" in input),
      ),
    ).toBe(true);
  });
  it("retains the verified cut when a bounded fragment is unavailable", async () => {
    mocks.execute.mockResolvedValueOnce({
      ok: true,
      data: { series: [], data: [] },
    });
    const res = await handleBrowserTrendContract(
      {} as Env,
      "site",
      trendUrl(),
      undefined,
      siteQueryContext("site", "private-dashboard"),
      true,
    );
    expect(await res.json()).toEqual({
      ok: true,
      interval: "hour",
      series: [],
      data: [],
      liveCutMs: now,
    });
  });
});
