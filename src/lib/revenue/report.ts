import { currencyExponent } from "@insightflare/sdk-core/currencies";

import type { VisitorIdentity } from "@/lib/dashboard/visitor-identity";
import type { PaginationMeta } from "@/lib/pagination";

/**
 * Revenue page data. Amounts are exact decimal strings of integer minor units.
 * Currencies are only added together after converting each order, see
 * `conversion.ts`. A filter selects orders; a refund follows its order and
 * counts at the time of the refund.
 */

export const REVENUE_DIMENSIONS = [
  "channel",
  "referrer",
  "campaign",
  "utmSource",
  "utmMedium",
  "utmContent",
  "utmTerm",
  "entryPage",
  "purchasePage",
  "hostname",
  "country",
  "device",
  "kind",
] as const;
export type RevenueDimension = (typeof REVENUE_DIMENSIONS)[number];

/** What decides which values of a breakdown fit into the limit. */
export const REVENUE_SORT_KEYS = [
  "gross",
  "refunds",
  "net",
  "orders",
  "aov",
  "visitors",
  "buyers",
  "rpv",
  "cvr",
] as const;
export interface RevenueSort {
  readonly key: (typeof REVENUE_SORT_KEYS)[number];
  readonly direction: "asc" | "desc";
}

export const REVENUE_REFUND_STATES = ["none", "partial", "full"] as const;
export type RevenueRefundState = (typeof REVENUE_REFUND_STATES)[number];

/**
 * How an order is connected to a visitor: through a recorded visit, through a
 * session, visitor or user ID, with a visit ID that was never recorded, or not
 * at all.
 */
export const REVENUE_IDENTITIES = [
  "visit",
  "direct",
  "missing",
  "none",
] as const;
export type RevenueIdentity = (typeof REVENUE_IDENTITIES)[number];

export const REVENUE_ISSUES = [
  "unmatched",
  "currency_mismatch",
  "over_refunded",
  "conflicting_report",
] as const;
export type RevenueIssueKind = (typeof REVENUE_ISSUES)[number];

/** Lists at most this many refunds; the counts cover all of them. */
export const REFUND_ISSUE_LIMIT = 100;

/** A refund that does not add up with its order, or a rejected report. */
export interface RevenueIssue {
  readonly issue: RevenueIssueKind;
  /**
   * The refund, or the latest one of an over-refunded order. For a rejected
   * report the event recorded before it, if that is in the range.
   */
  readonly eventId: string | null;
  /** Identifies a rejected report, to ignore it; null for every other issue. */
  readonly conflictId: number | null;
  /** What a rejected report differs from; null for every other issue. */
  readonly recorded: {
    readonly currency: string;
    readonly exponent: number | null;
    readonly amountMinor: string;
  } | null;
  readonly orderId: string;
  readonly currency: string;
  readonly exponent: number | null;
  /** Of an over-refunded order, all its refunds. */
  readonly amountMinor: string;
  readonly occurredAt: number;
}

export interface RevenuePoint {
  readonly bucket: number;
  readonly grossMinor: string;
  readonly refundsMinor: string;
  readonly orders: number;
  /** Distinct visitors with an order in this bucket. */
  readonly buyers: number;
  /** Those with an order that is not a renewal. */
  readonly conversionBuyers: number;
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
  /** Distinct visitors with an order in this currency. */
  readonly buyers: number;
  /** Those with an order that is not a renewal, as the conversion rate counts. */
  readonly conversionBuyers: number;
  /** Orders without a visitor ID, which no buyer count includes. */
  readonly ordersWithoutVisitor: number;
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
  /** Purchases and refunds rejected for differing from what is recorded. */
  readonly conflictingReports: number;
  /** The latest of what is counted above. */
  readonly issues: readonly RevenueIssue[];
}

/** The currency that the orders were converted to, if any. */
export interface RevenueReporting {
  /** Currency the site reports in unless another one is chosen. */
  readonly siteCurrency: string | null;
  /** Null if the orders were not converted. */
  readonly currency: string | null;
  /** Currencies of the orders before the conversion. */
  readonly originals: readonly string[];
  /** Recent days still use the rate of an earlier day. */
  readonly provisional: boolean;
  /** A conversion was wanted, but the rates could not be read. */
  readonly unavailable: boolean;
}

