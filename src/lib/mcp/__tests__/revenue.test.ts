// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { clearExchangeRates } from "@/lib/edge/events/exchange-rates";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";
import { describeMcpError } from "@/lib/mcp/errors";

const DAY = 86_400_000;
const FROM = Date.parse("2026-08-10T00:00:00Z");
const days = (from: number, to: number) => ({
  kind: "absolute",
  from: new Date(FROM + from * DAY).toISOString(),
  to: new Date(FROM + to * DAY).toISOString(),
  timeZone: "UTC",
});
const subject = { type: "site", id: "s" };
const DETAIL = ["analytics:read", "analytics_detail:read"];

let db: DatabaseSync;
const call = (
  name: "query" | "search_records",
  input: object,
  scopes = DETAIL,
) =>
  toolsFor(
    {
      DB: createSqliteD1Database(db),
      SITE_SETTINGS_KV: { get: async () => null },
      DAILY_SALT_SECRET: "test-secret",
      MAIN_SECRET: "test-secret",
    } as unknown as Env,
    {
      kind: "oauth",
      teamId: "t",
      siteIds: ["s"],
      scopes,
      userId: "u",
      grantId: "g",
    },
    new AbortController().signal,
    FROM + 10 * DAY,
  )(name, { subject, timeRange: days(2, 4), ...input }) as Promise<
    Record<string, any>
  >;
const revenue = (input: object = {}) =>
  call("query", { type: "revenue", ...input }, ["analytics:read"]);

