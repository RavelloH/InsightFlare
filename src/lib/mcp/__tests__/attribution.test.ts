// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Env } from "@/lib/edge/types";
import { queryScopes, toolsFor } from "@/lib/mcp/analytics";

const DAY = 86_400_000;
const FROM = Date.parse("2026-08-10T00:00:00Z");
const subject = { type: "site", id: "s" };
const timeRange = {
  kind: "absolute",
  from: new Date(FROM).toISOString(),
  to: new Date(FROM + 3 * DAY).toISOString(),
  timeZone: "UTC",
};
const ALL = [
  "analytics:read",
  "analysis:read",
  "analytics_detail:read",
  "event_schema:read",
];
const PRO = 'event.name eq "signup" AND event.payload("/plan") eq "pro"';

let db: DatabaseSync;

const tools = (
  scopes: readonly string[] = ALL,
  kind: "oauth" | "apiKey" = "oauth",
) =>
  toolsFor(
    {
      DB: createSqliteD1Database(db),
      SITE_SETTINGS_KV: { get: async () => null },
      DAILY_SALT_SECRET: "test-secret",
    } as unknown as Env,
    {
      kind,
      teamId: "t",
      siteIds: ["s"],
      scopes,
      ...(kind === "oauth" ? { userId: "u", grantId: "g" } : { keyId: "k" }),
    },
    new AbortController().signal,
    FROM + 3 * DAY,
  );
/** The type and view of a key such as traffic.pages. */
const queryOf = (key: string) => {
  const [type, view] = key.split(".");
  return { type, ...(view ? { view } : {}) };
};
const read = async (
  type: string,
  params: object,
  more: object = {},
  call = tools(),
) =>
  (await call("query", {
    ...queryOf(type),
    subject,
    timeRange,
    params,
    ...more,
  })) as {
    data: Record<string, unknown> & {
      groups: Record<string, unknown>[];
    };
  };

