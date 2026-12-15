import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  queryRevenueSummary,
  RevenueAmountOverflowError,
} from "@/lib/edge/events/revenue";

import { createMigratedDatabase } from "./database";

const H = 3_600_000;
const dbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function database() {
  const db = createMigratedDatabase();
  dbs.push(db);
  db.exec(`
    INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'one'), (2, 'two');
    INSERT INTO event_names(id, site_pk, name) VALUES (10, 1, '@purchase');
  `);
  let seq = 0;
  const insert = (
    site: number,
    name: number,
    at: number,
    props: Record<string, unknown> | string,
  ) => {
    seq += 1;
    db.prepare(
      `INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,
        properties_json,node_count,payload_bytes) VALUES (?,?,?,?,?,?,?,4,10)`,
    ).run(
      site,
      `e${seq}`,
      name,
      at,
      at,
      name < 0 ? "server" : "browser",
      typeof props === "string" ? props : JSON.stringify(props),
    );
  };
  return {
    db,
    insert,
    runtime: createDatabaseRuntime(createSqliteD1Database(db)),
  };
}

const purchase = (orderId: string, amountMinor: number, currency = "USD") => ({
  orderId,
  amountMinor,
  currency,
});
const refund = (
  refundId: string,
  orderId: string,
  amountMinor: number,
  currency = "USD",
) => ({ refundId, orderId, amountMinor, currency });

describe("revenue summary", () => {
  it("aggregates per currency with exact minor units and diagnostics", async () => {
    const { insert, runtime } = database();
    insert(1, -1, 1 * H, purchase("o1", 1000));
    insert(1, -1, 2 * H, purchase("o2", 2001));
    insert(1, -1, 2 * H, purchase("o3", 500, "JPY"));
    insert(1, -2, 3 * H, refund("r1", "o1", 400));
    insert(1, -2, 3 * H, refund("r2", "o1", 700)); // over-refunds o1 (1100 > 1000)
    insert(1, -2, 3 * H, refund("r3", "missing", 50)); // unmatched
    insert(1, -2, 3 * H, refund("r4", "o2", 1, "EUR")); // currency mismatch
    insert(1, -1, 1, purchase("old", 9999)); // outside window
    insert(1, 10, 2 * H, purchase("legacy", 777)); // ordinary legacy "@purchase"
    insert(2, -1, 2 * H, purchase("o1", 123456)); // other site

    const summary = await queryRevenueSummary(runtime, {
      sitePk: 1,
      fromMs: H,
      toMs: 4 * H,
    });
    expect(summary).toEqual({
      currencies: [
        {
          currency: "EUR",
          exponent: 2,
          grossMinor: "0",
          refundsMinor: "1",
          netMinor: "-1",
          orders: 0,
          refunds: 1,
          averageOrderValueMinor: null,
          refundRateSameWindow: null,
        },
        {
          currency: "JPY",
          exponent: 0,
          grossMinor: "500",
          refundsMinor: "0",
          netMinor: "500",
          orders: 1,
          refunds: 0,
          averageOrderValueMinor: "500",
          refundRateSameWindow: 0,
        },
        {
          currency: "USD",
          exponent: 2,
          grossMinor: "3001",
          refundsMinor: "1150",
          netMinor: "1851",
          orders: 2,
          refunds: 3,
          averageOrderValueMinor: "1501",
          refundRateSameWindow: 0.383205,
        },
      ],
      diagnostics: {
        unmatchedRefunds: 1,
        currencyMismatchedRefunds: 1,
        overRefundedOrders: 1,
      },
    });
    const usd = await queryRevenueSummary(runtime, {
      sitePk: 1,
      fromMs: H,
      toMs: 4 * H,
      currency: "JPY",
    });
    expect(usd.currencies.map((c) => c.currency)).toEqual(["JPY"]);
    expect(usd.diagnostics).toEqual({
      unmatchedRefunds: 0,
      currencyMismatchedRefunds: 0,
      overRefundedOrders: 0,
    });
  });

  it("keeps sums above 2^53 exact and refund rates above 1", async () => {
    const { insert, runtime } = database();
    insert(1, -1, H, purchase("a", 9007199254740991));
    insert(1, -1, H, purchase("b", 9007199254740991));
    insert(1, -1, H, purchase("c", 1));
    insert(1, -2, H, refund("r", "z", 3));
    const summary = await queryRevenueSummary(runtime, {
      sitePk: 1,
      fromMs: 0,
      toMs: 2 * H,
    });
    expect(summary.currencies[0]).toMatchObject({
      grossMinor: "18014398509481983",
      averageOrderValueMinor: "6004799503160661",
    });
    const small = database();
    small.insert(1, -1, H, purchase("a", 2));
    small.insert(1, -2, H, refund("r", "old-order", 3));
    expect(
      (
        await queryRevenueSummary(small.runtime, {
          sitePk: 1,
          fromMs: 0,
          toMs: 2 * H,
        })
      ).currencies[0]?.refundRateSameWindow,
    ).toBe(1.5);
  });

  it("reports integer overflow explicitly and validates the window", async () => {
    const { insert, runtime } = database();
    // Each amount is a safe integer; their sum exceeds SQLite's 64-bit range.
    for (let i = 0; i < 1100; i += 1)
      insert(1, -1, H, purchase(`o${i}`, 9007199254740991));
    await expect(
      queryRevenueSummary(runtime, { sitePk: 1, fromMs: 0, toMs: 2 * H }),
    ).rejects.toBeInstanceOf(RevenueAmountOverflowError);
    for (const window of [
      { sitePk: 0, fromMs: 0, toMs: 1 },
      { sitePk: 1, fromMs: 2, toMs: 1 },
      { sitePk: 1, fromMs: 0.5, toMs: 1 },
    ])
      await expect(queryRevenueSummary(runtime, window)).rejects.toThrow(
        "invalid_revenue_window",
      );
    const failing = createDatabaseRuntime({
      prepare: () => {
        throw new Error("boom");
      },
    } as unknown as D1Database);
    await expect(
      queryRevenueSummary(failing, { sitePk: 1, fromMs: 0, toMs: 1 }),
    ).rejects.toThrow("boom");
  });

  it("uses the system partial indexes for order lookups", () => {
    const { db } = database();
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT 1 FROM events p WHERE p.site_pk = 1 AND p.event_name_id = -1
          AND json_extract(p.properties_json, '$.orderId') = 'o1'`,
      )
      .all() as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join(" ")).toContain(
      "idx_events_purchase_order",
    );
  });
});
