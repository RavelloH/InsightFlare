import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { handleEventRecordDetailContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/events";
import { handleRevenueContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/revenue";
import { operationForQueryRoute } from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
import { clearExchangeRates } from "@/lib/edge/events/exchange-rates";
import type { Env } from "@/lib/edge/types";
import {
  analyticsFilterRegistry,
  formatFilterDsl,
  parseFilterDsl,
  serializeFilterParams,
} from "@/lib/filter-contract/index";
import {
  buildRevenueOrderDistribution,
  revenueAmountGroups,
  type RevenueOrderDistribution,
} from "@/lib/revenue/distribution";
import { withRevenueRow } from "@/lib/revenue/filters";
import { type EventOrder, orderTotals } from "@/lib/revenue/order";
import {
  REVENUE_DIMENSIONS,
  type RevenueBreakdown,
  type RevenueBreakdownTrend,
  type RevenueOrdersPage,
  type RevenueReport,
} from "@/lib/revenue/report";

const DAY = 86_400_000;
const FROM = Date.parse("2026-08-10T00:00:00.000Z");
const TO = FROM + 3 * DAY;

let db: DatabaseSync;
let env: Env;
let siteConfig: string | null = null;

function visit(
  id: string,
  session: string,
  startedAt: number,
  values: Partial<
    Record<
      "pathname" | "country" | "utm_source" | "utm_medium" | "utm_campaign",
      string
    >
  > = {},
): void {
  db.prepare(
    `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
      last_activity_at, pathname, hostname, country, device_type, utm_source, utm_medium, utm_campaign)
     VALUES (?, 'site-1', 1, ?, ?, 'finalized', ?, ?, ?, 'shop.test', ?, 'desktop', ?, ?, ?)`,
  ).run(
    id,
    `visitor-${session}`,
    session,
    startedAt,
    startedAt + 1000,
    values.pathname ?? "/checkout",
    values.country ?? "US",
    values.utm_source ?? "",
    values.utm_medium ?? "",
    values.utm_campaign ?? "",
  );
}

function event(
  id: string,
  nameId: number,
  occurredAt: number,
  properties: object,
  identity: { visitId?: string; sessionId?: string; visitorId?: string } = {},
): void {
  db.prepare(
    `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
      visit_id, session_id, visitor_id, properties_json, node_count, payload_bytes)
     VALUES (1, ?, ?, ?, ?, 'server', ?, ?, ?, ?, 4, 40)`,
  ).run(
    id,
    nameId,
    occurredAt,
    occurredAt,
    identity.visitId ?? null,
    identity.sessionId ?? null,
    identity.visitorId ?? null,
    JSON.stringify(properties),
  );
}

const purchase = (
  orderId: string,
  at: number,
  amountMinor: number,
  extra: object = {},
  identity = {},
) =>
  event(
    `p-${orderId}`,
    -1,
    at,
    { orderId, amountMinor, currency: "USD", ...extra },
    identity,
  );
const refund = (
  refundId: string,
  orderId: string,
  at: number,
  amountMinor: number,
  currency = "USD",
) => event(refundId, -2, at, { refundId, orderId, amountMinor, currency });

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'site-1');
    PRAGMA foreign_keys = OFF;
    INSERT INTO sites(id, team_id, name, domain, created_at)
      VALUES ('site-1', 'team-1', 'Shop', 'shop.test', ${FROM / 1000 - 3_000_000});`);
  env = {
    DB: createSqliteD1Database(db),
    DAILY_SALT_SECRET: "test-secret",
    SITE_SETTINGS_KV: { get: async () => siteConfig },
  } as unknown as Env;

  // Session a enters from a campaign and orders on a later page.
  visit("a1", "a", FROM + 1000, {
    pathname: "/pricing",
    utm_source: "newsletter",
    utm_medium: "email",
    utm_campaign: "august",
  });
  visit("a2", "a", FROM + 2000);
  purchase(
    "a",
    FROM + 3000,
    1000,
    { kind: "initial" },
    {
      visitId: "a2",
    },
  );
  // Session b orders without a campaign, a day later.
  visit("b1", "b", FROM + DAY, { country: "DE" });
  purchase(
    "b",
    FROM + DAY + 1000,
    2000,
    { kind: "renewal" },
    { visitId: "b1" },
  );
  // Orders without a usable visit.
  purchase("none", FROM + 5000, 400);
  purchase("missing", FROM + 6000, 500, {}, { visitId: "unknown" });
  purchase("direct", FROM + 7000, 600, {}, { sessionId: "a" });
  purchase("jpy", FROM + 8000, 300, { currency: "JPY" });
  // An order of the campaign made before the window, refunded inside it.
  visit("old1", "old", FROM - 5 * DAY, {
    utm_source: "newsletter",
    utm_medium: "email",
    utm_campaign: "july",
  });
  purchase(
    "old",
    FROM - 5 * DAY + 1000,
    5000,
    { kind: "initial" },
    {
      visitId: "old1",
    },
  );
  refund("r-old", "old", FROM + DAY, 700);
  refund("r-b", "b", FROM + 2 * DAY, 2000);
  refund("r-late", "a", TO + DAY, 250);
  refund("r-unmatched", "gone", FROM + 9000, 50);
});

afterEach(() => db.close());

async function read<T>(
  operation:
    | "revenue-report"
    | "revenue-breakdown"
    | "revenue-distribution"
    | "revenue-orders",
  params: Record<string, string> = {},
  filter?: string,
): Promise<T> {
  const url = new URL(`https://app.test/api/private/${operation}`);
  for (const [key, value] of Object.entries({
    from: String(FROM),
    to: String(TO),
    // A breakdown with an interval is a trend.
    ...(operation === "revenue-report" ? { interval: "day" } : {}),
    timeZone: "UTC",
    ...params,
  }))
    url.searchParams.set(key, value);
  if (filter)
    for (const [key, value] of serializeFilterParams(
      parseFilterDsl(filter, analyticsFilterRegistry),
      analyticsFilterRegistry,
    ))
      url.searchParams.append(key, value);
  const response = await handleRevenueContract(env, "site-1", operation, url, {
    request: new Request("https://app.test/"),
  } as never);
  const body = (await response.json()) as { data: T };
  if (response.status !== 200)
    throw new Error(`${response.status}: ${JSON.stringify(body)}`);
  return body.data;
}