export interface RevenueReport {
  /** Added by the dashboard. */
  readonly visitorIdentity?: VisitorIdentity;
  readonly reporting: RevenueReporting;
  /**
   * Start of each trend bucket; `points` refer to them by index. Without an
   * interval there are none, and the only point has everything.
   */
  readonly timestamps: readonly number[];
  /**
   * Visitors of the site under the same filter; null if the filter selects
   * events, because then only visitors with such an event are left.
   */
  readonly visitors: number | null;
  /** Visitors of each trend bucket, comparable like `visitors`. */
  readonly bucketVisitors: readonly number[] | null;
  /**
   * Most orders first. After a conversion, any other currency holds the orders
   * without a rate, in their own currency.
   */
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
  /** Visitors with this value, if they can be counted. */
  readonly visitors?: number;
  /** Visitors who ordered, and those of them whose order was no renewal. Not
   * on the row that adds up other values, nor on a trend. */
  readonly buyers?: number;
  readonly conversionBuyers?: number;
}

export interface RevenueBreakdown {
  /** Highest gross first; the row without data comes last. */
  readonly items: readonly RevenueBreakdownRow[];
  /** The values that did not fit, added up. */
  readonly other: (RevenueBreakdownRow & { readonly values: number }) | null;
}

/** What a conversion changed. */
export type RevenueConverted = Pick<
  RevenueReporting,
  "originals" | "provisional"
>;

/** A breakdown for each currency, most orders first. */
export interface RevenueCurrencyBreakdown {
  /** Null without a conversion. */
  readonly converted: RevenueConverted | null;
  readonly currencies: readonly (RevenueBreakdown & {
    readonly currency: string;
    readonly exponent: number | null;
  })[];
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
  /** Only after a conversion: the same amounts; null without a rate. */
  readonly converted?: {
    readonly amountMinor: string;
    readonly refundedMinor: string;
  } | null;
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
  /** Null without a conversion. */
  readonly conversion?: RevenueConverted | null;
  readonly items: readonly RevenueOrder[];
  readonly pagination: PaginationMeta;
}

/** Amounts of one value; buckets without a purchase or refund are left out. */
export interface RevenueValuePoint {
  readonly bucket: number;
  readonly grossMinor: string;
  readonly refundsMinor: string;
}
type WithPoints<T> = T & { readonly points: readonly RevenueValuePoint[] };

/** A breakdown over time. */
export interface RevenueBreakdownTrend extends RevenueBreakdown {
  readonly timestamps: readonly number[];
  readonly items: readonly WithPoints<RevenueBreakdownRow>[];
  readonly other: WithPoints<NonNullable<RevenueBreakdown["other"]>> | null;
}

/** Purchases or refunds of one group, already added up. */
export interface RevenueFactGroup {
  readonly fact: "purchase" | "refund";
  readonly facts: number;
  readonly amount: bigint;
}

