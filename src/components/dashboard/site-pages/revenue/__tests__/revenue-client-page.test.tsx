import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RevenueClientPage } from "@/components/dashboard/site-pages/revenue/revenue-client-page";
import { createRevenueMetricItems } from "@/components/dashboard/site-pages/revenue/revenue-metrics";
import { createRevenueTrend } from "@/components/dashboard/site-pages/revenue/revenue-trend";
import { TimeZoneProvider } from "@/components/time-zone-provider";
import {
  fetchRevenueBreakdown,
  fetchRevenueOrders,
  fetchRevenueReport,
} from "@/lib/dashboard/client/data/revenue";
import { getMessages } from "@/lib/i18n/messages";
import type {
  RevenueCurrencyReport,
  RevenueReport,
} from "@/lib/revenue/report";

vi.mock("@/lib/dashboard/client/data/revenue", () => ({
  fetchRevenueReport: vi.fn(),
  fetchRevenueBreakdown: vi.fn(),
  fetchRevenueOrders: vi.fn(),
}));
vi.mock(
  "@/components/dashboard/site-pages/sessions/session-detail-client-page",
  () => ({
    SessionDetailClientPage: ({ sessionId }: { sessionId: string }) => (
      <div data-session={sessionId} />
    ),
  }),
);
vi.mock(
  "@/components/dashboard/site-pages/visitors/visitor-detail-client-page",
  () => ({
    VisitorDetailClientPage: ({ visitorId }: { visitorId: string }) => (
      <div data-visitor={visitorId} />
    ),
  }),
);

const messages = getMessages("en");
const labels = messages.revenue;

const usd: RevenueCurrencyReport = {
  currency: "USD",
  exponent: 2,
  grossMinor: "9007199254740993",
  refundsMinor: "250",
  netMinor: "9007199254740743",
  orders: 4,
  refunds: 1,
  averageOrderValueMinor: "2251799813685248",
  identity: { visit: 1, direct: 1, missing: 1, none: 1 },
  points: [
    { bucket: 1, grossMinor: "300", refundsMinor: "250", orders: 1 },
    { bucket: 2, grossMinor: "0", refundsMinor: "50", orders: 0 },
  ],
};
const jpy: RevenueCurrencyReport = {
  ...usd,
  currency: "JPY",
  exponent: 0,
  grossMinor: "500",
  refundsMinor: "0",
  netMinor: "500",
  orders: 1,
};
const report = (
  currencies: RevenueCurrencyReport[],
  unmatchedRefunds = 0,
): RevenueReport => ({
  timestamps: [0, 86_400_000, 172_800_000],
  currencies,
  diagnostics: {
    unmatchedRefunds,
    currencyMismatchedRefunds: 0,
    overRefundedOrders: 0,
  },
});

describe("revenue numbers", () => {
  it("shows exact amounts, changes and the share of linked orders", () => {
    const items = createRevenueMetricItems({
      locale: "en",
      labels,
      report: usd,
      previous: { ...usd, orders: 2, refundsMinor: "125" },
      comparisonLabel: "Before",
    });
    const byId = Object.fromEntries(items.map((item) => [item.id, item]));
    expect(byId.gross).toMatchObject({
      value: "90,071,992,547,409.93",
      change: { direction: "flat", tone: "neutral" },
    });
    expect(byId.orders?.change).toMatchObject({
      value: "+100.0%",
      tone: "positive",
    });
    expect(byId.refunds).toMatchObject({
      detail: "Before: 1.25",
      change: { direction: "up", tone: "negative" },
    });
    expect(byId.linkedOrders).toMatchObject({
      value: "50%",
      detail: "1 without identity · 1 with an unknown visit",
    });
  });

  it("does not compare with a period that had no such currency", () => {
    const [gross, , , , average] = createRevenueMetricItems({
      locale: "en",
      labels,
      report: usd,
      previous: undefined,
      comparisonLabel: "Before",
    });
    expect(gross).toMatchObject({ detail: "Before: 0.00", change: undefined });
    expect(average).toMatchObject({ detail: "Before: —", change: undefined });
  });

  it("explains each number when nothing is compared", () => {
    const items = createRevenueMetricItems({
      locale: "en",
      labels,
      report: { ...usd, grossMinor: "1000" },
      previous: null,
      comparisonLabel: "",
    });
    expect(items.every((item) => item.detail)).toBe(true);
    expect(items[1]?.detail).toBe("25% of gross");
  });

  it("fills buckets without orders", () => {
    expect(createRevenueTrend([0, 1, 2], usd)).toEqual([
      { timestampMs: 0, grossMinor: "0", refundsMinor: "0" },
      { timestampMs: 1, grossMinor: "300", refundsMinor: "250" },
      { timestampMs: 2, grossMinor: "0", refundsMinor: "50" },
    ]);
    expect(createRevenueTrend([0], undefined)).toHaveLength(1);
  });
});