async function usd(filter?: string, params?: Record<string, string>) {
  const report = await read<RevenueReport>("revenue-report", params, filter);
  const row = report.currencies.find((item) => item.currency === "USD");
  return row
    ? [row.grossMinor, row.refundsMinor, row.netMinor, row.orders, row.refunds]
    : null;
}

describe("revenue report", () => {
  it("adds up each currency with its trend and identities", async () => {
    for (const operation of [
      "revenue-report",
      "revenue-breakdown",
      "revenue-orders",
    ])
      expect(operationForQueryRoute(operation)).toBe(operation);
    const report = await read<RevenueReport>("revenue-report");
    expect(report.timestamps).toEqual([FROM, FROM + DAY, FROM + 2 * DAY]);
    expect(report.currencies.map((row) => row.currency)).toEqual([
      "USD",
      "JPY",
    ]);
    expect(report.currencies[0]).toEqual({
      currency: "USD",
      exponent: 2,
      grossMinor: "4500",
      refundsMinor: "2750",
      netMinor: "1750",
      orders: 5,
      refunds: 3,
      averageOrderValueMinor: "900",
      // One visitor ordered twice, once with only the session ID.
      buyers: 2,
      // The order of the other visitor is a renewal.
      conversionBuyers: 1,
      ordersWithoutVisitor: 3,
      identity: { visit: 2, direct: 1, missing: 1, none: 1 },
      points: [
        {
          bucket: 0,
          grossMinor: "2500",
          refundsMinor: "50",
          orders: 4,
          buyers: 1,
          conversionBuyers: 1,
        },
        // A renewal makes a buyer of the day, but not a conversion.
        {
          bucket: 1,
          grossMinor: "2000",
          refundsMinor: "700",
          orders: 1,
          buyers: 1,
          conversionBuyers: 0,
        },
        {
          bucket: 2,
          grossMinor: "0",
          refundsMinor: "2000",
          orders: 0,
          buyers: 0,
          conversionBuyers: 0,
        },
      ],
    });
    expect(report.bucketVisitors).toEqual([1, 1, 0]);
    expect(report.diagnostics).toEqual({
      unmatchedRefunds: 1,
      currencyMismatchedRefunds: 0,
      overRefundedOrders: 0,
      conflictingReports: 0,
      issues: [
        {
          issue: "unmatched",
          eventId: "r-unmatched",
          orderId: "gone",
          currency: "USD",
          exponent: 2,
          amountMinor: "50",
          occurredAt: expect.any(Number),
          recorded: null,
          conflictId: null,
        },
      ],
    });
  });

  it("selects orders with a filter and lets refunds follow their order", async () => {
    // Order properties also match orders without an identity.
    expect(await usd('event.payload("/currency") eq "USD"')).toEqual([
      "4500",
      "2700",
      "1800",
      5,
      2,
    ]);
    // The refund belongs to an order made before the window.
    expect(await usd('event.payload("/kind") eq "initial"')).toEqual([
      "1000",
      "700",
      "300",
      1,
      1,
    ]);
    // A campaign is the entry of the session, not the checkout page.
    expect(await usd('utm.source eq "newsletter"')).toEqual([
      "1600",
      "700",
      "900",
      2,
      1,
    ]);
    expect(await usd('geo.country eq "DE"')).toEqual([
      "2000",
      "2000",
      "0",
      1,
      1,
    ]);
    // Refunds without a purchase and their checks need an unfiltered report.
    const filtered = await read<RevenueReport>(
      "revenue-report",
      {},
      'geo.country eq "DE"',
    );
    expect(filtered.diagnostics).toBeNull();
    expect(await usd('geo.country eq "FR"')).toBeNull();
  });

  it("applies the session scope to every order of a matching session", async () => {
    const pricing = 'page.path eq "/pricing"';
    expect(await usd(pricing)).toBeNull();
    // Includes the order that was sent with only the session ID.
    expect(await usd(pricing, { scope: "session" })).toEqual([
      "1600",
      "0",
      "1600",
      2,
      0,
    ]);
  });

  it("supports conditions on what a visitor bought", async () => {
    const bought =
      'EVENT { $.key eq "system:@purchase" AND $.payload("/currency") eq "USD" }';
    expect(await usd(`${bought} exists`, { scope: "visitor" })).toEqual([
      "3000",
      "2700",
      "300",
      2,
      2,
    ]);
    expect(
      await usd(`sum(${bought} -> payload("/amountMinor")) gte 1500`, {
        scope: "visitor",
      }),
    ).toEqual(["2000", "2700", "-700", 1, 2]);
  });

  it("breaks down without losing orders", async () => {
    const byChannel = await read<RevenueBreakdown>("revenue-breakdown", {
      currency: "USD",
      dimension: "channel",
    });
    expect(byChannel.other).toBeNull();
    expect(
      byChannel.items.map((row) => [
        row.value,
        row.grossMinor,
        row.refundsMinor,
        row.orders,
      ]),
    ).toEqual([
      ["direct", "2000", "2000", 1],
      ["email", "1600", "700", 2],
      [null, "900", "50", 2],
    ]);
    for (const [dimension, values] of [
      ["campaign", ["", "august", "july", null]],
      ["country", ["DE", "US", null]],
      ["device", ["desktop", null]],
      ["kind", ["renewal", "", "initial", null]],
      ["referrer", ["", null]],
    ] as const) {
      const { items } = await read<RevenueBreakdown>("revenue-breakdown", {
        currency: "USD",
        dimension,
      });
      expect(items.map((row) => row.value)).toEqual(values);
      const sum = (key: "grossMinor" | "refundsMinor") =>
        items.reduce((total, row) => total + Number(row[key]), 0);
      expect([sum("grossMinor"), sum("refundsMinor")]).toEqual([4500, 2750]);
    }
    const short = await read<RevenueBreakdown>("revenue-breakdown", {
      currency: "USD",
      dimension: "campaign",
      limit: "1",
    });
    expect(short.items).toHaveLength(2);
    expect(short.other).toMatchObject({
      values: 2,
      grossMinor: "1600",
      refundsMinor: "700",
    });
  });

  it("relates orders to the visitors under the same filter", async () => {
    // A visitor who orders twice, and one who does not order.
    purchase("b2", FROM + DAY + 2000, 100, {}, { visitId: "b1" });
    visit("c1", "c", FROM + DAY, { country: "DE" });
    const traffic = async (filter?: string, params = {}) => {
      const report = await read<RevenueReport>(
        "revenue-report",
        params,
        filter,
      );
      return [report.currencies[0]?.buyers, report.visitors];
    };
    expect(await traffic()).toEqual([2, 3]);
    expect(await traffic('geo.country eq "DE"')).toEqual([1, 2]);
    expect(await traffic('utm.source eq "newsletter"')).toEqual([1, 1]);
    // Only visitors with such an event would be left.
    expect(await traffic('event.payload("/kind") eq "initial"')).toEqual([
      1,
      null,
    ]);
    const visitors = async (dimension: string, filter?: string) =>
      Object.fromEntries(
        (
          await read<RevenueBreakdown>(
            "revenue-breakdown",
            { currency: "USD", dimension },
            filter,
          )
        ).items.map((row) => [String(row.value), row.visitors]),
      );
    expect(await visitors("country")).toEqual({
      DE: 2,
      US: 1,
      null: undefined,
    });
    // The checkout page has no campaign, but its session does.
    expect(await visitors("channel")).toEqual({
      direct: 2,
      email: 1,
      null: undefined,
    });
    expect(await visitors("channel", 'geo.country eq "DE"')).toEqual({
      direct: 2,
    });
    expect(await visitors("campaign")).toMatchObject({ "": 2, august: 1 });
    expect(await visitors("referrer")).toMatchObject({ "": 3 });
    expect(await visitors("device")).toMatchObject({ desktop: 3 });
    expect(Object.values(await visitors("kind"))).not.toContainEqual(
      expect.any(Number),
    );
  });

  it("keeps the values that the sort puts first within the limit", async () => {
    const first = async (sort: string, direction = "desc") => {
      const { items, other } = await read<RevenueBreakdown>(
        "revenue-breakdown",
        {
          currency: "USD",
          dimension: "country",
          limit: "1",
          sort,
          direction,
        },
      );
      expect(other).toMatchObject({ values: 1 });
      expect(other!.buyers).toBeUndefined();
      return items[0]!.value;
    };
    visit("c1", "c", FROM + 100);
    // The order of DE is larger and fully refunded.
    expect(await first("gross")).toBe("DE");
    expect(await first("net")).toBe("US");
    expect(await first("refunds", "asc")).toBe("US");
    expect(await first("aov", "asc")).toBe("US");
    // More visitors in US, so less of them ordered.
    expect(await first("visitors")).toBe("US");
    expect(await first("rpv")).toBe("DE");
    await expect(first("margin")).rejects.toThrow();
  });

  it("spreads each breakdown row over time", async () => {
    for (const filter of [undefined, 'event.payload("/currency") eq "USD"'])
      for (const dimension of REVENUE_DIMENSIONS) {
        const params = { currency: "USD", dimension, limit: "1" };
        const plain = await read<RevenueBreakdown>(
          "revenue-breakdown",
          params,
          filter,
        );
        const trend = await read<RevenueBreakdownTrend>(
          "revenue-breakdown",
          { ...params, interval: "day" },
          filter,
        );
        expect(trend.timestamps).toEqual([FROM, FROM + DAY, FROM + 2 * DAY]);
        const rows = [...trend.items, ...(trend.other ? [trend.other] : [])];
        expect(rows).toEqual(
          [...plain.items, ...(plain.other ? [plain.other] : [])].map(
            // A trend does not count people, whom its points would split.
            ({
              visitors: _visitors,
              buyers: _buyers,
              conversionBuyers: _conversionBuyers,
              ...row
            }) => expect.objectContaining(row),
          ),
        );
        const buckets = [0, 0, 0];
        for (const row of rows) {
          expect(
            row.points.reduce(
              (sum, point) => sum + Number(point.grossMinor),
              0,
            ),
          ).toBe(Number(row.grossMinor));
          for (const { bucket, grossMinor } of row.points)
            buckets[bucket]! += Number(grossMinor);
        }
        // The same as the trend of the whole report.
        expect(buckets).toEqual([2500, 2000, 0]);
      }
  });

  it("turns every breakdown row into a filter with the same numbers", async () => {
    for (const dimension of REVENUE_DIMENSIONS) {
      const { items } = await read<RevenueBreakdown>("revenue-breakdown", {
        currency: "USD",
        dimension,
      });
      for (const row of items) {
        if (row.value === null) continue;
        const document = withRevenueRow(
          { version: 1, root: null },
          dimension,
          row.value,
        );
        expect(
          (await usd(formatFilterDsl(document)))?.slice(0, 4),
          `${dimension}: ${row.value}`,
        ).toEqual([row.grossMinor, row.refundsMinor, row.netMinor, row.orders]);
      }
    }
  });

  it("lists orders with their refunds, newest first", async () => {
    const first = await read<RevenueOrdersPage>("revenue-orders", {
      currency: "USD",
      limit: "2",
    });
    expect(first.items).toEqual([
      expect.objectContaining({
        orderId: "b",
        amountMinor: "2000",
        refundedMinor: "2000",
        kind: "renewal",
        identity: "visit",
        sessionId: "b",
        visitorId: "visitor-b",
        userId: null,
        channel: "direct",
        referrer: "",
        campaign: "",
        pathname: "/checkout",
        country: "DE",
        device: "desktop",
      }),
      expect.objectContaining({
        orderId: "direct",
        identity: "direct",
        channel: "email",
        campaign: "august",
        pathname: null,
        country: null,
        browser: null,
      }),
    ]);
    const second = await read<RevenueOrdersPage>("revenue-orders", {
      currency: "USD",
      limit: "2",
      cursor: first.pagination.nextCursor!,
    });
    expect(second.items.map((row) => row.orderId)).toEqual(["missing", "none"]);
    expect(second.items[0]).toMatchObject({
      identity: "missing",
      sessionId: null,
      visitorId: null,
      channel: null,
      campaign: null,
    });
    const ids = async (params: Record<string, string>, filter?: string) =>
      (
        await read<RevenueOrdersPage>(
          "revenue-orders",
          { currency: "USD", ...params },
          filter,
        )
      ).items.map((row) => row.orderId);
    expect(await ids({ refund: "full" })).toEqual(["b"]);
    // Refunded after the window.
    expect(await ids({ refund: "partial" })).toEqual(["a"]);
    expect(await ids({ refund: "none" })).toEqual([
      "direct",
      "missing",
      "none",
    ]);
    expect(await ids({ search: "MISS" })).toEqual(["missing"]);
    for (const [link, orderIds] of [
      ["visit", ["b", "a"]],
      ["direct", ["direct"]],
      ["missing", ["missing"]],
      ["none", ["none"]],
    ] as const)
      expect(await ids({ link })).toEqual(orderIds);
    expect(await ids({}, 'utm.campaign eq "august"')).toEqual(["direct", "a"]);
    await expect(
      ids({ search: "other", cursor: first.pagination.nextCursor! }),
    ).rejects.toThrow(/^400/);
  });

  it("rejects invalid requests", async () => {
    for (const [operation, params] of [
      ["revenue-report", { from: "nope" }],
      ["revenue-breakdown", { currency: "usd", dimension: "channel" }],
      ["revenue-breakdown", { currency: "USD", dimension: "city" }],
      ["revenue-orders", {}],
      ["revenue-orders", { currency: "USD", refund: "some" }],
      ["revenue-orders", { currency: "USD", link: "some" }],
    ] as const)
      await expect(read(operation, params)).rejects.toThrow(/^400/);
  });
});

