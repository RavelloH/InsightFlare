import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ATTRIBUTION_MODELS,
  type AttributionModel,
  type AttributionReport,
} from "@/lib/attribution/report";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { handleAttributionContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/attribution";
import { operationForQueryRoute } from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
import { clearExchangeRates } from "@/lib/edge/events/exchange-rates";
import type { Env } from "@/lib/edge/types";
import {
  analyticsFilterRegistry,
  parseFilterDsl,
  serializeFilterParams,
} from "@/lib/filter-contract/index";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FROM = Date.parse("2026-08-10T00:00:00.000Z");
const TO = FROM + 3 * DAY;

let db: DatabaseSync;
let env: Env;

/** One visit; without a source it is direct. */
function visit(
  id: string,
  visitor: string,
  session: string,
  startedAt: number,
  source: {
    host?: string;
    medium?: string;
    campaign?: string;
    path?: string;
    content?: string;
    query?: string;
    country?: string;
    device?: string;
  } = {},
) {
  db.prepare(
    `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
      last_activity_at, pathname, hostname, referrer_host, utm_medium, utm_campaign, utm_content,
      query_string, country, device_type)
     VALUES (?, 'site-1', 1, ?, ?, 'finalized', ?, ?, ?, 'shop.test', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    visitor,
    session,
    startedAt,
    startedAt + 1000,
    source.path ?? "/",
    source.host ?? "",
    source.medium ?? "",
    source.campaign ?? "",
    source.content ?? "",
    source.query ?? "",
    source.country ?? "",
    source.device ?? "",
  );
}

function event(
  id: string,
  nameId: number,
  at: number,
  properties: object,
  identity: { visitId?: string; sessionId?: string; visitorId?: string } = {},
) {
  db.prepare(
    `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
      visit_id, session_id, visitor_id, properties_json, node_count, payload_bytes)
     VALUES (1, ?, ?, ?, ?, 'server', ?, ?, ?, ?, 4, 40)`,
  ).run(
    id,
    nameId,
    at,
    at,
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
  identity = {},
  extra: object = {},
) =>
  event(
    `p-${orderId}`,
    -1,
    at,
    { orderId, amountMinor, currency: "USD", ...extra },
    identity,
  );
const refund = (orderId: string, at: number, amountMinor: number) =>
  event(`r-${orderId}`, -2, at, {
    refundId: `r-${orderId}`,
    orderId,
    amountMinor,
    currency: "USD",
  });

beforeEach(() => {
  clearExchangeRates();
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'site-1');
    PRAGMA foreign_keys = OFF;
    INSERT INTO sites(id, team_id, name, domain, created_at)
      VALUES ('site-1', 'team-1', 'Shop', 'shop.test', ${FROM / 1000 - 30_000_000});
    INSERT INTO event_names(id, site_pk, name) VALUES (7, 1, 'signup');`);
  env = {
    DB: createSqliteD1Database(db),
    DAILY_SALT_SECRET: "test-secret",
    SITE_SETTINGS_KV: { get: async () => null },
  } as unknown as Env;
});

afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});

