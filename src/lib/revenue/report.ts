import { currencyExponent } from "@insightflare/sdk-core/currencies";

import type { PaginationMeta } from "@/lib/pagination";

/**
 * Revenue page data. Amounts are exact decimal strings of integer minor units
 * and currencies are never added together. A filter selects orders; a refund
 * follows its order and counts at the time of the refund.
 */

export const REVENUE_DIMENSIONS = [
  "channel",
  "referrer",
  "campaign",
  "country",
  "device",
  "kind",
] as const;
export type RevenueDimension = (typeof REVENUE_DIMENSIONS)[number];

export const REVENUE_REFUND_STATES = ["none", "partial", "full"] as const;
export type RevenueRefundState = (typeof REVENUE_REFUND_STATES)[number];

/**
 * How an order is connected to a visitor: through a recorded visit, through a
 * session, visitor or user ID, with a visit ID that was never recorded, or not
 * at all.
 */
export type RevenueIdentity = "visit" | "direct" | "missing" | "none";

export interface RevenuePoint {
  readonly bucket: number;
  readonly grossMinor: string;
  readonly refundsMinor: string;
  readonly orders: number;
}

export interface RevenueCurrencyReport {
  readonly currency: string;
  readonly exponent: number | null;
  readonly grossMinor: string;
  readonly refundsMinor: string;
  readonly netMinor: string;
  readonly orders: number;
  readonly refunds: number;
  readonly averageOrderValueMinor: string | null;
  /** Orders by how they are connected to a visitor. */
  readonly identity: Readonly<Record<RevenueIdentity, number>>;
  /** Buckets with a purchase or refund, in order. */
  readonly points: readonly RevenuePoint[];
}

export interface RevenueDiagnosticCounts {
  /** Refunds whose order has no confirmed purchase. */
  readonly unmatchedRefunds: number;
  /** Refunds in another currency than their purchase. */
  readonly currencyMismatchedRefunds: number;
  /** Orders refunded for more than their purchase. */
  readonly overRefundedOrders: number;
}

export interface RevenueReport {
  /** Start of each trend bucket; `points` refer to them by index. */
  readonly timestamps: readonly number[];
  /** Most orders first. */
  readonly currencies: readonly RevenueCurrencyReport[];
  /** Null with a filter, which leaves out refunds without a purchase. */
  readonly diagnostics: RevenueDiagnosticCounts | null;
}

export interface RevenueBreakdownRow {
  /** Null if the order has no such data; "" if the value itself is empty. */
  readonly value: string | null;
  readonly grossMinor: string;
  readonly refundsMinor: string;
  readonly netMinor: string;
  readonly orders: number;
}

export interface RevenueBreakdown {
  /** Highest gross first; the row without data comes last. */
  readonly items: readonly RevenueBreakdownRow[];
  /** The values that did not fit, added up. */
  readonly other: (RevenueBreakdownRow & { readonly values: number }) | null;
}

export interface RevenueOrder {
  readonly eventId: string;
  readonly orderId: string;
  readonly occurredAt: number;
  readonly currency: string;
  readonly exponent: number | null;
  readonly amountMinor: string;
  /** All refunds of the order in its currency, also outside the time range. */
  readonly refundedMinor: string;
  readonly kind: string | null;
  readonly identity: RevenueIdentity;
  readonly sessionId: string | null;
  readonly visitorId: string | null;
  readonly userId: string | null;
  /** Entry of the session that ordered; null without a session. */
  readonly channel: string | null;
  readonly referrer: string | null;
  readonly campaign: string | null;
  /** The visit that ordered; null without a visit. */
  readonly pathname: string | null;
  readonly country: string | null;
  readonly region: string | null;
  readonly device: string | null;
  readonly browser: string | null;
  readonly os: string | null;
}

export interface RevenueOrdersPage {
  readonly items: readonly RevenueOrder[];
  readonly pagination: PaginationMeta;
}

