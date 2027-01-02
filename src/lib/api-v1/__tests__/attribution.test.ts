// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  handlePlannedSiteAttributionPaths,
  handlePlannedSiteAttributionReport,
} from "@/lib/api-v1/analytics/attribution";
import {
  AnalyticsAttributionPathsResponseSchema,
  AnalyticsAttributionReportResponseSchema,
} from "@/lib/api-v1/contract/wire";
import type {
  AttributionModel,
  AttributionReport,
} from "@/lib/attribution/report";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import { handleAttributionContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/attribution";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import { clearExchangeRates } from "@/lib/edge/events/exchange-rates";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";

const DAY = 86_400_000;
const FROM = Date.parse("2026-08-10T00:00:00Z");
const TO = FROM + 3 * DAY;
const timeRange = {
  kind: "absolute",
  from: new Date(FROM).toISOString(),
  to: new Date(TO).toISOString(),
  timeZone: "UTC",
};
const PRO = 'event.name eq "signup" AND event.payload("/plan") eq "pro"';
const purchase = { kind: "purchase" };

let db: DatabaseSync;
let env: Env;

function visit(id: string, visitor: string, at: number, host = "", path = "/") {
  db.prepare(
    `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
      last_activity_at, pathname, hostname, referrer_host)
     VALUES (?, 's', 1, ?, ?, 'finalized', ?, ?, ?, 'shop.test', ?)`,
  ).run(id, visitor, `session-${id}`, at, at + 1000, path, host);
}
const event = (
  id: string,
  nameId: number,
  at: number,
  visitId: string | null,
  properties: object,
) =>
  db
    .prepare(
      `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        visit_id, properties_json, node_count, payload_bytes)
       VALUES (1, ?, ?, ?, ?, 'server', ?, ?, 4, 40)`,
    )
    .run(id, nameId, at, at, visitId, JSON.stringify(properties));

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    INSERT INTO users(id,email,username,name) VALUES('u','u@example.org','u','U');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
    INSERT INTO sites(id,team_id,name,domain,created_at)
      VALUES('s','t','Shop','shop.test',${FROM / 1000 - 30_000_000});
    INSERT OR IGNORE INTO site_identities(site_pk, site_id) VALUES (1, 's');
    INSERT INTO event_names(id, site_pk, name) VALUES (7, 1, 'signup');
    INSERT INTO analysis_definitions(id, site_id, kind, name, config_json, config_version)
      VALUES ('g','s','goal','Pro','${JSON.stringify({ filterDslVersion: 1, filterDsl: PRO })}',1);
  `);
  env = {
    DB: createSqliteD1Database(db),
    DAILY_SALT_SECRET: "test-secret",
    MAIN_SECRET: "test-secret",
    // Neither the API nor MCP follows this currency by itself.
    SITE_SETTINGS_KV: {
      get: async () => JSON.stringify({ revenueReportCurrency: "EUR" }),
    },
  } as unknown as Env;
  // a comes from Google, returns directly and buys; b comes from GitHub.
  visit("a1", "a", FROM - DAY, "www.google.com");
  visit("a2", "a", FROM + DAY, "", "/plans");
  visit("b1", "b", FROM + DAY, "github.com", "/blog");
  visit("c1", "c", FROM + DAY);
  event("e1", 7, FROM + DAY + 500, "a2", { plan: "pro" });
  event("e2", 7, FROM + DAY + 500, "c1", { plan: "free" });
  const order = (
    orderId: string,
    visitId: string | null,
    amountMinor: number,
    more: object = {},
  ) =>
    event(`p-${orderId}`, -1, FROM + DAY + 600, visitId, {
      orderId,
      amountMinor,
      currency: "USD",
      ...more,
    });
  order("o1", "a2", 1001);
  order("o2", "b1", 500, { currency: "JPY" });
  order("o3", "b1", 700, { kind: "renewal" });
  order("o4", null, 300);
  event("r1", -2, FROM + 2 * DAY, null, {
    refundId: "r1",
    orderId: "o1",
    amountMinor: 101,
    currency: "USD",
  });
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

const post = (
  handler: typeof handlePlannedSiteAttributionReport,
  body: object,
  scopes: readonly string[] = ["analytics:read"],
) =>
  handler(
    new Request("https://app.test/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeRange, ...body }),
    }),
    {
      keyId: "k",
      teamId: "t",
      prefix: "prefix",
      status: "active",
      scopes,
      siteIds: ["s"],
    } as ApiKeyPrincipal,
    "s",
    createEdgeSiteAnalyticsRuntime({ env, siteId: "s" }),
    { paginationSecrets: env, capturedAtMs: TO + DAY },
  );
async function read<Body>(
  schema: { parse: (value: unknown) => Body },
  handler: typeof handlePlannedSiteAttributionReport,
  body: object,
  scopes?: readonly string[],
): Promise<Body> {
  const response = await post(handler, body, scopes);
  const value = await response.json();
  expect(response.status, JSON.stringify(value)).toBe(200);
  return schema.parse(value);
}
const report = (body: object, scopes?: readonly string[]) =>
  read(
    AnalyticsAttributionReportResponseSchema,
    handlePlannedSiteAttributionReport,
    body,
    scopes,
  );
const paths = (body: object) =>
  read(
    AnalyticsAttributionPathsResponseSchema,
    handlePlannedSiteAttributionPaths,
    body,
  );
const failure = async (body: object, scopes?: readonly string[]) => {
  const response = await post(handlePlannedSiteAttributionReport, body, scopes);
  const { error } = (await response.json()) as {
    error: { code: string; issues?: { path?: unknown }[] };
  };
  return [response.status, error.code, error.issues?.[0]?.path];
};

describe("attribution of API v1", () => {
  it("credits orders in each currency, whatever the site reports in", async () => {
    const { data, meta } = await report({
      conversion: purchase,
      models: ["last_non_direct", "last"],
    });
    const credit = (conversions: number, gross: number, refunds = 0) => ({
      conversions,
      grossMinor: String(gross),
      refundsMinor: String(refunds),
      netMinor: String(gross - refunds),
    });
    const [usd, jpy] = data.groups;
    expect(data.visitors).toBe(3);
    expect(usd).toEqual({
      currency: "USD",
      exponent: 2,
      conversions: 2,
      convertedVisitors: 1,
      conversionRate: 1 / 3,
      attributed: 1,
      grossMinor: "1301",
      refundsMinor: "101",
      netMinor: "1200",
      averageSessions: 2,
      averageDelayMs: 2 * DAY + 600,
      items: [
        {
          value: "organic_search",
          credits: {
            last_non_direct: credit(1, 1001, 101),
            last: credit(0, 0),
          },
        },
        {
          value: "direct",
          credits: {
            last_non_direct: credit(0, 0),
            last: credit(1, 1001, 101),
          },
        },
      ],
      other: null,
      unattributed: {
        credits: { last_non_direct: credit(1, 300), last: credit(1, 300) },
      },
    });
    expect(jpy).toMatchObject({ currency: "JPY", grossMinor: "500" });
    expect(meta.currencyConversion).toEqual({ convertedTo: null });
  });

  it("selects one currency, converts all to one, and includes renewals", async () => {
    const jpy = await report({ conversion: purchase, currency: "JPY" });
    expect(jpy.data.groups).toEqual([
      expect.objectContaining({ currency: "JPY", conversions: 1 }),
    ]);
    const usd = { conversion: purchase, convertTo: "USD" };
    const converted = await report(usd);
    expect(converted.data.groups).toEqual([
      expect.objectContaining({
        currency: "USD",
        conversions: 3,
        grossMinor: "1801",
      }),
    ]);
    expect(converted.meta.currencyConversion).toEqual({
      convertedTo: "USD",
      originalCurrencies: ["JPY", "USD"],
      provisionalRates: false,
    });
    const renewals = await report({
      ...usd,
      conversion: { ...purchase, includeRenewals: true },
    });
    expect(renewals.data.groups[0]!.conversions).toBe(4);
    expect((await paths(usd)).data.groups).toEqual([
      expect.objectContaining({ currency: "USD", conversions: 3 }),
    ]);
  });

  it("fails without rates instead of returning other amounts", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 500 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await failure({ conversion: purchase, convertTo: "USD" })).toEqual([
      503,
      "data_unavailable",
      undefined,
    ]);
  });

  it("counts a condition, a goal and one source by another dimension", async () => {
    const conversion = { kind: "filter", expression: PRO };
    const { data, meta } = await report({
      conversion,
      dimension: "landing",
      creditedTo: { dimension: "channel", value: "organic_search" },
    });
    expect(data.groups).toEqual([
      expect.objectContaining({
        conversions: 1,
        items: [
          { value: "/", credits: { last_non_direct: { conversions: 1 } } },
        ],
      }),
    ]);
    expect(data.groups[0]).not.toHaveProperty("grossMinor");
    expect(meta).not.toHaveProperty("currencyConversion");

    const goal = { conversion: { kind: "goal", goalId: "g" } };
    expect(await failure(goal)).toEqual([403, "missing_scope", undefined]);
    const scopes = ["analytics:read", "analysis:read"];
    expect((await report(goal, scopes)).data.groups[0]!.conversions).toBe(1);
    expect(
      await failure({ conversion: { kind: "goal", goalId: "gone" } }, scopes),
    ).toEqual([404, "resource_not_found", undefined]);

    expect((await paths({ conversion })).data.groups).toEqual([
      expect.objectContaining({
        paths: [
          {
            steps: ["organic_search", "direct"],
            earlier: false,
            conversions: 1,
            averageDelayMs: 2 * DAY + 500,
          },
        ],
        other: null,
      }),
    ]);
  });

  it("rejects what cannot be counted", async () => {
    const invalid = async (body: object) => (await failure(body))[1];
    for (const body of [
      {},
      { conversion: { kind: "event", eventKey: "signup" } },
      { conversion: purchase, models: ["last", "last"] },
      { conversion: purchase, lookbackDays: 14 },
      { conversion: purchase, currency: "USD", convertTo: "EUR" },
      { conversion: { kind: "page", path: "/" }, convertTo: "EUR" },
    ])
      expect(await invalid(body), JSON.stringify(body)).toBe(
        "validation_failed",
      );
    expect(
      (
        await failure({
          conversion: { kind: "filter", expression: "event.name eq" },
        })
      ).slice(0, 2),
    ).toEqual([400, "validation_failed"]);
  });

  // The page asks for all models, a trend and more values.
  it.each([
    ["purchase", purchase, "&convert=USD", { convertTo: "USD" }],
    ["purchase", purchase, "&currency=USD", {}],
    [
      "event:custom:signup",
      { kind: "event", eventKey: "custom:signup" },
      "",
      {},
    ],
    [
      "page:/plans",
      { kind: "page", path: "/plans" },
      "&counting=every",
      { counting: "every" },
    ],
    [`filter:${PRO}`, { kind: "filter", expression: PRO }, "", {}],
  ])(
    "has the numbers of the page and of MCP: %s %#",
    async (key, conversion, search, options) => {
      const models: AttributionModel[] = [
        "last_non_direct",
        "last",
        "first",
        "linear",
      ];
      for (const dimension of ["channel", "landing"]) {
        const url = new URL(
          `https://app.test/?from=${FROM}&to=${TO}&interval=day&dimension=${dimension}&conversion=${encodeURIComponent(key)}${search}`,
        );
        const page = (
          (await (
            await handleAttributionContract(
              env,
              "s",
              "attribution-report",
              url,
              {
                waitUntil: () => {},
              } as never,
            )
          ).json()) as { data: AttributionReport }
        ).data;
        const body = { conversion, dimension, models, ...options };
        const api = await report(body);
        const mcp = (await toolsFor(
          env,
          {
            kind: "oauth",
            teamId: "t",
            siteIds: ["s"],
            scopes: [
              "analytics:read",
              "analytics_detail:read",
              "event_schema:read",
            ],
            userId: "u",
            grantId: "g",
          },
          new AbortController().signal,
          TO + DAY,
        )("query", {
          type: "attribution",
          view: "report",
          subject: { type: "site", id: "s" },
          timeRange,
          params: body,
        })) as { data: unknown };
        expect(mcp.data).toEqual(api.data);

        expect(page.groups.length).toBeGreaterThan(0);
        expect(api.data.visitors).toBe(page.trend!.visitors);
        expect(
          api.data.groups.map((group) => [
            group.currency ?? null,
            group.conversions,
            group.convertedVisitors,
            group.attributed,
            group.averageSessions,
            group.averageDelayMs,
            group.grossMinor ?? "0",
            group.netMinor ?? "0",
          ]),
        ).toEqual(
          page.groups.map((group) => [
            group.currency,
            group.conversions,
            group.visitors,
            group.attributed,
            group.averageTouches,
            group.averageDelayMs,
            group.grossMinor,
            group.netMinor,
          ]),
        );
        page.groups.forEach((group, index) => {
          const items = api.data.groups[index]!.items;
          const known = group.items.filter(({ value }) => value !== null);
          expect(items).toHaveLength(known.length);
          for (const row of known)
            for (const model of models)
              expect(
                items.find(({ value }) => value === row.value)!.credits[model]!,
              ).toMatchObject(
                group.currency === null
                  ? { conversions: row.models[model].conversions }
                  : row.models[model],
              );
        });
      }
    },
  );

  it("scopes ranking, limit, and other totals to requested models", async () => {
    const order = (
      orderId: string,
      visitId: string | null,
      amountMinor: number,
      currency: string,
    ) =>
      event(`p-${orderId}`, -1, FROM + DAY + 600, visitId, {
        orderId,
        amountMinor,
        currency,
      });

    // Scenario 1 (EUR): first-touch leaders have zero `last` credit while 5
    // referrers receive `last` credit (7 attributed + 1 unattributed).
    const pairs: [string, string][] = [
      ["first-big-1.example", "last-1.example"],
      ["first-big-1.example", "last-1.example"],
      ["first-big-1.example", "last-2.example"],
      ["first-big-1.example", "last-3.example"],
      ["first-big-2.example", "last-2.example"],
      ["first-big-2.example", "last-4.example"],
      ["first-big-2.example", "last-5.example"],
    ];
    pairs.forEach(([firstHost, lastHost], index) => {
      const visitor = `eur-${index}`;
      visit(`${visitor}-1`, visitor, FROM - DAY, firstHost);
      visit(`${visitor}-2`, visitor, FROM + DAY, lastHost);
      order(`eur-${index}`, `${visitor}-2`, 100, "EUR");
    });
    order("eur-unattributed", null, 50, "EUR");

    const singleModel = await report({
      conversion: purchase,
      dimension: "referrer",
      currency: "EUR",
      models: ["last"],
      limit: 2,
    });
    expect(singleModel.data.groups).toHaveLength(1);
    const eur = singleModel.data.groups[0]!;
    expect(eur.items).toEqual([
      {
        value: "last-1.example",
        credits: {
          last: {
            conversions: 2,
            grossMinor: "200",
            refundsMinor: "0",
            netMinor: "200",
          },
        },
      },
      {
        value: "last-2.example",
        credits: {
          last: {
            conversions: 2,
            grossMinor: "200",
            refundsMinor: "0",
            netMinor: "200",
          },
        },
      },
    ]);
    expect(eur.other).toEqual({
      values: 3,
      credits: {
        last: {
          conversions: 3,
          grossMinor: "300",
          refundsMinor: "0",
          netMinor: "300",
        },
      },
    });
    expect(eur.unattributed).toEqual({
      credits: {
        last: {
          conversions: 1,
          grossMinor: "50",
          refundsMinor: "0",
          netMinor: "50",
        },
      },
    });

    // Scenario 2 (GBP): distinct leaders on conversions, gross, and net with limit: 1.
    for (let i = 0; i < 3; i += 1) {
      visit(`gbp-conv-${i}`, `gbp-conv-${i}`, FROM + DAY, "conv.example");
      order(`gbp-conv-${i}`, `gbp-conv-${i}`, 100, "GBP");
    }
    visit("gbp-gross", "gbp-gross", FROM + DAY, "gross.example");
    order("gbp-gross", "gbp-gross", 5000, "GBP");
    event("r-gbp-gross", -2, FROM + 2 * DAY, null, {
      refundId: "r-gbp-gross",
      orderId: "gbp-gross",
      amountMinor: 4800,
      currency: "GBP",
    });
    visit("gbp-net", "gbp-net", FROM + DAY, "net.example");
    order("gbp-net", "gbp-net", 2000, "GBP");

    const capped = await report({
      conversion: purchase,
      dimension: "referrer",
      currency: "GBP",
      models: ["last"],
      limit: 1,
    });
    expect(capped.data.groups).toHaveLength(1);
    const gbp = capped.data.groups[0]!;
    expect(gbp.items).toEqual([
      {
        value: "conv.example",
        credits: {
          last: {
            conversions: 3,
            grossMinor: "300",
            refundsMinor: "0",
            netMinor: "300",
          },
        },
      },
    ]);
    expect(gbp.other).toEqual({
      values: 2,
      credits: {
        last: {
          conversions: 2,
          grossMinor: "7000",
          refundsMinor: "4800",
          netMinor: "2200",
        },
      },
    });
  });
});
