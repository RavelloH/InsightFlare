import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  QueryClient,
  type QueryKey,
  QueryObserver,
} from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  refreshPreferenceKey,
  useAutoRefreshTimer,
} from "@/components/dashboard/custom-dashboards/auto-refresh-control";
import {
  activeDashboardRefreshQueries,
  isDashboardRefreshQuery,
  parseRefreshInterval,
  refetchUnchangedDashboardQueries,
  refreshQueryIdentity,
  refreshSelection,
  type RefreshSnapshot,
  withRefreshPlaceholder,
} from "@/components/dashboard/custom-dashboards/auto-refresh-state";
import { resolveTimeWindow } from "@/lib/dashboard/query-state";

describe("dashboard auto refresh timer", () => {
  let root: Root;
  let host: HTMLDivElement;
  let timer: ReturnType<typeof useAutoRefreshTimer>;
  let hidden: boolean;
  let paused: boolean;
  let busy: boolean;
  const refresh = vi.fn(() => true);
  const key = refreshPreferenceKey("u", "d");
  const otherKey = refreshPreferenceKey("u", "other");
  function Probe({ storageKey = key }: { storageKey?: string }) {
    timer = useAutoRefreshTimer({
      storageKey,
      paused,
      busy,
      onRefresh: refresh,
    });
    return null;
  }
  async function render(storageKey = key) {
    await act(async () => {
      root.render(<Probe storageKey={storageKey} />);
    });
  }
  async function tick(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    refresh.mockReset().mockReturnValue(true);
    hidden = paused = busy = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    window.localStorage.removeItem(key);
    window.localStorage.removeItem(otherKey);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    window.localStorage.removeItem(key);
    window.localStorage.removeItem(otherKey);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  it("defaults off, supports manual refresh, and validates persisted intervals", async () => {
    await render();
    expect(timer.interval).toBe(0);
    await tick(60_000);
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => {
      timer.refresh();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(parseRefreshInterval("13")).toBe(0);
    expect(parseRefreshInterval("300")).toBe(300);
    expect(parseRefreshInterval(null)).toBe(0);
  });
  it("counts down, refreshes once, restarts and persists per dashboard", async () => {
    await render();
    await act(async () => {
      timer.choose(30);
    });
    expect(timer.remaining).toBe(30);
    await tick(29_000);
    expect(timer.remaining).toBe(1);
    expect(refresh).not.toHaveBeenCalled();
    await tick(1000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(timer.remaining).toBe(30);
    expect(window.localStorage.getItem(key)).toBe("30");
    await render(otherKey);
    expect(timer.interval).toBe(0);
    await render();
    expect(timer.interval).toBe(30);
    await act(async () => {
      timer.choose(0);
    });
    await tick(30_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
  it("skips hidden tabs and catches up once without replaying missed rounds", async () => {
    await render();
    await act(async () => {
      timer.choose(30);
    });
    hidden = true;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(timer.visible).toBe(false);
    await tick(180_000);
    expect(refresh).not.toHaveBeenCalled();
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(timer.remaining).toBe(30);
  });
  it("pauses during editing and waits for busy or rejected rounds", async () => {
    await render();
    await act(async () => {
      timer.choose(30);
    });
    paused = true;
    await render();
    await tick(60_000);
    expect(refresh).not.toHaveBeenCalled();
    busy = true;
    paused = false;
    await render();
    expect(timer.remaining).toBe(0);
    await tick(10_000);
    expect(refresh).not.toHaveBeenCalled();
    busy = false;
    refresh.mockReturnValueOnce(false);
    await render();
    await tick(1000);
    expect(timer.remaining).toBe(0);
    await tick(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(timer.remaining).toBe(30);
  });
});

describe("dashboard refresh query scope", () => {
  const key = (from: number, to: number, filter = "a", site = "s") =>
    [
      "custom-dashboard",
      "site-overview",
      site,
      from,
      to,
      "hour",
      "UTC",
      filter,
    ] as const;
  it("keeps source and filter identity and excludes metadata and sockets", () => {
    expect(refreshQueryIdentity(key(10, 20))).toBe(
      refreshQueryIdentity(key(11, 21)),
    );
    expect(refreshQueryIdentity(key(10, 20))).not.toBe(
      refreshQueryIdentity(key(11, 21, "b")),
    );
    expect(refreshQueryIdentity(key(10, 20))).not.toBe(
      refreshQueryIdentity(key(11, 21, "a", "other")),
    );
    for (const queryKey of [
      ["custom-dashboard", "site-goals"],
      ["custom-dashboard", "sites"],
      ["custom-dashboards", "u"],
      ["realtime", "s"],
    ]) {
      expect(isDashboardRefreshQuery({ queryKey })).toBe(false);
    }
    expect(
      isDashboardRefreshQuery({ queryKey: ["dashboard", "team-dashboard"] }),
    ).toBe(true);
  });
  it("preserves selection only for rolling bounds, not fixed windows or different filters", () => {
    const first = resolveTimeWindow("today", 1_800_000_000_000, {
      timeZone: "UTC",
    });
    const next = { ...first, to: first.to + 30_000 };
    expect(refreshSelection(first, "a")).toBe(refreshSelection(next, "a"));
    expect(refreshSelection(first, "a")).not.toBe(refreshSelection(next, "b"));
    expect(refreshSelection({ ...first, preset: "custom" }, "a")).not.toBe(
      refreshSelection({ ...next, preset: "custom" }, "a"),
    );
  });
  it("refetches only previously active unchanged data keys", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    const old = key(10, 20);
    const fixed = key(100, 200, "fixed");
    const next = key(11, 21);
    const config = ["custom-dashboards", "u", "detail", "d"];
    const reads = new Map<string, ReturnType<typeof vi.fn>>();
    function observe(queryKey: QueryKey) {
      const read = vi.fn(async () => "new");
      reads.set(JSON.stringify(queryKey), read);
      client.setQueryData(queryKey, "old", { updatedAt: 1 });
      const observer = new QueryObserver(client, { queryKey, queryFn: read });
      return observer.subscribe(() => {});
    }
    const stopOld = observe(old);
    const stopFixed = observe(fixed);
    const stopConfig = observe(config);
    const previous = activeDashboardRefreshQueries(client);
    const snapshot: RefreshSnapshot = {
      at: Date.now(),
      selection: "a",
      previous: new Map(previous.map((q) => [q.queryHash, q])),
    };
    stopOld();
    const stopNext = observe(next);
    try {
      await refetchUnchangedDashboardQueries(client, snapshot);
      expect(reads.get(JSON.stringify(fixed))).toHaveBeenCalledTimes(1);
      expect(reads.get(JSON.stringify(old))).not.toHaveBeenCalled();
      expect(reads.get(JSON.stringify(next))).not.toHaveBeenCalled();
      expect(reads.get(JSON.stringify(config))).not.toHaveBeenCalled();
    } finally {
      stopFixed();
      stopConfig();
      stopNext();
      client.clear();
    }
  });
  it("uses display-only previous data without seeding changed cache keys or mixing filters", () => {
    const client = new QueryClient();
    const old = key(10, 20);
    const next = key(11, 21);
    client.setQueryData(old, { value: 42 });
    const query = client.getQueryCache().find({ queryKey: old })!;
    const snapshot: RefreshSnapshot = {
      at: Date.now(),
      selection: "a",
      previous: new Map([[query.queryHash, query]]),
    };
    const options = { queryKey: next, placeholderData: undefined as unknown };
    const wrapped = withRefreshPlaceholder(options, snapshot);
    const placeholder = wrapped.placeholderData as (
      data?: unknown,
      query?: unknown,
    ) => unknown;
    expect(placeholder({ value: 42 }, query)).toEqual({ value: 42 });
    expect(placeholder()).toEqual({ value: 42 });
    expect(client.getQueryData(next)).toBeUndefined();
    const unrelated = withRefreshPlaceholder(
      { ...options, queryKey: key(1_000_000, 2_000_000) },
      snapshot,
    );
    expect((unrelated.placeholderData as () => unknown)()).toBeUndefined();
    expect(
      withRefreshPlaceholder(
        { ...options, queryKey: key(11, 21, "b") },
        snapshot,
      ).placeholderData,
    ).toBeUndefined();
    client.clear();
  });
});
