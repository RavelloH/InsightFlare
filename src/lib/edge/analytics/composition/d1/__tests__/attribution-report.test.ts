import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AttributionPath,
  AttributionPathReport,
} from "@/lib/attribution/paths";
import {
  ATTRIBUTION_MODELS,
  type AttributionModel,
  type AttributionReport,
} from "@/lib/attribution/report";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { runWithAttributionBatch } from "@/lib/edge/analytics/composition";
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

async function request<Report>(
  operation: "attribution-report" | "attribution-paths",
  params: Record<string, string>,
  filter?: string,
): Promise<Report> {
  const url = new URL(`https://app.test/api/private/${operation}`);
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
  const response = await handleAttributionContract(
    env,
    "site-1",
    operation,
    url,
    { request: new Request("https://app.test/") } as never,
  );
  const body = (await response.json()) as { data: Report };
  if (response.status !== 200)
    throw new Error(`${response.status}: ${JSON.stringify(body)}`);
  return body.data;
}
const read = (params: Record<string, string> = {}, filter?: string) =>
  request<AttributionReport>("attribution-report", params, filter);
const readPaths = (params: Record<string, string> = {}, filter?: string) =>
  request<AttributionPathReport>("attribution-paths", params, filter);

/** `search > email`, with `… >` for earlier sessions. */
const pathName = ({
  steps,
  earlier,
}: Pick<AttributionPath, "steps" | "earlier">) =>
  [...(earlier ? ["…"] : []), ...steps].join(" > ");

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

const RANDOM_CHANNELS = ["direct", "organic_search", "referral", "social"];

/** Orders of five visitors with many sessions, some of which overlap, and the
 * touches of each order under a lookback of 7 days. */
