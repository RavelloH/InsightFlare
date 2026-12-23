import { memo, useMemo } from "react";
import {
  calculateChartYAxisWidth,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipIndicator,
} from "@insightflare/ui/chart";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  type TooltipProps,
  XAxis,
  YAxis,
} from "recharts";

import { intlLocale, shortDate, shortDateTime } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { formatMinorAmount } from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type { RevenueCurrencyReport } from "@/lib/revenue/report";
import { cn } from "@/lib/utils";

export interface RevenueTrendPoint {
  readonly timestampMs: number;
  /** Exact amounts, for the tooltip. */
  readonly grossMinor: string;
  readonly refundsMinor: string;
  readonly netMinor: string;
  readonly previousNetMinor: string | null;
  /** Positions in the chart. Refunds point down. */
  readonly gross: number;
  readonly refunds: number;
  readonly net: number;
  readonly previousNet: number | null;
}

/** One point per bucket. The previous period lines up bucket by bucket. */
export function createRevenueTrendPoints(
  timestamps: readonly number[],
  report: RevenueCurrencyReport | undefined,
  /** Null without a comparison; undefined if it has no such currency. */
  previous: RevenueCurrencyReport | null | undefined,
): RevenueTrendPoint[] {
  const scale = 10 ** (report?.exponent ?? 0);
  const byBucket = (from: RevenueCurrencyReport | null | undefined) =>
    new Map(from?.points.map((point) => [point.bucket, point]));
  const current = byBucket(report);
  const before = byBucket(previous);
  return timestamps.map((timestampMs, bucket) => {
    const { grossMinor = "0", refundsMinor = "0" } = current.get(bucket) ?? {};
    const netMinor = String(BigInt(grossMinor) - BigInt(refundsMinor));
    const old = before.get(bucket);
    const previousNetMinor =
      previous === null
        ? null
        : old
          ? String(BigInt(old.grossMinor) - BigInt(old.refundsMinor))
          : "0";
    return {
      timestampMs,
      grossMinor,
      refundsMinor,
      netMinor,
      previousNetMinor,
      gross: Number(grossMinor) / scale,
      refunds: -Number(refundsMinor) / scale || 0,
      net: Number(netMinor) / scale,
      previousNet:
        previousNetMinor === null ? null : Number(previousNetMinor) / scale,
    };
  });
}

const COLORS = {
  gross: "var(--color-chart-1)",
  refunds: "var(--color-danger-indicator)",
  net: "var(--color-chart-5)",
  previousNet: "var(--color-chart-secondary-1)",
} as const;

function RevenueTooltip({
  active,
  payload,
  labels,
  locale,
  formatTime,
  exponent,
  previousLabel,
}: TooltipProps<number, string> & {
  readonly labels: AppMessages["revenue"];
  readonly locale: Locale;
  readonly formatTime: (value: number) => string;
  readonly exponent: number | null;
  readonly previousLabel: string;
}) {
  const point = payload?.[0]?.payload as RevenueTrendPoint | undefined;
  if (!active || !point) return null;
  const rows = [
    [COLORS.gross, labels.gross, point.grossMinor],
    [COLORS.refunds, labels.refunds, point.refundsMinor],
    [COLORS.net, labels.net, point.netMinor],
    ...(point.previousNetMinor === null
      ? []
      : [[COLORS.previousNet, previousLabel, point.previousNetMinor]]),
  ] as const;
  return (
    <div className="grid min-w-[12rem] gap-1.5 border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl">
      <div className="font-medium">{formatTime(point.timestampMs)}</div>
      {rows.map(([color, label, minor]) => (
        <div key={label} className="flex items-center gap-2">
          <ChartTooltipIndicator color={color!} />
          <span className="text-muted-foreground">{label}</span>
          <span className="ml-auto pl-4 font-mono tabular-nums">
            {formatMinorAmount(minor!, exponent, locale)}
          </span>
        </div>
      ))}
    </div>
  );
}

