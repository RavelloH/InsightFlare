import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchPrivateJson: vi.fn() }));

vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: mocks.fetchPrivateJson,
}));

import type { TimeWindow } from "@/lib/dashboard/query-state";

import { fetchOverview } from "./overview";

const window: TimeWindow = {
  preset: "24h",
  from: 1_000,
  to: 2_000,
  interval: "hour",
  timeZone: "UTC",
};

beforeEach(() => {
  mocks.fetchPrivateJson.mockReset().mockResolvedValue({ ok: true });
});

describe("overview realtime baseline transport", () => {
  it("requests the baseline only through a fresh uncached private read", async () => {
    const transport = vi.fn();
    const controller = new AbortController();
    await fetchOverview("site-1", window, undefined, {
      includeViewsBaseline: true,
      viewsBaselineTailFromMs: 1_500,
      includeChange: true,
      includeDetail: true,
      signal: controller.signal,
      transport,
    });
    expect(mocks.fetchPrivateJson).toHaveBeenCalledWith(
      "/api/private/overview",
      expect.objectContaining({
        siteId: "site-1",
        from: 1_000,
        to: 2_000,
        includeViewsBaseline: 1,
        viewsBaselineTailFromMs: 1_500,
        includeChange: 1,
        includeDetail: 1,
      }),
      {
        signal: controller.signal,
        dedupe: false,
        cache: "no-store",
      },
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it("never requests a private realtime baseline for public shares", async () => {
    await fetchOverview("public:share-1", window, undefined, {
      includeViewsBaseline: true,
    });
    expect(mocks.fetchPrivateJson).toHaveBeenCalledWith(
      "/api/private/overview",
      expect.not.objectContaining({ includeViewsBaseline: 1 }),
      { signal: undefined, transport: undefined },
    );
  });
});