function divideHalfUp(numerator: bigint, denominator: bigint): string {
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
      /** Visitors whose first order in the currency is in this group. */
      readonly buyers: number;
      readonly conversionBuyers: number;
      readonly ordersWithoutVisitor: number;
      /** As the two above, counted once in each bucket. */
      readonly bucketBuyers: number;
      readonly bucketConversionBuyers: number;
    }
  >,
  timestamps: readonly number[],
  visitors: number | null,
  bucketVisitors: readonly number[] | null,
  diagnostics: RevenueDiagnosticCounts | null,
  reporting: RevenueReporting,
): RevenueReport {
  const currencies = new Map<
    string,
    {
      total: Totals;
      buckets: Map<number, Totals>;
      bucketBuyers: Map<number, { buyers: number; conversionBuyers: number }>;
      identity: Record<RevenueIdentity, number>;
      buyers: number;
      conversionBuyers: number;
      ordersWithoutVisitor: number;
    }
  >();
  for (const group of groups) {
    let entry = currencies.get(group.currency);
    if (!entry) {
      entry = {
        total: new Totals(),
        buckets: new Map(),
        bucketBuyers: new Map(),
        identity: { visit: 0, direct: 0, missing: 0, none: 0 },
        buyers: 0,
        conversionBuyers: 0,
        ordersWithoutVisitor: 0,
      };
      currencies.set(group.currency, entry);
    }
    entry.total.add(group);
    entry.buyers += group.buyers;
    entry.conversionBuyers += group.conversionBuyers;
    entry.ordersWithoutVisitor += group.ordersWithoutVisitor;
    totalsFor(entry.buckets, group.bucket).add(group);
    const people = entry.bucketBuyers.get(group.bucket);
    entry.bucketBuyers.set(group.bucket, {
      buyers: (people?.buyers ?? 0) + group.bucketBuyers,
      conversionBuyers:
        (people?.conversionBuyers ?? 0) + group.bucketConversionBuyers,
    });
    if (group.fact === "purchase" && group.identity)
      entry.identity[group.identity] += group.facts;
  }
  return {
    reporting,
    timestamps,
    visitors,
    bucketVisitors,
    currencies: [...currencies]
      .sort(
        ([a, left], [b, right]) =>
          right.total.orders - left.total.orders || byText(a, b),
      )
      .map(([currency, entry]) => {
        const { total, buckets, bucketBuyers, identity, ...people } = entry;
        return {
          currency,
          exponent: currencyExponent(currency),
          ...total.row(),
          refunds: total.refunds,
          averageOrderValueMinor: total.orders
            ? divideHalfUp(total.gross, BigInt(total.orders))
            : null,
          ...people,
          identity,
          points: [...buckets]
            .sort(([a], [b]) => a - b)
            .map(([bucket, totals]) => ({
              bucket,
              grossMinor: totals.gross.toString(),
              refundsMinor: totals.refunded.toString(),
              orders: totals.orders,
              ...bucketBuyers.get(bucket)!,
            })),
        };
      }),
    diagnostics,
  };
}

export type RevenueValueGroup = RevenueFactGroup & {
  readonly value: string | null;
  /** Of the purchases of this value; left out if the value is split up. */
  readonly buyers?: number;
  readonly conversionBuyers?: number;
};

const peopleOf = (groups: readonly RevenueValueGroup[]) => {
  if (!groups.some((group) => group.buyers !== undefined)) return {};
  const purchase = groups.find((group) => group.fact === "purchase");
  return {
    buyers: purchase?.buyers ?? 0,
    conversionBuyers: purchase?.conversionBuyers ?? 0,
  };
};

/** Null for a value without the number, which comes last either way. */
function sortValue(
  key: RevenueSort["key"],
  totals: Totals,
  groups: readonly RevenueValueGroup[],
  visitors: number | undefined,
): number | null {
  const gross = Number(totals.gross);
  const per = (amount: number | undefined, count: number | undefined) =>
    amount === undefined || !count ? null : amount / count;
  switch (key) {
    case "gross":
      return gross;
    case "refunds":
      return Number(totals.refunded);
    case "net":
      return Number(totals.gross - totals.refunded);
    case "orders":
      return totals.orders;
    case "aov":
      return per(gross, totals.orders);
    case "visitors":
      return visitors ?? null;
    case "buyers":
      return peopleOf(groups).buyers ?? null;
    case "rpv":
      return per(gross, visitors);
    case "cvr":
      return per(peopleOf(groups).conversionBuyers, visitors);
  }
}

export interface RevenueOrdering {
  readonly sort: RevenueSort;
  /** Of every value, for the keys that need them. */
  readonly visitors?: ReadonlyMap<string, number>;
}