function visit(
  id: string,
  visitor: string,
  at: number,
  source: { host?: string; utm?: string; path?: string } = {},
) {
  db.prepare(
    `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
      last_activity_at, pathname, hostname, referrer_host, utm_source)
     VALUES (?, 's', 1, ?, ?, 'finalized', ?, ?, ?, 'shop.test', ?, ?)`,
  ).run(
    id,
    visitor,
    `session-${id}`,
    at,
    at + 1000,
    source.path ?? "/",
    source.host ?? "",
    source.utm ?? "",
  );
}
const event = (
  id: string,
  nameId: number,
  at: number,
  visitId: string,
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
  `);
  // a comes from Google, returns directly and signs up; b comes from ChatGPT.
  visit("a1", "a", FROM - DAY, { host: "www.google.com" });
  visit("a2", "a", FROM + DAY, { path: "/plans" });
  visit("b1", "b", FROM + DAY, { utm: "chatgpt.com" });
  visit("c1", "c", FROM + DAY);
  event("e1", 7, FROM + DAY + 500, "a2", { plan: "pro" });
  event("e2", 7, FROM + DAY + 500, "b1", { plan: "pro" });
  event("e3", 7, FROM + DAY + 500, "c1", { plan: "free" });
});
afterEach(() => db.close());

describe("attribution over MCP", () => {
  it("credits an unsaved condition by the chosen models", async () => {
    const conversion = { kind: "filter", expression: PRO };
    const { data } = await read("attribution.report", {
      conversion,
      models: ["last_non_direct", "last"],
    });
    expect(data.visitors).toBe(3);
    expect(data.groups).toEqual([
      {
        conversions: 2,
        convertedVisitors: 2,
        conversionRate: 2 / 3,
        attributed: 2,
        averageSessions: 1.5,
        averageDelayMs: DAY + 500,
        items: expect.arrayContaining([
          {
            value: "organic_search",
            credits: {
              last_non_direct: { conversions: 1 },
              last: { conversions: 0 },
            },
          },
          {
            value: "ai_assistant",
            credits: {
              last_non_direct: { conversions: 1 },
              last: { conversions: 1 },
            },
          },
          {
            value: "direct",
            credits: {
              last_non_direct: { conversions: 0 },
              last: { conversions: 1 },
            },
          },
        ]),
        other: null,
        unattributed: null,
      },
    ]);
    // Only what the chosen model credits.
    const last = await read("attribution.report", {
      conversion,
      models: ["last"],
    });
    const items = last.data.groups[0]!.items as { value: string }[];
    expect(items.map(({ value }) => value).sort()).toEqual([
      "ai_assistant",
      "direct",
    ]);

    // Where the visitors from a search entered.
    const entries = await read("attribution.report", {
      conversion,
      dimension: "landing",
      creditedTo: { dimension: "referrer_site", value: "google.com" },
    });
    expect(entries.data.groups[0]).toMatchObject({
      conversions: 2,
      items: [{ value: "/", credits: { last_non_direct: { conversions: 1 } } }],
    });

    const paths = await read("attribution.paths", { conversion });
    expect(paths.data.groups[0]).toMatchObject({
      conversions: 2,
      attributed: 2,
      paths: expect.arrayContaining([
        {
          steps: ["organic_search", "direct"],
          earlier: false,
          conversions: 1,
          averageDelayMs: 2 * DAY + 500,
        },
        {
          steps: ["ai_assistant"],
          earlier: false,
          conversions: 1,
          averageDelayMs: 500,
        },
      ]),
    });
  });

  it("takes the rate among the visitors that the filter selects", async () => {
    const { data } = await read(
      "attribution.report",
      { conversion: { kind: "event", eventKey: "custom:signup" } },
      {
        filter: { type: "dsl", expression: 'page.path eq "/plans"' },
        scope: "visitor",
      },
    );
    expect(data).toMatchObject({
      visitors: 1,
      groups: [{ convertedVisitors: 1, conversionRate: 1 }],
    });
  });

  it("shows amounts of purchases only", async () => {
    event("p1", -1, FROM + DAY + 600, "a2", {
      orderId: "o1",
      amountMinor: 1250,
      currency: "USD",
    });
    const conversion = { kind: "purchase" };
    const { data } = await read("attribution.report", { conversion });
    expect(data.groups[0]).toMatchObject({
      currency: "USD",
      exponent: 2,
      grossMinor: "1250",
      items: [
        {
          value: "organic_search",
          credits: {
            last_non_direct: {
              conversions: 1,
              grossMinor: "1250",
              refundsMinor: "0",
              netMinor: "1250",
            },
          },
        },
      ],
    });
    const paths = await read("attribution.paths", { conversion });
    expect(paths.data.groups[0]!.paths).toEqual([
      expect.objectContaining({ grossMinor: "1250" }),
    ]);
    // Its meta tells what happened to the currencies.
    expect(await read("attribution.report", { conversion })).toMatchObject({
      meta: { currencyConversion: { convertedTo: null } },
    });
    expect(
      (await read("attribution.paths", { conversion, currency: "EUR" })).data
        .groups,
    ).toEqual([]);
    const page = { kind: "page", path: "/plans" };
    for (const params of [
      { conversion, currency: "USD", convertTo: "EUR" },
      { conversion: page, convertTo: "EUR" },
    ])
      await expect(read("attribution.report", params)).rejects.toMatchObject({
        issues: [expect.objectContaining({ path: ["params", "convertTo"] })],
      });
    const views = await read("attribution.report", { conversion: page });
    expect(JSON.stringify(views)).not.toContain("Minor");
  });

  it("asks for the permissions of goals and event values", async () => {
    const goal = { conversion: { kind: "goal", goalId: "g" } };
    expect(queryScopes({ type: "attribution", params: goal })).toEqual([
      "analytics:read",
      "analysis:read",
    ]);
    db.prepare(
      "INSERT INTO analysis_definitions(id, site_id, kind, name, config_json, config_version) VALUES ('g','s','goal','Pro',?,1)",
    ).run(JSON.stringify({ filterDslVersion: 1, filterDsl: PRO }));
    const basic = tools(["analytics:read"]);
    for (const mode of ["execute", "validate"]) {
      await expect(
        read("attribution.report", goal, { mode }, basic),
      ).rejects.toThrow("denied");
      await expect(
        read(
          "attribution.paths",
          { conversion: { kind: "filter", expression: PRO } },
          { mode },
          basic,
        ),
      ).rejects.toMatchObject({
        issues: [
          expect.objectContaining({
            path: ["params", "conversion", "expression"],
          }),
        ],
      });
    }
    await expect(read("attribution.report", goal)).resolves.toMatchObject({
      data: { groups: [{ conversions: 2 }] },
    });
    await expect(
      read("attribution.report", goal, {}, tools(ALL, "apiKey")),
    ).resolves.toMatchObject({ data: { groups: [{ conversions: 2 }] } });
  });

  it("rejects conversions that are not known or cannot be counted", async () => {
    for (const conversion of [
      { kind: "event", eventKey: "signup" },
      { kind: "page", path: "plans" },
      { kind: "filter", expression: "event.name eq" },
      { kind: "purchase", orderId: "o1" },
      { kind: "goal", goalId: "missing" },
    ])
      await expect(
        read("attribution.report", { conversion }),
      ).rejects.toThrow();
    await expect(read("attribution.report", {})).rejects.toThrow();
    // Without conversions, there is still the number of visitors to compare.
    const none = { kind: "page", path: "/none" };
    expect(
      (await read("attribution.report", { conversion: none })).data,
    ).toEqual(expect.objectContaining({ groups: [] }));
  });

  it("scopes ranking, limit, and other totals to requested models", async () => {
    const order = (
      orderId: string,
      visitId: string,
      amountMinor: number,
      currency: string,
    ) =>
      event(`p-${orderId}`, -1, FROM + DAY + 600, visitId, {
        orderId,
        amountMinor,
        currency,
      });

    // Scenario 1 (EUR): first-touch leaders have zero `last` credit while 5
    // referrers receive `last` credit.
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
      visit(`${visitor}-1`, visitor, FROM - DAY, { host: firstHost });
      visit(`${visitor}-2`, visitor, FROM + DAY, { host: lastHost });
      order(`eur-${index}`, `${visitor}-2`, 100, "EUR");
    });

    const singleModel = await read("attribution.report", {
      conversion: { kind: "purchase" },
      dimension: "referrer",
      currency: "EUR",
      models: ["last"],
      limit: 2,
    });
    expect(singleModel.data.groups).toHaveLength(1);
    expect(singleModel.data.groups[0]).toMatchObject({
      items: [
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
      ],
      other: {
        values: 3,
        credits: {
          last: {
            conversions: 3,
            grossMinor: "300",
            refundsMinor: "0",
            netMinor: "300",
          },
        },
      },
    });

    // Scenario 2 (GBP): distinct leaders on conversions, gross, and net with limit: 1.
    for (let i = 0; i < 3; i += 1) {
      visit(`gbp-conv-${i}`, `gbp-conv-${i}`, FROM + DAY, {
        host: "conv.example",
      });
      order(`gbp-conv-${i}`, `gbp-conv-${i}`, 100, "GBP");
    }
    visit("gbp-gross", "gbp-gross", FROM + DAY, { host: "gross.example" });
    order("gbp-gross", "gbp-gross", 5000, "GBP");
    db.prepare(
      `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        visit_id, properties_json, node_count, payload_bytes)
       VALUES (1, 'r-gbp-gross', -2, ?, ?, 'server', NULL, ?, 4, 40)`,
    ).run(
      FROM + 2 * DAY,
      FROM + 2 * DAY,
      JSON.stringify({
        refundId: "r-gbp-gross",
        orderId: "gbp-gross",
        amountMinor: 4800,
        currency: "GBP",
      }),
    );
    visit("gbp-net", "gbp-net", FROM + DAY, { host: "net.example" });
    order("gbp-net", "gbp-net", 2000, "GBP");

    const capped = await read("attribution.report", {
      conversion: { kind: "purchase" },
      dimension: "referrer",
      currency: "GBP",
      models: ["last"],
      limit: 1,
    });
    expect(capped.data.groups).toHaveLength(1);
    expect(capped.data.groups[0]).toMatchObject({
      items: [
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
      ],
      other: {
        values: 2,
        credits: {
          last: {
            conversions: 2,
            grossMinor: "7000",
            refundsMinor: "4800",
            netMinor: "2200",
          },
        },
      },
    });
  });
});
