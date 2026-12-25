import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DashboardQueryProvider } from "@/components/dashboard/shell/dashboard-query-provider";
import {
  createRealtimeCardDataResolver,
  createRealtimeCardRevisionController,
  parseRealtimeCardFilters,
  RealtimeSummaryCardsSection,
} from "@/components/dashboard/site-pages/realtime/realtime-summary-cards-section";
import { AccountPreferencesProvider } from "@/components/time-zone-provider";
import * as geoLocation from "@/lib/analytics/geo-location";
import { getMessages } from "@/lib/i18n/messages";
import type { RealtimeVisit } from "@/lib/realtime/types";

vi.hoisted(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
});

vi.mock("@/lib/router", () => ({
  usePathname: () => "/dashboard/site-1/realtime",
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface TrackedVisitsResult {
  visits: RealtimeVisit[];
  reads: Record<string, number>;
}

function createTrackedVisits(): TrackedVisitsResult {
  const reads: Record<string, number> = {};
  const bump = (field: string) => {
    reads[field] = (reads[field] ?? 0) + 1;
  };

  const rawVisits = [
    {
      visitId: "v-1",
      sessionId: "s-1",
      visitorId: "u-1",
      startedAt: 1_000,
      lastActivityAt: 2_000,
      pathname: "/docs",
      title: "Docs Home",
      hostname: "docs.example.com",
      referrerHost: "google.com",
      referrerUrl: "https://google.com/search?q=insightflare",
      browser: "Chrome",
      osVersion: "macOS 15",
      deviceType: "desktop",
      language: "en-US",
      screenSize: "1920x1080",
      country: "US",
      regionCode: "CA",
      region: "US:CA:California",
      city: "US:CA:California:San Francisco",
      continent: "NA",
      timezone: "America/Los_Angeles",
      organization: "Example ISP",
    },
    {
      visitId: "v-2",
      sessionId: "s-1",
      visitorId: "u-1",
      startedAt: 3_000,
      lastActivityAt: 4_000,
      pathname: "/pricing",
      title: "Pricing",
      hostname: "docs.example.com",
      referrerHost: "",
      referrerUrl: "",
      browser: "Chrome",
      osVersion: "macOS 15",
      deviceType: "desktop",
      language: "en-US",
      screenSize: "1920x1080",
      country: "US",
      regionCode: "CA",
      region: "US:CA:California",
      city: "US:CA:California:San Francisco",
      continent: "NA",
      timezone: "America/Los_Angeles",
      organization: "Example ISP",
    },
  ];

  const trackedFields = [
    "pathname",
    "title",
    "hostname",
    "referrerHost",
    "referrerUrl",
    "browser",
    "osVersion",
    "deviceType",
    "language",
    "screenSize",
    "country",
    "region",
    "city",
    "continent",
    "timezone",
    "organization",
    "startedAt",
    "lastActivityAt",
  ] as const;

  const visits = rawVisits.map((raw) => {
    const visit: Record<string, unknown> = { ...raw };
    for (const field of trackedFields) {
      const value = raw[field];
      Object.defineProperty(visit, field, {
        enumerable: true,
        get() {
          bump(field);
          return value;
        },
      });
    }
    return visit as unknown as RealtimeVisit;
  });

  return { visits, reads };
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

async function flushRender(element: ReactElement) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <AccountPreferencesProvider>
          <DashboardQueryProvider>
            <LayerManagerProvider>
              <TooltipProvider>{element}</TooltipProvider>
            </LayerManagerProvider>
          </DashboardQueryProvider>
        </AccountPreferencesProvider>
      </QueryClientProvider>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("RealtimeSummaryCardsSection lazy per-tab resolution", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
    vi.restoreAllMocks();
  });

  it("defers hidden dimensions, session boundaries, and geo parsing until requested and memoizes within a generation", () => {
    const messages = getMessages("en");
    const parseGeoSpy = vi.spyOn(geoLocation, "parseGeoLocationValue");
    const { visits, reads } = createTrackedVisits();

    const resolver = createRealtimeCardDataResolver(visits, messages);
    expect(resolver.hasSourceChannel).toBe(false);
    expect(Object.keys(reads)).toHaveLength(0);
    expect(parseGeoSpy).not.toHaveBeenCalled();

    // Request only the 4 default active tabs
    const pathRows = resolver.getPageRows("path");
    const domainRows = resolver.getSourceRows("domain");
    const browserRows = resolver.getClientRows("browser");
    const countryRows = resolver.getGeoRows("country");

    expect(pathRows).toHaveLength(2);
    expect(domainRows).toHaveLength(2);
    expect(browserRows).toEqual([
      { label: "Chrome", views: 2, sessions: 1, visitors: 1 },
    ]);
    expect(countryRows).toEqual([
      { label: "US", views: 2, sessions: 1, visitors: 1 },
    ]);

    // Hidden dimensions, session boundaries, and geo parsing were never touched
    expect(reads.title).toBeUndefined();
    expect(reads.hostname).toBeUndefined();
    expect(reads.referrerUrl).toBeUndefined();
    expect(reads.osVersion).toBeUndefined();
    expect(reads.deviceType).toBeUndefined();
    expect(reads.language).toBeUndefined();
    expect(reads.screenSize).toBeUndefined();
    expect(reads.region).toBeUndefined();
    expect(reads.city).toBeUndefined();
    expect(reads.continent).toBeUndefined();
    expect(reads.timezone).toBeUndefined();
    expect(reads.organization).toBeUndefined();
    expect(reads.startedAt).toBeUndefined();
    expect(reads.lastActivityAt).toBeUndefined();
    expect(parseGeoSpy).not.toHaveBeenCalled();

    // Memoized within same generation
    const pathReadsBefore = reads.pathname;
    expect(resolver.getPageRows("path")).toBe(pathRows);
    expect(reads.pathname).toBe(pathReadsBefore);

    // Session boundaries computed once and shared across entry and exit
    const entryRows = resolver.getPageRows("entry");
    expect(entryRows).toEqual([
      { label: "/docs", views: 1, sessions: 1, visitors: 1 },
    ]);
    const startedReadsAfterEntry = reads.startedAt;
    expect(startedReadsAfterEntry).toBeGreaterThan(0);

    const exitRows = resolver.getPageRows("exit");
    expect(exitRows).toEqual([
      { label: "/pricing", views: 1, sessions: 1, visitors: 1 },
    ]);
    expect(reads.startedAt).toBe(startedReadsAfterEntry);

    // Geo parsing runs only when region or city is requested
    resolver.getGeoRows("region");
    expect(parseGeoSpy).toHaveBeenCalled();
    expect(resolver.getSourceRows("channel")).toBeUndefined();
  });

  it("computes only the 4 active tabs on mount, computes switched tabs on demand, keeps Channel hidden, and resolves all tabs on exportScope allTabs", async () => {
    const messages = getMessages("en");
    const parseGeoSpy = vi.spyOn(geoLocation, "parseGeoLocationValue");
    const { visits, reads } = createTrackedVisits();

    await flushRender(
      <RealtimeSummaryCardsSection
        locale="en"
        messages={messages}
        siteId="site-1"
        siteDomain="docs.example.com"
        visits={visits}
        filters={parseRealtimeCardFilters(new URLSearchParams())}
      />,
    );

    // 4 default active tabs computed: pathname, referrerHost, browser, country
    expect(reads.pathname).toBeGreaterThan(0);
    expect(reads.referrerHost).toBeGreaterThan(0);
    expect(reads.browser).toBeGreaterThan(0);
    expect(reads.country).toBeGreaterThan(0);

    // Hidden dimensions were NOT computed on mount
    expect(reads.title).toBeUndefined();
    expect(reads.hostname).toBeUndefined();
    expect(reads.referrerUrl).toBeUndefined();
    expect(reads.osVersion).toBeUndefined();
    expect(reads.deviceType).toBeUndefined();
    expect(reads.language).toBeUndefined();
    expect(reads.screenSize).toBeUndefined();
    expect(reads.region).toBeUndefined();
    expect(reads.city).toBeUndefined();
    expect(reads.continent).toBeUndefined();
    expect(reads.timezone).toBeUndefined();
    expect(reads.organization).toBeUndefined();
    expect(reads.startedAt).toBeUndefined();
    expect(reads.lastActivityAt).toBeUndefined();
    expect(parseGeoSpy).not.toHaveBeenCalled();

    // Channel tab stays hidden in realtime
    const tabButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    expect(
      tabButtons.some(
        (button) => button.textContent?.trim() === messages.overview.channelTab,
      ),
    ).toBe(false);

    // Switching to Title tab computes title on demand
    const titleTab = tabButtons.find(
      (button) => button.textContent?.trim() === messages.common.title,
    );
    expect(titleTab).toBeTruthy();
    await act(async () => {
      titleTab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      titleTab!.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(reads.title).toBeGreaterThan(0);
    // Unselected tabs remain untouched
    expect(reads.region).toBeUndefined();
    expect(reads.startedAt).toBeUndefined();

    // Triggering export with exportScope === "allTabs" on the Page card resolves all page tabs
    const exportButtons = Array.from(
      container.querySelectorAll<HTMLElement>("[aria-label]"),
    ).filter(
      (el) =>
        el.getAttribute("aria-label") === messages.common.tableExport.action,
    );
    expect(exportButtons.length).toBeGreaterThan(0);

    // Open export dialog on the first card (Page card)
    await act(async () => {
      exportButtons[0]!.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Select "All tabs" scope in export dialog, then download
    const scopeTrigger = document.body.querySelector<HTMLButtonElement>(
      "#table-export-scope",
    );
    expect(scopeTrigger).toBeTruthy();
    await act(async () => {
      scopeTrigger!.click();
      await Promise.resolve();
    });
    const allTabsOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((el) =>
      el.textContent?.includes(messages.common.tableExport.allTabs),
    );
    expect(allTabsOption).toBeTruthy();
    await act(async () => {
      allTabsOption!.click();
      await Promise.resolve();
    });
    const confirmExportButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"] button',
      ),
    ).find((button) =>
      button.textContent?.includes(messages.common.tableExport.download),
    );
    expect(confirmExportButton).toBeTruthy();
    const createObjectURL = vi.fn(() => "blob:test");
    const revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    vi.stubGlobal(
      "URL",
      Object.assign(URL, { createObjectURL, revokeObjectURL }),
    );
    await act(async () => {
      confirmExportButton!.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // Page card export with allTabs resolves hostname, entry, and exit
    expect(reads.hostname).toBeGreaterThan(0);
    expect(reads.startedAt).toBeGreaterThan(0);
    expect(reads.lastActivityAt).toBeGreaterThan(0);
  });

  it("keeps cardDataOverrideKey stable across unchanged-count updates without reading hidden dimensions or firing redundant queries", async () => {
    const messages = getMessages("en");
    const parseGeoSpy = vi.spyOn(geoLocation, "parseGeoLocationValue");
    const controller = createRealtimeCardRevisionController();
    const initial = createTrackedVisits();

    const first = controller.resolve(initial.visits, messages);
    // Request only the 4 default active tabs
    first.cardDataOverride.getPageRows("path");
    first.cardDataOverride.getSourceRows("domain");
    first.cardDataOverride.getClientRows("browser");
    first.cardDataOverride.getGeoRows("country");

    // 1. New visits array with exact same RealtimeVisit references: 0 extra reads, same key
    const pathReadsBefore = initial.reads.pathname;
    const sameRefs = controller.resolve([...initial.visits], messages);
    expect(sameRefs.cardDataOverrideKey).toBe(first.cardDataOverrideKey);
    expect(initial.reads.pathname).toBe(pathReadsBefore);

    // 2. New visits array with new RealtimeVisit objects whose active-tab counts are unchanged
    //    (e.g. heartbeat bumped lastActivityAt / hidden title changed)
    const unchangedVisits = createTrackedVisits();
    Object.defineProperty(unchangedVisits.visits[0], "title", {
      enumerable: true,
      get() {
        unchangedVisits.reads.title = (unchangedVisits.reads.title ?? 0) + 1;
        return "Updated Docs Home Title";
      },
    });
    const unchanged = controller.resolve(unchangedVisits.visits, messages);
    expect(unchanged.cardDataOverrideKey).toBe(first.cardDataOverrideKey);
    // Hidden dimensions were NOT touched during the stability check
    expect(unchangedVisits.reads.title).toBeUndefined();
    expect(unchangedVisits.reads.hostname).toBeUndefined();
    expect(unchangedVisits.reads.region).toBeUndefined();
    expect(unchangedVisits.reads.city).toBeUndefined();
    expect(unchangedVisits.reads.startedAt).toBeUndefined();
    expect(unchangedVisits.reads.lastActivityAt).toBeUndefined();
    expect(parseGeoSpy).not.toHaveBeenCalled();

    // Requesting a previously-unrequested hidden tab reads fresh data from the latest visits
    expect(unchanged.cardDataOverride.getPageRows("title")).toEqual([
      { label: "Pricing", views: 1, sessions: 1, visitors: 1 },
      {
        label: "Updated Docs Home Title",
        views: 1,
        sessions: 1,
        visitors: 1,
      },
    ]);

    // 3. When an active/requested tab's counts DO change, the key advances
    const changedVisits = [
      ...unchangedVisits.visits,
      {
        ...unchangedVisits.visits[0]!,
        visitId: "v-3",
        visitorId: "u-2",
        sessionId: "s-2",
        pathname: "/changelog",
      },
    ];
    const changed = controller.resolve(changedVisits, messages);
    expect(changed.cardDataOverrideKey).not.toBe(first.cardDataOverrideKey);

    // End-to-end component check: unchanged-count re-renders do not add redundant QueryClient entries
    const mountedInitial = createTrackedVisits();
    const filters = parseRealtimeCardFilters(new URLSearchParams());
    await flushRender(
      <RealtimeSummaryCardsSection
        locale="en"
        messages={messages}
        siteId="site-1"
        siteDomain="docs.example.com"
        visits={mountedInitial.visits}
        filters={filters}
      />,
    );
    const totalFetches = () =>
      queryClient
        .getQueryCache()
        .getAll()
        .reduce((sum, query) => sum + query.state.dataUpdateCount, 0);
    expect(totalFetches()).toBe(4);

    // Re-render 5 times with new visit arrays having unchanged counts
    let queryCountAfterFirstUnchangedTick = 0;
    for (let tick = 0; tick < 5; tick++) {
      const nextTick = createTrackedVisits();
      await flushRender(
        <RealtimeSummaryCardsSection
          locale="en"
          messages={messages}
          siteId="site-1"
          siteDomain="docs.example.com"
          visits={nextTick.visits}
          filters={filters}
        />,
      );
      expect(nextTick.reads.title).toBeUndefined();
      expect(nextTick.reads.region).toBeUndefined();
      expect(nextTick.reads.startedAt).toBeUndefined();
      if (tick === 0) {
        queryCountAfterFirstUnchangedTick = queryClient
          .getQueryCache()
          .getAll().length;
      }
    }
    // Zero redundant loader fetches and zero new query keys across unchanged ticks
    expect(totalFetches()).toBe(4);
    expect(queryClient.getQueryCache().getAll().length).toBe(
      queryCountAfterFirstUnchangedTick,
    );
    expect(parseGeoSpy).not.toHaveBeenCalled();
  });
});