function randomOrders() {
  let seed = 7;
  const random = (limit: number) => {
    seed = (seed * 16_807) % 2_147_483_647;
    return seed % limit;
  };
  const hosts = ["", "www.google.com", "github.com", "x.com"];
  const visits = Array.from({ length: 160 }, (_, index) => {
    const session = random(70);
    const source = random(hosts.length);
    const at = FROM - 9 * DAY + random(12 * 24) * HOUR;
    const visitor = `v${session % 5}`;
    visit(`x${index}`, visitor, `s${session}`, at, { host: hosts[source] });
    return { id: index, visitor, session: `s${session}`, at, source };
  });
  const entries = new Map<string, (typeof visits)[number]>();
  for (const item of visits) {
    const known = entries.get(item.session);
    if (!known || item.at < known.at) entries.set(item.session, item);
  }
  return visits
    .filter(({ at }) => at >= FROM)
    .map((own, index) => {
      const amount = 100 + random(900);
      const refunded = random(100);
      purchase(String(index), own.at, amount, { visitId: `x${own.id}` });
      refund(String(index), own.at + 1, refunded);
      const touches = [...entries.values()]
        .filter(
          ({ visitor, session, at }) =>
            visitor === own.visitor &&
            at <= own.at &&
            (at >= own.at - 7 * DAY || session === own.session),
        )
        .sort(
          (a, b) =>
            a.at - b.at || (a.session < b.session ? -1 : Number(a !== b)),
        );
      return { at: own.at, amount, refunded, touches };
    });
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
    // The first touch gets what is left over of an amount.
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

  it("shows the credits of some sessions by another dimension", async () => {
    journey();
    // Of another visitor, who only came from Bing.
    visit("b", "w", "s-bing", FROM + 1, { host: "cn.bing.com", path: "/a" });
    purchase("2", FROM + 2, 500, { visitId: "b" });
    // Without a known session, which no selection holds.
    purchase("3", FROM + 3, 50);
    const search = { credited: "channel:organic_search" };
    const report = await read({ ...search, dimension: "referrer_site" });
    const bing = { "bing.com": [1, 500, 0] };
    expect(credits(report, "first")).toEqual({
      ...bing,
      "google.com": [1, 1000, 0],
    });
    // The order of the first visitor belongs to the email here.
    expect(credits(report, "last_non_direct")).toEqual(bing);
    expect(credits(report, "linear")).toEqual({
      ...bing,
      "google.com": [0.333333, 334, 0],
    });
    expect(report.groups[0]).toMatchObject({ conversions: 3, attributed: 2 });
    const none = await read({ credited: "campaign:none" });
    expect(none.groups[0]).toMatchObject({ conversions: 3, items: [] });
    // An empty value is one, too.
    expect(
      credits(await read({ credited: "referrer:" }), "last_non_direct"),
    ).toEqual({ email: [1, 1000, 0] });
    for (const credited of ["", "channel", "unknown:x"])
      await expect(read({ credited })).rejects.toThrow("400");
  });

  it("divides the credits of every value without a rest", async () => {
    randomOrders();
    const all = await read({ lookback: "7" });
    for (const model of ATTRIBUTION_MODELS) {
      const parts = Object.entries(credits(all, model));
      expect(parts.length).toBeGreaterThan(2);
      for (const [channel, [conversions, gross, refunds]] of parts) {
        const part = credits(
          await read({
            lookback: "7",
            dimension: "landing",
            credited: `channel:${channel}`,
          }),
          model,
        );
        expect(Object.keys(part)).toEqual(["/"]);
        expect(part["/"]![0]).toBeCloseTo(conversions!, 4);
        expect(part["/"]!.slice(1)).toEqual([gross, refunds]);
      }
    }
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

  it("looks back from the session that ordered, without a visit", async () => {
    visit("x1", "v", "s-order", FROM + HOUR, { host: "www.google.com" });
    visit("late", "v", "s-late", FROM + DAY, { host: "github.com" });
    purchase("1", FROM + 2 * DAY, 100, { sessionId: "s-order" });
    const report = await read();
    for (const model of ATTRIBUTION_MODELS)
      expect(credits(report, model)).toEqual({ organic_search: [1, 100, 0] });
  });

  it("counts every touch of a session with very many visits", async () => {
    visit("a", "v", "s-search", FROM - DAY, { host: "www.google.com" });
    for (let index = 0; index <= 501; index += 1)
      visit(`d${index}`, "v", "s-direct", FROM + index);
    event("e", 7, FROM + 502, {}, { visitId: "d501" });
    for (const counting of ["visitor", "session", "every"]) {
      const report = await read({
        conversion: "event:custom:signup",
        counting,
      });
      expect(credits(report, "first")).toEqual({ organic_search: [1, 0, 0] });
      expect(credits(report, "last")).toEqual({ direct: [1, 0, 0] });
    }
  });

  it("gives each conversion its own journey, whatever the interval", async () => {
    visit("a", "v", "s-a", FROM + HOUR, { host: "www.google.com" });
    event("e1", 7, FROM + 2 * HOUR, {}, { visitorId: "v" });
    visit("b", "v", "s-b", FROM + 3 * HOUR, { host: "github.com" });
    event("e2", 7, FROM + 4 * HOUR, {}, { visitorId: "v" });
    visit("c", "v", "s-c", FROM + DAY, { medium: "email" });
    event("e3", 7, FROM + DAY + HOUR, {}, { visitorId: "v" });
    const query = { conversion: "event:custom:signup", counting: "every" };
    const expected = await read(query);
    expect(credits(expected, "last")).toEqual({
      organic_search: [1, 0, 0],
      referral: [1, 0, 0],
      email: [1, 0, 0],
    });
    expect(credits(expected, "linear")).toEqual({
      organic_search: [1.833333, 0, 0],
      referral: [0.833333, 0, 0],
      email: [0.333333, 0, 0],
    });
    for (const interval of ["hour", "day", "week"]) {
      const report = await read({ ...query, interval });
      for (const model of ATTRIBUTION_MODELS)
        expect(credits(report, model)).toEqual(credits(expected, model));
      expect(report.groups[0]!.averageTouches).toBe(2);
    }
  });

  it("credits what a direct calculation does", async () => {
    const expected = Object.fromEntries(
      ATTRIBUTION_MODELS.map((model) => [
        model,
        {} as Record<string, [number, number, number]>,
      ]),
    ) as Record<AttributionModel, Record<string, [number, number, number]>>;
    for (const { amount, refunded, touches } of randomOrders()) {
      const count = touches.length;
      const indirect = touches.reduce(
        (found, { source }, position) => (source ? position : found),
        -1,
      );
      const credited = {
        last_non_direct: indirect < 0 ? count - 1 : indirect,
        last: count - 1,
        first: 0,
      };
      touches.forEach(({ source }, position) => {
        const add = (
          model: AttributionModel,
          values: readonly [number, number, number],
        ) => {
          const row = (expected[model][RANDOM_CHANNELS[source]!] ??= [0, 0, 0]);
          values.forEach((value, column) => (row[column]! += value));
        };
        const share = (sum: number) =>
          Math.floor(sum / count) + (position ? 0 : sum % count);
        add("linear", [1 / count, share(amount), share(refunded)]);
        for (const model of ["last_non_direct", "last", "first"] as const)
          if (credited[model] === position) add(model, [1, amount, refunded]);
      });
    }
    for (const interval of ["day", ""]) {
      const report = await read({
        lookback: "7",
        ...(interval && { interval }),
      });
      for (const model of ATTRIBUTION_MODELS) {
        const actual = credits(report, model);
        expect(Object.keys(actual).sort()).toEqual(
          Object.keys(expected[model]).sort(),
        );
        for (const [channel, values] of Object.entries(expected[model]))
          values.forEach((value, column) =>
            expect(actual[channel]![column]).toBeCloseTo(value, 4),
          );
      }
    }
  });

  it("counts an event next to a page that also matches", async () => {
    visit("a", "v", "s", FROM + 1, { path: "/pricing" });
    event("e1", 7, FROM + 2, {}, { visitId: "a" });
    event("e2", 7, FROM + 3, {}, { visitId: "a" });
    event("e3", -10, FROM + 4, {}, { visitId: "a" });
    const page = 'page.path eq "/pricing"';
    const signup = 'event.name eq "signup"';
    const count = async (filter: string) =>
      (await read({ conversion: `filter:${filter}`, counting: "every" }))
        .groups[0]?.conversions ?? 0;
    expect(await count(page)).toBe(1);
    expect(await count(signup)).toBe(2);
    expect(await count(`${page} OR ${signup}`)).toBe(3);
    expect(await count(`${page} AND ${signup}`)).toBe(2);
    expect(await count(`${page} AND (${page} OR ${signup})`)).toBe(3);
  });

  it("counts a visit from before the window once by its events", async () => {
    visit("a", "v", "s", FROM - 1, { path: "/pricing" });
    event("e1", 7, FROM + 2, {}, { visitId: "a" });
    event("e2", 7, FROM + 3, {}, { visitId: "a" });
    const { groups } = await read({
      conversion: 'filter:page.path eq "/pricing"',
      counting: "every",
    });
    expect(groups[0]!.conversions).toBe(1);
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

  it("keeps values with few but large orders", async () => {
    const order = (campaign: string, amount: number, index: number) => {
      const id = `${campaign}-${index}`;
      visit(id, id, id, FROM + index, { campaign });
      purchase(id, FROM + index, amount, { visitId: id });
    };
    ["a", "a", "a", "b", "b", "large"].forEach((campaign, index) =>
      order(campaign, campaign === "large" ? 9000 : 10, index),
    );
    const group = (await read({ dimension: "campaign", limit: "1" }))
      .groups[0]!;
    expect(group.items.map((row) => row.value)).toEqual(["a", "large"]);
    expect(group.other).toMatchObject({
      values: 1,
      models: { last: { conversions: 2, grossMinor: "20" } },
    });
  });

  it("does not list values by name when conversions have no amount", async () => {
    ["a", "z", "z"].forEach((campaign, index) => {
      const id = `v${index}`;
      visit(id, id, id, FROM + index, { campaign });
      event(`e${index}`, 7, FROM + HOUR, {}, { visitorId: id });
    });
    const query = {
      conversion: "event:custom:signup",
      dimension: "campaign",
      limit: "1",
    };
    const report = (await read(query)).groups[0]!;
    expect(report.items.map((row) => row.value)).toEqual(["z"]);
    expect(report.other).toMatchObject({ values: 1 });
    const paths = (await readPaths(query)).groups[0]!;
    expect(paths.paths.map(({ steps }) => steps)).toEqual([["z"]]);
    expect(paths.other).toMatchObject({ paths: 1, conversions: 1 });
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

  it.each<[string, Record<string, string>, string?]>([
    ["purchases", { currency: "USD" }],
    ["a page", { conversion: "page:/thanks" }],
    [
      "filtered visitors",
      { conversion: "page:/thanks" },
      'geo.country eq "FR"',
    ],
  ])(
    "reads all reports of %s with one statement",
    async (_, params, filter) => {
      randomOrders();
      for (const [index, country] of ["FR", "DE", "FR"].entries())
        visit(`t${index}`, `v${index}`, `s-t${index}`, FROM + index * HOUR, {
          path: "/thanks",
          campaign: "august",
          country,
        });
      const reports: (() => Promise<unknown>)[] = [
        () => read({ ...params, interval: "day" }, filter),
        () => read({ ...params, dimension: "source" }, filter),
        () => read({ ...params, dimension: "country" }, filter),
        () => readPaths(params, filter),
      ];
      const alone: unknown[] = [];
      for (const report of reports) alone.push(await report());
      const trace = { preparedSql: [] as string[], bindings: [] };
      env.DB = createSqliteD1Database(db, trace);
      expect(
        await runWithAttributionBatch(reports, (report) => report()),
      ).toEqual(alone);
      expect(
        trace.preparedSql.filter((sql) => sql.includes("attribution_touched")),
      ).toHaveLength(1);
    },
  );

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
    expect((await readPaths()).groups).toEqual([]);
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
    for (const params of invalid) {
      await expect(read(params)).rejects.toThrow("400");
      await expect(readPaths(params)).rejects.toThrow("400");
    }
  });
});

describe("conversion paths", () => {
  it("lists the sessions before an order", async () => {
    journey();
    visit("o1", "w", "s-w", FROM + DAY, { host: "github.com" });
    purchase("2", FROM + DAY + 1000, 700, { visitId: "o1" });
    refund("2", FROM + 2 * DAY, 200);
    purchase("3", FROM + DAY, 50);
    expect(operationForQueryRoute("attribution-paths")).toBe(
      "attribution-paths",
    );
    const [group] = (await readPaths()).groups;
    expect(group).toMatchObject({
      currency: "USD",
      conversions: 3,
      attributed: 2,
      other: null,
    });
    expect(group!.paths).toEqual([
      {
        steps: ["organic_search", "email", "direct"],
        earlier: false,
        conversions: 1,
        grossMinor: "1000",
        refundsMinor: "0",
        netMinor: "1000",
        averageDelayMs: 5 * DAY + 2 * HOUR,
      },
      {
        steps: ["referral"],
        earlier: false,
        conversions: 1,
        grossMinor: "700",
        refundsMinor: "200",
        netMinor: "500",
        averageDelayMs: 1000,
      },
      {
        steps: [],
        earlier: false,
        conversions: 1,
        grossMinor: "50",
        refundsMinor: "0",
        netMinor: "50",
        averageDelayMs: null,
      },
    ]);
    expect(
      group!.flows!.map(({ position, source, target }) => [
        position,
        source,
        target,
      ]),
    ).toEqual([
      [3, "organic_search", "email"],
      [2, "email", "direct"],
      [1, "direct", null],
      [1, "referral", null],
    ]);
    const filled = (rows: readonly { from: number; conversions: number }[]) =>
      rows.flatMap(({ from, conversions }) =>
        conversions ? [[from, conversions]] : [],
      );
    expect(filled(group!.sessions)).toEqual([
      [1, 1],
      [3, 1],
    ]);
    expect(filled(group!.delays)).toEqual([
      [0, 1],
      [3 * DAY, 1],
    ]);
    // Other dimensions have the same sessions, but no diagram.
    const [campaign] = (await readPaths({ dimension: "campaign" })).groups;
    expect(campaign!.paths.map(pathName)).toContain(" > august > ");
    expect(campaign!.flows).toBeNull();
    expect(campaign!.sessions).toEqual(group!.sessions);
    expect(campaign!.delays).toEqual(group!.delays);
  });

  it("finds what a direct calculation does", async () => {
    const expected = new Map<string, number[]>();
    const flows = new Map<string, number[]>();
    const sessions = new Map<number, number>();
    const delays = new Map<number, number>();
    const add = <Key>(
      rows: Map<Key, number[]>,
      key: Key,
      values: readonly number[],
    ) =>
      rows.set(
        key,
        values.map((value, column) => value + (rows.get(key)?.[column] ?? 0)),
      );
    const orders = randomOrders();
    for (const { at, amount, refunded, touches } of orders) {
      const steps = touches
        .slice(-4)
        .map(({ source }) => RANDOM_CHANNELS[source]!);
      const earlier = touches.length > 4;
      const delay = at - touches[0]!.at;
      add(expected, pathName({ steps, earlier }), [1, amount, refunded, delay]);
      [...(earlier ? [null] : []), ...steps].forEach((source, index, all) =>
        add(
          flows,
          JSON.stringify([all.length - index, source, all[index + 1] ?? null]),
          [1, amount],
        ),
      );
      const bucket = (bounds: readonly number[], value: number) =>
        bounds.filter((bound) => bound <= value).at(-1)!;
      const count = (rows: Map<number, number>, key: number) =>
        rows.set(key, (rows.get(key) ?? 0) + 1);
      count(sessions, bucket([1, 2, 3, 4, 5, 10], touches.length));
      count(delays, bucket([0, HOUR, DAY, 3 * DAY, 7 * DAY, 30 * DAY], delay));
    }
    const [group] = (await readPaths({ lookback: "7" })).groups;
    expect(group!.other).toBeNull();
    const actual = Object.fromEntries(
      group!.paths.map((path) => [
        pathName(path),
        [
          path.conversions,
          Number(path.grossMinor),
          Number(path.refundsMinor),
          Math.round(path.averageDelayMs! * path.conversions),
        ],
      ]),
    );
    expect(actual).toEqual(Object.fromEntries(expected));
    expect(expected.size).toBeGreaterThan(10);
    expect(
      Object.fromEntries(
        group!.flows!.map((flow) => [
          JSON.stringify([flow.position, flow.source, flow.target]),
          [flow.conversions, Number(flow.grossMinor)],
        ]),
      ),
    ).toEqual(Object.fromEntries(flows));
    for (const [rows, counted] of [
      [group!.sessions, sessions],
      [group!.delays, delays],
    ] as const)
      expect(
        rows.flatMap(({ from, conversions }) =>
          conversions ? [[from, conversions]] : [],
        ),
      ).toEqual([...counted].sort(([a], [b]) => a - b));

    // The rest adds up to the same totals, and does not change the diagram.
    const [short] = (await readPaths({ lookback: "7", limit: "3" })).groups;
    const all = [...short!.paths, short!.other!];
    expect(short!.paths.length).toBeGreaterThanOrEqual(3);
    expect(short!.paths.length + short!.other!.paths).toBe(expected.size);
    expect(all.reduce((sum, row) => sum + row.conversions, 0)).toBe(
      orders.length,
    );
    expect(all.reduce((sum, row) => sum + Number(row.grossMinor), 0)).toBe(
      orders.reduce((sum, { amount }) => sum + amount, 0),
    );
    expect(short!.flows).toEqual(group!.flows);
  });

  it("starts with a converting session from before the lookback", async () => {
    visit("a1", "v", "s-long", FROM - 9 * DAY, { host: "github.com" });
    visit("b1", "v", "s-other", FROM - DAY, { host: "x.com" });
    visit("a2", "v", "s-long", FROM + HOUR);
    purchase("1", FROM + HOUR, 100, { visitId: "a2" });
    const [group] = (await readPaths({ lookback: "7" })).groups;
    expect(group!.paths.map(pathName)).toEqual(["referral > social"]);
    // Longer than the lookback, so its group is there.
    expect(group!.delays.at(-1)).toEqual({
      from: 7 * DAY,
      to: 30 * DAY,
      conversions: 1,
    });
  });

  it("counts visitors, keeps odd values and applies the filter", async () => {
    const odd = 'a "b"\\,[\u001f]';
    visit("p1", "v", "s-1", FROM - DAY, { campaign: odd });
    visit("p2", "v", "s-2", FROM + HOUR, { path: "/thanks", country: "FR" });
    visit("q1", "w", "s-3", FROM + HOUR, { path: "/thanks", country: "DE" });
    const params = { conversion: "page:/thanks", dimension: "campaign" };
    const report = await readPaths(params);
    expect(report.reporting).toBeNull();
    expect(report.groups[0]).toMatchObject({ currency: null, attributed: 2 });
    expect(report.groups[0]!.paths.map(({ steps }) => steps)).toEqual([
      [""],
      [odd, ""],
    ]);
    const [french] = (await readPaths(params, 'geo.country eq "FR"')).groups;
    expect(french!.paths.map(({ steps }) => steps)).toEqual([[odd, ""]]);
  });
});
