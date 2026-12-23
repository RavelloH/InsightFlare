import { currencyExponent } from "@insightflare/sdk-core/currencies";

import type { RevenueRefundState } from "./report";

/** One confirmed purchase or refund, with everything the server sent. */
export interface OrderTransaction {
  readonly eventId: string;
  readonly fact: "purchase" | "refund";
  readonly occurredAt: number;
  readonly receivedAt: number;
  readonly currency: string;
  readonly exponent: number | null;
  readonly amountMinor: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

/** The order of a purchase or refund event, whatever the time range. */
export interface EventOrder {
  readonly orderId: string;
  /** Null if only refunds of the order were reported. */
  readonly purchase: OrderTransaction | null;
  /** Oldest first; `refundTotals` also counts refunds left out here. */
  readonly refunds: readonly OrderTransaction[];
  readonly refundTotals: readonly OrderRefundTotal[];
}

/** All refunds of an order in one currency. */
export interface OrderRefundTotal {
  readonly currency: string;
  readonly refunds: number;
  readonly amountMinor: string;
}

function addRefunds(refunds: readonly OrderTransaction[]): OrderRefundTotal[] {
  const totals = new Map<string, { refunds: number; amount: bigint }>();
  for (const { currency, amountMinor } of refunds) {
    const total = totals.get(currency) ?? { refunds: 0, amount: 0n };
    total.refunds += 1;
    total.amount += BigInt(amountMinor);
    totals.set(currency, total);
  }
  return [...totals].map(([currency, { refunds: count, amount }]) => ({
    currency,
    refunds: count,
    amountMinor: String(amount),
  }));
}

/** Without `refundTotals`, `events` must hold every refund of the order. */
export function buildEventOrder(
  orderId: string,
  events: readonly Pick<
    OrderTransaction,
    "eventId" | "fact" | "occurredAt" | "receivedAt" | "properties"
  >[],
  refundTotals?: readonly OrderRefundTotal[],
): EventOrder {
  const transactions = events
    .map((event): OrderTransaction => {
      const currency = String(event.properties.currency);
      return {
        ...event,
        currency,
        exponent: currencyExponent(currency),
        amountMinor: String(event.properties.amountMinor),
      };
    })
    .sort((a, b) => a.occurredAt - b.occurredAt);
  const refunds = transactions.filter(({ fact }) => fact === "refund");
  return {
    orderId,
    purchase: transactions.find(({ fact }) => fact === "purchase") ?? null,
    refunds,
    refundTotals: refundTotals ?? addRefunds(refunds),
  };
}

export interface OrderTotals {
  readonly refundedMinor: string;
  readonly netMinor: string;
  readonly state: RevenueRefundState;
  readonly overRefunded: boolean;
  readonly currencyMismatch: boolean;
}

/** Null without a purchase. Refunds in another currency are not added. */
export function orderTotals({
  purchase,
  refundTotals,
}: EventOrder): OrderTotals | null {
  if (!purchase) return null;
  const amount = BigInt(purchase.amountMinor);
  const refunded = BigInt(
    refundTotals.find(({ currency }) => currency === purchase.currency)
      ?.amountMinor ?? 0,
  );
  return {
    refundedMinor: String(refunded),
    netMinor: String(amount - refunded),
    state: refunded === 0n ? "none" : refunded < amount ? "partial" : "full",
    overRefunded: refunded > amount,
    currencyMismatch: refundTotals.some(
      ({ currency }) => currency !== purchase.currency,
    ),
  };
}

/** Properties with a place of their own in the order. */
const KNOWN = new Set([
  "orderId",
  "refundId",
  "currency",
  "amountMinor",
  "kind",
]);

export const extraProperties = ({ properties }: OrderTransaction) =>
  Object.entries(properties).filter(([key]) => !KNOWN.has(key));
