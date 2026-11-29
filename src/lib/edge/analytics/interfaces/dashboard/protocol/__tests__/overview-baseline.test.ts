import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  createAnalyticsReadDiagnostics: vi.fn(() => ({})),
  analyticsDiagnosticHeaders: vi.fn(() => ({})),
}));

vi.mock("@/lib/edge/analytics/composition", () => ({
  createEdgeSiteAnalyticsRuntime: vi.fn(() => ({ execute: mocks.execute })),
  createAnalyticsReadDiagnostics: mocks.createAnalyticsReadDiagnostics,
  analyticsDiagnosticHeaders: mocks.analyticsDiagnosticHeaders,
}));

import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { handleOverviewContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/overview";
import type { Env } from "@/lib/edge/types";

const now = Date.UTC(2026, 10, 27, 12);
const baseline = {
  version: 1 as const,
  siteId: "site-1",
  fromMs: now - 86_400_000,
  tailFromMs: now - 29 * 60_000,
  endExclusiveMs: now,
  capturedAtMs: now,
  historicalViews: 100,
  persistedTail: [["visit-1", now - 1_000]] as const,
};

beforeEach(() => {
  vi.stubEnv("DEV", false);
  vi.stubEnv("VITE_DEMO_MODE", "0");
  vi.stubEnv("VITE_REALTIME_OBSERVATION_MODE", "1");
  vi.useFakeTimers();
  vi.setSystemTime(now);
  mocks.execute.mockReset().mockResolvedValue({
    ok: true,
    data: {
      current: {
        views: 101,
        sessions: 20,
        visitors: 18,
        bounces: 10,
        totalDurationMs: 1000,
        durationViews: 15,
      },
      viewsBaseline: baseline,
    },
    meta: { source: "rollup", approximateVisitors: false },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("private overview realtime baseline protocol", () => {
  it("opts in only for a current private unfiltered window and disables caching", async () => {
    const response = await handleOverviewContract(
      {} as Env,
      "site-1",
      new URL(
        "https://app.test/api/private/overview?from=" +
          (now - 86_400_000) +
          "&to=" +
          now +
          "&includeViewsBaseline=1&viewsBaselineTailFromMs=" +
          (now - 29 * 60_000),
      ),
      undefined,
      siteQueryContext("site-1", "private-dashboard"),
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("authorization, cookie");
    const payload = (await response.json()) as { viewsBaseline?: unknown };
    expect(payload.viewsBaseline).toEqual(baseline);
    expect(mocks.execute).toHaveBeenCalledWith(
      "overview",
      expect.objectContaining({
        viewsBaselineTailFromMs: now - 29 * 60_000,
      }),
    );
  });

  it.each([
    { flag: "0", demo: "0" },
    { flag: "1", demo: "1" },
  ])(
    "returns only ordinary statistics with the experimental server gate disabled: %j",
    async ({ flag, demo }) => {
      vi.stubEnv("VITE_REALTIME_OBSERVATION_MODE", flag);
      vi.stubEnv("VITE_DEMO_MODE", demo);
      const response = await handleOverviewContract(
        {} as Env,
        "site-1",
        new URL(
          "https://app.test/api/private/overview?from=" +
            (now - 86_400_000) +
            "&to=" +
            now +
            "&includeViewsBaseline=1&viewsBaselineTailFromMs=" +
            (now - 29 * 60_000),
        ),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control") ?? "").not.toContain(
        "no-store",
      );
      const payload = (await response.json()) as {
        data: { views: number };
        viewsBaseline?: unknown;
      };
      expect(payload.data.views).toBe(101);
      expect(payload.viewsBaseline).toBeUndefined();
      expect(mocks.execute).toHaveBeenCalledWith(
        "overview",
        expect.objectContaining({ viewsBaselineTailFromMs: undefined }),
      );
    },
  );
  it("retains the development protocol when the product switch is off", async () => {
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_REALTIME_OBSERVATION_MODE", "0");
    const response = await handleOverviewContract(
      {} as Env,
      "site-1",
      new URL(
        "https://app.test/api/private/overview?from=" +
          (now - 86_400_000) +
          "&to=" +
          now +
          "&includeViewsBaseline=1&viewsBaselineTailFromMs=" +
          (now - 29 * 60_000),
      ),
    );
    expect(
      ((await response.json()) as { viewsBaseline?: unknown }).viewsBaseline,
    ).toEqual(baseline);
  });
  it("does not expose baseline identities to public-share readers", async () => {
    const response = await handleOverviewContract(
      {} as Env,
      "site-1",
      new URL(
        "https://app.test/api/public/share/demo/overview?from=" +
          (now - 86_400_000) +
          "&to=" +
          now +
          "&includeViewsBaseline=1&viewsBaselineTailFromMs=" +
          (now - 29 * 60_000),
      ),
      undefined,
      siteQueryContext("site-1", "public-share"),
    );
    const payload = (await response.json()) as { viewsBaseline?: unknown };
    expect(payload.viewsBaseline).toBeUndefined();
    expect(mocks.execute).toHaveBeenCalledWith(
      "overview",
      expect.objectContaining({ viewsBaselineTailFromMs: undefined }),
    );
  });

  it("accepts the dashboard's minute-aligned future end without widening the tail", async () => {
    const end = now + 59_000;
    await handleOverviewContract(
      {} as Env,
      "site-1",
      new URL(
        "https://app.test/api/private/overview?from=" +
          (now - 86_400_000) +
          "&to=" +
          end +
          "&includeViewsBaseline=1&viewsBaselineTailFromMs=" +
          (now - 29 * 60_000),
      ),
      undefined,
      siteQueryContext("site-1", "private-dashboard"),
    );
    expect(mocks.execute).toHaveBeenCalledWith(
      "overview",
      expect.objectContaining({ viewsBaselineTailFromMs: now - 29 * 60_000 }),
    );
  });

  it("does not request a baseline for a stale historical end boundary", async () => {
    const response = await handleOverviewContract(
      {} as Env,
      "site-1",
      new URL(
        "https://app.test/api/private/overview?from=" +
          (now - 86_400_000) +
          "&to=" +
          (now - 120_000) +
          "&includeViewsBaseline=1&viewsBaselineTailFromMs=" +
          (now - 29 * 60_000),
      ),
      undefined,
      siteQueryContext("site-1", "private-dashboard"),
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.execute).toHaveBeenCalledWith(
      "overview",
      expect.objectContaining({ viewsBaselineTailFromMs: undefined }),
    );
  });
});