describe("RevenueClientPage", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    globalThis.window.history.replaceState(null, "", "/en/app/t/s/revenue");
    vi.mocked(fetchRevenueBreakdown).mockResolvedValue({
      items: [
        {
          value: "direct",
          grossMinor: "300",
          refundsMinor: "250",
          netMinor: "50",
          orders: 1,
        },
        {
          value: null,
          grossMinor: "900",
          refundsMinor: "0",
          netMinor: "900",
          orders: 2,
        },
      ],
      other: null,
    });
    vi.mocked(fetchRevenueOrders).mockResolvedValue({
      items: [
        {
          eventId: "e1",
          orderId: "order-1",
          occurredAt: 0,
          currency: "USD",
          exponent: 2,
          amountMinor: "300",
          refundedMinor: "250",
          kind: "renewal",
          identity: "visit",
          sessionId: "session-1",
          visitorId: "visitor-1",
          userId: null,
          channel: "direct",
          referrer: "",
          campaign: "",
          pathname: "/checkout",
          country: "DE",
          region: "",
          device: "desktop",
          browser: "Chrome",
          os: "Windows",
        },
      ],
      pagination: { limit: 50, returned: 1, hasMore: false, nextCursor: null },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function render() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TimeZoneProvider>
            <LayerManagerProvider>
              <TooltipProvider>
                <RevenueClientPage
                  locale="en"
                  messages={messages}
                  siteId="site-1"
                  pathname="/en/app/t/s/revenue"
                />
              </TooltipProvider>
            </LayerManagerProvider>
          </TimeZoneProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(client.isFetching()).toBe(0);
      expect(fetchRevenueReport).toHaveBeenCalled();
    });
  }
  /** Reads that depend on the report start after it has arrived. */
  const shows = (text: string) =>
    vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain(text);
    });
  const row = (text: string) =>
    Array.from(container.querySelectorAll<HTMLElement>("tr")).find((item) =>
      item.textContent?.includes(text),
    )!;

  it("opens the currency with the most orders and the session of an order", async () => {
    vi.mocked(fetchRevenueReport).mockResolvedValue(report([usd, jpy], 3));
    await render();
    expect(fetchRevenueBreakdown).toHaveBeenCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ currency: "USD", dimension: "channel" }),
    );
    expect(fetchRevenueBreakdown).toHaveBeenCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ currency: "USD", dimension: "country" }),
    );
    expect(container.textContent).toContain(`${labels.unmatchedRefunds}: 3`);
    await shows(labels.unattributed);
    await shows("order-1");
    expect(row("order-1").textContent).toContain(labels.refundPartial);
    await act(async () => row("order-1").click());
    expect(document.querySelector('[data-session="session-1"]')).not.toBeNull();
    expect(globalThis.window.location.search).toContain("session-1");
  });

  it("opens the visitor of an order without its session", async () => {
    vi.mocked(fetchRevenueReport).mockResolvedValue(report([usd]));
    await render();
    await shows("visitor-1");
    await act(async () =>
      row("order-1").querySelector<HTMLButtonElement>("button")!.click(),
    );
    expect(document.querySelector('[data-visitor="visitor-1"]')).not.toBeNull();
    expect(document.querySelector("[data-session]")).toBeNull();
  });

  it("reads the currency from the address", async () => {
    globalThis.window.history.replaceState(null, "", "?currency=JPY");
    vi.mocked(fetchRevenueReport).mockResolvedValue(report([usd, jpy]));
    await render();
    expect(fetchRevenueOrders).toHaveBeenCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ currency: "JPY" }),
    );
  });

  it("explains how to send orders and reports a failed read", async () => {
    vi.mocked(fetchRevenueReport).mockResolvedValue(report([]));
    await render();
    expect(container.textContent).toContain(labels.emptyHint);
    expect(fetchRevenueOrders).not.toHaveBeenCalled();
    vi.mocked(fetchRevenueReport).mockRejectedValue(new Error("nope"));
    await act(async () => {
      await client.resetQueries();
    });
    await shows(labels.loadFailed);
  });
});
