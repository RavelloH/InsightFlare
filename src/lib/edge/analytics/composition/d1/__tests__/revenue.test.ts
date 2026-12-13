import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { handlePlannedSiteRevenueSummary } from "@/lib/api-v1/analytics/site-list";
import { AnalyticsRevenueSummaryResponseSchema } from "@/lib/api-v1/contract/wire";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { handleRevenueSummaryContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/revenue";
import { operationForQueryRoute } from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { Env } from "@/lib/edge/types";

const FROM = Date.parse("2026-08-01T00:00:00.000Z");
const TO = Date.parse("2026-08-02T00:00:00.000Z");
const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function environment(amount = 1999): Env {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec("INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'site-1')");
  const insert = db.prepare(
    `INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,
      properties_json,node_count,payload_bytes) VALUES (1,?,?,?,?,'server',?,4,40)`,
  );
  insert.run(
    "p1",
    -1,
    FROM + 1000,
    FROM + 1000,
    JSON.stringify({ orderId: "o1", amountMinor: amount, currency: "USD" }),
  );
  insert.run(
    "p2",
    -1,
    FROM + 2000,
    FROM + 2000,
    JSON.stringify({ orderId: "o2", amountMinor: 500, currency: "JPY" }),
  );
  insert.run(
    "r1",
    -2,
    FROM + 3000,
    FROM + 3000,
    JSON.stringify({
      refundId: "r1",
      orderId: "o1",
      amountMinor: 999,
      currency: "USD",
    }),
  );
  return { DB: createSqliteD1Database(db) } as unknown as Env;
}

const principal: ApiKeyPrincipal = {
  keyId: "key-1",
  teamId: "team-1",
  prefix: "prefix",
  status: "active",
  scopes: ["analytics:read"],
  siteIds: ["site-1"],
};

function apiRequest(body: unknown): Request {
  return new Request(
    "https://app.test/api/v1/sites/site-1/analytics/revenue/summary",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

const timeRange = {
  kind: "absolute" as const,
  from: new Date(FROM).toISOString(),
  to: new Date(TO).toISOString(),
};

const usd = {
  currency: "USD",
  exponent: 2,
  grossMinor: "1999",
  refundsMinor: "999",
  netMinor: "1000",
  orders: 1,
  refunds: 1,
  averageOrderValueMinor: "1999",
  refundRateSameWindow: 0.499749,
};

describe("revenue-summary operation", () => {
  it("runs through the shared runtime with exact per-currency amounts", async () => {
    const env = environment();
    const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId: "site-1" });
    const time = {
      range: { startMs: FROM, endExclusiveMs: TO },
      reportingTimeZone: "UTC",
      capturedAtMs: TO,
    };
    const result = await runtime.execute("revenue-summary", {
      context: siteQueryContext("site-1", "private-dashboard"),
      time,
    } as never);
    expect(result).toMatchObject({
      ok: true,
      data: {
        currencies: [
          expect.objectContaining({ currency: "JPY", grossMinor: "500" }),
          usd,
        ],
        diagnostics: {
          unmatchedRefunds: 0,
          currencyMismatchedRefunds: 0,
          overRefundedOrders: 0,
        },
      },
    });
    const missing = createEdgeSiteAnalyticsRuntime({
      env,
      siteId: "unknown-site",
    });
    const absent = await missing.execute("revenue-summary", {
      context: siteQueryContext("unknown-site", "private-dashboard"),
      time,
    } as never);
    expect(absent.ok).toBe(false);
    // Other D1 failures propagate as query errors, not as empty revenue.
    const broken = new DatabaseSync(":memory:");
    databases.push(broken);
    broken.exec(
      "CREATE TABLE site_identities(site_pk INTEGER PRIMARY KEY, site_id TEXT); INSERT INTO site_identities VALUES (1, 'site-1')",
    );
    const failing = await createEdgeSiteAnalyticsRuntime({
      env: { DB: createSqliteD1Database(broken) } as unknown as Env,
      siteId: "site-1",
    }).execute("revenue-summary", {
      context: siteQueryContext("site-1", "private-dashboard"),
      time,
    } as never);
    expect(failing.ok).toBe(false);
  });

  it("serves the API route with the declared response schema", async () => {
    const env = environment();
    const executor = createEdgeSiteAnalyticsRuntime({ env, siteId: "site-1" });
    const ok = await handlePlannedSiteRevenueSummary(
      apiRequest({ timeRange, currency: "USD" }),
      principal,
      "site-1",
      executor,
    );
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(AnalyticsRevenueSummaryResponseSchema.safeParse(body).success).toBe(
      true,
    );
    expect((body as { data: unknown }).data).toEqual({
      currencies: [usd],
      diagnostics: {
        unmatchedRefunds: 0,
        currencyMismatchedRefunds: 0,
        overRefundedOrders: 0,
      },
    });

    for (const [input, user, status] of [
      [{ timeRange, filter: { type: "inline", root: null } }, principal, 400],
      [{ timeRange, currency: "RMB" }, principal, 400],
      [{ timeRange }, { ...principal, scopes: [] }, 403],
      [{ timeRange }, { ...principal, siteIds: ["other"] }, 404],
    ] as const) {
      const response = await handlePlannedSiteRevenueSummary(
        apiRequest(input),
        user as ApiKeyPrincipal,
        "site-1",
        executor,
      );
      expect(response.status).toBe(status);
    }
  });

  it("reports an amount overflow as data unavailable, never a rounded sum", async () => {
    const env = environment(9007199254740991);
    const raw = databases[0]!;
    const insert = raw.prepare(
      `INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,
        properties_json,node_count,payload_bytes) VALUES (1,?,-1,?,?,'server',?,4,40)`,
    );
    for (let i = 0; i < 1100; i += 1)
      insert.run(
        `big-${i}`,
        FROM + 10 + i,
        FROM + 10 + i,
        JSON.stringify({
          orderId: `big-${i}`,
          amountMinor: 9007199254740991,
          currency: "USD",
        }),
      );
    const response = await handlePlannedSiteRevenueSummary(
      apiRequest({ timeRange }),
      principal,
      "site-1",
      createEdgeSiteAnalyticsRuntime({ env, siteId: "site-1" }),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: "data_unavailable" },
    });
  });

  it("serves the private dashboard protocol and rejects filters", async () => {
    expect(operationForQueryRoute("revenue-summary")).toBe("revenue-summary");
    const env = environment();
    const ctx = { request: new Request("https://app.test/") } as never;
    const url = (query: string) =>
      new URL(
        `https://app.test/api/private/sites/site-1/revenue-summary?from=${FROM}&to=${TO}${query}`,
      );
    const ok = await handleRevenueSummaryContract(env, "site-1", url(""), ctx);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      ok: true,
      data: { currencies: [{ currency: "JPY" }, usd] },
    });
    const one = await handleRevenueSummaryContract(
      env,
      "site-1",
      url("&currency=JPY"),
      ctx,
    );
    expect(
      ((await one.json()) as { data: { currencies: unknown[] } }).data
        .currencies,
    ).toHaveLength(1);
    for (const query of [
      "&currency=usd",
      "&filter[geo.country]=us",
      "&filter[unknown.field]=x",
    ]) {
      const bad = await handleRevenueSummaryContract(
        env,
        "site-1",
        url(query),
        ctx,
      );
      expect(bad.status).toBe(400);
    }
    const badWindow = await handleRevenueSummaryContract(
      env,
      "site-1",
      new URL(
        "https://app.test/api/private/sites/site-1/revenue-summary?from=nope",
      ),
      ctx,
    );
    expect(badWindow.status).toBe(400);
  });
});
