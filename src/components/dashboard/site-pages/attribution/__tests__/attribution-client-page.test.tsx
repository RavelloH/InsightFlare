import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AttributionClientPage } from "@/components/dashboard/site-pages/attribution/attribution-client-page";
import {
  createAttributionMetricItems,
  formatDelay,
} from "@/components/dashboard/site-pages/attribution/attribution-metrics";
import { TimeZoneProvider } from "@/components/time-zone-provider";
import type {
  AttributionPath,
  AttributionPathGroup,
  AttributionPathReport,
} from "@/lib/attribution/paths";
import type {
  AttributionGroup,
  AttributionReport,
  AttributionRow,
} from "@/lib/attribution/report";
import {
  fetchAttributionPaths,
  fetchAttributionReport,
} from "@/lib/dashboard/client/data/attribution";
import { createGoal, fetchGoals } from "@/lib/dashboard/client/data/goals";
import {
  fetchEventTypesTab,
  fetchOverviewPageCardTab,
} from "@/lib/dashboard/client/data/tabs";
import { getMessages } from "@/lib/i18n/messages";

vi.mock("@/lib/dashboard/client/data/attribution", () => ({
  fetchAttributionPaths: vi.fn(),
  fetchAttributionReport: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/data/goals", () => ({
  createGoal: vi.fn(),
  fetchGoals: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/data/tabs", async (original) => ({
  ...(await original<object>()),
  fetchEventTypesTab: vi.fn(),
  fetchOverviewPageCardTab: vi.fn(),
}));

const messages = getMessages("en");
const labels = messages.attribution;

const credit = (conversions: number, gross: number) => ({
  conversions,
  grossMinor: String(gross),
  refundsMinor: "0",
  netMinor: String(gross),
});
const row = (
  value: string | null,
  lastNonDirect: number,
  first: number,
): AttributionRow => ({
  value,
  models: {
    last_non_direct: credit(lastNonDirect, lastNonDirect * 1000),
    last: credit(0, 0),
    first: credit(first, first * 1000),
    linear: credit(1 / 3, 333),
  },
  points: [
    {
      bucket: 0,
      models: {
        last_non_direct: {
          conversions: lastNonDirect,
          grossMinor: String(lastNonDirect * 1000),
        },
      },
    },
  ],
});
const group = (extra: Partial<AttributionGroup> = {}): AttributionGroup => ({
  currency: "USD",
  exponent: 2,
  conversions: 8,
  visitors: 6,
  attributed: 6,
  grossMinor: "8000",
  refundsMinor: "2000",
  netMinor: "6000",
  averageTouches: 2.5,
  averageDelayMs: 3.5 * 86_400_000,
  items: [row("email", 5, 1), row("paid_search", 1, 5), row(null, 2, 2)],
  other: null,
  ...extra,
});
const orders = (...groups: AttributionGroup[]): AttributionReport => ({
  reporting: {
    siteCurrency: null,
    currency: null,
    originals: [],
    provisional: false,
    unavailable: false,
  },
  groups,
  trend: { timestamps: [Date.UTC(2026, 7, 10)], visitors: 24 },
});

const path = (
  steps: string[],
  conversions: number,
  earlier = false,
): AttributionPath => ({
  steps,
  earlier,
  conversions,
  grossMinor: String(conversions * 1000),
  refundsMinor: "0",
  netMinor: String(conversions * 1000),
  averageDelayMs: steps.length ? 3 * 86_400_000 : null,
});
const pathGroup = (
  extra: Partial<AttributionPathGroup> = {},
): AttributionPathGroup => ({
  currency: "USD",
  exponent: 2,
  conversions: 8,
  attributed: 6,
  sessions: [
    { from: 1, to: 2, conversions: 3 },
    { from: 2, to: 5, conversions: 2 },
    { from: 5, to: null, conversions: 1 },
  ],
  delays: [
    { from: 0, to: 3_600_000, conversions: 2 },
    { from: 3_600_000, to: 86_400_000, conversions: 1 },
    { from: 86_400_000, to: 3 * 86_400_000, conversions: 2 },
    { from: 30 * 86_400_000, to: null, conversions: 1 },
  ],
  paths: [
    path(["email"], 3),
    path(["paid_search", "email", "email"], 2),
    path(["direct", "direct", "direct", "email"], 1, true),
    path([], 2),
  ],
  other: null,
  flows: [
    {
      position: 2,
      source: "paid_search",
      target: "email",
      conversions: 2,
      grossMinor: "2000",
    },
    {
      position: 1,
      source: "email",
      target: null,
      conversions: 6,
      grossMinor: "6000",
    },
  ],
  ...extra,
});
const journeys = (
  ...groups: AttributionPathGroup[]
): AttributionPathReport => ({
  reporting: null,
  groups,
});

