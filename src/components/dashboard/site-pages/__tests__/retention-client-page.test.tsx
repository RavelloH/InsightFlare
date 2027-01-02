import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { retentionGranularityFits } from "@/components/dashboard/site-pages/retention/retention-behavior-bar";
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
          <RetentionClientPage
            locale="en"
            messages={messages}
            siteId={siteId}
            pathname="/retention"
          />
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
      "/retention?retentionBy=week&startEvent=custom:signup",
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    window.history.replaceState(null, "", "/");
  });

  it("requests the behaviour and period width named in the address", async () => {
    const labels = await render("site-1");
    expect(fetchRetention).toHaveBeenLastCalledWith(
      "site-1",
      expect.anything(),
      expect.objectContaining(EMPTY_DASHBOARD_FILTER_DOCUMENT),
      expect.objectContaining({
        granularity: "week",
        startEvent: "custom:signup",
        returnEvent: "",
      }),
    );
    expect(container.textContent).toContain(labels.startBehavior);
    // The other side counts any event once one side is chosen.
    expect(container.textContent).toContain(labels.anyEvent);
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
    expect(container.textContent).toContain(labels.granularity);
  });

  it("refuses widths with more buckets than the server takes", () => {
    const month = { from: START, to: START + 30 * DAY };
    expect(retentionGranularityFits(month, "hour")).toBe(true);
    expect(retentionGranularityFits(month, "minute")).toBe(false);
  });
});