export const RevenueTrendChart = memo(function RevenueTrendChart({
  locale,
  labels,
  window,
  timestamps,
  report,
  previous,
  comparisonLabel,
  loading,
}: {
  readonly locale: Locale;
  readonly labels: AppMessages["revenue"];
  readonly window: Pick<TimeWindow, "interval" | "timeZone">;
  readonly timestamps: readonly number[];
  readonly report: RevenueCurrencyReport | undefined;
  readonly previous: RevenueCurrencyReport | null | undefined;
  readonly comparisonLabel: string;
  readonly loading: boolean;
}) {
  const data = useMemo(
    () => createRevenueTrendPoints(timestamps, report, previous),
    [previous, report, timestamps],
  );
  const { interval, timeZone } = window;
  const formatTime = (value: number) =>
    interval === "minute" || interval === "hour"
      ? shortDateTime(locale, value, timeZone)
      : shortDate(locale, value, timeZone);
  const compact = useMemo(
    () =>
      new Intl.NumberFormat(intlLocale(locale), {
        notation: "compact",
        maximumFractionDigits: 1,
      }),
    [locale],
  );
  const yAxisWidth = useMemo(() => {
    const values = data.flatMap((point) => [point.gross, point.refunds]);
    return calculateChartYAxisWidth(
      [Math.min(0, ...values), Math.max(0, ...values)].map((value) =>
        compact.format(value),
      ),
      8,
    );
  }, [compact, data]);
  const previousLabel = `${labels.net} · ${comparisonLabel}`;
  return (
    <ChartContainer
      className={cn(
        "aspect-auto h-[280px] w-full min-w-0 transition-opacity duration-200",
        loading && "opacity-60",
      )}
      config={{
        gross: { label: labels.gross, color: COLORS.gross },
        refunds: { label: labels.refunds, color: COLORS.refunds },
        net: { label: labels.net, color: COLORS.net },
        previousNet: { label: previousLabel, color: COLORS.previousNet },
      }}
    >
      <ComposedChart
        accessibilityLayer
        data={data}
        stackOffset="sign"
        margin={{ left: 0, right: 8, top: 12 }}
      >
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="timestampMs"
          tickFormatter={(value) => formatTime(Number(value))}
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          minTickGap={24}
        />
        <YAxis
          width={yAxisWidth}
          tickFormatter={(value) => compact.format(Number(value))}
          tickLine={false}
          axisLine={false}
          tickMargin={4}
        />
        <ReferenceLine y={0} stroke="var(--color-border)" />
        <ChartTooltip
          wrapperStyle={{ zIndex: 20 }}
          content={
            <RevenueTooltip
              labels={labels}
              locale={locale}
              formatTime={formatTime}
              exponent={report?.exponent ?? null}
              previousLabel={previousLabel}
            />
          }
        />
        <Bar
          dataKey="gross"
          stackId="amount"
          fill="var(--color-gross)"
          maxBarSize={24}
          isAnimationActive={false}
        />
        <Bar
          dataKey="refunds"
          stackId="amount"
          fill="var(--color-refunds)"
          maxBarSize={24}
          isAnimationActive={false}
        />
        {previous === null ? null : (
          <Line
            dataKey="previousNet"
            type="linear"
            stroke="var(--color-previousNet)"
            strokeWidth={1.5}
            strokeDasharray="4 3"
            dot={false}
            activeDot={false}
            isAnimationActive={false}
          />
        )}
        <Line
          dataKey="net"
          type="linear"
          stroke="var(--color-net)"
          strokeWidth={2}
          dot={false}
          activeDot={{ r: 3 }}
          isAnimationActive={false}
        />
        <ChartLegend
          content={
            <ChartLegendContent className="flex-wrap justify-center gap-x-4 gap-y-2 pt-2 [&>div>div]:rounded-none" />
          }
        />
      </ComposedChart>
    </ChartContainer>
  );
});
