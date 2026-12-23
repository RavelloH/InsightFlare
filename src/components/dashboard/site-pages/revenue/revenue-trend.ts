import type { RevenueTrendPoint } from "@insightflare/product-ui/charts";

import type { RevenueCurrencyReport } from "@/lib/revenue/report";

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