describe("order amount distribution", () => {
  const distribution = (params: Record<string, string>, filter?: string) =>
    read<RevenueOrderDistribution>("revenue-distribution", params, filter);

  it("ranks and bands every order of one currency, before refunds", async () => {
    expect(await distribution({ currency: "USD" })).toEqual({
      currency: "USD",
      orders: 5,
      p50Minor: 600,
      p90Minor: 2000,
      minimumMinor: 400,
      maximumMinor: 2000,
      bands: [
        { fromMinor: 200, toMinor: 500, orders: 1 },
        { fromMinor: 500, toMinor: 1000, orders: 2 },
        { fromMinor: 1000, toMinor: 2000, orders: 1 },
        { fromMinor: 2000, toMinor: 5000, orders: 1 },
      ],
    });
  });

  it("groups the same as amounts already at hand, free orders apart", async () => {
    const amounts = [0, 1, 7, 49, 50, 199, 200, 1_000_000];
    amounts.forEach((amount, index) =>
      event(`p-g${index}`, -1, FROM + 100 + index, {
        orderId: `g${index}`,
        amountMinor: amount,
        currency: "GBP",
      }),
    );
    const result = await distribution({ currency: "GBP" });
    expect(result).toEqual(
      buildRevenueOrderDistribution(revenueAmountGroups(amounts), "GBP"),
    );
    expect(result).toMatchObject({ p50Minor: 49, p90Minor: 1_000_000 });
    expect(result.bands.slice(0, 3)).toEqual([
      { fromMinor: 0, toMinor: 1, orders: 1 },
      { fromMinor: 1, toMinor: 2, orders: 1 },
      { fromMinor: 2, toMinor: 5, orders: 0 },
    ]);
  });

  it("follows filters and conversion, and is empty without orders", async () => {
    expect(
      await distribution({ currency: "USD" }, 'geo.country eq "DE"'),
    ).toMatchObject({ orders: 1, p50Minor: 2000, p90Minor: 2000 });
    const report = await read<RevenueReport>("revenue-report", {
      convert: "EUR",
    });
    const converted = await distribution({ convert: "EUR" });
    expect(converted).toMatchObject({
      currency: "EUR",
      orders: report.currencies.find((row) => row.currency === "EUR")!.orders,
    });
    expect(await distribution({ currency: "CHF" })).toMatchObject({
      orders: 0,
      p50Minor: null,
      p90Minor: null,
      bands: [],
    });
  });
});

