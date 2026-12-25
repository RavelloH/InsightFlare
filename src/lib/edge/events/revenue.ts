import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";

import type { DatabaseRuntime } from "@/lib/db";

export interface RevenueWindow {
  sitePk: number;
  /** Inclusive start, Unix ms. */
  fromMs: number;
  /** Exclusive end, Unix ms. */
  toMs: number;
  currency?: string;
}

export interface RevenueDiagnostics {
  /** Refunds in the window whose order has no confirmed purchase. */
  unmatchedRefunds: number;
  /** Refunds in the window whose currency differs from their purchase. */
  currencyMismatchedRefunds: number;
  /** Orders refunded in the window whose total refunds exceed the purchase. */
  overRefundedOrders: number;
}

export class RevenueAmountOverflowError extends Error {
  constructor() {
    super("revenue_amount_overflow");
  }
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

/**
 * Refunds and orders of the window that do not add up. Only trusted system
 * facts count: an ordinary event named "@purchase" never does.
 */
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
