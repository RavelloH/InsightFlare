import {
  buildDisplayCategoryPalette,
  type EventTrendChartDataPoint,
  type EventTrendChartSeries,
  type RevenueTrendPoint,
} from "@insightflare/product-ui/charts";

import type {
  RevenueBreakdownTrend,
  RevenueCurrencyReport,
} from "@/lib/revenue/report";

/** Figures of each bucket that are not a sum of money. */
export const TREND_METRICS = [
  "aov",
  "buyers",
  "conversion",
  "rpv",
  "netRpv",
  "refundRate",
] as const;
export type TrendMetric = (typeof TREND_METRICS)[number];

/** What the trend card can show, as named in the address. */
export const TREND_VIEWS = ["revenue", "composition", "orders"] as const;
export type RevenueTrend = (typeof TREND_VIEWS)[number] | TrendMetric;

export const isTrendMetric = (trend: string): trend is TrendMetric =>
  (TREND_METRICS as readonly string[]).includes(trend);

export const parseRevenueTrend = (value: string | null): RevenueTrend =>
  value !== null &&
  (isTrendMetric(value) || (TREND_VIEWS as readonly string[]).includes(value))
    ? (value as RevenueTrend)
    : "revenue";

/** Null where the bucket has nothing to divide by. Amounts are minor units. */
export function createMetricTrend(
  metric: TrendMetric,
  timestamps: readonly number[],
  report: RevenueCurrencyReport | undefined,
  visitors: readonly number[] | null,
): { timestampMs: number; value: number | null }[] {
  const points = new Map(report?.points.map((point) => [point.bucket, point]));
  const ratio = (value: number, count: number) =>
    count ? value / count : null;
  return timestamps.map((timestampMs, bucket) => {
    const point = points.get(bucket);
    const gross = Number(point?.grossMinor ?? 0);
    const refunds = Number(point?.refundsMinor ?? 0);
    const seen = visitors?.[bucket] ?? 0;
    const value = {
      aov: () => ratio(gross, point?.orders ?? 0),
      buyers: () => point?.buyers ?? 0,
      conversion: () => ratio(point?.conversionBuyers ?? 0, seen),
      rpv: () => ratio(gross, seen),
      netRpv: () => ratio(gross - refunds, seen),
      refundRate: () => ratio(refunds, gross),
    }[metric]();
    return { timestampMs, value };
  });
}

/** One point per bucket; the report leaves out those without orders. */
export function createRevenueTrend(
  timestamps: readonly number[],
  report: RevenueCurrencyReport | undefined,
): RevenueTrendPoint[] {
  const points = new Map(report?.points.map((point) => [point.bucket, point]));
  return timestamps.map((timestampMs, bucket) => {
    const { grossMinor = "0", refundsMinor = "0" } = points.get(bucket) ?? {};
    return { timestampMs, grossMinor, refundsMinor };
  });
}

const series = (
  key: string,
  displayLabel: string,
  color: string,
  value = "",
  isOther = false,
): EventTrendChartSeries => ({
  key,
  eventName: value,
  label: displayLabel,
  displayLabel,
  color,
  isOther,
  events: 0,
  sessions: 0,
  visitors: 0,
});

const ORDERS_KEY = "orders";

export const createOrderSeries = (label: string): EventTrendChartSeries[] => [
  series(ORDERS_KEY, label, "var(--color-chart-1)"),
];

export function createOrderTrend(
  timestamps: readonly number[],
  report: RevenueCurrencyReport | undefined,
): EventTrendChartDataPoint[] {
  const points = new Map(
    report?.points.map((point) => [point.bucket, point.orders]),
  );
  return timestamps.map((timestampMs, bucket) => {
    const orders = points.get(bucket) ?? 0;
    return { timestampMs, totalEvents: orders, [ORDERS_KEY]: orders };
  });
}

/** Values with their own colour; the rest is added up. */
export const COMPOSITION_SERIES = 7;

interface CompositionPoint {
  readonly bucket: number;
  readonly amount: number;
}

/** An amount per value and bucket. The largest values come first. */
export interface CompositionTrend {
  readonly timestamps: readonly number[];
  readonly items: readonly {
    /** Null if the data is missing. */
    readonly value: string | null;
    readonly points: readonly CompositionPoint[];
  }[];
  /** What the values beyond the limit of the report add up to. */
  readonly other: readonly CompositionPoint[] | null;
}