function order(
  id: string,
  day: number,
  country: string,
  amountMinor: number,
  currency = "USD",
) {
  const at = FROM + day * DAY;
  db.prepare(
    `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
      last_activity_at, pathname, hostname, country)
     VALUES (?, 's', 1, ?, ?, 'finalized', ?, ?, '/', 'shop.test', ?)`,
  ).run(id, `visitor-${id}`, `session-${id}`, at, at + 1000, country);
  db.prepare(
    `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
      visit_id, properties_json, node_count, payload_bytes)
     VALUES (1, ?, -1, ?, ?, 'server', ?, ?, 4, 40)`,
  ).run(
    id,
    at + 1,
    at + 1,
    id,
    JSON.stringify({ orderId: id, amountMinor, currency }),
  );
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    INSERT INTO users(id,email,username,name) VALUES('u','u@example.org','u','U');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
    INSERT INTO sites(id,team_id,name,domain,created_at)
      VALUES('s','t','Shop','shop.test',${FROM / 1000 - 30_000_000});
    INSERT OR IGNORE INTO site_identities(site_pk, site_id) VALUES (1, 's');
  `);
  order("a", 0, "JP", 1000);
  order("b", 1, "US", 500);
  order("c", 2, "JP", 3000);
  order("d", 3, "DE", 700);
  order("e", 3, "JP", 900, "JPY");
  clearExchangeRates();
  vi.stubGlobal("fetch", async () =>
    Response.json({
      schema: 1,
      base: "USD",
      currency: "JPY",
      rates: { "2026-08-12": 100, "2026-08-13": 100 },
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

const compareTo = { timeRange: days(0, 2) };

describe("revenue queries", () => {
  it("reads each view and says what happened to the currencies", async () => {
    const summary = await revenue();
    expect(summary.meta).toMatchObject({
      queryType: "revenue.summary",
      currencyConversion: { convertedTo: null },
    });
    expect(summary.data).toMatchObject({
      visitors: 3,
      currencies: [
        { currency: "USD", grossMinor: "3700", orders: 2 },
        { currency: "JPY", grossMinor: "900", orders: 1 },
      ],
    });
    const trend = await revenue({
      view: "timeseries",
      params: { convertTo: "JPY" },
    });
    expect(trend.meta.currencyConversion).toEqual({
      convertedTo: "JPY",
      originalCurrencies: ["JPY", "USD"],
      provisionalRates: false,
    });
    expect(
      trend.data.currencies[0].points.map(
        (point: { grossMinor: string }) => point.grossMinor,
      ),
    ).toEqual(["3000", "1600"]);
    const breakdown = await revenue({
      view: "breakdown",
      params: { dimension: "country", currency: "USD" },
    });
    expect(
      breakdown.data.currencies[0].items.map(
        ({ value }: { value: string }) => value,
      ),
    ).toEqual(["JP", "DE"]);
  });

  it("explains a conflicting or impossible conversion", async () => {
    const input = {
      type: "revenue",
      params: { currency: "USD", convertTo: "JPY" },
    };
    for (const mode of ["execute", "validate"]) {
      const error = await revenue({ ...input, mode }).catch((e: unknown) => e);
      expect(describeMcpError(error, "query", input).issues).toEqual([
        expect.objectContaining({
          path: ["params", "convertTo"],
          reason: "conflicting_currency",
        }),
      ]);
    }
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    for (const view of ["summary", "timeseries", "breakdown"])
      await expect(
        revenue({ view, params: { convertTo: "JPY" } }),
      ).rejects.toThrow("data_unavailable");
  });

  it("compares two ranges, also when a currency or value is only in one", async () => {
    const summary = await revenue({ compareTo });
    expect(summary.meta.reference.currencyConversion).toEqual({
      convertedTo: null,
    });
    const [usd, jpy] = summary.data.change.currencies;
    expect(usd).toMatchObject({
      currency: "USD",
      grossMinor: { absolute: "2200" },
      averageOrderValueMinor: { absolute: "1100" },
      orders: { absolute: 0 },
    });
    expect(jpy).toMatchObject({
      currency: "JPY",
      grossMinor: { absolute: "900" },
      averageOrderValueMinor: null,
      buyers: { absolute: 1 },
      conversionRate: { absolute: 1 / 3 },
    });

    const trend = await revenue({ view: "timeseries", compareTo });
    expect(trend.data.change.currencies[0]).toEqual({
      currency: "USD",
      grossMinor: expect.objectContaining({ absolute: "2200" }),
      refundsMinor: expect.objectContaining({ absolute: "0" }),
      netMinor: expect.objectContaining({ absolute: "2200" }),
      orders: expect.objectContaining({ absolute: 0 }),
    });

    const countries = async (limit?: number) =>
      (
        await revenue({
          view: "breakdown",
          params: { dimension: "country", currency: "USD", limit },
          compareTo,
        })
      ).data.change.currencies[0].items.map(
        ({ value, change }: { value: string; change: any }) => [
          value,
          change && change.grossMinor.absolute,
        ],
      );
    expect(await countries()).toEqual([
      ["JP", "2000"],
      ["DE", "700"],
      ["US", "-500"],
    ]);
    // With one row on each side, a missing value can be within the others.
    order("f", 3, "US", 9000);
    expect(await countries(1)).toEqual([
      ["US", null],
      ["JP", null],
    ]);
  });
});

describe("orders in search_records", () => {
  const search = (input: object = {}, scopes?: string[]) =>
    call("search_records", { type: "order", ...input }, scopes);

  it("lists orders without identifying their visitors", async () => {
    const result = await search({ timeRange: days(0, 4) });
    expect(result.data.map(({ orderId }: any) => orderId)).toEqual([
      "e",
      "d",
      "c",
      "b",
      "a",
    ]);
    expect(result.data[0]).toEqual({
      eventId: "e",
      orderId: "e",
      occurredAt: new Date(FROM + 3 * DAY + 1).toISOString(),
      currency: "JPY",
      exponent: 0,
      amountMinor: "900",
      refundedMinor: "0",
      kind: null,
      link: "visit",
      channel: "direct",
      referrer: "",
      campaign: "",
      device: expect.any(String),
    });
    await expect(search({ includeRelated: true })).rejects.toThrow("denied");
    const related = await search({ includeRelated: true }, [
      ...DETAIL,
      "journey:read",
    ]);
    expect(related.data[0]).toMatchObject({ visitorId: "visitor-e" });
    expect(related.data[0]).not.toHaveProperty("userId");
  });

  it("filters, converts and pages", async () => {
    const page = { limit: 2 };
    const all = { timeRange: days(-100, 4), page };
    const first = await search(all);
    const next = await search({
      ...all,
      page: { ...page, cursor: first.pagination.nextCursor },
    });
    expect(next.data.map(({ orderId }: any) => orderId)).toEqual(["c", "b"]);
    const jp = await search({
      convertTo: "JPY",
      filter: { type: "dsl", expression: 'geo.country eq "JP"' },
    });
    expect(
      jp.data.map(({ orderId, converted }: any) => [
        orderId,
        converted.amountMinor,
      ]),
    ).toEqual([
      ["e", "900"],
      ["c", "3000"],
    ]);
    expect(jp.currencyConversion.convertedTo).toBe("JPY");
    expect((await search({ search: "d" })).data).toHaveLength(1);
    expect((await search({ refundStatus: "full" })).data).toHaveLength(0);
  });

  it("requires the detail permission and fitting parameters", async () => {
    await expect(search({}, ["analytics:read"])).rejects.toThrow("denied");
    for (const input of [
      { eventKey: "custom:signup" },
      { relatedTo: { type: "session", id: "session-a" } },
      { type: "event", currency: "USD" },
      { type: "event", search: "a" },
      { timeRange: days(-400, 4) },
    ])
      await expect(search(input, [...DETAIL, "journey:read"])).rejects.toThrow(
        /invalid_/,
      );
    await expect(
      search({ currency: "USD", convertTo: "JPY" }),
    ).rejects.toMatchObject({
      issues: [expect.objectContaining({ reason: "conflicting_currency" })],
    });
  });
});