/** The breakdown, with the groups that make up each of its rows. */
function breakdownGroups<Group extends RevenueValueGroup>(
  groups: Iterable<Group>,
  limit: number,
  ordering?: RevenueOrdering,
) {
  const values = new Map<string | null, { totals: Totals; groups: Group[] }>();
  for (const group of groups) {
    let entry = values.get(group.value);
    if (!entry)
      values.set(group.value, (entry = { totals: new Totals(), groups: [] }));
    entry.totals.add(group);
    entry.groups.push(group);
  }
  const unknown = values.get(null);
  values.delete(null);
  const sorted = [...values].sort(([a, left], [b, right]) => {
    if (ordering) {
      const { sort, visitors } = ordering;
      const read = (value: string | null, entry: typeof left) =>
        sortValue(
          sort.key,
          entry.totals,
          entry.groups,
          visitors?.get(value ?? ""),
        );
      const first = read(a, left);
      const second = read(b, right);
      if (first !== second) {
        if (first === null) return 1;
        if (second === null) return -1;
        return sort.direction === "asc" ? first - second : second - first;
      }
    }
    if (left.totals.gross !== right.totals.gross)
      return left.totals.gross > right.totals.gross ? -1 : 1;
    return right.totals.orders - left.totals.orders || byText(a ?? "", b ?? "");
  });
  const rest = sorted.slice(limit);
  const other = new Totals();
  for (const [, { totals }] of rest) other.merge(totals);
  return {
    items: [
      ...sorted.slice(0, limit),
      ...(unknown ? [[null, unknown] as const] : []),
    ].map(([value, entry]) => ({
      row: { value, ...entry.totals.row(), ...peopleOf(entry.groups) },
      groups: entry.groups,
    })),
    other: rest.length
      ? {
          row: { value: null, ...other.row(), values: rest.length },
          groups: rest.flatMap(([, entry]) => entry.groups),
        }
      : null,
  };
}

export function buildRevenueBreakdown(
  groups: Iterable<RevenueValueGroup>,
  limit: number,
  ordering?: RevenueOrdering,
): RevenueBreakdown {
  const { items, other } = breakdownGroups(groups, limit, ordering);
  return { items: items.map(({ row }) => row), other: other?.row ?? null };
}

export function buildRevenueCurrencyBreakdown(
  groups: Iterable<RevenueValueGroup & { readonly currency: string }>,
  limit: number,
): RevenueCurrencyBreakdown["currencies"] {
  const currencies = new Map<
    string,
    { orders: number; groups: RevenueValueGroup[] }
  >();
  for (const group of groups) {
    let entry = currencies.get(group.currency);
    if (!entry)
      currencies.set(group.currency, (entry = { orders: 0, groups: [] }));
    entry.groups.push(group);
    if (group.fact === "purchase") entry.orders += group.facts;
  }
  return [...currencies]
    .sort(([a, left], [b, right]) => right.orders - left.orders || byText(a, b))
    .map(([currency, entry]) => ({
      currency,
      exponent: currencyExponent(currency),
      ...buildRevenueBreakdown(entry.groups, limit),
    }));
}

export function buildRevenueBreakdownTrend(
  groups: Iterable<RevenueValueGroup & { readonly bucket: number }>,
  limit: number,
  timestamps: readonly number[],
): RevenueBreakdownTrend {
  const { items, other } = breakdownGroups(groups, limit);
  const withPoints = <Row>({
    row,
    groups: members,
  }: {
    row: Row;
    groups: readonly (RevenueFactGroup & { readonly bucket: number })[];
  }) => {
    const buckets = new Map<number, Record<"purchase" | "refund", bigint>>();
    for (const { fact, bucket, amount } of members) {
      const sums = buckets.get(bucket) ?? { purchase: 0n, refund: 0n };
      sums[fact] += amount;
      buckets.set(bucket, sums);
    }
    return {
      ...row,
      points: [...buckets]
        .sort(([a], [b]) => a - b)
        .map(([bucket, { purchase, refund }]) => ({
          bucket,
          grossMinor: purchase.toString(),
          refundsMinor: refund.toString(),
        })),
    };
  };
  return {
    timestamps,
    items: items.map(withPoints),
    other: other && withPoints(other),
  };
}

export function withRevenueVisitors<Breakdown extends RevenueBreakdown>(
  breakdown: Breakdown,
  visitors: ReadonlyMap<string, number>,
): Breakdown {
  return {
    ...breakdown,
    items: breakdown.items.map((row) =>
      row.value === null
        ? row
        : { ...row, visitors: visitors.get(row.value) ?? 0 },
    ),
  };
}
