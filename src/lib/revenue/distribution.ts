/**
 * How the amounts of the orders are spread: nearest-rank percentiles and bands
 * on a 1-2-5 scale, which fits every currency exponent.
 */

export interface RevenueAmountBand {
  /** Included. */
  readonly fromMinor: number;
  /** Excluded. */
  readonly toMinor: number;
  readonly orders: number;
}

/** Amounts are what was paid for each order, before refunds. */
export interface RevenueOrderDistribution {
  readonly currency: string;
  readonly orders: number;
  /** The smallest amount that half of the orders do not exceed. */
  readonly p50Minor: number | null;
  readonly p90Minor: number | null;
  readonly minimumMinor: number | null;
  readonly maximumMinor: number | null;
  /** From the smallest band with orders to the largest, gaps included. */
  readonly bands: readonly RevenueAmountBand[];
}

/** The orders of one band, and the percentiles that fall into it. */
export interface RevenueAmountGroup {
  readonly fromMinor: number;
  readonly orders: number;
  readonly minimumMinor: number;
  readonly maximumMinor: number;
  readonly p50Minor: number | null;
  readonly p90Minor: number | null;
}

export function amountBandFloor(amountMinor: number): number {
  if (amountMinor < 1) return 0;
  const digits = String(Math.trunc(amountMinor));
  const first = Number(digits[0]);
  return (first >= 5 ? 5 : first >= 2 ? 2 : 1) * 10 ** (digits.length - 1);
}

function nextBandFloor(floor: number): number {
  if (floor === 0) return 1;
  return String(floor).startsWith("2") ? (floor / 2) * 5 : floor * 2;
}

const smallest = (values: readonly (number | null)[]) => {
  const present = values.filter((value) => value !== null);
  return present.length ? Math.min(...present) : null;
};

export function buildRevenueOrderDistribution(
  groups: readonly RevenueAmountGroup[],
  currency: string,
): RevenueOrderDistribution {
  const counts = new Map(
    groups.map((group) => [group.fromMinor, group.orders]),
  );
  const floors = [...counts.keys()].sort((left, right) => left - right);
  const bands: RevenueAmountBand[] = [];
  const last = floors.at(-1);
  if (last !== undefined) {
    // Free orders do not stretch the scale down to the smallest amounts.
    if (floors[0] === 0)
      bands.push({ fromMinor: 0, toMinor: 1, orders: counts.get(0)! });
    for (
      let floor = floors.find((value) => value > 0) ?? Infinity;
      floor <= last;
      floor = nextBandFloor(floor)
    )
      bands.push({
        fromMinor: floor,
        toMinor: nextBandFloor(floor),
        orders: counts.get(floor) ?? 0,
      });
  }
  return {
    currency,
    orders: groups.reduce((sum, group) => sum + group.orders, 0),
    p50Minor: smallest(groups.map((group) => group.p50Minor)),
    p90Minor: smallest(groups.map((group) => group.p90Minor)),
    minimumMinor: smallest(groups.map((group) => group.minimumMinor)),
    maximumMinor: groups.length
      ? Math.max(...groups.map((group) => group.maximumMinor))
      : null,
    bands,
  };
}

/** The same grouping as the database query, for amounts already at hand. */
export function revenueAmountGroups(
  amounts: readonly number[],
): RevenueAmountGroup[] {
  const sorted = [...amounts].sort((left, right) => left - right);
  const rank = (percent: number) =>
    Math.ceil((sorted.length * percent) / 100) - 1;
  const groups = new Map<number, RevenueAmountGroup>();
  sorted.forEach((amount, index) => {
    const fromMinor = amountBandFloor(amount);
    const group = groups.get(fromMinor);
    groups.set(fromMinor, {
      fromMinor,
      orders: (group?.orders ?? 0) + 1,
      minimumMinor: group?.minimumMinor ?? amount,
      maximumMinor: amount,
      p50Minor: index === rank(50) ? amount : (group?.p50Minor ?? null),
      p90Minor: index === rank(90) ? amount : (group?.p90Minor ?? null),
    });
  });
  return [...groups.values()];
}
