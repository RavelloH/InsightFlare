import { afterEach, describe, expect, it, vi } from "vitest";

import { loadDashboardRoute } from "@/components/dashboard/custom-dashboards/route-loader";
import { getBrowserQueryClient } from "@/components/query-client-provider";
import { loadCustomDashboardPage } from "@/lib/custom-dashboards/route-data";

vi.mock("@/lib/custom-dashboards/route-data", () => ({
  loadCustomDashboardPage: vi.fn(),
}));
vi.mock("@/components/query-client-provider", () => ({
  getBrowserQueryClient: vi.fn(),
}));

const input = { userId: "u1", dashboardId: "d1", search: "" };

describe("dashboard route loader", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("does not prefetch or stream V2 data for an explicit scoped team route", async () => {
    const scoped = {
      ...input,
      search: "?configVersion=3",
      allowPrivateScoped: true,
    };
    await expect(loadDashboardRoute(scoped)).resolves.toEqual({
      deferred: null,
      reads: null,
    });
    expect(getBrowserQueryClient).not.toHaveBeenCalled();
    vi.stubGlobal("window", undefined);
    await expect(loadDashboardRoute(scoped)).resolves.toEqual({
      deferred: null,
      reads: null,
    });
    expect(loadCustomDashboardPage).not.toHaveBeenCalled();
  });

  it("prefetches the config on client navigation", async () => {
    const prefetchQuery = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getBrowserQueryClient).mockReturnValue({
      prefetchQuery,
    } as never);
    await expect(loadDashboardRoute(input)).resolves.toEqual({
      deferred: null,
      reads: null,
    });
    expect(prefetchQuery.mock.calls[0]![0].queryKey).toContain("d1");
    await expect(
      loadDashboardRoute({ ...input, userId: undefined }),
    ).resolves.toEqual({ deferred: null, reads: null });
  });

  it("hands the SSR config and streamed reads to the page", async () => {
    vi.stubGlobal("window", undefined);
    const reads = { k: Promise.resolve(null) };
    vi.mocked(loadCustomDashboardPage).mockResolvedValue({
      detail: '{"dashboard":{"id":"d1"}}',
      reads,
    } as never);
    const ssr = await loadDashboardRoute(input);
    await expect(ssr.deferred).resolves.toEqual({ dashboard: { id: "d1" } });
    expect(ssr.reads).toBe(reads);

    vi.mocked(loadCustomDashboardPage).mockResolvedValue({
      detail: "{not json",
      reads: {},
    } as never);
    await expect(
      (await loadDashboardRoute(input)).deferred,
    ).resolves.toBeNull();
    vi.mocked(loadCustomDashboardPage).mockRejectedValue(new Error("down"));
    const failed = await loadDashboardRoute(input);
    await expect(failed.deferred).resolves.toBeNull();
    expect(failed.reads).toBeNull();
  });
});