/** Purchases or refunds of one group, already added up. */
export interface RevenueFactGroup {
  readonly fact: "purchase" | "refund";
  readonly facts: number;
  readonly amount: bigint;
}

export function divideHalfUp(numerator: bigint, denominator: bigint): string {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return (remainder * 2n >= denominator ? quotient + 1n : quotient).toString();
}

class Totals {
  gross = 0n;
  refunded = 0n;
  orders = 0;
  refunds = 0;

  add(group: RevenueFactGroup): void {
    if (group.fact === "purchase") {
      this.gross += group.amount;
      this.orders += group.facts;
    } else {
      this.refunded += group.amount;
      this.refunds += group.facts;
    }
  }

  merge(other: Totals): void {
    this.gross += other.gross;
    this.refunded += other.refunded;
    this.orders += other.orders;
    this.refunds += other.refunds;
  }

  row() {
    return {
      grossMinor: this.gross.toString(),
      refundsMinor: this.refunded.toString(),
      netMinor: (this.gross - this.refunded).toString(),
      orders: this.orders,
    };
  }
}

function totalsFor<K>(map: Map<K, Totals>, key: K): Totals {
  let totals = map.get(key);
  if (!totals) map.set(key, (totals = new Totals()));
  return totals;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function buildRevenueReport(
  groups: Iterable<
    RevenueFactGroup & {
      readonly currency: string;
      readonly bucket: number;
      readonly identity: RevenueIdentity | null;
    }
  >,
  timestamps: readonly number[],
  diagnostics: RevenueDiagnosticCounts | null,
): RevenueReport {
  const currencies = new Map<
    string,
    {
      total: Totals;
      buckets: Map<number, Totals>;
      identity: Record<RevenueIdentity, number>;
    }
  >();
  for (const group of groups) {
    let entry = currencies.get(group.currency);
    if (!entry) {
      entry = {
        total: new Totals(),
        buckets: new Map(),
        identity: { visit: 0, direct: 0, missing: 0, none: 0 },
      };
      currencies.set(group.currency, entry);
    }
    entry.total.add(group);
    totalsFor(entry.buckets, group.bucket).add(group);
    if (group.fact === "purchase" && group.identity)
      entry.identity[group.identity] += group.facts;
  }
  return {
    timestamps,
    currencies: [...currencies]
      .sort(
        ([a, left], [b, right]) =>
          right.total.orders - left.total.orders || byText(a, b),
      )
      .map(([currency, { total, buckets, identity }]) => ({
        currency,
        exponent: currencyExponent(currency),
        ...total.row(),
        refunds: total.refunds,
        averageOrderValueMinor: total.orders
          ? divideHalfUp(total.gross, BigInt(total.orders))
          : null,
        identity,
        points: [...buckets]
          .sort(([a], [b]) => a - b)
          .map(([bucket, totals]) => ({
            bucket,
            grossMinor: totals.gross.toString(),
            refundsMinor: totals.refunded.toString(),
            orders: totals.orders,
          })),
      })),
    diagnostics,
  };
}

export function buildRevenueBreakdown(
  groups: Iterable<RevenueFactGroup & { readonly value: string | null }>,
  limit: number,
): RevenueBreakdown {
  const values = new Map<string | null, Totals>();
  for (const group of groups) totalsFor(values, group.value).add(group);
  const unknown = values.get(null);
  values.delete(null);
  const sorted = [...values].sort(([a, left], [b, right]) => {
    if (left.gross !== right.gross) return left.gross > right.gross ? -1 : 1;
    return right.orders - left.orders || byText(a ?? "", b ?? "");
  });
  const rest = sorted.slice(limit);
  const other = new Totals();
  for (const [, totals] of rest) other.merge(totals);
  return {
    items: [
      ...sorted
        .slice(0, limit)
        .map(([value, totals]) => ({ value, ...totals.row() })),
      ...(unknown ? [{ value: null, ...unknown.row() }] : []),
    ],
    other: rest.length
      ? { value: null, ...other.row(), values: rest.length }
      : null,
  };
}