describe("order of an event", () => {
  const detailOf = async (eventId: string, audience?: "public-share") => {
    const url = new URL("https://x.test/");
    url.search = new URLSearchParams({
      eventId,
      from: String(FROM),
      to: String(TO),
    }).toString();
    const response = await handleEventRecordDetailContract(
      env,
      "site-1",
      url,
      {} as never,
      audience ? siteQueryContext("site-1", audience) : undefined,
    );
    const { data } = (await response.json()) as {
      data: { context: { sessionId: string }; order?: EventOrder };
    };
    return data;
  };

  it("contains refunds outside the time range and the visit of the purchase", async () => {
    purchase("o", FROM + 1, 1000, { coupon: "X" }, { visitId: "a2" });
    refund("o-1", "o", FROM + 2, 300);
    refund("o-2", "o", TO + DAY, 200);
    refund("o-3", "o", TO + DAY, 100, "EUR");
    const opened = await detailOf("o-1");
    expect(opened.context.sessionId).toBe("a");
    expect(opened.order).toMatchObject({
      orderId: "o",
      purchase: { eventId: "p-o", properties: { coupon: "X" } },
    });
    expect(opened.order!.refunds).toHaveLength(3);
    expect(orderTotals(opened.order!)).toEqual({
      refundedMinor: "500",
      netMinor: "500",
      state: "partial",
      overRefunded: false,
      currencyMismatch: true,
    });
  });

  it("adds up more refunds than it lists", async () => {
    purchase("many", FROM + 1, 1000);
    for (let i = 0; i < 205; i += 1)
      refund(`many-${i}`, "many", FROM + 2 + i, 2);
    const { order } = await detailOf("many-0");
    expect(order!.refunds).toHaveLength(200);
    // The opened refund is listed, although it is the oldest.
    expect(order!.refunds[0]!.eventId).toBe("many-0");
    expect(orderTotals(order!)).toMatchObject({
      refundedMinor: "410",
      state: "partial",
    });
  });

  it("is only for confirmed events and the private dashboard", async () => {
    refund("lost", "nowhere", FROM + 2, 300);
    const lost = (await detailOf("lost")).order!;
    expect(lost.purchase).toBeNull();
    expect(orderTotals(lost)).toBeNull();
    // A public share cannot open events at all.
    expect(await detailOf("lost", "public-share")).toBeUndefined();
  });
});

