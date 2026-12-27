import { act, createElement, type ReactNode, useEffect } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DashboardQueryProvider,
  useDashboardDeferredReadTransport,
  useDashboardQuery,
  useDashboardQueryControls,
  useDashboardQueryReady,
  useDashboardScopePreference,
  useDashboardTimeQuery,
  useDashboardTimeWindow,
  useDashboardTimeZone,
} from "@/components/dashboard/shell/dashboard-query-provider";
import {
  isLiveListWindow,
  resolveListRefreshWindow,
  useListActivityRefresh,
  useLiveListRegistration,
} from "@/components/dashboard/site-pages/common/use-dashboard-query";
import { TimeZoneProvider } from "@/components/time-zone-provider";
import {
  openingFilter,
  parseBindingFilter,
} from "@/lib/custom-dashboards/query/effective-filters";
import { replaceUrlWithoutNavigation } from "@/lib/dashboard/client/history";
import {
  resolveTimeWindow,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import {
  attachFilterScopePreference,
  filterScopePreferenceFromDocument,
  formatFilterDsl,
} from "@/lib/filter-contract";
import { getLiveListStatus, type LiveListStatus } from "@/lib/realtime/client";
function Probe() {
  const { filters, scopePreference } = useDashboardQuery();
  return createElement(
    "span",
    null,
    `${filters.root ? "filtered" : "empty"}:${scopePreference}`,
  );
}
function App({ children }: { children: ReactNode }) {
  return (
    <TimeZoneProvider>
      <DashboardQueryProvider initialScopePreference="visitor">
        {children}
      </DashboardQueryProvider>
    </TimeZoneProvider>
  );
}
function ScopeApp({ scopeKey }: { scopeKey: string }) {
  return (
    <TimeZoneProvider>
      <DashboardQueryProvider scopeKey={scopeKey}>
        <Probe />
      </DashboardQueryProvider>
    </TimeZoneProvider>
  );
}
function WindowProbe() {
  const { window } = useDashboardQuery();
  return <span>{window.to}</span>;
}
function WindowApp({ initialWindow }: { initialWindow: TimeWindow }) {
  return (
    <TimeZoneProvider>
      <DashboardQueryProvider initialWindow={initialWindow}>
        <WindowProbe />
      </DashboardQueryProvider>
    </TimeZoneProvider>
  );
}
describe("DashboardQueryProvider", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    window.history.replaceState(
      null,
      "",
      "/zh/app/team/site/pages?scope=visitor&filter%5Bpage.path%5D=%2Fdocs",
    );
  });

  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
  });

  it("retires an initial handoff after changing the global filter but not opening a detail drawer", async () => {
    const reads = { read: Promise.resolve({ value: { ok: true } }) };
    let transport: ReturnType<typeof useDashboardDeferredReadTransport>;
    function ReadProbe() {
      transport = useDashboardDeferredReadTransport(reads);
      return null;
    }
    await act(async () => {
      root = createRoot(container);
      root.render(
        <App>
          <ReadProbe />
        </App>,
      );
    });
    const initial = transport!;
    expect(initial).toBeTypeOf("function");
    await act(async () =>
      replaceUrlWithoutNavigation(
        "/zh/app/team/site/pages?scope=visitor&filter%5Bpage.path%5D=%2Fdocs&detail=abc",
      ),
    );
    expect(transport!).toBe(initial);
    await act(async () =>
      replaceUrlWithoutNavigation(
        "/zh/app/team/site/pages?scope=visitor&filter%5Bpage.path%5D=%2Fother",
      ),
    );
    expect(transport!).toBeUndefined();
    await act(async () =>
      replaceUrlWithoutNavigation(
        "/zh/app/team/site/pages?scope=visitor&filter%5Bpage.path%5D=%2Fdocs",
      ),
    );
    expect(transport!).toBeUndefined();
  });
  it("shows the window of an opened dashboard until the next page or range", async () => {
    const now = Date.now();
    const zone = { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    const shell = resolveTimeWindow("30d", now, zone);
    const opened = resolveTimeWindow("7d", now - 180_000, {
      ...zone,
      interval: "hour",
    });
    let query: ReturnType<typeof useDashboardQuery>;
    let controls: ReturnType<typeof useDashboardQueryControls>;
    function AdoptProbe() {
      query = useDashboardQuery();
      controls = useDashboardQueryControls();
      return null;
    }
    root = createRoot(container);
    const render = (initialWindow: TimeWindow) =>
      act(async () =>
        root.render(
          <TimeZoneProvider>
            <DashboardQueryProvider initialWindow={initialWindow}>
              <AdoptProbe />
            </DashboardQueryProvider>
          </TimeZoneProvider>,
        ),
      );
    await render(shell);
    expect(query!.window).toEqual(shell);
    await act(async () => controls.adoptWindow(opened));
    expect(query!.window).toEqual(opened);
    expect(query!.range).toBe("7d");
    // Choosing a range reads up to now again.
    await act(async () => controls.setRange("24h"));
    expect(query!.window.preset).toBe("24h");
    // Bounds of a custom range that is no longer shown do not get in the way.
    await act(async () =>
      controls.setCustomRange({ from: now - 90_000_000, to: now - 3_600_000 }),
    );
    expect(query!.window.preset).toBe("custom");
    await act(async () => controls.adoptWindow(opened));
    expect(query!.window).toEqual(opened);
    // Back to the range of the dashboard by hand: no longer the older window.
    await act(async () =>
      controls.setCustomRange({ from: now - 90_000_000, to: now - 3_600_000 }),
    );
    await act(async () => controls.setRange("7d"));
    expect(query!.window.preset).toBe("7d");
    expect(query!.window.to).toBeGreaterThan(opened.to);
    await act(async () => controls.adoptWindow(opened));
    const next = resolveTimeWindow("7d", now, { ...zone, interval: "hour" });
    await render(next);
    expect(query!.window).toEqual(next);
  });
  it.each([
    'geo.country in ["US", "JP", "DE"]',
    'NOT (page.path eq "/en/") AND (geo.country eq "US" OR client.browser eq "Edge")',
    'page.path startsWith "/en/" AND session.views gte 2',
    'event.name eq "Sign Up" AND event.payload("/plan") eq "Pro"',
    'geo.country eq "US" AND geo.country eq "US"',
    "",
  ])("shows a saved filter as the server reads it ahead: %s", async (dsl) => {
    let query: ReturnType<typeof useDashboardQuery>;
    let controls: ReturnType<typeof useDashboardQueryControls>;
    function FilterProbe() {
      query = useDashboardQuery();
      controls = useDashboardQueryControls();
      return null;
    }
    window.history.replaceState(null, "", "/zh/app/dashboards/d1");
    root = createRoot(container);
    await act(async () =>
      root.render(
        <App>
          <FilterProbe />
        </App>,
      ),
    );
    await act(async () =>
      controls.setUiFilters(
        attachFilterScopePreference(parseBindingFilter(dsl)!, "session"),
        dsl,
      ),
    );
    expect(formatFilterDsl(query!.filters)).toBe(
      openingFilter({ filterDsl: dsl, scopePreference: "session" })!.filterDsl,
    );
  });
  it("does not re-adopt cached SSR reads after leaving and returning to a page", async () => {
    const reads = { read: Promise.resolve({ value: { ok: true } }) };
    const freshReads = { read: Promise.resolve({ value: { ok: true } }) };
    let transport: ReturnType<typeof useDashboardDeferredReadTransport>;
    function ReadProbe({ data }: { data: typeof reads | null }) {
      transport = useDashboardDeferredReadTransport(data);
      return null;
    }
    await act(async () => {
      root = createRoot(container);
      root.render(
        <App>
          <ReadProbe data={reads} />
        </App>,
      );
    });
    expect(transport!).toBeTypeOf("function");
    await act(async () => root.render(<App>{null}</App>));
    await act(async () =>
      root.render(
        <App>
          <ReadProbe data={reads} />
        </App>,
      ),
    );
    expect(transport!).toBeUndefined();
    await act(async () =>
      root.render(
        <App>
          <ReadProbe data={freshReads} />
        </App>,
      ),
    );
    expect(transport!).toBeTypeOf("function");
    await act(async () =>
      root.render(
        <App>
          <ReadProbe data={null} />
        </App>,
      ),
    );
    await act(async () =>
      root.render(
        <App>
          <ReadProbe data={freshReads} />
        </App>,
      ),
    );
    expect(transport!).toBeUndefined();
  });
  it("never enables the old site's query with the destination filter during navigation", async () => {
    const seen: Array<{ site: string; scope: string; filtered: boolean }> = [];
    function ReadProbe({ site }: { site: string }) {
      const { queryReady, filters, scopePreference } = useDashboardQuery();
      useEffect(() => {
        if (queryReady)
          seen.push({ site, scope: scopePreference, filtered: !!filters.root });
      }, [site, queryReady, filters, scopePreference]);
      return null;
    }
    function NavigationApp({
      site,
      pending,
    }: {
      site: string;
      pending: boolean;
    }) {
      return (
        <TimeZoneProvider>
          <DashboardQueryProvider scopeKey={site} navigationPending={pending}>
            <ReadProbe site={site} />
          </DashboardQueryProvider>
        </TimeZoneProvider>
      );
    }
    await act(async () => {
      root = createRoot(container);
      root.render(<NavigationApp site="old" pending={false} />);
    });
    expect(seen.at(-1)).toEqual({
      site: "old",
      scope: "visitor",
      filtered: true,
    });
    await act(async () => {
      root.render(<NavigationApp site="old" pending />);
      replaceUrlWithoutNavigation("/zh/app/team/new/pages");
    });
    expect(seen.every((row) => row.site !== "old" || row.filtered)).toBe(true);
    await act(async () =>
      root.render(<NavigationApp site="new" pending={false} />),
    );
    expect(seen.filter((row) => row.site === "new")).toEqual([
      { site: "new", scope: "auto", filtered: false },
    ]);
  });
  it("synchronizes URL filters before a newly mounted observer can read them", async () => {
    const seen: Array<{ scope: string; filtered: boolean }> = [];
    function ReadProbe() {
      const { queryReady, filters, scopePreference } = useDashboardQuery();
      useEffect(() => {
        if (queryReady)
          seen.push({ scope: scopePreference, filtered: !!filters.root });
      }, [queryReady, filters, scopePreference]);
      return null;
    }
    await act(async () => {
      root = createRoot(container);
      root.render(
        <App>
          <ReadProbe />
        </App>,
      );
    });
    expect(seen.at(-1)).toEqual({ scope: "visitor", filtered: true });
    await act(async () =>
      replaceUrlWithoutNavigation("/zh/app/team/site/pages"),
    );
    expect(seen.slice(1)).toEqual([{ scope: "auto", filtered: false }]);
  });
  it("isolates editable DSL and filters from unrelated read-only subscribers", async () => {
    const counts = {
      query: 0,
      window: 0,
      zone: 0,
      ready: 0,
      time: 0,
      scope: 0,
      controls: 0,
    };
    let controls!: ReturnType<typeof useDashboardQueryControls>;
    let query!: ReturnType<typeof useDashboardQuery>;
    function QueryProbe() {
      query = useDashboardQuery();
      counts.query++;
      return null;
    }
    function TimeProbe() {
      useDashboardTimeQuery();
      counts.time++;
      return null;
    }
    function WindowOnly() {
      useDashboardTimeWindow();
      counts.window++;
      return null;
    }
    function ZoneOnly() {
      useDashboardTimeZone();
      counts.zone++;
      return null;
    }
    function ReadyOnly() {
      useDashboardQueryReady();
      counts.ready++;
      return null;
    }
    function ScopeOnly() {
      useDashboardScopePreference();
      counts.scope++;
      return null;
    }
    function Controls() {
      controls = useDashboardQueryControls();
      counts.controls++;
      return null;
    }
    await act(async () => {
      root = createRoot(container);
      root.render(
        <App>
          <QueryProbe />
          <TimeProbe />
          <WindowOnly />
          <ZoneOnly />
          <ReadyOnly />
          <ScopeOnly />
          <Controls />
        </App>,
      );
    });
    expect(query.filters.root).toBeTruthy();
    const initial = { ...counts };
    const firstQuery = query;
    await act(async () =>
      controls.setUiFilters(controls.uiFilters, "page.path = /docs"),
    );
    expect(controls.uiFilterDsl).toBe("page.path = /docs");
    expect(query).toBe(firstQuery);
    expect(counts).toEqual({ ...initial, controls: initial.controls + 1 });
    const afterDsl = { ...counts };
    await act(async () => controls.clearUiFilters());
    expect(query.filters.root).toBeFalsy();
    expect(counts.query).toBeGreaterThan(afterDsl.query);
    expect(counts.window).toBe(afterDsl.window);
    expect(counts.time).toBe(afterDsl.time);
    expect(counts.ready).toBe(afterDsl.ready);
    expect(counts.zone).toBe(afterDsl.zone);
    const afterClear = { ...counts };
    const nextRange = query.range === "30d" ? "7d" : "30d";
    await act(async () => controls.setRange(nextRange));
    expect(query.range).toBe(nextRange);
    expect(counts.window).toBeGreaterThan(afterClear.window);
    expect(counts.time).toBeGreaterThan(afterClear.time);
    expect(counts.zone).toBe(afterClear.zone);
    expect(counts.ready).toBe(afterClear.ready);
    expect(counts.scope).toBe(afterClear.scope);
  });

  it("reuses the updated server window on a later route without remounting the provider", async () => {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const first = resolveTimeWindow("7d", Date.UTC(2026, 10, 25, 0), {
      timeZone,
    });
    const second = resolveTimeWindow("7d", Date.UTC(2026, 10, 25, 1), {
      timeZone,
      interval: first.interval,
    });
    expect(first.to).not.toBe(second.to);
    await act(async () => {
      root = createRoot(container);
      root.render(<WindowApp initialWindow={first} />);
    });
    expect(container.textContent).toBe(String(first.to));
    await act(async () => root.render(<WindowApp initialWindow={second} />));
    expect(container.textContent).toBe(String(second.to));
  });

  it("advances all report consumers on explicit refresh, retires SSR transport, and ignores old refreshes after a route change", async () => {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(minute + 1000);
    try {
      const initialWindow = resolveTimeWindow("7d", minute, { timeZone });
      const reads = { read: Promise.resolve({ value: { ok: true } }) };
      let controls!: ReturnType<typeof useDashboardQueryControls>;
      let transport: ReturnType<typeof useDashboardDeferredReadTransport>;
      let observed!: TimeWindow;
      function RefreshProbe() {
        controls = useDashboardQueryControls();
        observed = useDashboardTimeWindow();
        transport = useDashboardDeferredReadTransport(reads);
        return null;
      }
      const render = (scopeKey: string, window: TimeWindow) => (
        <TimeZoneProvider>
          <DashboardQueryProvider scopeKey={scopeKey} initialWindow={window}>
            <RefreshProbe />
            <WindowProbe />
          </DashboardQueryProvider>
        </TimeZoneProvider>
      );
      await act(async () => {
        root = createRoot(container);
        root.render(render("site-a", initialWindow));
      });
      expect(controls.queryReady).toBe(true);
      expect(observed).toEqual(initialWindow);
      expect(transport!).toBeTypeOf("function");
      clock.mockReturnValue(minute + 2000);
      await act(async () => controls.refreshWindow());
      expect(observed).toEqual({ ...initialWindow, to: minute + 2000 });
      expect(container.textContent).toBe(String(minute + 2000));
      expect(transport!).toBeUndefined();
      const refreshed = observed;
      clock.mockReturnValue(minute + 1500);
      await act(async () => controls.refreshWindow());
      expect(observed).toBe(refreshed);
      const next = resolveTimeWindow("7d", minute + 60_000, {
        timeZone,
        interval: initialWindow.interval,
      });
      await act(async () => root.render(render("site-b", next)));
      expect(observed).toEqual(next);
      await act(async () => root.render(render("site-a", initialWindow)));
      expect(observed).toEqual(initialWindow);
    } finally {
      clock.mockRestore();
    }
  });
  it("does not enable a request with a stale SSR time zone", async () => {
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const staleZone = browserZone === "Asia/Tokyo" ? "UTC" : "Asia/Tokyo";
    const initialWindow = resolveTimeWindow("7d", Date.UTC(2026, 10, 25), {
      timeZone: staleZone,
    });
    const requested: string[] = [];
    function ReadyProbe() {
      const { window, queryReady } = useDashboardQuery();
      useEffect(() => {
        if (queryReady) requested.push(window.timeZone);
      }, [queryReady, window.timeZone]);
      return <span>{window.timeZone}</span>;
    }
    const app = (
      <TimeZoneProvider>
        <DashboardQueryProvider initialWindow={initialWindow}>
          <ReadyProbe />
        </DashboardQueryProvider>
      </TimeZoneProvider>
    );
    container.innerHTML = renderToString(app);
    await act(async () => {
      root = hydrateRoot(container, app);
    });
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.every((zone) => zone !== staleZone)).toBe(true);
    expect(requested.at(-1)).toBe(browserZone);
  });

  it("hydrates the initial filter document from the browser URL", async () => {
    container.innerHTML = renderToString(createElement(App, null, <Probe />));

    await act(async () => {
      root = hydrateRoot(container, createElement(App, null, <Probe />));
      await Promise.resolve();
    });

    expect(container.textContent).toBe("filtered:visitor");
  });

  it("keeps the non-enumerable request scope in sync when the URL changes only scope", async () => {
    const seen: Array<{ scope: string; filterScope: string | undefined }> = [];
    function ScopeProbe() {
      const { filters, scopePreference, queryReady } = useDashboardQuery();
      useEffect(() => {
        if (queryReady)
          seen.push({
            scope: scopePreference,
            filterScope: filterScopePreferenceFromDocument(filters),
          });
      }, [filters, scopePreference, queryReady]);
      return <span>{scopePreference}</span>;
    }
    await act(async () => {
      root = createRoot(container);
      root.render(
        <App>
          <ScopeProbe />
        </App>,
      );
    });
    expect(seen.at(-1)).toEqual({ scope: "visitor", filterScope: "visitor" });
    await act(async () =>
      replaceUrlWithoutNavigation(
        "/zh/app/team/site/pages?scope=session&filter%5Bpage.path%5D=%2Fdocs",
      ),
    );
    expect(seen.at(-1)).toEqual({ scope: "session", filterScope: "session" });
    await act(async () =>
      replaceUrlWithoutNavigation(
        "/zh/app/team/site/pages?filter%5Bpage.path%5D=%2Fdocs",
      ),
    );
    expect(seen.at(-1)).toEqual({ scope: "auto", filterScope: "auto" });
  });

  it("clears a scope-only URL and falls back to Auto", async () => {
    window.history.replaceState(
      null,
      "",
      "/zh/app/team/site/pages?scope=visitor",
    );

    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ScopeApp, { scopeKey: "site-id" }));
      await Promise.resolve();
    });

    expect(window.location.search).toBe("");
    expect(container.textContent).toBe("empty:auto");
  });

  it("keeps URL filters when the initial site scope resolves", async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ScopeApp, { scopeKey: "" }));
      await Promise.resolve();
    });
    expect(container.textContent).toBe("filtered:visitor");

    await act(async () => {
      root.render(createElement(ScopeApp, { scopeKey: "site-id" }));
      await Promise.resolve();
    });

    expect(container.textContent).toBe("filtered:visitor");
  });
});

