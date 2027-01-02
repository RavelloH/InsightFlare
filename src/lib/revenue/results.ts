import type {
  RevenueBreakdownRow,
  RevenueConverted,
  RevenueCurrencyBreakdown,
  RevenueDimension,
  RevenueOrdersPage,
  RevenueReport,
} from "./report";

/**
 * Revenue as API v1 and MCP return it: amounts stay text in minor units, times
 * are ISO 8601, and what happened to the currencies is told apart from the data.
 */

export interface RevenueCurrencyConversion {
  /** Null if every amount is in the currency it was paid in. */
  readonly convertedTo: string | null;
  /** Only with a conversion: the currencies of the range before it. */
  readonly originalCurrencies?: readonly string[];
  /** Only with a conversion: recent days still use an earlier rate. */
  readonly provisionalRates?: boolean;
}

export interface RevenueResult<Data> {
  readonly data: Data;
  readonly currencyConversion: RevenueCurrencyConversion;
}

const conversionTo = (
  currency: string | null | undefined,
  converted: RevenueConverted | null | undefined,
): RevenueCurrencyConversion =>
  currency && converted
    ? {
        convertedTo: currency,
        originalCurrencies: converted.originals,
        provisionalRates: converted.provisional,
      }
    : { convertedTo: null };

/** A caller that asked for a conversion never gets other amounts instead. */
export function reportConversion({
  reporting,
}: Pick<RevenueReport, "reporting">) {
  if (reporting.unavailable) throw new Error("data-unavailable");
  return conversionTo(reporting.currency, reporting);
}

const iso = (timestamp: number) => new Date(timestamp).toISOString();

export function projectRevenueSummary(report: RevenueReport) {
  const { visitors, currencies, diagnostics } = report;
  return {
    data: {
      visitors,
      currencies: currencies.map((entry) => ({
        currency: entry.currency,
        exponent: entry.exponent,
        grossMinor: entry.grossMinor,
        refundsMinor: entry.refundsMinor,
        netMinor: entry.netMinor,
        orders: entry.orders,
        refunds: entry.refunds,
        averageOrderValueMinor: entry.averageOrderValueMinor,
        refundRate:
          entry.grossMinor === "0"
            ? null
            : Number(entry.refundsMinor) / Number(entry.grossMinor),
        buyers: entry.buyers,
        conversionBuyers: entry.conversionBuyers,
        conversionRate: visitors ? entry.conversionBuyers / visitors : null,
        ordersWithoutVisitor: entry.ordersWithoutVisitor,
        orderLinks: entry.identity,
      })),
      diagnostics: diagnostics && {
        ...diagnostics,
        issues: diagnostics.issues.map(({ occurredAt, ...issue }) => ({
          ...issue,
          occurredAt: iso(occurredAt),
        })),
      },
    },
    currencyConversion: reportConversion(report),
  };
}

export function projectRevenueTimeseries<Interval extends string>(
  report: RevenueReport,
  interval: Interval,
) {
  return {
    data: {
      interval,
      currencies: report.currencies.map((entry) => {
        const points = new Map(
          entry.points.map((point) => [point.bucket, point]),
        );
        return {
          currency: entry.currency,
          exponent: entry.exponent,
          grossMinor: entry.grossMinor,
          refundsMinor: entry.refundsMinor,
          netMinor: entry.netMinor,
          orders: entry.orders,
          points: report.timestamps.map((timestamp, bucket) => {
            const {
              grossMinor = "0",
              refundsMinor = "0",
              orders = 0,
              buyers = 0,
              conversionBuyers = 0,
            } = points.get(bucket) ?? {};
            return {
              timestamp: iso(timestamp),
              grossMinor,
              refundsMinor,
              netMinor: String(BigInt(grossMinor) - BigInt(refundsMinor)),
              orders,
              buyers,
              conversionBuyers,
              visitors: report.bucketVisitors?.[bucket] ?? null,
            };
          }),
        };
      }),
    },
    currencyConversion: reportConversion(report),
  };
}

const amounts = ({
  grossMinor,
  refundsMinor,
  netMinor,
  orders,
}: RevenueBreakdownRow) => ({ grossMinor, refundsMinor, netMinor, orders });

export function projectRevenueBreakdown<Dimension extends RevenueDimension>(
  { currencies, converted }: RevenueCurrencyBreakdown,
  dimension: Dimension,
  convertTo: string | undefined,
) {
  return {
    data: {
      dimension,
      currencies: currencies.map(({ currency, exponent, items, other }) => {
        const unknown = items.find(({ value }) => value === null);
        return {
          currency,
          exponent,
          items: items.flatMap((row) =>
            row.value === null
              ? []
              : [
                  {
                    value: row.value,
                    ...amounts(row),
                    visitors: row.visitors ?? null,
                    buyers: row.buyers ?? 0,
                    conversionBuyers: row.conversionBuyers ?? 0,
                  },
                ],
          ),
          other: other && { values: other.values, ...amounts(other) },
          unknown: unknown ? amounts(unknown) : null,
        };
      }),
    },
    currencyConversion: conversionTo(convertTo, converted),
  };
}

export function projectRevenueOrders(
  { items, pagination, conversion }: RevenueOrdersPage,
  convertTo: string | undefined,
) {
  return {
    data: {
      items: items.map(({ occurredAt, identity, converted, ...order }) => ({
        ...order,
        occurredAt: iso(occurredAt),
        link: identity,
        converted: converted ?? null,
      })),
      pagination,
    },
    currencyConversion: conversionTo(convertTo, conversion),
  };
}
