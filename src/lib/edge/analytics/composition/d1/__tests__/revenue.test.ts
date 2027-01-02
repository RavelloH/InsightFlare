import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  handlePlannedSiteRevenueBreakdown,
  handlePlannedSiteRevenueOrdersSearch,
  handlePlannedSiteRevenueSummary,
  handlePlannedSiteRevenueTimeseries,
} from "@/lib/api-v1/analytics/revenue";
import {
  AnalyticsRevenueBreakdownResponseSchema,
  AnalyticsRevenueOrdersSearchResponseSchema,
  AnalyticsRevenueSummaryResponseSchema,
  AnalyticsRevenueTimeseriesResponseSchema,
} from "@/lib/api-v1/contract/wire";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import { clearExchangeRates } from "@/lib/edge/events/exchange-rates";
import type { Env } from "@/lib/edge/types";
import type { RevenueDimension } from "@/lib/revenue/report";

const DAY = 86_400_000;
const FROM = Date.parse("2026-08-10T00:00:00.000Z");
const iso = (at: number) => new Date(at).toISOString();
const timeRange = {
  kind: "absolute" as const,
  from: iso(FROM),
  to: iso(FROM + 3 * DAY),
};
const JP = { type: "dsl", expression: 'geo.country eq "JP"' };

let db: DatabaseSync;
let env: Env;

const principal: ApiKeyPrincipal = {
  keyId: "key-1",
  teamId: "team-1",
  prefix: "prefix",
  status: "active",
  scopes: ["analytics:read"],
  siteIds: ["site-1"],
};

