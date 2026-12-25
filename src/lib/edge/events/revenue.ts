import { currencyExponent } from "@insightflare/sdk-core/currencies";
import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";

import type { DatabaseRuntime } from "@/lib/db";
import {
  REFUND_ISSUE_LIMIT,
  type RevenueDiagnosticCounts,
  type RevenueIssue,
  type RevenueIssueKind,
} from "@/lib/revenue/report";

export interface RevenueWindow {
  sitePk: number;
  /** Inclusive start, Unix ms. */
  fromMs: number;
  /** Exclusive end, Unix ms. */
  toMs: number;
  currency?: string;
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

/** Rejected reports of the window, with what was recorded before each. */
async function queryConflictingReports(
  db: DatabaseRuntime,
  window: RevenueWindow,
): Promise<{ total: number; items: RevenueIssue[] }> {
  const purchase = SYSTEM_EVENT_IDS["@purchase"];
  const refund = SYSTEM_EVENT_IDS["@refund"];
  const recorded = (column: string) =>
    `COALESCE(s.${column}, p.${column}, f.${column})`;
  const rows = await db.all<{
    total: number;
    eventId: string | null;
    orderId: string;
    currency: string;
    amount: string;
    occurredAt: number;
    rejectedEventId: string;
    recordedCurrency: string | null;
    recordedAmount: string | null;
  }>({
    // The event with the same ID wins over the one with the same business key.
    sql: `SELECT count(*) OVER () AS total,
        CASE WHEN ${recorded("occurred_at")} >= ? AND ${recorded("occurred_at")} < ?
          THEN ${recorded("event_id")} END AS eventId,
        c.order_id AS orderId, c.currency,
        CAST(c.amount_minor AS TEXT) AS amount, c.occurred_at AS occurredAt,
        c.event_id AS rejectedEventId,
        json_extract(${recorded("properties_json")}, '$.currency') AS recordedCurrency,
        CAST(json_extract(${recorded("properties_json")}, '$.amountMinor') AS TEXT) AS recordedAmount
      FROM revenue_conflicts c
      LEFT JOIN events s ON s.site_pk = c.site_pk AND s.event_id = c.event_id
        AND s.event_name_id IN (${purchase}, ${refund})
      LEFT JOIN events p ON c.event_name_id = ${purchase} AND p.site_pk = c.site_pk
        AND p.event_name_id = ${purchase}
        AND json_extract(p.properties_json, '$.orderId') = c.order_id
      LEFT JOIN events f ON c.event_name_id = ${refund} AND f.site_pk = c.site_pk
        AND f.event_name_id = ${refund}
        AND json_extract(f.properties_json, '$.refundId') = c.refund_id
      WHERE c.site_pk = ? AND c.occurred_at >= ? AND c.occurred_at < ?
        AND c.dismissed_at IS NULL
        ${window.currency ? "AND c.currency = ?" : ""}
      ORDER BY c.occurred_at DESC, c.event_id LIMIT ${REFUND_ISSUE_LIMIT}`,
    bindings: [
      window.fromMs,
      window.toMs,
      window.sitePk,
      window.fromMs,
      window.toMs,
      ...(window.currency ? [window.currency] : []),
    ],
    tag: "events.revenue.conflicts",
  });
  const results = rows.results ?? [];
  return {
    total: Number(results[0]?.total ?? 0),
    items: results.map(
      ({
        total: _total,
        amount,
        recordedCurrency,
        recordedAmount,
        ...row
      }) => ({
        issue: "conflicting_report",
        ...row,
        exponent: currencyExponent(row.currency),
        amountMinor: amount,
        recorded:
          recordedCurrency !== null && recordedAmount !== null
            ? {
                currency: recordedCurrency,
                exponent: currencyExponent(recordedCurrency),
                amountMinor: recordedAmount,
              }
            : null,
      }),
    ),
  };
}

/**
 * Refunds and orders of the window that do not add up. Only trusted system
 * facts count: an ordinary event named "@purchase" never does.
 */
export async function queryRevenueDiagnostics(
  db: DatabaseRuntime,
  window: RevenueWindow,
): Promise<RevenueDiagnosticCounts> {
  windowValid(window);
  const purchase = SYSTEM_EVENT_IDS["@purchase"];
  const refund = SYSTEM_EVENT_IDS["@refund"];
  const currencyFilter = window.currency
    ? "AND json_extract(properties_json, '$.currency') = ?"
    : "";
  const currencyBinding = window.currency ? [window.currency] : [];
  const facts = `WITH refunds AS (
      SELECT event_id, occurred_at,
        json_extract(properties_json, '$.orderId') AS order_id,
        json_extract(properties_json, '$.currency') AS currency,
        json_extract(properties_json, '$.amountMinor') AS amount
      FROM events
      WHERE site_pk = ? AND event_name_id = ${refund}
        AND occurred_at >= ? AND occurred_at < ? ${currencyFilter}
    ), matched AS (
      SELECT r.*, p.properties_json AS purchase
      FROM refunds r LEFT JOIN events p ON p.site_pk = ? AND p.event_name_id = ${purchase}
        AND json_extract(p.properties_json, '$.orderId') = r.order_id
    ), orders AS (
      SELECT order_id, event_id, max(occurred_at) AS occurred_at FROM refunds
      GROUP BY order_id
    ), over_refunded AS (
      SELECT o.order_id, o.event_id, o.occurred_at,
        json_extract(p.properties_json, '$.currency') AS currency,
        p.purchase_amount_minor_gen AS paid,
        (SELECT sum(json_extract(r.properties_json, '$.amountMinor'))
          FROM events r WHERE r.site_pk = ? AND r.event_name_id = ${refund}
            AND json_extract(r.properties_json, '$.orderId') = o.order_id
            AND json_extract(r.properties_json, '$.currency') = json_extract(p.properties_json, '$.currency')) AS amount
      FROM orders o
      JOIN events p ON p.site_pk = ? AND p.event_name_id = ${purchase}
        AND json_extract(p.properties_json, '$.orderId') = o.order_id
    )`;
  const bindings = [
    window.sitePk,
    window.fromMs,
    window.toMs,
    ...currencyBinding,
    window.sitePk,
    window.sitePk,
    window.sitePk,
  ];
  const mismatch =
    "purchase IS NOT NULL AND json_extract(purchase, '$.currency') <> currency";
  const counts = await guardOverflow(() =>
    db.first<{
      unmatched: number;
      mismatched: number;
      over: number;
    }>({
      sql: `${facts}
        SELECT
          (SELECT count(*) FROM matched WHERE purchase IS NULL) AS unmatched,
          (SELECT count(*) FROM matched WHERE ${mismatch}) AS mismatched,
          (SELECT count(*) FROM over_refunded WHERE amount > paid) AS over`,
      bindings,
      tag: "events.revenue.diagnostics",
    }),
  );
  const result = {
    unmatchedRefunds: Number(counts?.unmatched ?? 0),
    currencyMismatchedRefunds: Number(counts?.mismatched ?? 0),
    overRefundedOrders: Number(counts?.over ?? 0),
  };
  const conflicts = await queryConflictingReports(db, window);
  const found = { ...result, conflictingReports: conflicts.total };
  if (!Object.values(result).some(Boolean))
    return { ...found, issues: conflicts.items };
  const rows = await guardOverflow(() =>
    db.all<{
      issue: RevenueIssueKind;
      eventId: string;
      orderId: string;
      currency: string;
      amount: string;
      occurredAt: number;
    }>({
      sql: `${facts}
        SELECT 'unmatched' AS issue, event_id AS eventId, order_id AS orderId,
          currency, CAST(amount AS TEXT) AS amount, occurred_at AS occurredAt
        FROM matched WHERE purchase IS NULL
        UNION ALL
        SELECT 'currency_mismatch', event_id, order_id, currency,
          CAST(amount AS TEXT), occurred_at
        FROM matched WHERE ${mismatch}
        UNION ALL
        SELECT 'over_refunded', event_id, order_id, currency,
          CAST(amount AS TEXT), occurred_at
        FROM over_refunded WHERE amount > paid
        ORDER BY occurredAt DESC, eventId LIMIT ${REFUND_ISSUE_LIMIT}`,
      bindings,
      tag: "events.revenue.refundIssues",
    }),
  );
  return {
    ...found,
    issues: (rows.results ?? [])
      .map(({ amount, ...row }): RevenueIssue => ({
        ...row,
        exponent: currencyExponent(row.currency),
        amountMinor: amount,
        recorded: null,
        rejectedEventId: null,
      }))
      .concat(conflicts.items)
      .sort((a, b) => b.occurredAt - a.occurredAt)
      .slice(0, REFUND_ISSUE_LIMIT),
  };
}

/** Ignores a rejected report together with those of the same content. */
export async function dismissRevenueConflict(
  db: DatabaseRuntime,
  siteId: string,
  rejectedEventId: string,
  now: number,
): Promise<void> {
  await db.run({
    sql: `UPDATE revenue_conflicts AS c SET dismissed_at = ?1
      WHERE c.site_pk = (SELECT site_pk FROM site_identities WHERE site_id = ?2)
        AND c.dismissed_at IS NULL AND EXISTS (
          SELECT 1 FROM revenue_conflicts t
          WHERE t.site_pk = c.site_pk AND t.event_id = ?3
            AND t.event_name_id = c.event_name_id AND t.order_id = c.order_id
            AND t.refund_id IS c.refund_id AND t.currency = c.currency
            AND t.amount_minor = c.amount_minor)`,
    bindings: [now, siteId, rejectedEventId],
    tag: "events.revenue.dismiss_conflict",
  });
}
