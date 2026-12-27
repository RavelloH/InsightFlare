import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as ChartModule from "@insightflare/ui/chart";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TrafficPatternsClientPage } from "@/components/dashboard/site-pages/traffic-patterns/traffic-patterns-client-page";
import { fetchTrafficPatterns } from "@/lib/dashboard/client/data/traffic-patterns";
import { intlLocale } from "@/lib/dashboard/format";
import { handleDemoRequest } from "@/lib/demo/runtime";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import type { TrafficPatternsReport } from "@/lib/traffic-patterns/report";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 30, 12);

const tooltipLocales = vi.hoisted(() => [] as Array<string | undefined>);
vi.mock("@insightflare/ui/chart", async (original) => {
  const mod = await original<typeof ChartModule>();
  const collectTooltipLocales = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) collectTooltipLocales(child);
      return;
    }
    if ("type" in node && "props" in node) {
      const element = node as {
        type?: unknown;
        props?: { content?: unknown; children?: unknown };
      };
      if (
        element.type === mod.ChartTooltip &&
        element.props?.content &&
        typeof element.props.content === "object" &&
        "props" in element.props.content &&
        element.props.content.props &&
        typeof element.props.content.props === "object"
      ) {
        tooltipLocales.push(
          (element.props.content.props as { locale?: string }).locale,
        );
      }
      if (element.props?.children) {
        collectTooltipLocales(element.props.children);
      }
    }
  };
  return {
    ...mod,
    ChartContainer: (props: Record<string, unknown>) => {
      collectTooltipLocales(props.children);
      return (
        mod.ChartContainer as (props: Record<string, unknown>) => unknown
      )(props);
    },
  };
});

vi.mock("@/components/dashboard/site-pages/common/use-dashboard-query", () => {
  const value = {
    filters: { version: 1, root: null },
    window: {
      preset: "30d",
      from: Date.UTC(2026, 5, 1),
      to: Date.UTC(2026, 5, 30, 12),
      interval: "day",
      timeZone: "UTC",
    },
  };
  return { useDashboardQuery: () => value };
});
vi.mock("@/lib/dashboard/client/data/traffic-patterns", () => ({
  fetchTrafficPatterns: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/data/index", async (original) => ({
  ...(await original<object>()),
  fetchOverview: vi.fn(async () => ({
    data: { sessions: 10, views: 16, bounces: 5 },
  })),
}));

vi.mock("@/lib/dashboard/client/data/tabs", async (original) => {
  const page = (label: string) => ({
    items: [{ label, views: 7, sessions: 7, visitors: 7 }],
    pagination: { limit: 100, returned: 1, hasMore: false, nextCursor: null },
  });
  return {
    ...(await original<object>()),
    fetchOverviewPageCardTab: vi.fn(async () => page("/top-page")),
    fetchOverviewSourceCardTab: vi.fn(async () => page("")),
  };
});

const messages = getMessages("en");
const labels = messages.trafficPatterns;

/** A busy morning on weekdays, for a year. */
function report(): TrafficPatternsReport {
  const cells: Array<[number, number, number]> = [];
  for (let day = NOW / DAY - 0.5 - 364; day <= NOW / DAY - 0.5; day += 1) {
    const weekend = (day + 3) % 7 >= 5;
    for (let hour = 0; hour < 24; hour += 1) {
      const views = hour === 9 ? (weekend ? 5 : 40) : 2;
      cells.push([day * 24 + hour, views, views]);
    }
  }
  return { basis: "report", cells, unplaced: { views: 0, sessions: 0 } };
}

let container: HTMLDivElement;
let root: Root;

async function render(locale: Locale = "en") {
  const localeMessages = getMessages(locale);
  await act(async () => {
    root.render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <LayerManagerProvider>
          <TrafficPatternsClientPage
            locale={locale}
            messages={localeMessages}
            siteId="site-a"
          />
        </LayerManagerProvider>
      </QueryClientProvider>,
    );
  });
}

