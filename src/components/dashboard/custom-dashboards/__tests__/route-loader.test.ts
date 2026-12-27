import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getBrowserQueryClient } from "@/components/query-client-provider";
import { loadCustomDashboardPage } from "@/lib/custom-dashboards/route-data";
import {
  currentDashboardOpening,
  loadDashboardRoute,
  showDashboard,
  startDashboardOpening,
} from "@/lib/custom-dashboards/route-loader";

vi.mock("@/lib/custom-dashboards/route-data", () => ({
  loadCustomDashboardPage: vi.fn(),
}));
vi.mock("@/components/query-client-provider", () => ({
  getBrowserQueryClient: vi.fn(),
}));

const input = { userId: "u1", dashboardId: "d1", search: "" };
const window = { from: 1, to: 2, preset: "7d", interval: "day" };
const reads = { k: Promise.resolve(null) };
const page = {
  detail: '{"dashboard":{"id":"d1","revision":3}}',
  window,
  reads,
};
const open = (dashboardId: string | null, extra: object = {}) =>
  startDashboardOpening({
    matches: dashboardId
      ? [
          { routeId: "/$locale/app", params: {} },
          {
            routeId: "/$locale/app/dashboards/$dashboardId",
            params: { dashboardId },
          },
        ]
      : [{ routeId: "/$locale/app", params: {} }],
    search: "",
    preload: false,
    ...extra,
  });
const lastSignal = () =>
  (
    vi.mocked(loadCustomDashboardPage).mock.calls.at(-1)![0] as never as {
      signal: AbortSignal;
    }
  ).signal;

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient();
  vi.mocked(getBrowserQueryClient).mockReturnValue(client);
  vi.mocked(loadCustomDashboardPage).mockResolvedValue(page as never);
});
afterEach(() => {
  open(null);
  client.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("dashboard route loader", () => {
  it("prefetches the config on client navigation", async () => {
    const prefetch = vi
      .spyOn(client, "prefetchQuery")
      .mockResolvedValue(undefined);
    await expect(loadDashboardRoute(input)).resolves.toEqual({ opening: null });
    expect(prefetch.mock.calls[0]![0].queryKey).toContain("d1");
    await expect(
      loadDashboardRoute({ ...input, userId: undefined }),
    ).resolves.toEqual({ opening: null });
    expect(prefetch).toHaveBeenCalledTimes(1);
  });

  it("hands the SSR config and streamed reads to the page", async () => {
    vi.stubGlobal("window", undefined);
    const ssr = (await loadDashboardRoute(input)).opening!;
    await expect(ssr.deferred).resolves.toEqual({
      dashboard: { id: "d1", revision: 3 },
    });
    await expect(ssr.reads).resolves.toEqual({ revision: 3, window, reads });

    vi.mocked(loadCustomDashboardPage).mockResolvedValue({
      ...page,
      detail: "{not json",
    } as never);
    const broken = (await loadDashboardRoute(input)).opening!;
    await expect(broken.deferred).resolves.toBeNull();
    await expect(broken.reads).resolves.toBeNull();
    vi.mocked(loadCustomDashboardPage).mockRejectedValue(new Error("down"));
    const failed = (await loadDashboardRoute(input)).opening!;
    await expect(failed.deferred).resolves.toBeNull();
    await expect(failed.reads).resolves.toBeNull();
  });
});

describe("opening a dashboard", () => {
  it("reads the page during SSR, where the route joins it", () => {
    vi.stubGlobal("window", undefined);
    open("d1", { search: "?edit=1" });
    open(null);
    expect(vi.mocked(loadCustomDashboardPage).mock.calls).toEqual([
      [{ data: { dashboardId: "d1", search: "?edit=1" } }],
    ]);
  });

  it("starts the page read on a click and shares its config", async () => {
    open("d1", { preload: true });
    expect(loadCustomDashboardPage).not.toHaveBeenCalled();
    open("d1");
    expect(loadCustomDashboardPage).toHaveBeenCalledTimes(1);
    const opening = currentDashboardOpening("d1")!;
    expect(currentDashboardOpening("d2")).toBeNull();
    await expect(opening.reads).resolves.toEqual({
      revision: 3,
      window,
      reads,
    });
    const prefetch = vi
      .spyOn(client, "prefetchQuery")
      .mockResolvedValue(undefined);
    await loadDashboardRoute(input);
    expect(prefetch).toHaveBeenCalledTimes(1);
    expect(loadCustomDashboardPage).toHaveBeenCalledTimes(1);
  });

  it("falls back to the normal requests when the page read fails", async () => {
    vi.mocked(loadCustomDashboardPage).mockRejectedValue(new Error("offline"));
    open("d1");
    const opening = currentDashboardOpening("d1")!;
    await expect(opening.deferred).resolves.toBeNull();
    await expect(opening.reads).resolves.toBeNull();
  });

  it("gives up a page read that never answers", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(loadCustomDashboardPage).mockImplementation(
        ((input: { signal: AbortSignal }) =>
          new Promise((_, reject) =>
            input.signal.addEventListener("abort", () =>
              reject(new Error("aborted")),
            ),
          )) as never,
      );
      open("d1");
      const opening = currentDashboardOpening("d1")!;
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(opening.deferred).resolves.toBeNull();
      await expect(opening.reads).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not read again what the page shows or has just read", async () => {
    const hide = showDashboard("d1", null);
    open("d1");
    expect(loadCustomDashboardPage).not.toHaveBeenCalled();
    hide();
    const key = [
      "custom-dashboard",
      "canvas-card",
      "dashboard",
      "u1",
      "d1",
      "card",
    ];
    client.setQueryData(key, {});
    open("d1");
    expect(loadCustomDashboardPage).not.toHaveBeenCalled();
    client.setQueryData(key, {}, { updatedAt: Date.now() - 61_000 });
    open("d1");
    expect(loadCustomDashboardPage).toHaveBeenCalledTimes(1);
  });

  it("cancels the reads of a dashboard that is left before it shows", () => {
    open("d1");
    const first = lastSignal();
    open("d2");
    expect(first.aborted).toBe(true);
    expect(lastSignal().aborted).toBe(false);
    expect(currentDashboardOpening("d1")).toBeNull();
  });

  it("cancels the reads when the dashboard closes, not when it remounts", async () => {
    open("d1");
    const signal = lastSignal();
    const opening = currentDashboardOpening("d1");
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    showDashboard("d1", opening)();
    const hide = showDashboard("d1", opening);
    await settle();
    expect(signal.aborted).toBe(false);
    // Moving on leaves them to the page that still shows them.
    open("d2");
    expect(signal.aborted).toBe(false);
    hide();
    await settle();
    expect(signal.aborted).toBe(true);
    expect(currentDashboardOpening("d2")).not.toBeNull();
  });
});