const metrics = (
  from: AttributionGroup | undefined,
  previous: AttributionGroup | null | undefined,
  purchases = true,
  visitors: number | null = 24,
) =>
  Object.fromEntries(
    createAttributionMetricItems({
      locale: "en",
      messages,
      purchases,
      counting: "session",
      renewals: false,
      current: { group: from, visitors },
      previous: previous === null ? null : { group: previous, visitors: 24 },
      exponent: 2,
      comparisonLabel: "Before",
    }).map((item) => [item.id, item]),
  );

describe("attribution numbers", () => {
  it("shows orders, amounts and journeys", () => {
    const items = metrics(group(), null);
    expect(items.orders).toMatchObject({
      value: "8",
      detail: labels.withoutRenewals,
    });
    expect(items.grossMinor!.value).toBe("80.00");
    expect(items.netMinor!.detail).toBe("After refunds of 20.00");
    expect(items.averageValue!.value).toBe("10.00");
    expect(items.conversionRate).toMatchObject({
      value: "25%",
      detail: "6 of 24 visitors converted",
    });
    expect(items.averageTouches!.value).toBe("2.5");
    expect(items.averageDelay!.value).toBe("3.5 days");
    expect(items.coverage).toMatchObject({
      value: "75%",
      detail: "2 not attributable",
    });
    expect(Object.keys(items)).toHaveLength(8);
    // A filter on events only leaves visitors who have one.
    expect(metrics(group(), null, true, null).conversionRate).toMatchObject({
      value: "—",
      detail: messages.revenue.visitorsUnavailable,
    });
    expect(formatDelay("en", null)).toBe("—");
    expect(formatDelay("en", 60_000)).not.toContain("day");
  });

  it("compares periods without judging the length of a journey", () => {
    const items = metrics(
      group(),
      group({ grossMinor: "4000", averageTouches: 2 }),
    );
    expect(items.grossMinor).toMatchObject({
      detail: "Before: 40.00",
      change: { value: "+100.0%", tone: "positive" },
    });
    expect(items.averageTouches!.change).toMatchObject({
      value: "+25.0%",
      tone: "neutral",
    });
    expect(metrics(group(), undefined).orders).toMatchObject({
      detail: "Before: 0",
      change: undefined,
    });
  });

  it("shows zeros without conversions, and no amounts for goals", () => {
    const items = metrics(undefined, null, false);
    expect(Object.keys(items)).toEqual([
      "conversions",
      "converted",
      "conversionRate",
      "averageTouches",
      "averageDelay",
      "coverage",
    ]);
    expect(items.conversions).toMatchObject({
      value: "0",
      detail: labels.countingDetails.session,
    });
    expect(items.conversionRate!.value).toBe("0%");
    expect(items.coverage!.value).toBe("—");
  });
});