describe("live list registration", () => {
  it("registers only eligible lists and cleans up on status, site and mount changes", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    function Probe({
      siteId,
      status,
    }: {
      siteId: string;
      status: LiveListStatus | null;
    }) {
      useLiveListRegistration(siteId, status);
      return null;
    }
    const render = (siteId: string, status: LiveListStatus | null) =>
      act(async () => root.render(<Probe siteId={siteId} status={status} />));
    try {
      await render("", "live");
      expect(getLiveListStatus("")).toBeNull();
      await render("registration-a", null);
      expect(getLiveListStatus("registration-a")).toBeNull();
      await render("registration-a", "live");
      expect(getLiveListStatus("registration-a")).toBe("live");
      await render("registration-a", "search");
      expect(getLiveListStatus("registration-a")).toBe("search");
      await render("registration-b", "live");
      expect(getLiveListStatus("registration-a")).toBeNull();
      expect(getLiveListStatus("registration-b")).toBe("live");
      await render("registration-b", null);
      expect(getLiveListStatus("registration-b")).toBeNull();
      await render("registration-b", "live");
    } finally {
      await act(async () => root.unmount());
    }
    expect(getLiveListStatus("registration-b")).toBeNull();
  });
});
describe("live list refresh", () => {
  const now = Date.UTC(2026, 10, 27, 12, 0, 0);
  const base = resolveTimeWindow("30d", now - 120_000, { timeZone: "UTC" });
  const target = resolveTimeWindow("30d", now, {
    timeZone: "UTC",
    interval: base.interval,
  });
  const key = (window: TimeWindow) => [
    "live-list-test",
    window.from,
    window.to,
  ];
  type Page = { name: string };
  it("advances rolling time windows and disables completed custom or yesterday windows", () => {
    expect(resolveListRefreshWindow(base, now)).toEqual(target);
    expect(isLiveListWindow(base, now)).toBe(true);
    expect(isLiveListWindow({ ...base, preset: "yesterday" }, now)).toBe(false);
    const custom = { ...base, preset: "custom" as const, to: now - 1 };
    expect(isLiveListWindow(custom, now)).toBe(false);
    expect(resolveListRefreshWindow(custom, now)).toBe(custom);
    expect(isLiveListWindow({ ...custom, to: now + 1000 }, now)).toBe(true);
  });

  it("replaces only the new first page, preserves old data on failure, and ignores an obsolete request", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const original = {
      pages: [{ name: "old-first" }, { name: "old-second" }],
      pageParams: [null, "cursor"],
    };
    client.setQueryData(key(base), original);
    const fetchFirstPage =
      vi.fn<(window: TimeWindow, signal: AbortSignal) => Promise<Page>>();
    const onSuccess = vi.fn();
    let state: ReturnType<typeof useListActivityRefresh<Page>>;
    function Probe({
      generation,
      enabled,
    }: {
      generation: string;
      enabled: boolean;
    }) {
      state = useListActivityRefresh<Page>({
        generation,
        enabled,
        baseWindow: base,
        queryKey: key,
        fetchFirstPage,
        onSuccess,
      });
      return (
        <span>
          {String(state.refreshing)}:{String(state.refreshError)}
        </span>
      );
    }
    const render = (generation: string, enabled = true) =>
      act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <Probe generation={generation} enabled={enabled} />
          </QueryClientProvider>,
        ),
      );
    try {
      await render("a");
      fetchFirstPage.mockRejectedValueOnce(new Error("offline"));
      await act(async () => {
        await state.refresh();
      });
      expect(state!.refreshError).toBe(true);
      expect(client.getQueryData(key(base))).toEqual(original);
      expect(onSuccess).not.toHaveBeenCalled();

      fetchFirstPage.mockResolvedValueOnce({ name: "new" });
      await act(async () => {
        await state.refresh();
      });
      expect(state!.window).toEqual(target);
      expect(client.getQueryData(key(target))).toEqual({
        pages: [{ name: "new" }],
        pageParams: [null],
      });
      expect(client.getQueryData(key(base))).toEqual(original);
      expect(fetchFirstPage).toHaveBeenLastCalledWith(
        target,
        expect.any(AbortSignal),
      );
      expect(onSuccess).toHaveBeenCalledTimes(1);

      let finish!: (page: Page) => void;
      fetchFirstPage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      let pending!: Promise<void>;
      await act(async () => {
        pending = state.refresh();
        await Promise.resolve();
      });
      expect(state!.refreshing).toBe(true);
      const signal = fetchFirstPage.mock.calls.at(-1)![1];
      await render("b");
      expect(signal.aborted).toBe(true);
      await act(async () => {
        finish({ name: "obsolete" });
        await pending;
      });
      expect(client.getQueryData(key(target))).toEqual({
        pages: [{ name: "new" }],
        pageParams: [null],
      });
      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(state!.window).toEqual(base);
    } finally {
      await act(async () => root.unmount());
      client.clear();
      host.remove();
      clock.mockRestore();
    }
  });
});
