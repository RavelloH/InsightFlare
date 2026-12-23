import { currencyExponent } from "@insightflare/sdk-core/currencies";
import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";

import type { DatabaseRuntime } from "@/lib/db";
import { divideHalfUp } from "@/lib/revenue/report";

/**
 * Revenue metrics from trusted system facts (@purchase / @refund). This is
 * analytics, not an accounting ledger:
 *
 * - grossMinor: confirmed purchase amounts in the window (by occurred_at).
 * - refundsMinor: confirmed refund amounts in the window (by occurred_at),
 *   including refunds of orders purchased earlier or not (yet) seen.
 * - netMinor: grossMinor - refundsMinor (analytic net, not profit).
 * - orders: confirmed purchases (one per orderId by construction).
 * - averageOrderValueMinor: grossMinor / orders rounded half up to an
 *   integer minor unit; null when there is no order.
 * - refundRateSameWindow: refundsMinor / grossMinor of the same window; it can
 *   exceed 1 because refunds may belong to older orders; null if gross is 0.
 *
 * Amounts are exact decimal strings in integer minor units of `currency`:
 * SUM runs in SQLite 64-bit integers and is cast to TEXT before reaching
 * JavaScript, so no Number rounding occurs. Currencies are never mixed.
 * Raw D1 facts are the authority; ordinary events named "@purchase" (legacy
 * positive ids) are never counted.
 */

export interface RevenueWindow {
  sitePk: number;
  /** Inclusive start, Unix ms. */
  fromMs: number;
  /** Exclusive end, Unix ms. */
  toMs: number;
  currency?: string;
}

export interface RevenueCurrencySummary {
  currency: string;
  exponent: number | null;
  grossMinor: string;
  refundsMinor: string;
  netMinor: string;
  orders: number;
  refunds: number;
  averageOrderValueMinor: string | null;
  refundRateSameWindow: number | null;
}

export interface RevenueDiagnostics {
  /** Refunds in the window whose order has no confirmed purchase. */
  unmatchedRefunds: number;
  /** Refunds in the window whose currency differs from their purchase. */
  currencyMismatchedRefunds: number;
  /** Orders refunded in the window whose total refunds exceed the purchase. */
  overRefundedOrders: number;
}

export interface RevenueSummary {
  currencies: RevenueCurrencySummary[];
  diagnostics: RevenueDiagnostics;
}

export class RevenueAmountOverflowError extends Error {
  constructor() {
    super("revenue_amount_overflow");
  }
}

function ratio(numerator: bigint, denominator: bigint): number | null {
  if (denominator === 0n) return null;
  // Scaled integer division keeps 6 significant decimals exactly.
  return Number((numerator * 1_000_000n) / denominator) / 1_000_000;
}

function windowValid(window: RevenueWindow): void {
  if (
    !Number.isSafeInteger(window.sitePk) ||
    window.sitePk <= 0 ||
    !Number.isSafeInteger(window.fromMs) ||
    !Number.isSafeInteger(window.toMs) ||
    window.fromMs >= window.toMs
  )
    throw new Error("invalid_revenue_window");
}

export async function guardOverflow<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Error && /integer overflow/i.test(error.message))
      throw new RevenueAmountOverflowError();
    throw error;
  }
}