function visit(id: string, country: string, referrer: string) {
  db.prepare(
    `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
      last_activity_at, pathname, hostname, country, referrer_host)
     VALUES (?, 'site-1', 1, ?, ?, 'finalized', ?, ?, '/', 'shop.test', ?, ?)`,
  ).run(
    id,
    `visitor-${id}`,
    `session-${id}`,
    FROM,
    FROM + 1,
    country,
    referrer,
  );
}
function event(
  id: string,
  name: "purchase" | "refund",
  at: number,
  properties: object,
  visitId: string | null = null,
) {
  db.prepare(
    `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
      visit_id, properties_json, node_count, payload_bytes)
     VALUES (1, ?, ?, ?, ?, 'server', ?, ?, 4, 40)`,
  ).run(
    id,
    name === "purchase" ? -1 : -2,
    at,
    at,
    visitId,
    JSON.stringify({ currency: "USD", refundId: id, ...properties }),
  );
}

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
    MAIN_SECRET: "test-secret",
    // The API must not follow this currency by itself.
    SITE_SETTINGS_KV: {
      get: async () => JSON.stringify({ revenueReportCurrency: "EUR" }),
    },
  } as unknown as Env;
  visit("a", "JP", "www.google.com");
  visit("b", "US", "");
  visit("c", "US", "");
  visit("d", "JP", "github.com");
  event("p1", "purchase", FROM + 1, { orderId: "o-1", amountMinor: 1999 }, "a");
  event(
    "p2",
    "purchase",
    FROM + DAY,
    { orderId: "o-2", amountMinor: 1001, kind: "renewal" },
    "b",
  );
  event("p3", "purchase", FROM + 2, { orderId: "x-3", amountMinor: 600 });
  event(
    "p4",
    "purchase",
    FROM + 3,
    { orderId: "o-4", amountMinor: 500, currency: "JPY" },
    "d",
  );
  event("r1", "refund", FROM + 2 * DAY, { orderId: "o-1", amountMinor: 999 });
  clearExchangeRates();
  // 100 yen or half a euro to the dollar.
  vi.stubGlobal("fetch", async (url: string) => {
    const currency = /history\/(\w+)\.json$/.exec(url)![1]!;
    const rate = { JPY: 100, EUR: 0.5 }[currency]!;
    return Response.json({
      schema: 1,
      base: "USD",
      currency,
      rates: { "2026-08-10": rate, "2026-08-11": rate, "2026-08-12": rate },
    });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

type Handler = typeof handlePlannedSiteRevenueSummary;
const breakdownBy =
  (dimension: RevenueDimension): Handler =>
  (request, user, site, executor, execution, definitions) =>
    handlePlannedSiteRevenueBreakdown(
      request,
      user,
      site,
      executor,
      execution,
      definitions,
      dimension,
    );
const post = (
  handler: Handler,
  body: object = {},
  user: ApiKeyPrincipal = principal,
) =>
  handler(
    new Request("https://app.test/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeRange, ...body }),
    }),
    user,
    "site-1",
    createEdgeSiteAnalyticsRuntime({ env, siteId: "site-1" }),
    { paginationSecrets: env, capturedAtMs: FROM + 10 * DAY },
  );
async function read<Body>(
  schema: { parse: (value: unknown) => Body },
  handler: Handler,
  body?: object,
): Promise<Body> {
  const response = await post(handler, body);
  const value = await response.json();
  expect(response.status, JSON.stringify(value)).toBe(200);
  return schema.parse(value);
}
const summary = (body?: object) =>
  read(
    AnalyticsRevenueSummaryResponseSchema,
    handlePlannedSiteRevenueSummary,
    body,
  );
const orders = (body?: object) =>
  read(
    AnalyticsRevenueOrdersSearchResponseSchema,
    handlePlannedSiteRevenueOrdersSearch,
    body,
  );

describe("revenue summary of API v1", () => {
  it("reports each currency on its own, whatever the site reports in", async () => {
    const { data, meta } = await summary();
    expect(data).toEqual({
      visitors: 4,
      currencies: [
        {
          currency: "USD",
          exponent: 2,
          grossMinor: "3600",
          refundsMinor: "999",
          netMinor: "2601",
          orders: 3,
          refunds: 1,
          averageOrderValueMinor: "1200",
          refundRate: 0.2775,
          buyers: 2,
          conversionBuyers: 1,
          conversionRate: 0.25,
          ordersWithoutVisitor: 1,
          orderLinks: { visit: 2, direct: 0, missing: 0, none: 1 },
        },
        expect.objectContaining({
          currency: "JPY",
          exponent: 0,
          grossMinor: "500",
          buyers: 1,
          refundRate: 0,
        }),
      ],
      diagnostics: {
        unmatchedRefunds: 0,
        currencyMismatchedRefunds: 0,
        overRefundedOrders: 0,
        conflictingReports: 0,
        issues: [],
      },
    });
    expect(meta.currencyConversion).toEqual({ convertedTo: null });
  });

  it("selects one currency, or converts all orders to one", async () => {
    event("r2", "refund", FROM + DAY, { orderId: "gone", amountMinor: 5 });
    const jpy = await summary({ currency: "JPY" });
    expect(jpy.data.currencies.map(({ currency }) => currency)).toEqual([
      "JPY",
    ]);
    expect(jpy.data.diagnostics?.unmatchedRefunds).toBe(0);
    const usd = await summary({ currency: "USD" });
    expect(usd.data.diagnostics?.unmatchedRefunds).toBe(1);

    const converted = await summary({ convertTo: "JPY" });
    // 19.99, 10.01 and 6.00 dollars, and 500 yen.
    expect(converted.data.currencies).toEqual([
      expect.objectContaining({
        currency: "JPY",
        grossMinor: "4100",
        orders: 4,
        buyers: 3,
      }),
    ]);
    expect(converted.meta.currencyConversion).toEqual({
      convertedTo: "JPY",
      originalCurrencies: ["JPY", "USD"],
      provisionalRates: false,
    });
  });

  it("selects orders with a filter", async () => {
    const { data, meta } = await summary({ filter: JP });
    expect(data.visitors).toBe(2);
    expect(data.diagnostics).toBeNull();
    expect(
      data.currencies.map(({ currency, grossMinor, refundsMinor }) => [
        currency,
        grossMinor,
        refundsMinor,
      ]),
    ).toEqual([
      ["JPY", "500", "0"],
      ["USD", "1999", "999"],
    ]);
    expect(meta.filterScope).toBeDefined();
    const events = await summary({
      filter: {
        type: "dsl",
        expression: 'event.payload("/kind") eq "renewal"',
      },
    });
    // Only visitors with such an event are left, who are no basis for a rate.
    expect(events.data).toMatchObject({
      visitors: null,
      currencies: [{ orders: 1, conversionRate: null }],
    });
  });

  it("never answers with other amounts than those asked for", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    for (const handler of [
      handlePlannedSiteRevenueSummary,
      breakdownBy("channel"),
      handlePlannedSiteRevenueOrdersSearch,
    ]) {
      const response = await post(handler, { convertTo: "EUR" });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error: { code: "data_unavailable" },
      });
      expect((await post(handler)).status).toBe(200);
    }
  });

  it("reports an amount overflow as data unavailable, never a rounded sum", async () => {
    // Each amount is a safe integer; the sum of the first ones is not.
    const add = (from: number, to: number) => {
      for (let i = from; i < to; i += 1)
        event(`big-${i}`, "purchase", FROM + 10, {
          orderId: `big-${i}`,
          amountMinor: Number.MAX_SAFE_INTEGER,
        });
    };
    add(0, 2);
    expect((await summary()).data.currencies[0]!.grossMinor).toBe(
      String(2n * BigInt(Number.MAX_SAFE_INTEGER) + 3600n),
    );
    add(2, 1100);
    const response = await post(handlePlannedSiteRevenueSummary);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: "data_unavailable" },
    });
  });

  it("rejects invalid requests and foreign sites", async () => {
    for (const [body, user, status] of [
      [{ currency: "USD", convertTo: "EUR" }, {}, 400],
      [{ currency: "RMB" }, {}, 400],
      [{ convertTo: "usd" }, {}, 400],
      [{ filter: { type: "saved", id: "f" } }, {}, 403],
      [{}, { scopes: [] }, 403],
      [{}, { siteIds: ["other"] }, 404],
    ] as const)
      expect(
        (
          await post(handlePlannedSiteRevenueSummary, body, {
            ...principal,
            ...user,
          } as ApiKeyPrincipal)
        ).status,
        JSON.stringify([body, user]),
      ).toBe(status);
  });
});