async function read(
  params: Record<string, string> = {},
  filter?: string,
): Promise<AttributionReport> {
  const url = new URL("https://app.test/api/private/attribution-report");
  for (const [key, value] of Object.entries({
    from: String(FROM),
    to: String(TO),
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
  const response = await handleAttributionContract(env, "site-1", url, {
    request: new Request("https://app.test/"),
  } as never);
  const body = (await response.json()) as { data: AttributionReport };
  if (response.status !== 200)
    throw new Error(`${response.status}: ${JSON.stringify(body)}`);
  return body.data;
}

/** `[conversions, gross, refunds]` of every value that a model credits. */
function credits(
  report: AttributionReport,
  model: AttributionModel,
  group = 0,
) {
  return Object.fromEntries(
    report.groups[group]!.items.flatMap(({ value, models }) => {
      const { conversions, grossMinor, refundsMinor } = models[model];
      return conversions
        ? [
            [
              String(value),
              [conversions, Number(grossMinor), Number(refundsMinor)],
            ],
          ]
        : [];
    }),
  );
}

/** Search, then email, then direct; the order comes from the last session. */
function journey() {
  visit("s1", "v", "s-search", FROM - 5 * DAY, { host: "www.google.com" });
  // A later page of the session has its own referrer, which does not count.
  visit("s2", "v", "s-search", FROM - 5 * DAY + 1000, { host: "github.com" });
  visit("m1", "v", "s-email", FROM - DAY, {
    medium: "email",
    campaign: "august",
  });
  visit("d1", "v", "s-direct", FROM + HOUR);
  purchase("1", FROM + 2 * HOUR, 1000, { visitId: "d1" });
}

describe("attribution report", () => {
  it("credits an order by each model", async () => {
    expect(operationForQueryRoute("attribution-report")).toBe(
      "attribution-report",
    );
    journey();
    refund("1", TO + DAY, 100);
    const report = await read();
    expect(credits(report, "first")).toEqual({
      organic_search: [1, 1000, 100],
    });
    expect(credits(report, "last")).toEqual({ direct: [1, 1000, 100] });
    expect(credits(report, "last_non_direct")).toEqual({
      email: [1, 1000, 100],
    });
    // The first touches get what is left over of an amount.
    expect(credits(report, "linear")).toEqual({
      organic_search: [0.333333, 334, 34],
      email: [0.333333, 333, 33],
      direct: [0.333333, 333, 33],
    });
    expect(report.groups[0]).toMatchObject({
      currency: "USD",
      exponent: 2,
      conversions: 1,
      visitors: 1,
      attributed: 1,
      grossMinor: "1000",
      refundsMinor: "100",
      netMinor: "900",
      averageTouches: 3,
      averageDelayMs: 5 * DAY + 2 * HOUR,
      other: null,
    });
  });

  it("reads other dimensions of the same touches", async () => {
    journey();
    const referrers = await read({ dimension: "referrer" });
    expect(credits(referrers, "first")).toEqual({
      "www.google.com": [1, 1000, 0],
    });
    // Without a referrer, but not direct.
    expect(credits(referrers, "last_non_direct")).toEqual({
      "": [1, 1000, 0],
    });
    const campaigns = await read({ dimension: "campaign" });
    expect(credits(campaigns, "last_non_direct")).toEqual({
      august: [1, 1000, 0],
    });
  });

  it("reads the entry page, UTM values, ad and visitor of a touch", async () => {
    visit("a", "v", "s", FROM + 1, {
      path: "/blog",
      medium: "email",
      campaign: "august",
      content: "banner",
      query: "?utm_medium=email&gclid=a1",
      country: "DE",
      device: "mobile",
    });
    visit("b", "v", "s", FROM + 2, { path: "/pricing" });
    purchase("1", FROM + 3, 100, { visitId: "b" });
    for (const [dimension, value] of [
      ["landing", "/blog"],
      ["source", ""],
      ["medium", "email"],
      ["term", ""],
      ["content", "banner"],
      ["platform", "google"],
      ["country", "DE"],
      ["device", "mobile"],
    ] as const)
      expect(credits(await read({ dimension }), "last")).toEqual({
        [value]: [1, 100, 0],
      });
  });

  it("counts visitors of a page, from the first view in the window", async () => {
    journey();
    visit("p1", "v", "s-direct", FROM + 3 * HOUR, { path: "/thanks" });
    visit("p2", "v", "s-late", FROM + DAY, {
      path: "/thanks",
      host: "github.com",
    });
    visit("p3", "w", "s-w", FROM + HOUR, {
      path: "/thanks",
      host: "github.com",
    });
    visit("p4", "x", "s-x", FROM - HOUR, { path: "/thanks" });
    const conversion = "page:/thanks";
    const report = await read({ conversion });
    expect(credits(report, "last_non_direct")).toEqual({
      email: [1, 0, 0],
      referral: [1, 0, 0],
    });
    expect(report.groups[0]).toMatchObject({ currency: null, conversions: 2 });
    const filtered = await read(
      { conversion },
      'referrer.domain eq "github.com"',
    );
    expect(filtered.groups[0]!.conversions).toBe(2);
    expect((await read({ conversion: "page:/thank" })).groups).toEqual([]);
  });

  it("looks back from the visit that ordered", async () => {
    visit("old", "v", "s-old", FROM - 8 * DAY, { host: "www.google.com" });
    visit("x1", "v", "s-order", FROM - DAY / 2);
    // The payment arrives two days later, after another session.
    visit("late", "v", "s-late", FROM + DAY, { host: "github.com" });
    purchase("1", FROM + 2 * DAY, 500, { visitId: "x1" });
    expect(credits(await read({ lookback: "7" }), "first")).toEqual({
      direct: [1, 500, 0],
    });
    const month = await read({ lookback: "30" });
    expect(credits(month, "first")).toEqual({ organic_search: [1, 500, 0] });
    expect(credits(month, "last")).toEqual({ direct: [1, 500, 0] });
    expect(month.groups[0]!.averageTouches).toBe(2);
  });

  it("keeps a session that began before the lookback and still converts", async () => {
    visit("a", "v", "s", FROM - 7 * DAY, { host: "www.google.com" });
    visit("b", "v", "s", FROM + HOUR);
    purchase("1", FROM + HOUR + 1, 500, { visitId: "b" });
    expect(credits(await read({ lookback: "7" }), "last")).toEqual({
      organic_search: [1, 500, 0],
    });
  });

  it("shows orders that cannot be attributed", async () => {
    journey();
    purchase("none", FROM + HOUR, 100);
    purchase("missing", FROM + HOUR, 200, { visitId: "unknown" });
    // A user ID alone does not lead to a visitor; a session does.
    purchase("session", FROM + 3 * HOUR, 300, { sessionId: "s-direct" });
    const report = await read();
    expect(credits(report, "last_non_direct")).toEqual({
      email: [2, 1300, 0],
      null: [2, 300, 0],
    });
    expect(report.groups[0]).toMatchObject({
      conversions: 4,
      visitors: 1,
      attributed: 2,
    });
    // The row without a touch comes last.
    expect(report.groups[0]!.items.at(-1)!.value).toBeNull();
    for (const model of ATTRIBUTION_MODELS) {
      const rows = Object.values(credits(report, model));
      expect(rows.reduce((sum, [, gross]) => sum + gross!, 0)).toBe(1600);
      expect(rows.reduce((sum, [count]) => sum + count!, 0)).toBeCloseTo(4, 5);
    }
  });

  it("leaves out renewals unless they are wanted", async () => {
    journey();
    purchase("2", FROM + DAY, 700, { visitId: "d1" }, { kind: "renewal" });
    expect((await read()).groups[0]!.conversions).toBe(1);
    expect((await read({ renewals: "1" })).groups[0]).toMatchObject({
      conversions: 2,
      grossMinor: "1700",
    });
  });

  it("separates currencies or converts them", async () => {
    journey();
    purchase("jpy", FROM + HOUR, 300, { visitId: "d1" }, { currency: "JPY" });
    const separate = await read();
    expect(
      separate.groups.map((group) => [group.currency, group.grossMinor]),
    ).toEqual([
      ["JPY", "300"],
      ["USD", "1000"],
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json({
          schema: 1,
          base: "USD",
          currency: /(\w+)\.json$/.exec(url)![1],
          rates: { "2026-08-10": 150 },
        }),
      ),
    );
    refund("1", TO, 100);
    const report = await read({ convert: "JPY" });
    expect(report.reporting).toMatchObject({
      currency: "JPY",
      originals: ["JPY", "USD"],
    });
    expect(report.groups).toHaveLength(1);
    // 10 dollars, of which 1 was refunded, and 300 yen.
    expect(credits(report, "last_non_direct")).toEqual({
      email: [2, 1800, 150],
    });
  });

  it("applies the filter to the conversions, not to their touches", async () => {
    journey();
    visit("o1", "w", "s-w", FROM + HOUR, { host: "github.com" });
    purchase("2", FROM + 2 * HOUR, 700, { visitId: "o1" });
    const report = await read({}, 'referrer.domain eq "github.com"');
    expect(credits(report, "first")).toEqual({ referral: [1, 700, 0] });
    const direct = await read({}, 'traffic.channel eq "direct"');
    expect(credits(direct, "first")).toEqual({ organic_search: [1, 1000, 0] });
  });

  it("counts events and goals once per visitor", async () => {
    journey();
    event("e1", 7, FROM + 2 * HOUR, {}, { visitId: "d1" });
    event("e2", 7, FROM + DAY, {}, { visitId: "d1" });
    // Another visitor, and an event without one.
    visit("o1", "w", "s-w", FROM + HOUR, { host: "github.com" });
    event("e3", 7, FROM + 2 * HOUR, {}, { visitId: "o1" });
    event("e4", 7, FROM + 2 * HOUR, {});
    const expected = { email: [1, 0, 0], referral: [1, 0, 0] };
    const events = await read({ conversion: "event:custom:signup" });
    expect(credits(events, "last_non_direct")).toEqual(expected);
    expect(events).toMatchObject({
      reporting: null,
      groups: [{ currency: null, conversions: 2, visitors: 2, attributed: 2 }],
    });
    const goal = db.prepare(
      `INSERT INTO analysis_definitions
         (id, site_id, kind, name, config_json, config_version, created_at, updated_at)
       VALUES (?, 'site-1', 'goal', 'Goal', ?, 1, 1, 1)`,
    );
    const define = (id: string, filterDsl: string) =>
      goal.run(id, JSON.stringify({ filterDslVersion: 1, filterDsl }));
    define("signup", 'event.name eq "signup"');
    define("search", 'page.path eq "/"');
    expect(
      credits(await read({ conversion: "goal:signup" }), "last_non_direct"),
    ).toEqual(expected);
    // Pages count as well, from the first one in the window.
    expect(credits(await read({ conversion: "goal:search" }), "first")).toEqual(
      { organic_search: [1, 0, 0], referral: [1, 0, 0] },
    );
    await expect(read({ conversion: "goal:gone" })).rejects.toThrow();
  });

  it("counts once per session or every time", async () => {
    journey();
    event("e1", 7, FROM + 2 * HOUR, {}, { visitId: "d1" });
    event("e2", 7, FROM + 3 * HOUR, {}, { visitId: "d1" });
    visit("late", "v", "s-late", FROM + DAY, { host: "github.com" });
    event("e3", 7, FROM + DAY + 1, {}, { visitId: "late" });
    const count = async (conversion: string) =>
      Promise.all(
        ["visitor", "session", "every"].map(async (counting) => {
          const { groups } = await read({ conversion, counting });
          return [groups[0]!.conversions, groups[0]!.visitors];
        }),
      );
    const expected = [
      [1, 1],
      [2, 1],
      [3, 1],
    ];
    expect(await count("event:custom:signup")).toEqual(expected);
    expect(await count('filter:event.name eq "signup"')).toEqual(expected);
    // Two views; their events have the same path, but are no views.
    for (const conversion of ["page:/", 'filter:page.path eq "/"'])
      expect(await count(conversion)).toEqual([
        [1, 1],
        [2, 1],
        [2, 1],
      ]);
    // Each has its own journey.
    expect(
      credits(
        await read({ conversion: "event:custom:signup", counting: "every" }),
        "last_non_direct",
      ),
    ).toEqual({ email: [2, 0, 0], referral: [1, 0, 0] });
    // Orders count one by one in any case.
    expect((await read({ counting: "visitor" })).groups[0]!.conversions).toBe(
      1,
    );
  });

  it("adds a trend and the visitors for the page", async () => {
    journey();
    visit("o1", "w", "s-w", FROM + DAY, { host: "github.com" });
    purchase("2", FROM + DAY + HOUR, 700, { visitId: "d1" });
    expect(await read()).not.toHaveProperty("trend");
    const report = await read({ interval: "day" });
    expect(report.trend).toEqual({
      timestamps: [FROM, FROM + DAY, FROM + 2 * DAY],
      visitors: 2,
    });
    expect(credits(report, "last_non_direct")).toEqual({ email: [2, 1700, 0] });
    const email = report.groups[0]!.items.find((row) => row.value === "email")!;
    expect(email.points).toEqual([
      {
        bucket: 0,
        models: {
          last_non_direct: { conversions: 1, grossMinor: "1000" },
          linear: { conversions: 0.333333, grossMinor: "333" },
        },
      },
      {
        bucket: 1,
        models: {
          last_non_direct: { conversions: 1, grossMinor: "700" },
          linear: { conversions: 0.333333, grossMinor: "233" },
        },
      },
    ]);
    // Visitors with an event are not the visitors who could convert.
    const events = await read({ interval: "day" }, 'event.name eq "signup"');
    expect(events.trend!.visitors).toBeNull();
  });

  it("is empty without conversions and rejects unknown options", async () => {
    expect((await read()).groups).toEqual([]);
    const invalid: Record<string, string>[] = [
      { conversion: "event:signup" },
      { conversion: "goal:" },
      { conversion: "page:thanks" },
      { conversion: "filter:" },
      { conversion: "filter:page.path eq" },
      { conversion: "filter:session.duration gt 5" },
      { counting: "twice" },
      { dimension: "region" },
      { lookback: "14" },
      { currency: "dollar" },
      { currency: "USD", convert: "EUR" },
    ];
    for (const params of invalid)
      await expect(read(params)).rejects.toThrow("400");
  });
});
