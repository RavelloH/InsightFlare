import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ComparableRow,
  compareRows,
  createSideColumns,
} from "@/components/dashboard/comparison/comparison-table";
import { RevenueClientPage } from "@/components/dashboard/site-pages/revenue/revenue-client-page";
import { createRevenueMetricItems } from "@/components/dashboard/site-pages/revenue/revenue-metrics";
import {
  COMPOSITION_SERIES,
  createMetricTrend,
  createOrderTrend,
  createRevenueComposition,
  createRevenueTrend,
  parseRevenueTrend,
  type TrendMetric,
} from "@/components/dashboard/site-pages/revenue/revenue-trend";
import { TimeZoneProvider } from "@/components/time-zone-provider";
import { fetchEventRecordDetail } from "@/lib/dashboard/client/data/index";
import {
  fetchRevenueBreakdown,
  fetchRevenueBreakdownTrend,
  fetchRevenueDistribution,
  fetchRevenueOrders,
  fetchRevenueReport,
} from "@/lib/dashboard/client/data/revenue";
import { getMessages } from "@/lib/i18n/messages";
import type {
  RevenueBreakdownTrend,
  RevenueCurrencyReport,
  RevenueReport,
} from "@/lib/revenue/report";

vi.mock("@/lib/dashboard/client/data/revenue", () => ({
  fetchRevenueReport: vi.fn(),
  fetchRevenueBreakdown: vi.fn(),
  fetchRevenueBreakdownTrend: vi.fn(),
  fetchRevenueDistribution: vi.fn(),
  fetchRevenueOrders: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/data/index", async (original) => ({
  ...(await original<object>()),
  fetchEventRecordDetail: vi.fn(async () => ({ ok: true, data: null })),
}));
vi.mock("@/components/dashboard/site-pages/events/event-detail-drawer", () => ({
  EventDetailDrawer: ({ open }: { open: boolean }) =>
    open ? <div data-order-event /> : null,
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
  buyers: 3,
  conversionBuyers: 2,
  ordersWithoutVisitor: 0,
  identity: { visit: 1, direct: 1, missing: 1, none: 1 },
  points: [
    {
      bucket: 1,
      grossMinor: "300",
      refundsMinor: "250",
      orders: 1,
      buyers: 1,
      conversionBuyers: 1,
    },
    {
      bucket: 2,
      grossMinor: "0",
      refundsMinor: "50",
      orders: 0,
      buyers: 0,
      conversionBuyers: 0,
    },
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
  reporting: Partial<RevenueReport["reporting"]> = {},
): RevenueReport => ({
  reporting: {
    siteCurrency: null,
    currency: null,
    originals: [],
    provisional: false,
    unavailable: false,
    ...reporting,
  },
  timestamps: [0, 86_400_000, 172_800_000],
  visitors: 80,
  bucketVisitors: [0, 20, 60],
  currencies,
  diagnostics: {
    unmatchedRefunds,
    conflictingReports: 0,
    issues: [],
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
      visitors: 80,
      previousVisitors: 40,
      exponent: 2,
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
      visitors: 80,
      previousVisitors: 40,
      exponent: 2,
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
      visitors: 80,
      previousVisitors: 40,
      exponent: 2,
      comparisonLabel: "",
    });
    expect(items.every((item) => item.detail)).toBe(true);
    expect(items[1]?.detail).toBe("25% of gross");
  });

  it("relates orders to visitors", () => {
    const items = (visitors: number | null, previous: typeof usd | null) =>
      Object.fromEntries(
        createRevenueMetricItems({
          locale: "en",
          labels,
          report: { ...usd, grossMinor: "1000" },
          previous,
          visitors,
          previousVisitors: 40,
          exponent: 2,
          comparisonLabel: "Before",
        }).map((item) => [item.id, item]),
      );
    const alone = items(80, null);
    expect(alone.conversionRate).toMatchObject({
      value: "2.5%",
      detail: "2 of 80 visitors bought, renewals aside",
    });
    const [, , , , , rate] = createRevenueMetricItems({
      locale: "en",
      labels,
      report: { ...usd, ordersWithoutVisitor: 3 },
      previous: null,
      visitors: 80,
      previousVisitors: null,
      exponent: 2,
      comparisonLabel: "Before",
    });
    expect(rate!.detail).toContain("3 orders without a visitor ID");
    expect(alone.revenuePerVisitor!.value).toBe("0.125");
    const compared = items(80, { ...usd, grossMinor: "1000" });
    expect(compared.conversionRate).toMatchObject({
      detail: "Before: 5%",
      change: expect.objectContaining({ value: "-50.0%" }),
    });
    expect(compared.revenuePerVisitor!.detail).toBe("Before: 0.25");
    const unknown = items(null, null);
    expect(unknown.conversionRate).toMatchObject({
      value: "—",
      detail: labels.visitorsUnavailable,
    });
    expect(unknown.revenuePerVisitor!.value).toBe("—");
  });

  it("divides each bucket only where there is something to divide by", () => {
    const values = (metric: TrendMetric, visitors = [0, 20, 60]) =>
      createMetricTrend(metric, [0, 1, 2], usd, visitors).map(
        (point) => point.value,
      );
    expect(values("aov")).toEqual([null, 300, null]);
    expect(values("buyers")).toEqual([0, 1, 0]);
    expect(values("conversion")).toEqual([null, 0.05, 0]);
    expect(values("rpv")).toEqual([null, 15, 0]);
    expect(values("netRpv")).toEqual([null, 2.5, -50 / 60]);
    expect(values("refundRate")).toEqual([null, 250 / 300, null]);
    expect(
      createMetricTrend("conversion", [0], usd, null)[0]!.value,
    ).toBeNull();
    expect(parseRevenueTrend("netRpv")).toBe("netRpv");
    expect(parseRevenueTrend("nonsense")).toBe("revenue");
  });

  it("keeps refunds below zero in the net composition", () => {
    const item = (value: string, gross: string, refunds: string) => ({
      value,
      grossMinor: gross,
      refundsMinor: refunds,
      netMinor: String(Number(gross) - Number(refunds)),
      orders: 1,
      visitors: null,
      points: [
        { bucket: 0, grossMinor: gross, refundsMinor: refunds, orders: 1 },
      ],
    });
    const trend = {
      timestamps: [0],
      items: [item("sold", "500", "100"), item("returned", "0", "300")],
      other: null,
    } as unknown as Parameters<typeof createRevenueComposition>[0];
    const names = { value: String, other: "Other" };
    const net = createRevenueComposition(trend, undefined, names, "net");
    expect(net.data[0]).toMatchObject({
      value0: 400,
      value1: -300,
      totalEvents: 100,
    });
    // Refunds alone are no part of the gross amount.
    expect(
      createRevenueComposition(trend, undefined, names).series,
    ).toHaveLength(1);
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

describe("revenue composition", () => {
  const trend = (
    values: readonly (readonly [string | null, number, number])[],
  ): RevenueBreakdownTrend => ({
    timestamps: [0, 1],
    items: values.map(([value, first, second]) => ({
      value,
      grossMinor: String(first + second),
      refundsMinor: "0",
      netMinor: String(first + second),
      orders: 1,
      points: [
        { bucket: 0, grossMinor: String(first), refundsMinor: "0" },
        { bucket: 1, grossMinor: String(second), refundsMinor: "0" },
      ],
    })),
    other: null,
  });
  const text = {
    value: (value: string | null) => value ?? "no visit",
    other: "Other",
  };

  it("stacks the largest values and adds up the rest", () => {
    const values = Array.from(
      { length: COMPOSITION_SERIES + 2 },
      (_, index) => [`site-${index}.com`, 10, 1] as const,
    );
    const { series, data } = createRevenueComposition(
      trend([...values, [null, 5, 0]]),
      undefined,
      text,
    );
    expect(series.map((item) => item.displayLabel)).toEqual([
      ...values.slice(0, COMPOSITION_SERIES).map(([value]) => value),
      "Other",
      "no visit",
    ]);
    // Neither can be used as a filter.
    expect(series.filter((item) => item.isOther)).toHaveLength(2);
    expect(data[0]).toMatchObject({ value0: 10, other: 20, unlinked: 5 });
    expect(data.map((point) => point.totalEvents)).toEqual([95, 9]);
  });

  it("compares the same values in both periods", () => {
    const { series, comparisonData } = createRevenueComposition(
      trend([["a.com", 3, 0]]),
      trend([
        ["b.com", 9, 0],
        ["a.com", 1, 0],
      ]),
      text,
    );
    expect(series.map((item) => item.eventName)).toEqual(["a.com", "b.com"]);
    expect(comparisonData?.[0]).toMatchObject({ value0: 1, value1: 9 });
  });

  it("counts orders per bucket", () => {
    expect(
      createOrderTrend([0, 1, 2], usd).map((point) => point.orders),
    ).toEqual([0, 1, 0]);
  });
});

describe("tables that compare two reports", () => {
  interface Row extends ComparableRow<Row> {
    readonly refunds: number;
  }
  const side = (...rows: Row[]) => ({
    rows,
    empty: (row: Row): Row => ({ ...row, refunds: 0 }),
  });
  const of = (value: string | null, refunds: number): Row => ({
    key: String(value),
    value,
    refunds,
  });
  const cellsOf = (rows: Row[]) => {
    const columns = createSideColumns<Row, "all">({
      column: { key: "refunds", label: "Refunds", getValue: (r) => r.refunds },
      tab: "all",
      comparisonLabel: "Before",
      messages,
      lowerIsBetter: true,
    });
    return rows.map((item) =>
      columns.map((column) =>
        renderToStaticMarkup(
          <>{column.format!(column.getValue(item, "all"), item, "all")}</>,
        ),
      ),
    );
  };

  it("shows both sides, and more refunds as worse", () => {
    const [more, gone] = cellsOf(
      compareRows(side(of("a", 3)), side(of("a", 2), of("b", 4))),
    );
    expect(more!.slice(0, 2)).toEqual(["2", "3"]);
    expect(more![2]).toContain("+50.0%");
    expect(more![2]).toContain("text-metric-negative");
    expect(gone!.slice(0, 2)).toEqual(["4", "0"]);
    expect(gone![2]).toContain("text-metric-positive");
  });

  it("does not take a value from the rest for zero", () => {
    const rest: Row = { key: "other", value: null, refunds: 9, otherValues: 5 };
    const [listed, none] = cellsOf(
      compareRows(side(of("a", 3), of(null, 1)), side(of("b", 2), rest)),
    );
    expect(listed!.slice(0, 2)).toEqual(["—", "3"]);
    expect(listed![2]).toContain("—");
    // What has no value is never part of the rest.
    expect(none!.slice(0, 2)).toEqual(["0", "1"]);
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
                  canManage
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

  it("compares the breakdowns by one measure at a time", async () => {
    globalThis.window.history.replaceState(null, "", "?compare=previous");
    vi.mocked(fetchRevenueReport).mockResolvedValue(report([usd]));
    const sums = (grossMinor: string, value: string | null) => ({
      value,
      grossMinor,
      refundsMinor: "0",
      netMinor: grossMinor,
      orders: 1,
    });
    const starts: number[] = [];
    vi.mocked(fetchRevenueBreakdown).mockImplementation(
      async (_site, { from }) => {
        starts.push(from);
        return {
          items:
            from === Math.max(...starts)
              ? [sums("300", "direct"), sums("900", null)]
              : [sums("200", "direct"), sums("100", "email")],
          other: null,
        };
      },
    );
    await render();
    await shows("+50.0%");
    const table = container.querySelector("table")!;
    expect(
      Array.from(table.querySelectorAll("tbody tr"), (item) =>
        Array.from(item.querySelectorAll("td"), (cell) => cell.textContent),
      ),
    ).toEqual([
      [labels.unattributed, "0.00", "9.00", messages.common.new],
      ["Direct", "2.00", "3.00", "+50.0%"],
      ["Email", "1.00", "0.00", "-100.0%"],
    ]);
    // Each table chooses its measure.
    expect(
      container.querySelectorAll(
        `[aria-label="${messages.attribution.compareBy}"]`,
      ),
    ).toHaveLength(2);
  });

  it("opens the currency with the most orders and the event of an order", async () => {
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
    await shows(`${labels.unmatchedRefunds}: 3`);
    await shows(labels.unattributed);
    await shows("order-1");
    expect(row("order-1").textContent).toContain(labels.refundPartial);
    await act(async () => row("order-1").click());
    expect(document.querySelector("[data-order-event]")).not.toBeNull();
    expect(fetchEventRecordDetail).toHaveBeenCalledWith(
      "site-1",
      "e1",
      expect.anything(),
      expect.anything(),
    );
    expect(globalThis.window.location.search).toContain("detail=e1");
  });

  it("opens the visitor of an order without its event", async () => {
    vi.mocked(fetchRevenueReport).mockResolvedValue(report([usd]));
    await render();
    await shows("visitor-1");
    await act(async () =>
      row("order-1").querySelector<HTMLButtonElement>("button")!.click(),
    );
    expect(document.querySelector('[data-visitor="visitor-1"]')).not.toBeNull();
    expect(document.querySelector("[data-order-event]")).toBeNull();
  });

  it("reads the composition only when it is shown", async () => {
    vi.mocked(fetchRevenueReport).mockResolvedValue(report([usd]));
    vi.mocked(fetchRevenueBreakdownTrend).mockResolvedValue({
      timestamps: [0, 86_400_000, 172_800_000],
      items: [
        {
          value: "direct",
          grossMinor: "300",
          refundsMinor: "0",
          netMinor: "300",
          orders: 1,
          points: [{ bucket: 1, grossMinor: "300", refundsMinor: "0" }],
        },
      ],
      other: null,
    });
    await render();
    expect(fetchRevenueBreakdownTrend).not.toHaveBeenCalled();
    const tab = Array.from(
      container.querySelectorAll<HTMLElement>('[role="tab"]'),
    ).find((item) => item.textContent === labels.viewComposition)!;
    await act(async () => {
      tab.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 0 }),
      );
      tab.click();
    });
    await shows(labels.cumulativeGross);
    expect(fetchRevenueBreakdownTrend).toHaveBeenCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ currency: "USD", dimension: "channel" }),
    );
    await shows("3.00");
  });

  it("reads the order amounts only once they are opened", async () => {
    vi.mocked(fetchRevenueReport).mockResolvedValue(report([usd]));
    vi.mocked(fetchRevenueDistribution).mockResolvedValue({
      currency: "USD",
      orders: 4,
      p50Minor: 300,
      p90Minor: 1200,
      minimumMinor: 100,
      maximumMinor: 1200,
      bands: [
        { fromMinor: 100, toMinor: 200, orders: 3 },
        { fromMinor: 1000, toMinor: 2000, orders: 1 },
      ],
    });
    await render();
    expect(fetchRevenueDistribution).not.toHaveBeenCalled();
    const toggle = Array.from(
      container.querySelectorAll<HTMLElement>("[aria-expanded]"),
    ).find((item) => item.textContent === labels.distribution)!;
    await act(async () => toggle.click());
    await shows("12.00");
    expect(container.textContent).toContain("1.00 – <2.00");
    expect(container.textContent).toContain("75%");
    expect(fetchRevenueDistribution).toHaveBeenCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ currency: "USD", converted: false }),
    );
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

  it("shows zeros and the setup without orders", async () => {
    vi.mocked(fetchRevenueReport).mockResolvedValue(report([]));
    vi.mocked(fetchRevenueBreakdown).mockResolvedValue({
      items: [],
      other: null,
    });
    vi.mocked(fetchRevenueOrders).mockResolvedValue({
      items: [],
      pagination: { limit: 50, returned: 0, hasMore: false, nextCursor: null },
    });
    await render();
    await shows(labels.ordersEmpty);
    await shows("0.00");
    expect(container.textContent).toContain(labels.guide.title);
    expect(fetchRevenueOrders).toHaveBeenCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ currency: "USD", converted: false }),
    );
  });

  it("reports a failed read", async () => {
    vi.mocked(fetchRevenueReport).mockRejectedValue(new Error("nope"));
    await render();
    await shows(labels.loadFailed);
    expect(container.textContent).toContain(labels.guide.title);
    expect(fetchRevenueOrders).not.toHaveBeenCalled();
  });

  it("reads everything in the currency of the site", async () => {
    vi.mocked(fetchRevenueReport).mockResolvedValue(
      report([{ ...usd, currency: "EUR" }, jpy], 0, {
        siteCurrency: "EUR",
        currency: "EUR",
        originals: ["JPY", "USD"],
        provisional: true,
      }),
    );
    const [order] = (
      await fetchRevenueOrders("", {} as never, {} as never, {
        currency: "USD",
        converted: false,
      })
    ).items;
    vi.mocked(fetchRevenueOrders).mockResolvedValue({
      items: [
        {
          ...order!,
          converted: { amountMinor: "261", refundedMinor: "218" },
        },
        { ...order!, eventId: "e2", orderId: "order-2", converted: null },
      ],
      pagination: { limit: 50, returned: 2, hasMore: false, nextCursor: null },
    });
    await render();
    expect(fetchRevenueReport).toHaveBeenCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      null,
      expect.anything(),
    );
    expect(fetchRevenueBreakdown).toHaveBeenCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ currency: "EUR", converted: true }),
    );
    await shows(labels.provisionalNotice);
    // The other currency has no rate.
    await shows("not included: 1 (refunds: 1)");
    await shows("order-1");
    expect(row("order-1").textContent).toContain("3.00 USD2.61");
    expect(row("order-2").textContent).toContain("3.00 USD");
  });

  it("converts to the currency in the address", async () => {
    globalThis.window.history.replaceState(null, "", "?convert=CNY");
    vi.mocked(fetchRevenueReport).mockResolvedValue(
      report([usd, jpy], 0, { unavailable: true }),
    );
    await render();
    expect(fetchRevenueReport).toHaveBeenCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      { currency: "CNY", converted: true },
      expect.anything(),
    );
    // Without rates, the page stays usable in the original currencies.
    await shows(labels.ratesUnavailable);
    expect(fetchRevenueOrders).toHaveBeenCalledWith(
      "site-1",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ currency: "USD", converted: false }),
    );
  });
});