export async function queryRevenueDiagnostics(
  db: DatabaseRuntime,
  window: RevenueWindow,
): Promise<RevenueDiagnostics> {
  windowValid(window);
  const purchase = SYSTEM_EVENT_IDS["@purchase"];
  const refund = SYSTEM_EVENT_IDS["@refund"];
  const currencyFilter = window.currency
    ? "AND json_extract(properties_json, '$.currency') = ?"
    : "";
  const currencyBinding = window.currency ? [window.currency] : [];
  const counts = await guardOverflow(() =>
    db.first<{
      unmatched: number;
      mismatched: number;
      over: number;
    }>({
      sql: `WITH refunds AS (
          SELECT json_extract(properties_json, '$.orderId') AS order_id,
            json_extract(properties_json, '$.currency') AS currency
          FROM events
          WHERE site_pk = ? AND event_name_id = ${refund}
            AND occurred_at >= ? AND occurred_at < ? ${currencyFilter}
        ), matched AS (
          SELECT r.order_id, r.currency, p.properties_json AS purchase
          FROM refunds r LEFT JOIN events p ON p.site_pk = ? AND p.event_name_id = ${purchase}
            AND json_extract(p.properties_json, '$.orderId') = r.order_id
        ), orders AS (SELECT DISTINCT order_id FROM refunds)
        SELECT
          (SELECT count(*) FROM matched WHERE purchase IS NULL) AS unmatched,
          (SELECT count(*) FROM matched WHERE purchase IS NOT NULL
            AND json_extract(purchase, '$.currency') <> currency) AS mismatched,
          (SELECT count(*) FROM orders o
            JOIN events p ON p.site_pk = ? AND p.event_name_id = ${purchase}
              AND json_extract(p.properties_json, '$.orderId') = o.order_id
            WHERE (SELECT sum(json_extract(r.properties_json, '$.amountMinor'))
              FROM events r WHERE r.site_pk = ? AND r.event_name_id = ${refund}
                AND json_extract(r.properties_json, '$.orderId') = o.order_id
                AND json_extract(r.properties_json, '$.currency') = json_extract(p.properties_json, '$.currency'))
              > p.purchase_amount_minor_gen) AS over`,
      bindings: [
        window.sitePk,
        window.fromMs,
        window.toMs,
        ...currencyBinding,
        window.sitePk,
        window.sitePk,
        window.sitePk,
      ],
      tag: "events.revenue.diagnostics",
    }),
  );
  return {
    unmatchedRefunds: Number(counts?.unmatched ?? 0),
    currencyMismatchedRefunds: Number(counts?.mismatched ?? 0),
    overRefundedOrders: Number(counts?.over ?? 0),
  };
}

export async function queryRevenueSummary(
  db: DatabaseRuntime,
  window: RevenueWindow,
): Promise<RevenueSummary> {
  windowValid(window);
  const purchase = SYSTEM_EVENT_IDS["@purchase"];
  const refund = SYSTEM_EVENT_IDS["@refund"];
  const currencyFilter = window.currency
    ? "AND json_extract(properties_json, '$.currency') = ?"
    : "";
  const currencyBinding = window.currency ? [window.currency] : [];
  const rows = await guardOverflow(() =>
    db.all<{
      currency: string;
      kind: number;
      facts: number;
      amount: string | null;
    }>({
      sql: `SELECT json_extract(properties_json, '$.currency') AS currency,
          event_name_id AS kind, count(*) AS facts,
          CAST(sum(CASE WHEN event_name_id = ${purchase} THEN purchase_amount_minor_gen
            ELSE json_extract(properties_json, '$.amountMinor') END) AS TEXT) AS amount
        FROM events
        WHERE site_pk = ? AND event_name_id IN (${purchase}, ${refund})
          AND occurred_at >= ? AND occurred_at < ? ${currencyFilter}
        GROUP BY currency, kind ORDER BY currency, kind`,
      bindings: [window.sitePk, window.fromMs, window.toMs, ...currencyBinding],
      tag: "events.revenue.summary",
    }),
  );
  const byCurrency = new Map<
    string,
    { gross: bigint; refunds: bigint; orders: number; refundCount: number }
  >();
  for (const row of rows.results ?? []) {
    const entry = byCurrency.get(row.currency) ?? {
      gross: 0n,
      refunds: 0n,
      orders: 0,
      refundCount: 0,
    };
    const amount = BigInt(row.amount ?? "0");
    if (row.kind === purchase) {
      entry.gross = amount;
      entry.orders = row.facts;
    } else {
      entry.refunds = amount;
      entry.refundCount = row.facts;
    }
    byCurrency.set(row.currency, entry);
  }

  const diagnostics = await queryRevenueDiagnostics(db, window);

  return {
    currencies: [...byCurrency]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([currency, entry]) => ({
        currency,
        exponent: currencyExponent(currency),
        grossMinor: entry.gross.toString(),
        refundsMinor: entry.refunds.toString(),
        netMinor: (entry.gross - entry.refunds).toString(),
        orders: entry.orders,
        refunds: entry.refundCount,
        averageOrderValueMinor:
          entry.orders > 0
            ? divideHalfUp(entry.gross, BigInt(entry.orders))
            : null,
        refundRateSameWindow: ratio(entry.refunds, entry.gross),
      })),
    diagnostics,
  };
}