beforeEach(() => {
  tooltipLocales.length = 0;
  vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState(null, "", window.location.pathname);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("traffic patterns page", () => {
  it("concludes from a repeating week and explains the busiest day", async () => {
    vi.mocked(fetchTrafficPatterns).mockResolvedValue(report());
    await render();
    await vi.waitFor(() => {
      expect(container.textContent).toContain(labels.weekdayHigher);
      expect(container.textContent).toContain("/top-page");
    });
    expect(container.textContent).toContain(labels.weekTitle);
    expect(container.textContent).toContain(labels.typicalTitle);
    expect(container.textContent).toContain("50%");

    const domains = Array.from(container.querySelectorAll('[role="tab"]')).find(
      (tab) => tab.textContent === messages.overview.sourceTab,
    )!;
    await act(async () => {
      domains.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 0 }),
      );
      (domains as HTMLElement).click();
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain(labels.direct),
    );
  });

  it("sets the other period next to the conclusions", async () => {
    window.history.replaceState(null, "", "?compare=previous");
    vi.mocked(fetchTrafficPatterns).mockResolvedValue(report());
    await render();
    await vi.waitFor(() => {
      expect(container.textContent).toContain(labels.difference);
      expect(container.textContent).toContain(
        `${messages.dashboardHeader.previousPeriod}: 06:00 – 10:00`,
      );
    });
    // The two periods differ only in how many weekend days they hold.
    expect(container.textContent).toContain("+0.8 pp");
    expect(container.textContent).not.toContain("-0 pp");
  });

  it("uses lowercase metric nouns in English notes while preserving capitalized control labels", async () => {
    vi.mocked(fetchTrafficPatterns).mockResolvedValue(report());
    await render("en");
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Average sessions per hour.");
    });
    expect(container.textContent).not.toContain("Average Sessions per hour.");
    expect(container.textContent).toContain("Sessions");
  });

  it.each([
    ["en", ": 06:00 – 10:00", "+0.8 pp"],
    ["zh", "：06:00 – 10:00", "+0.8 个百分点"],
    ["zh-tw", "：06:00 – 10:00", "+0.8 個百分點"],
    ["ja", "：06:00 – 10:00", "+0.8 ポイント"],
  ] as const)(
    "localizes comparison separators, percentage-point units, and chart tooltips in %s",
    async (locale, expectedDetailSuffix, expectedDelta) => {
      const localeMessages = getMessages(locale);
      const expectedDetail = `${localeMessages.dashboardHeader.previousPeriod}${expectedDetailSuffix}`;
      window.history.replaceState(null, "", "?compare=previous");
      vi.mocked(fetchTrafficPatterns).mockResolvedValue(report());
      await render(locale);
      await vi.waitFor(() => {
        expect(container.textContent).toContain(expectedDetail);
        expect(container.textContent).toContain(expectedDelta);
        expect(tooltipLocales.length).toBeGreaterThanOrEqual(2);
      });
      if (locale !== "en") {
        expect(container.textContent).not.toContain(" pp");
      }
      expect(tooltipLocales).toContain(intlLocale(locale));
      expect(
        tooltipLocales.every((value) => value === intlLocale(locale)),
      ).toBe(true);
    },
  );

  it("says so when there is too little to conclude from", async () => {
    vi.mocked(fetchTrafficPatterns).mockResolvedValue({
      basis: "report",
      cells: [[(NOW / DAY - 3.5) * 24, 1, 1]],
      unplaced: { views: 0, sessions: 0 },
    });
    await render();
    await vi.waitFor(() =>
      expect(container.textContent).toContain(labels.insufficient),
    );
    expect(container.textContent).not.toContain(labels.typicalTitle);
    expect(container.textContent).toContain(labels.shortPeriod);
  });

  it("has demo data for every hour of a year", () => {
    vi.useRealTimers();
    const result = handleDemoRequest({
      path: "/api/private/traffic-patterns",
      params: {
        siteId: "demo-site-1",
        from: Date.now() - 365 * DAY,
        to: Date.now(),
        timeZone: "UTC",
      },
    }) as { data: TrafficPatternsReport };
    const last = result.data.cells.at(-1)![0];
    expect(last).toBeGreaterThan(Date.now() / 3_600_000 - 48);
  });

  it("has demo data in both clocks", async () => {
    vi.useRealTimers();
    for (const basis of ["report", "visitor"]) {
      const result = handleDemoRequest({
        path: "/api/private/traffic-patterns",
        params: {
          siteId: "demo-site-1",
          from: Date.now() - 7 * DAY,
          to: Date.now(),
          timeZone: "Asia/Kolkata",
          basis,
        },
      }) as { ok: boolean; data: TrafficPatternsReport };
      expect(result.ok).toBe(true);
      expect(result.data.basis).toBe(basis);
    }
  });
});