export interface Composition {
  readonly series: EventTrendChartSeries[];
  readonly data: EventTrendChartDataPoint[];
  readonly comparisonData?: EventTrendChartDataPoint[];
}

interface CompositionLabels {
  readonly value: (value: string | null) => string;
  readonly other: string;
}

/** What the composition of revenue adds up. */
export type CompositionMeasure = "gross" | "net";

/** Gross or net per value and bucket, in minor units. */
export function createRevenueComposition(
  current: RevenueBreakdownTrend | undefined,
  comparison: RevenueBreakdownTrend | undefined,
  labels: CompositionLabels,
  measure: CompositionMeasure = "gross",
): Composition {
  const amounts = (
    points: RevenueBreakdownTrend["items"][number]["points"],
  ): CompositionPoint[] =>
    points.map(({ bucket, grossMinor, refundsMinor }) => ({
      bucket,
      amount:
        Number(grossMinor) - (measure === "net" ? Number(refundsMinor) : 0),
    }));
  const read = (
    trend: RevenueBreakdownTrend | undefined,
  ): CompositionTrend | undefined =>
    trend && {
      timestamps: trend.timestamps,
      // A value with refunds alone has a net amount and no gross one.
      items: trend.items.flatMap(
        ({ value, grossMinor, refundsMinor, points }) =>
          grossMinor === "0" && (measure === "gross" || refundsMinor === "0")
            ? []
            : [{ value, points: amounts(points) }],
      ),
      other: trend.other && amounts(trend.other.points),
    };
  return createComposition(read(current), read(comparison), labels);
}

type CompositionItems = readonly { readonly value: string | null }[];

/** The largest values with their colours. Charts that show the same items agree
 * on them. */
export function compositionColors(
  current: CompositionItems = [],
  comparison: CompositionItems = [],
): ReadonlyMap<string, string> {
  const top = [
    ...new Set(
      [...current, ...comparison].flatMap(({ value }) =>
        value === null ? [] : [value],
      ),
    ),
  ].slice(0, COMPOSITION_SERIES);
  const palette = buildDisplayCategoryPalette(top.length);
  return new Map(
    top.map((value, index) => [
      value,
      palette[index] ?? "var(--color-chart-1)",
    ]),
  );
}

/**
 * Both periods show the values that are the largest now. Series keys are
 * positions, because a chart reads the dots of a domain as a path.
 */
export function createComposition(
  current: CompositionTrend | undefined,
  comparison: CompositionTrend | undefined,
  labels: CompositionLabels,
): Composition {
  const top = [...compositionColors(current?.items, comparison?.items)];
  const keys = new Map<string | null, string>(
    top.map(([value], index) => [value, `value${index}`]),
  );
  const used = new Set<string>();
  const points = (trend: CompositionTrend) => {
    const data = trend.timestamps.map(
      (timestampMs): EventTrendChartDataPoint => ({
        timestampMs,
        totalEvents: 0,
      }),
    );
    const add = (key: string, values: readonly CompositionPoint[]) => {
      for (const { bucket, amount } of values) {
        const point = data[bucket];
        if (!point || !amount) continue;
        point[key] = (point[key] ?? 0) + amount;
        point.totalEvents += amount;
        used.add(key);
      }
    };
    for (const row of trend.items)
      add(
        row.value === null ? "unlinked" : (keys.get(row.value) ?? "other"),
        row.points,
      );
    if (trend.other) add("other", trend.other);
    return data;
  };
  const data = current ? points(current) : [];
  const comparisonData = comparison && points(comparison);
  return {
    data,
    comparisonData,
    series: [
      ...top.flatMap(([value, color], index) => {
        const key = `value${index}`;
        return used.has(key)
          ? [series(key, labels.value(value), color, value)]
          : [];
      }),
      ...(used.has("other")
        ? [series("other", labels.other, "var(--muted-foreground)", "", true)]
        : []),
      ...(used.has("unlinked")
        ? [
            series(
              "unlinked",
              labels.value(null),
              "color-mix(in oklab, var(--muted-foreground) 45%, transparent)",
              "",
              true,
            ),
          ]
        : []),
    ],
  };
}
