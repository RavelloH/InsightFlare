import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  dismissRevenueConflict,
  queryRevenueDiagnostics,
  RevenueAmountOverflowError,
} from "@/lib/edge/events/revenue";
import { noteRevenueConflicts } from "@/lib/edge/ingest/v2/revenue-conflicts";
import type { M3EventRecord } from "@/lib/edge/ingest/v2/writers/event-writer";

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

describe("revenue diagnostics", () => {
  it("counts refunds that do not fit an order, in all currencies or one", async () => {
    const { insert, runtime } = database();
    insert(1, -1, 1 * H, purchase("o1", 1000));
    insert(1, -1, 2 * H, purchase("o2", 2001));
    insert(1, -1, 2 * H, purchase("o3", 500, "JPY"));
    insert(1, -2, 3 * H, refund("r1", "o1", 400));
    insert(1, -2, 3 * H, refund("r2", "o1", 700)); // over-refunds o1 (1100 > 1000)
    insert(1, -2, 3 * H, refund("r3", "missing", 50)); // unmatched
    insert(1, -2, 3 * H, refund("r4", "o2", 1, "EUR")); // currency mismatch
    insert(1, 10, 2 * H, purchase("missing", 777)); // ordinary legacy "@purchase"
    insert(2, -1, 2 * H, purchase("missing", 123456)); // other site

    const window = { sitePk: 1, fromMs: H, toMs: 4 * H };
    expect(await queryRevenueDiagnostics(runtime, window)).toEqual({
      unmatchedRefunds: 1,
      currencyMismatchedRefunds: 1,
      overRefundedOrders: 1,
      conflictingReports: 0,
      issues: [
        expect.objectContaining({
          issue: "over_refunded",
          orderId: "o1",
          amountMinor: "1100",
        }),
        expect.objectContaining({ issue: "unmatched", orderId: "missing" }),
        expect.objectContaining({
          issue: "currency_mismatch",
          currency: "EUR",
          amountMinor: "1",
        }),
      ],
    });
    expect(
      await queryRevenueDiagnostics(runtime, { ...window, currency: "JPY" }),
    ).toEqual({
      unmatchedRefunds: 0,
      currencyMismatchedRefunds: 0,
      overRefundedOrders: 0,
      conflictingReports: 0,
      issues: [],
    });
  });

  it("scopes over_refunded diagnostics to matching purchase currency", async () => {
    const { insert, runtime } = database();
    insert(1, -1, 1 * H, purchase("o1", 1000, "USD")); // e1
    insert(1, -2, 2 * H, refund("r1", "o1", 1200, "USD")); // e2: over-refunds o1
    insert(1, -2, 3 * H, refund("r2", "o1", 100, "EUR")); // e3: later mismatched currency

    const window = { sitePk: 1, fromMs: H, toMs: 4 * H };

    expect(
      await queryRevenueDiagnostics(runtime, { ...window, currency: "EUR" }),
    ).toEqual({
      unmatchedRefunds: 0,
      currencyMismatchedRefunds: 1,
      overRefundedOrders: 0,
      conflictingReports: 0,
      issues: [
        expect.objectContaining({
          issue: "currency_mismatch",
          eventId: "e3",
          orderId: "o1",
          currency: "EUR",
          amountMinor: "100",
          occurredAt: 3 * H,
        }),
      ],
    });

    expect(
      await queryRevenueDiagnostics(runtime, { ...window, currency: "USD" }),
    ).toEqual({
      unmatchedRefunds: 0,
      currencyMismatchedRefunds: 0,
      overRefundedOrders: 1,
      conflictingReports: 0,
      issues: [
        expect.objectContaining({
          issue: "over_refunded",
          eventId: "e2",
          orderId: "o1",
          currency: "USD",
          amountMinor: "1200",
          occurredAt: 2 * H,
        }),
      ],
    });

    expect(await queryRevenueDiagnostics(runtime, window)).toEqual({
      unmatchedRefunds: 0,
      currencyMismatchedRefunds: 1,
      overRefundedOrders: 1,
      conflictingReports: 0,
      issues: [
        expect.objectContaining({
          issue: "currency_mismatch",
          eventId: "e3",
          orderId: "o1",
          currency: "EUR",
          amountMinor: "100",
          occurredAt: 3 * H,
        }),
        expect.objectContaining({
          issue: "over_refunded",
          eventId: "e2",
          orderId: "o1",
          currency: "USD",
          amountMinor: "1200",
          occurredAt: 2 * H,
        }),
      ],
    });
  });

  it("preserves cross-window cumulative over-refunds and excludes mismatch-only windows", async () => {
    const { insert, runtime } = database();
    // o1: cumulative over-refund across windows (600 + 500 > 1000)
    insert(1, -1, 1 * H, purchase("o1", 1000, "USD")); // e1
    insert(1, -2, 1 * H, refund("r1", "o1", 600, "USD")); // e2 (before window)
    insert(1, -2, 3 * H, refund("r2", "o1", 500, "USD")); // e3 (in window)
    // o2: already over-refunded before window, receives only mismatched EUR refund in window
    insert(1, -1, 1 * H, purchase("o2", 1000, "USD")); // e4
    insert(1, -2, 1 * H, refund("r3", "o2", 1200, "USD")); // e5 (before window)
    insert(1, -2, 3 * H, refund("r4", "o2", 100, "EUR")); // e6 (in window)

    const window = { sitePk: 1, fromMs: 2 * H, toMs: 4 * H };

    expect(await queryRevenueDiagnostics(runtime, window)).toEqual({
      unmatchedRefunds: 0,
      currencyMismatchedRefunds: 1,
      overRefundedOrders: 1,
      conflictingReports: 0,
      issues: [
        expect.objectContaining({
          issue: "over_refunded",
          eventId: "e3",
          orderId: "o1",
          currency: "USD",
          amountMinor: "1100",
          occurredAt: 3 * H,
        }),
        expect.objectContaining({
          issue: "currency_mismatch",
          eventId: "e6",
          orderId: "o2",
          currency: "EUR",
          amountMinor: "100",
          occurredAt: 3 * H,
        }),
      ],
    });

    expect(
      await queryRevenueDiagnostics(runtime, { ...window, currency: "EUR" }),
    ).toEqual({
      unmatchedRefunds: 0,
      currencyMismatchedRefunds: 1,
      overRefundedOrders: 0,
      conflictingReports: 0,
      issues: [
        expect.objectContaining({
          issue: "currency_mismatch",
          eventId: "e6",
          orderId: "o2",
          currency: "EUR",
          amountMinor: "100",
          occurredAt: 3 * H,
        }),
      ],
    });
  });

  it("lists rejected reports with the recorded order in the range", async () => {
    const { db, insert, runtime } = database();
    insert(1, -1, H, purchase("o1", 1000));
    const add = db.prepare(
      `INSERT INTO revenue_conflicts
        (site_pk, recorded_event_id, event_name_id, order_id, refund_id, currency, amount_minor, occurred_at)
        VALUES (1, ?, -1, ?, '', ?, ?, ?)`,
    );
    add.run("e1", "o1", "USD", 1500, 2 * H);
    add.run(null, "o2", "EUR", 7, H);
    add.run("e1", "o1", "USD", 1, 100 * H);
    const window = { sitePk: 1, fromMs: H, toMs: 4 * H };

    const found = await queryRevenueDiagnostics(runtime, window);
    expect(found.conflictingReports).toBe(2);
    expect(found.issues).toEqual([
      expect.objectContaining({
        orderId: "o1",
        eventId: "e1",
        recorded: { currency: "USD", exponent: 2, amountMinor: "1000" },
      }),
      expect.objectContaining({ orderId: "o2", eventId: null, recorded: null }),
    ]);
    expect(
      (await queryRevenueDiagnostics(runtime, { ...window, currency: "EUR" }))
        .conflictingReports,
    ).toBe(1);
  });

  it("keeps one row per rejected content, ignored once dismissed", async () => {
    const { runtime } = database();
    const window = { sitePk: 1, fromMs: H, toMs: 4 * H };
    const add = (eventId: string, amount: number) =>
      noteRevenueConflicts(runtime, 1, [
        {
          record: {
            eventId,
            systemId: -1,
            occurredAt: 2 * H,
            eventDataJson: JSON.stringify(purchase("o1", amount)),
          } as M3EventRecord,
          recordedEventId: null,
        },
      ]);
    const listed = async () =>
      (await queryRevenueDiagnostics(runtime, window)).issues;

    await add("a", 700);
    await add("b", 700);
    const [first, ...rest] = await listed();
    expect(rest).toEqual([]);
    await dismissRevenueConflict(runtime, "two", first!.conflictId!, 3 * H);
    expect(await listed()).toHaveLength(1);
    await dismissRevenueConflict(runtime, "one", first!.conflictId!, 3 * H);
    // The same event ID with other content neither replaces nor revives it.
    await add("a", 800);
    await add("c", 700);
    expect((await listed()).map((item) => item.amountMinor)).toEqual(["800"]);
  });

  it("compares a rejected refund with the refund it was rejected for", async () => {
    const { db, insert, runtime } = database();
    const window = { sitePk: 1, fromMs: H, toMs: 4 * H };
    insert(1, -2, H, refund("r1", "o1", 300));
    db.prepare(
      `INSERT INTO revenue_conflicts
        (site_pk, recorded_event_id, event_name_id, order_id, refund_id, currency, amount_minor, occurred_at)
        VALUES (1, 'e1', -2, 'o1', 'r1', 'USD', 500, ?)`,
    ).run(2 * H);

    const found = await queryRevenueDiagnostics(runtime, window);
    expect(
      found.issues.find((item) => item.issue === "conflicting_report"),
    ).toMatchObject({
      eventId: "e1",
      amountMinor: "500",
      recorded: { currency: "USD", amountMinor: "300" },
    });
  });

  it("reports integer overflow explicitly and validates the window", async () => {
    const { insert, runtime } = database();
    insert(1, -1, H, purchase("o1", 1));
    // Each amount is a safe integer; their sum exceeds SQLite's 64-bit range.
    for (let i = 0; i < 1100; i += 1)
      insert(1, -2, H, refund(`r${i}`, "o1", 9007199254740991));
    await expect(
      queryRevenueDiagnostics(runtime, { sitePk: 1, fromMs: 0, toMs: 2 * H }),
    ).rejects.toBeInstanceOf(RevenueAmountOverflowError);
    for (const window of [
      { sitePk: 0, fromMs: 0, toMs: 1 },
      { sitePk: 1, fromMs: 2, toMs: 1 },
      { sitePk: 1, fromMs: 0.5, toMs: 1 },
    ])
      await expect(queryRevenueDiagnostics(runtime, window)).rejects.toThrow(
        "invalid_revenue_window",
      );
    const failing = createDatabaseRuntime({
      prepare: () => {
        throw new Error("boom");
      },
    } as unknown as D1Database);
    await expect(
      queryRevenueDiagnostics(failing, { sitePk: 1, fromMs: 0, toMs: 1 }),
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
