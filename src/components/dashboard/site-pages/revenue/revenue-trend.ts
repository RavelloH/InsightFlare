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

export interface RevenueComposition {
  readonly series: EventTrendChartSeries[];
  readonly data: EventTrendChartDataPoint[];
  readonly comparisonData?: EventTrendChartDataPoint[];
}

/**
 * Gross per value and bucket, in minor units. Both periods show the values
 * that are the largest now. Series keys are positions, because a chart reads
 * the dots of a domain as a path.
 */
export function createRevenueComposition(
  current: RevenueBreakdownTrend | undefined,
  comparison: RevenueBreakdownTrend | undefined,
  labels: {
    readonly value: (value: string | null) => string;
    readonly other: string;
  },
): RevenueComposition {
  const rows = (trend: RevenueBreakdownTrend | undefined) =>
    trend?.items.filter((row) => row.grossMinor !== "0") ?? [];
  const top = [
    ...new Set(
      [...rows(current), ...rows(comparison)].flatMap((row) =>
        row.value === null ? [] : [row.value],
      ),
    ),
  ].slice(0, COMPOSITION_SERIES);
  const keys = new Map<string | null, string>(
    top.map((value, index) => [value, `value${index}`]),
  );
  const palette = buildDisplayCategoryPalette(top.length);
  const used = new Set<string>();
  const points = (trend: RevenueBreakdownTrend) => {
    const data = trend.timestamps.map(
      (timestampMs): EventTrendChartDataPoint => ({
        timestampMs,
        totalEvents: 0,
      }),
    );
    const add = (
      key: string,
      values: RevenueBreakdownTrend["items"][number]["points"],
    ) => {
      for (const { bucket, grossMinor } of values) {
        const point = data[bucket];
        if (!point) continue;
        const amount = Number(grossMinor);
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
    if (trend.other) add("other", trend.other.points);
    return data;
  };
  const data = current ? points(current) : [];
  const comparisonData = comparison && points(comparison);
  return {
    data,
    comparisonData,
    series: [
      ...top.map((value, index) =>
        series(
          `value${index}`,
          labels.value(value),
          palette[index] ?? "var(--color-chart-1)",
          value,
        ),
      ),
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