describe("report currency", () => {
  const date = (at: number) => new Date(at).toISOString().slice(0, 10);
  /** Units per dollar; a purchase made before the window has its own rate. */
  const RATES: Record<string, Record<string, number>> = {
    EUR: { [date(FROM)]: 0.5, [date(FROM - 5 * DAY)]: 0.8 },
    JPY: { [date(FROM - 2 * DAY)]: 150 },
    ZWG: {},
  };
  const request = vi.fn(async (url: string) => {
    const currency = /history\/(\w+)\.json$/.exec(url)![1]!;
    return Response.json({
      schema: 1,
      base: "USD",
      currency,
      rates: RATES[currency],
    });
  });
  const totals = (report: RevenueReport) =>
    report.currencies.map((row) => [
      row.currency,
      row.grossMinor,
      row.refundsMinor,
      row.orders,
      row.refunds,
    ]);

  beforeEach(() => {
    clearExchangeRates();
    request.mockClear();
    vi.stubGlobal("fetch", request);
    siteConfig = null;
  });
  afterEach(() => vi.unstubAllGlobals());

  it("converts each order at the rate of its purchase", async () => {
    const report = await read<RevenueReport>("revenue-report", {
      convert: "EUR",
    });
    // 1000, 400, 500, 600 and 2000 US cents at 0.5, and 300 yen at 0.5 / 150.
    // The yen have no rate on their day and use that of two days before, but
    // the euro has none there: no common day within a week.
    expect(totals(report)).toEqual([
      ["EUR", "2250", "1585", 5, 3],
      ["JPY", "300", "0", 1, 0],
    ]);
    expect(report.currencies[0]!.buyers).toBe(2);
    expect(report.reporting).toEqual({
      siteCurrency: null,
      currency: "EUR",
      originals: ["JPY", "USD"],
      provisional: true,
      unavailable: false,
    });
    expect(request.mock.calls.map(([url]) => url).sort()).toEqual([
      "https://rates.insightflare.net/v1/revenue/history/EUR.json",
      "https://rates.insightflare.net/v1/revenue/history/JPY.json",
    ]);
    // The rates stay in memory.
    await read("revenue-report", { convert: "EUR" });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps rows, orders and filters in step with the total", async () => {
    purchase("odd", FROM + 10_000, 333, { kind: "renewal" });
    refund("r-odd", "odd", FROM + DAY, 333);
    purchase("zwg", FROM + 11_000, 900, { currency: "ZWG" });
    const convert = "JPY";
    const report = await read<RevenueReport>("revenue-report", { convert });
    const [total, rest] = report.currencies;
    expect([total!.currency, rest!.currency]).toEqual(["JPY", "ZWG"]);
    expect(rest).toMatchObject({ grossMinor: "900", orders: 1 });
    for (const dimension of REVENUE_DIMENSIONS) {
      const { items } = await read<RevenueBreakdown>("revenue-breakdown", {
        convert,
        dimension,
      });
      const sum = (key: "grossMinor" | "refundsMinor") =>
        String(items.reduce((all, row) => all + Number(row[key]), 0));
      expect([sum("grossMinor"), sum("refundsMinor")]).toEqual([
        total!.grossMinor,
        total!.refundsMinor,
      ]);
    }
    const { items } = await read<RevenueOrdersPage>("revenue-orders", {
      convert,
    });
    expect(
      items.reduce(
        (all, row) => all + Number(row.converted?.amountMinor ?? 0),
        0,
      ),
    ).toBe(Number(total!.grossMinor));
    const byId = Object.fromEntries(items.map((row) => [row.orderId, row]));
    expect(byId.zwg).toMatchObject({ currency: "ZWG", converted: null });
    expect(byId.odd).toMatchObject({
      currency: "USD",
      amountMinor: "333",
      converted: { amountMinor: "500", refundedMinor: "500" },
    });
    const filtered = await read<RevenueReport>(
      "revenue-report",
      { convert },
      'event.payload("/kind") eq "renewal"',
    );
    // 20.00 and 3.33 dollars, both refunded.
    expect(totals(filtered)).toEqual([["JPY", "3500", "3500", 2, 2]]);
  });

  it("uses the currency of the site unless another one is chosen", async () => {
    siteConfig = JSON.stringify({ revenueReportCurrency: "JPY" });
    const byDefault = await read<RevenueReport>("revenue-report");
    expect(byDefault.reporting).toMatchObject({
      siteCurrency: "JPY",
      currency: "JPY",
    });
    const original = await read<RevenueReport>("revenue-report", {
      currency: "USD",
    });
    expect(original.reporting).toMatchObject({
      siteCurrency: "JPY",
      currency: null,
    });
    expect(original.currencies).toHaveLength(2);
    await expect(
      read("revenue-report", { currency: "USD", convert: "EUR" }),
    ).rejects.toThrow("400");
    await expect(read("revenue-orders")).rejects.toThrow("400");
  });

  it("falls back to the original currencies without rates", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const report = await read<RevenueReport>("revenue-report", {
      convert: "EUR",
    });
    expect(report.reporting).toMatchObject({
      currency: null,
      unavailable: true,
    });
    expect(report.currencies[0]).toMatchObject({
      currency: "USD",
      grossMinor: "4500",
    });
    await expect(read("revenue-orders", { convert: "EUR" })).rejects.toThrow();
  });

  it("reads no rates for orders that are already in the currency", async () => {
    db.exec(
      `DELETE FROM events WHERE json_extract(properties_json, '$.currency') = 'JPY'`,
    );
    const report = await read<RevenueReport>("revenue-report", {
      convert: "USD",
    });
    expect(totals(report)).toEqual([["USD", "4500", "2750", 5, 3]]);
    expect(request).not.toHaveBeenCalled();
  });
});