describe("AttributionClientPage", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // The default period moves on with every minute, which reads again.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    globalThis.window.history.replaceState(null, "", "/en/app/t/s/attribution");
    vi.mocked(fetchAttributionReport).mockResolvedValue(orders(group()));
    vi.mocked(fetchAttributionPaths).mockResolvedValue(journeys(pathGroup()));
    vi.mocked(fetchGoals).mockResolvedValue({
      ok: true,
      data: {
        items: [{ id: "g1", name: "Signed up" }],
        pagination: { hasMore: false, nextCursor: null },
      },
    } as unknown as Awaited<ReturnType<typeof fetchGoals>>);
    vi.mocked(fetchEventTypesTab).mockResolvedValue({
      items: [
        { label: "download", kind: "custom", eventKey: "custom:download" },
        { label: "@purchase", kind: "business", eventKey: "system:@purchase" },
      ],
      pagination: { hasMore: false, nextCursor: null },
    } as unknown as Awaited<ReturnType<typeof fetchEventTypesTab>>);
    vi.mocked(fetchOverviewPageCardTab).mockResolvedValue({
      items: [{ label: "/pricing" }],
      pagination: { hasMore: false, nextCursor: null },
    } as unknown as Awaited<ReturnType<typeof fetchOverviewPageCardTab>>);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 15_000 } },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const render = (canManage = false) =>
    act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TimeZoneProvider>
            <TooltipProvider>
              <LayerManagerProvider>
                <AttributionClientPage
                  locale="en"
                  messages={messages}
                  siteId="site-1"
                  pathname="/en/app/t/s/attribution"
                  canManage={canManage}
                />
              </LayerManagerProvider>
            </TooltipProvider>
          </TimeZoneProvider>
        </QueryClientProvider>,
      );
    });
  const shows = (text: string) =>
    vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain(text);
    });
  const visit = (search: string) =>
    globalThis.window.history.replaceState(
      null,
      "",
      `/en/app/t/s/attribution?${search}`,
    );
  const requests = () =>
    vi.mocked(fetchAttributionReport).mock.calls.map((call) => call[3]);

  it("reads the channels once and the other tables apart", async () => {
    await render();
    await shows(labels.unattributed);
    await shows(labels.modelDescriptions.last_non_direct);
    await shows(labels.refundNotice);
    await shows("62.5%");
    for (const title of [
      labels.trendTitle,
      labels.sourcesTitle,
      labels.utmTitle,
      labels.visitorsTitle,
      labels.compareTitle,
    ])
      expect(container.textContent).toContain(title);
    const request = {
      conversion: "purchase",
      lookback: 30,
      counting: "visitor",
      renewals: false,
      source: null,
    };
    expect(requests()).toEqual([
      { ...request, dimension: "channel", trend: true },
      { ...request, dimension: "source", trend: false },
      { ...request, dimension: "country", trend: false },
    ]);
  });

  it("sorts by the shown model from the start", async () => {
    vi.mocked(fetchAttributionReport).mockResolvedValue(
      // The report starts with the most conversions under any model.
      orders(
        group({
          items: [
            row("paid_search", 1, 9),
            row("email", 5, 1),
            row("social", 3, 2),
            row(null, 2, 2),
          ],
        }),
      ),
    );
    await render();
    await shows("62.5%");
    const order = () =>
      Array.from(
        container.querySelector("table")!.querySelectorAll("tbody tr"),
        (item) => item.querySelector("td")!.textContent,
      );
    expect(order()).toEqual([
      "Email",
      "Social",
      labels.unattributed,
      "Paid search",
    ]);
    // The model belongs to the page, not to one of its cards.
    expect(
      container.querySelectorAll(`[aria-label="${labels.model}"]`),
    ).toHaveLength(1);
  });

  it("shows the way to the conversion, its length and its time", async () => {
    await render();
    await shows(labels.pathsTitle);
    for (const text of [
      "1 session350%",
      "2–4 sessions233.3%",
      "5+ sessions116.7%",
      "Within 1 hour233.3%",
      "1–3 days",
      "30 days or more",
    ])
      await shows(text);
    const diagram = container.querySelector(
      `svg[aria-label="${labels.pathsTitle}"]`,
    )!;
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(diagram.querySelectorAll("path")).toHaveLength(2);
    });
    expect(diagram.textContent).toContain(labels.pathSteps.last);
    expect(diagram.textContent).toContain(`${labels.conversion} 6`);
    await shows(`6${labels.attributedOrders}`);
    // The same source several times in a row is one step with a count.
    await shows("×2");
    await shows(labels.pathSteps.earlier);
    await shows("3 days");
    // The diagram and the first tab of the table share one report.
    expect(fetchAttributionPaths).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchAttributionPaths).mock.calls[0]![3]).toEqual({
      conversion: "purchase",
      dimension: "channel",
      lookback: 30,
      counting: "visitor",
      renewals: false,
      source: null,
    });
  });

  it("only lists paths if every conversion took one session", async () => {
    vi.mocked(fetchAttributionPaths).mockResolvedValue(
      journeys(
        pathGroup({
          conversions: 3,
          attributed: 3,
          sessions: [{ from: 1, to: 2, conversions: 3 }],
          paths: [path(["email"], 3)],
        }),
      ),
    );
    await render();
    await shows(labels.singleSession);
    await shows(labels.commonPathsTitle);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).not.toContain(labels.pathsTitle);
      expect(container.textContent).not.toContain(labels.delaysTitle);
    });
  });

  it("keeps the rest of the page if the paths cannot be read", async () => {
    vi.mocked(fetchAttributionPaths).mockRejectedValue(new Error("offline"));
    await render();
    await shows(labels.unattributed);
    await shows(labels.loadFailed);
    expect(container.textContent).toContain(labels.trendTitle);
    expect(container.textContent).not.toContain(labels.delaysTitle);
  });

  it("takes every choice from the address", async () => {
    visit("model=linear&lookback=90&renewals=1&convert=EUR");
    await render();
    await shows(labels.modelDescriptions.linear);
    await shows("0.33");
    expect(requests()[0]).toEqual({
      conversion: "purchase",
      dimension: "channel",
      lookback: 90,
      counting: "visitor",
      trend: true,
      renewals: true,
      source: { currency: "EUR", converted: true },
    });
  });

  it("shows a goal by name, without amounts and currencies", async () => {
    visit("conversion=goal:g1&lookback=5&model=unknown&counting=every");
    vi.mocked(fetchAttributionReport).mockResolvedValue({
      reporting: null,
      groups: [group({ currency: null, exponent: null })],
    });
    await render();
    await shows("Signed up");
    await shows(labels.modelDescriptions.last_non_direct);
    await shows("62.5%");
    expect(requests()[0]).toMatchObject({
      conversion: "goal:g1",
      lookback: 30,
      counting: "every",
    });
    await shows(labels.countingDetails.every);
    expect(container.textContent).not.toContain(messages.revenue.gross);
    expect(container.textContent).not.toContain(labels.withoutRenewals);
  });

  it("names a page by its path", async () => {
    visit("conversion=page:/thanks");
    vi.mocked(fetchAttributionReport).mockResolvedValue({
      reporting: null,
      groups: [group({ currency: null, exponent: null })],
    });
    await render();
    await shows("/thanks");
    expect(requests()[0]).toMatchObject({ conversion: "page:/thanks" });
  });

  it("offers goals, pages and events, and keeps the choice in the address", async () => {
    await render();
    await shows(labels.purchases);
    expect(fetchEventTypesTab).not.toHaveBeenCalled();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          `[aria-label="${labels.conversion}: ${labels.purchases}"]`,
        )!
        .click(),
    );
    const option = (text: string) =>
      Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent === text,
      );
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(option("download")).toBeDefined();
    });
    expect(option("/pricing")).toBeDefined();
    expect(option("@purchase (business)")).toBeUndefined();
    expect(container.textContent).toContain(messages.revenue.gross);
    vi.mocked(fetchAttributionReport).mockResolvedValue({
      reporting: null,
      groups: [group({ currency: null, exponent: null })],
    });
    await act(async () => option("download")!.click());
    expect(globalThis.window.location.search).toBe(
      "?conversion=event:custom:download",
    );
    // The cards and controls of purchases leave after their transition.
    await shows(labels.countingDetails.visitor);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).not.toContain(messages.revenue.gross);
      expect(container.textContent).not.toContain(labels.withoutRenewals);
    });
  });

  it("still offers events if the pages cannot be read", async () => {
    vi.mocked(fetchOverviewPageCardTab).mockRejectedValue(new Error("offline"));
    await render();
    await shows(labels.purchases);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          `[aria-label="${labels.conversion}: ${labels.purchases}"]`,
        )!
        .click(),
    );
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.body.textContent).toContain("download");
    });
  });

  it("saves a custom condition as a goal", async () => {
    const filterDsl = 'page.path eq "/thanks"';
    visit(`conversion=${encodeURIComponent(`filter:${filterDsl}`)}`);
    vi.mocked(fetchAttributionReport).mockResolvedValue({
      ...orders(group({ currency: null, exponent: null })),
      reporting: null,
    });
    vi.mocked(createGoal).mockResolvedValue({
      data: { goal: { id: "g1" } },
    } as unknown as Awaited<ReturnType<typeof createGoal>>);
    await render(true);
    await shows(labels.customCondition);
    expect(requests()[0]).toMatchObject({ conversion: `filter:${filterDsl}` });
    const button = (text: string) =>
      Array.from(document.querySelectorAll("button")).find((item) =>
        item.textContent?.includes(text),
      )!;
    await act(async () => button(labels.saveAsGoal).click());
    const input = document.querySelector<HTMLInputElement>("#goal-name")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "Signed up");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      input
        .closest("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    expect(createGoal).toHaveBeenCalledWith("site-1", {
      name: "Signed up",
      filterDsl,
    });
    await shows("Signed up");
    expect(globalThis.window.location.search).toBe("?conversion=goal:g1");
    // Only offered for a condition, and to those who can manage goals.
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).not.toContain(labels.saveAsGoal);
    });
  });

  const cells = (table: Element) =>
    Array.from(table.querySelectorAll("tbody tr"), (item) =>
      Array.from(item.querySelectorAll("td"), (cell) => cell.textContent),
    );
  const tableRow = (text: string, table = 0) =>
    Array.from(
      container.querySelectorAll("table")[table]!.querySelectorAll("tbody tr"),
    ).find((item) => item.textContent?.includes(text))!;
  const click = (element: Element) =>
    act(async () => {
      element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

  it("shows the credits of a selected value in the other tables", async () => {
    await render();
    await shows("62.5%");
    await shows(labels.selectionHint);
    // Conversions without a known session cannot be selected.
    await click(tableRow(labels.unattributed));
    expect(globalThis.window.location.search).toBe("");
    vi.mocked(fetchAttributionReport).mockResolvedValue(
      orders(group({ items: [row("DE", 3, 0), row("FR", 1, 0)] })),
    );
    vi.mocked(fetchAttributionReport).mockClear();
    await click(tableRow("Email"));
    expect(globalThis.window.location.search).toBe("?credited=channel:email");
    await shows(labels.selectionNote);
    await shows("Conversions credited to Channel");
    // Shares are based on the credited conversions, not on all of them.
    await shows("75%");
    const match = { dimension: "channel", value: "email" };
    // The table of the selection, the numbers and the chart stay.
    expect(
      requests().map(({ dimension, match: of }) => [dimension, of]),
    ).toEqual([
      ["source", match],
      ["country", match],
    ]);
    await click(tableRow("Email"));
    expect(globalThis.window.location.search).toBe("");
    await shows(labels.selectionHint);
  });

  it("compares the tables with another period", async () => {
    visit("compare=previous&versus=goal:g1");
    const periods: number[] = [];
    vi.mocked(fetchAttributionReport).mockImplementation(
      async (_site, { from }) => {
        periods.push(from);
        return from === Math.max(...periods)
          ? orders(group())
          : orders(group({ items: [row("email", 4, 0), row("social", 2, 0)] }));
      },
    );
    await render();
    const first = () => cells(container.querySelector("table")!);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(first()).toEqual([
        ["Email", "4", "5", "+25.0%"],
        [labels.unattributed, "0", "2", messages.common.new],
        ["Paid search", "0", "1", messages.common.new],
        ["Social", "2", "0", "-100.0%"],
      ]);
    });
    // The models and other conversions are only compared for this period.
    expect(container.querySelectorAll("table")[3]!.textContent).toContain(
      labels.models.first,
    );
    expect(
      container.querySelectorAll(`[aria-label="${labels.compareBy}"]`),
    ).toHaveLength(5);
  });

  it("compares conversions by the same dimension", async () => {
    visit("versus=event:custom:download&versus=nonsense&versus=purchase");
    const counted = (...items: AttributionRow[]): AttributionReport => ({
      reporting: null,
      groups: [
        group({
          currency: null,
          exponent: null,
          items,
          other: { ...row(null, 4, 0), values: 9 },
        }),
      ],
    });
    vi.mocked(fetchAttributionReport).mockImplementation(
      async (_site, _window, _filters, { conversion }) =>
        conversion === "purchase"
          ? orders(group())
          : counted(row("email", 12, 0)),
    );
    await render();
    await shows(labels.conversionsTitle);
    const compared = () =>
      Array.from(container.querySelectorAll("table")).find((table) =>
        table.querySelector("thead")?.textContent?.includes("download"),
      )!;
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(cells(compared())).toEqual([
        ["Email", "5", "12"],
        [labels.unattributed, "2", "0"],
        // Too few to be listed, so it is part of the rest.
        ["Paid search", "1", "—"],
        [labels.restValues, "0", "4"],
      ]);
    });
    await click(container.querySelector('[aria-label="Remove download"]')!);
    expect(globalThis.window.location.search).toBe("");
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(compared()).toBeUndefined();
    });
  });

  it("only reads other conversions once they are added", async () => {
    await render();
    await shows(labels.unattributed);
    expect(
      requests().every(({ conversion }) => conversion === "purchase"),
    ).toBe(true);
    await click(
      container.querySelector(
        `[aria-label="${labels.conversionsTitle}: ${labels.addConversion}"]`,
      )!,
    );
    const options = () =>
      Array.from(document.querySelectorAll("button[aria-pressed]"));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(options().map(({ textContent }) => textContent)).toContain(
        "Signed up",
      );
    });
    // The page already shows purchases.
    expect(options().map(({ textContent }) => textContent)).not.toContain(
      labels.purchases,
    );
    await click(
      options().find(({ textContent }) => textContent === "Signed up")!,
    );
    expect(globalThis.window.location.search).toBe("?versus=goal:g1");
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(requests().map(({ conversion }) => conversion)).toContain(
        "goal:g1",
      );
    });
  });

  it("shows zeros and a hint without purchases", async () => {
    vi.mocked(fetchAttributionReport).mockResolvedValue(orders());
    await render();
    await shows(labels.noPurchases);
    await shows("0.00");
  });

  it("says so if the report cannot be read", async () => {
    vi.mocked(fetchAttributionReport).mockRejectedValue(new Error("offline"));
    await render();
    await shows(labels.loadFailed);
    expect(container.textContent).toContain(labels.purchases);
  });
});
