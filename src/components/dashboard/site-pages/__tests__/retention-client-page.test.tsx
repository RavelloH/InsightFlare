import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildRetentionCsv } from "@/components/dashboard/site-pages/retention/export";
import { RetentionClientPage } from "@/components/dashboard/site-pages/retention/retention-client-page";
import { EMPTY_DASHBOARD_FILTER_DOCUMENT } from "@/lib/dashboard/filter-state";
import { getMessages } from "@/lib/i18n/messages";

const fetchRetention = vi.hoisted(() => vi.fn());
const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);

vi.mock("@/lib/dashboard/client/data/index", () => ({ fetchRetention }));
vi.mock("@/components/dashboard/site-pages/common/use-dashboard-query", () => ({
  useDashboardQuery: () => ({
    filters: { version: 1, root: null },
    window: {
      from: START,
      to: START + 30 * 86_400_000,
      timeZone: "UTC",
      interval: "day",
      preset: "30d",
    },
  }),
}));
vi.mock(
  "@/components/dashboard/comparison/use-dashboard-comparison-query",
  () => ({
    useDashboardComparisonQuery: () => null,
    dashboardComparisonLabel: () => "Previous period",
  }),
);
vi.mock("@/components/dashboard/annotations/site-annotations-context", () => ({
  useSiteChartAnnotations: () => ({
    annotations: [],
    annotationStatus: "ready",
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

async function render(siteId: string) {
  const messages = getMessages("en");
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <LayerManagerProvider>
          <TooltipProvider>
            <RetentionClientPage
              locale="en"
              messages={messages}
              siteId={siteId}
              pathname="/retention"
            />
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return messages.retention;
}

describe("RetentionClientPage", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchRetention.mockReset();
    fetchRetention.mockResolvedValue({
      granularity: "week",
      cohorts: [
        {
          bucket: START + 3 * DAY,
          size: 4,
          periods: [{ index: 0, visitors: 4, rate: 1 }],
        },
      ],
    });
    window.history.replaceState(
      null,
      "",
      "/retention?startEvent=custom:signup",
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    window.history.replaceState(null, "", "/");
  });

  it("requests the behaviour named in the address", async () => {
    const labels = await render("site-1");
    expect(fetchRetention).toHaveBeenLastCalledWith(
      "site-1",
      expect.anything(),
      expect.objectContaining(EMPTY_DASHBOARD_FILTER_DOCUMENT),
      expect.objectContaining({
        granularity: "day",
        startEvent: "custom:signup",
        returnEvent: "",
      }),
    );
    expect(container.textContent).toContain(labels.startBehavior);
    // The other side counts any event once one side is chosen.
    expect(container.textContent).toContain(labels.anyEvent);
  });

  it("lists breakdown values instead of entry dates", async () => {
    const cohort = (size: number) => ({
      bucket: START + 3 * DAY,
      size,
      periods: [{ index: 0, visitors: size, rate: 1 }],
    });
    fetchRetention.mockResolvedValue({
      granularity: "day",
      cohorts: [cohort(5)],
      segments: [
        { value: "search.test", cohorts: [cohort(3)] },
        { value: "", cohorts: [cohort(2)] },
      ],
    });
    window.history.replaceState(null, "", "/retention?breakdown=referrer");
    const labels = await render("site-1");
    expect(fetchRetention).toHaveBeenLastCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ breakdown: "referrer" }),
    );
    // The matrix takes over from its skeleton once that has faded out.
    const rows = () =>
      Array.from(container.querySelectorAll("tbody th[title]")).map(
        (cell) => cell.textContent,
      );
    for (let attempt = 0; attempt < 40 && rows().length === 0; attempt += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    expect(rows()).toEqual(["search.test", labels.segmentDirect]);
  });

  it("warns that daily visitor IDs hide later returns", async () => {
    fetchRetention.mockResolvedValue({
      granularity: "day",
      visitorIdentity: "dailyEu",
      cohorts: [],
    });
    const labels = await render("site-1");
    // The notice fades in once the empty placeholder has faded out.
    for (
      let attempt = 0;
      attempt < 40 && !container.textContent?.includes(labels.identityDailyEu);
      attempt += 1
    ) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    expect(container.textContent).toContain(labels.identityDailyEu);
    const exclude = Array.from(container.querySelectorAll("p *")).find(
      (node) => node.textContent === getMessages("en").common.excludeEuVisitors,
    );
    await act(async () => {
      (exclude as HTMLElement).click();
    });
    expect(window.location.search).toContain("geo.isEU");
  });

  it("offers no behaviour choice on a shared dashboard", async () => {
    const labels = await render("public:demo");
    expect(fetchRetention).toHaveBeenLastCalledWith(
      "public:demo",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ startEvent: "" }),
    );
    expect(
      container.querySelector(`[aria-label^="${labels.startBehavior}:"]`),
    ).toBeNull();
  });

  it("exports one line per observed cohort period", () => {
    const csv = buildRetentionCsv(
      [
        {
          viewModel: {
            columns: [0, 1],
            periodAverages: [],
            summary: { cohortCount: 1, totalVisitors: 4 },
            cohorts: [
              {
                bucket: START,
                label: "Jan 1",
                size: 4,
                cells: [
                  { index: 0, visitors: 4, rate: 1, available: true },
                  { index: 1, visitors: 0, rate: 0, available: false },
                ],
              },
            ],
          },
        },
      ],
      getMessages("en").retention,
      "UTC",
    );
    expect(csv.split("\r\n")).toEqual([
      "Cohort date,Cohort size,Period,Visitors,Retention,Complete",
      "2026-01-01 00:00,4,0,4,1.0000,Yes",
    ]);
  });
});