describe("the other revenue endpoints of API v1", () => {
  it("lists every bucket of a trend", async () => {
    const { data } = await read(
      AnalyticsRevenueTimeseriesResponseSchema,
      handlePlannedSiteRevenueTimeseries as Handler,
      { interval: "day", currency: "USD" },
    );
    expect(data).toEqual({
      interval: "day",
      currencies: [
        {
          currency: "USD",
          exponent: 2,
          grossMinor: "3600",
          refundsMinor: "999",
          netMinor: "2601",
          orders: 3,
          points: (
            [
              ["2599", "0", "2599", 2, 1, 1, 4],
              // The order of this day is a renewal.
              ["1001", "0", "1001", 1, 1, 0, 1],
              ["0", "999", "-999", 0, 0, 0, 0],
            ] as const
          ).map(
            (
              [
                grossMinor,
                refundsMinor,
                netMinor,
                count,
                buyers,
                conversionBuyers,
                visitors,
              ],
              day,
            ) => ({
              timestamp: iso(FROM + day * DAY),
              grossMinor,
              refundsMinor,
              netMinor,
              orders: count,
              buyers,
              conversionBuyers,
              visitors,
            }),
          ),
        },
      ],
    });
  });

  it("breaks down each currency", async () => {
    const byCountry = (body?: object) =>
      read(
        AnalyticsRevenueBreakdownResponseSchema,
        breakdownBy("country"),
        body,
      );
    const { data } = await byCountry();
    const none = { refundsMinor: "0" };
    expect(data).toEqual({
      dimension: "country",
      currencies: [
        {
          currency: "USD",
          exponent: 2,
          items: [
            {
              value: "JP",
              grossMinor: "1999",
              refundsMinor: "999",
              netMinor: "1000",
              orders: 1,
              visitors: 2,
              buyers: 1,
              conversionBuyers: 1,
            },
            {
              value: "US",
              grossMinor: "1001",
              netMinor: "1001",
              ...none,
              orders: 1,
              visitors: 2,
              buyers: 1,
              conversionBuyers: 0,
            },
          ],
          other: null,
          unknown: { grossMinor: "600", netMinor: "600", ...none, orders: 1 },
        },
        expect.objectContaining({
          currency: "JPY",
          items: [expect.objectContaining({ value: "JP", grossMinor: "500" })],
          unknown: null,
        }),
      ],
    });
    const { data: converted, meta } = await byCountry({
      convertTo: "JPY",
      limit: 1,
    });
    expect(converted.currencies).toMatchObject([
      {
        currency: "JPY",
        items: [{ value: "JP", grossMinor: "2499", orders: 2 }],
        other: { values: 1, grossMinor: "1001" },
      },
    ]);
    expect(meta.currencyConversion.convertedTo).toBe("JPY");
    const kinds = await read(
      AnalyticsRevenueBreakdownResponseSchema,
      breakdownBy("kind"),
      { currency: "USD" },
    );
    expect(
      kinds.data.currencies[0]!.items.map(({ value, visitors }) => [
        value,
        visitors,
      ]),
    ).toEqual([
      ["", null],
      ["renewal", null],
    ]);
  });

  it("pages through the orders of every currency", async () => {
    const ids = async (body: object) =>
      (await orders(body)).data.items.map(({ orderId }) => orderId);
    const page = { limit: 3 };
    const first = await orders({ page });
    expect(first.data.items.map(({ orderId }) => orderId)).toEqual([
      "o-2",
      "o-4",
      "x-3",
    ]);
    expect(first.data.items[1]).toMatchObject({
      occurredAt: iso(FROM + 3),
      currency: "JPY",
      link: "visit",
      converted: null,
      referrer: "github.com",
      country: "JP",
    });
    const cursor = first.data.pagination.nextCursor!;
    expect(await ids({ page: { ...page, cursor } })).toEqual(["o-1"]);
    // A cursor belongs to its query.
    const other = await post(handlePlannedSiteRevenueOrdersSearch, {
      page: { ...page, cursor },
      currency: "USD",
    });
    expect(await other.json()).toMatchObject({
      error: { code: "invalid_cursor" },
    });

    expect(await ids({ currency: "JPY" })).toEqual(["o-4"]);
    expect(await ids({ refundStatus: "partial" })).toEqual(["o-1"]);
    expect(await ids({ search: "X-" })).toEqual(["x-3"]);
    expect(await ids({ filter: JP })).toEqual(["o-4", "o-1"]);
    const { data, meta } = await orders({ convertTo: "EUR", search: "o-1" });
    expect(data.items[0]).toMatchObject({
      currency: "USD",
      amountMinor: "1999",
      converted: { amountMinor: "1000", refundedMinor: "500" },
    });
    expect(meta.currencyConversion.originalCurrencies).toEqual(["JPY", "USD"]);
  });
});
