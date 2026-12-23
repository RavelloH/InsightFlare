import { memo, useId, useMemo, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  calculateChartYAxisWidth,
  ChartContainer,
  ChartTooltip,
  ChartTooltipIndicator,
  createChartNumberFormatter,
} from "@insightflare/ui/chart";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Customized,
  Line,
  ReferenceLine,
  XAxis,
  YAxis,
} from "recharts";

import { ChartAnnotationLayer } from "../annotations/chart-annotation-layer";
import {
  type ChartAnnotationOptions,
  useCategoricalAnnotationProps,
} from "../annotations/use-annotation-layer";
import { cn } from "../utils/cn";
import { intlLocale } from "./chart-format";
import {
  createChartAxisDateFormatter,
  createChartTooltipDateFormatter,
} from "./chart-time";
import { TrendLegend } from "./trend-legend";
import type { ChartLocale, DashboardInterval } from "./types";

/** Exact integer amounts in the minor unit of the currency. */
export interface RevenueTrendAmounts {
  readonly grossMinor: string;
  readonly refundsMinor: string;
}
export interface RevenueTrendPoint extends RevenueTrendAmounts {
  readonly timestampMs: number;
}
export interface RevenueTrendChartLabels {
  readonly gross: string;
  readonly refunds: string;
  readonly net: string;
  readonly cumulative: string;
  readonly empty: string;
  readonly currentPeriod: string;
  readonly comparison: string;
}
/** Props-only revenue trend; one point per bucket, also without orders. */
export interface RevenueTrendChartProps extends ChartAnnotationOptions {
  readonly data: readonly RevenueTrendPoint[];
  /** Another period, compared bucket by bucket. */
  readonly comparisonData?: readonly RevenueTrendAmounts[];
  /** Decimal places of the currency. */
  readonly exponent: number;
  readonly formatAmount: (minor: string) => string;
  readonly labels: RevenueTrendChartLabels;
  readonly locale: ChartLocale;
  readonly interval: DashboardInterval;
  readonly timeZone: string;
  readonly loading?: boolean;
  readonly className?: string;
}

const EMPTY: RevenueTrendAmounts = { grossMinor: "0", refundsMinor: "0" };
const SERIES = ["gross", "refunds", "net"] as const;
type SeriesKey = (typeof SERIES)[number];
const COLORS: Readonly<Record<SeriesKey, string>> = {
  gross: "var(--color-chart-1)",
  refunds: "var(--color-danger-indicator)",
  net: "var(--color-chart-5)",
};

function amounts({ grossMinor, refundsMinor }: RevenueTrendAmounts) {
  return {
    gross: grossMinor,
    refunds: refundsMinor,
    net: String(BigInt(grossMinor) - BigInt(refundsMinor)),
  } satisfies Record<SeriesKey, string>;
}
function sum(points: readonly RevenueTrendAmounts[]): RevenueTrendAmounts {
  let gross = BigInt(0);
  let refunds = BigInt(0);
  for (const point of points) {
    gross += BigInt(point.grossMinor);
    refunds += BigInt(point.refundsMinor);
  }
  return { grossMinor: String(gross), refundsMinor: String(refunds) };
}

function renderPoint(
  point: RevenueTrendPoint,
  comparison: RevenueTrendAmounts | undefined,
  scale: number,
) {
  // Refunds point down. Only the position is rounded, never the shown amount.
  const position = (minor: string) => Number(minor) / scale;
  const current = amounts(point);
  return {
    timestampMs: point.timestampMs,
    current,
    comparison: comparison && amounts(comparison),
    gross: position(current.gross),
    refunds: -position(current.refunds) || 0,
    net: position(current.net),
    comparisonGross: comparison ? position(comparison.grossMinor) : 0,
    comparisonRefunds: comparison ? -position(comparison.refundsMinor) || 0 : 0,
  };
}
type RenderPoint = ReturnType<typeof renderPoint>;

function RevenueTrendTooltip({
  active,
  payload,
  labels,
  formatAmount,
  dateFormatter,
}: {
  active?: boolean;
  payload?: Array<{ payload?: RenderPoint }>;
  labels: RevenueTrendChartLabels;
  formatAmount: (minor: string) => string;
  dateFormatter: Intl.DateTimeFormat;
}) {
  const point = payload?.[0]?.payload;
  if (!active || !point) return null;
  const rows = (values: Record<SeriesKey, string>, period?: string) =>
    SERIES.map((key) => (
      <div key={key} className="flex items-center gap-2">
        <ChartTooltipIndicator color={COLORS[key]} />
        <div className="flex flex-1 items-center justify-between gap-3 leading-none">
          <span className="text-muted-foreground">
            {period ? `${period} · ${labels[key]}` : labels[key]}
          </span>
          <span className="font-mono font-semibold tabular-nums text-foreground">
            {formatAmount(values[key])}
          </span>
        </div>
      </div>
    ));
  return (
    <div className="grid min-w-[220px] items-start gap-1.5 rounded-none border border-border/50 bg-background px-2.5 py-2 text-xs shadow-xl">
      <div className="font-medium text-foreground">
        {dateFormatter.format(new Date(point.timestampMs))}
      </div>
      <div className="grid gap-1.5">
        {rows(
          point.current,
          point.comparison ? labels.currentPeriod : undefined,
        )}
      </div>
      {point.comparison ? (
        <div className="mt-0.5 grid gap-1.5 border-t border-border/40 pt-1.5">
          {rows(point.comparison, labels.comparison)}
        </div>
      ) : null}
    </div>
  );
}

export const RevenueTrendChart = memo(function RevenueTrendChart({
  data,
  comparisonData,
  exponent,
  formatAmount,
  labels,
  locale,
  interval,
  timeZone,
  loading = false,
  className,
  annotations,
  annotationRange,
}: RevenueTrendChartProps) {
  const patternId = useId().replace(/:/g, "");
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const axisFormatter = useMemo(
    () => createChartAxisDateFormatter(locale, interval, timeZone, "regular"),
    [interval, locale, timeZone],
  );
  const tooltipFormatter = useMemo(
    () => createChartTooltipDateFormatter(locale, interval, timeZone),
    [interval, locale, timeZone],
  );
  const numberFormatter = useMemo(
    () => createChartNumberFormatter(intlLocale(locale)),
    [locale],
  );
  const chartData = useMemo(
    () =>
      data.map((point, index) =>
        renderPoint(
          point,
          comparisonData && (comparisonData[index] ?? EMPTY),
          10 ** exponent,
        ),
      ),
    [comparisonData, data, exponent],
  );
  const yAxisWidth = useMemo(
    () =>
      calculateChartYAxisWidth(
        chartData.flatMap((point) =>
          [
            Math.max(point.gross, point.comparisonGross),
            Math.min(point.refunds, point.comparisonRefunds),
          ].map((value) => numberFormatter.format(Math.round(value))),
        ),
        4,
      ),
    [chartData, numberFormatter],
  );
  const annotationLayer = useCategoricalAnnotationProps(
    data,
    { annotations, annotationRange },
    locale,
    timeZone,
    interval,
  );
  const total = useMemo(() => amounts(sum(data)), [data]);
  const hovered = hoveredIndex === null ? undefined : chartData[hoveredIndex];
  const shown = hovered?.current ?? total;
  const hasContent = data.length > 0;
  return (
    <div className={cn("space-y-4", className)}>
      <div className="relative h-[320px]">
        {loading || hasContent ? (
          <ChartContainer
            className="h-[320px] w-full aspect-auto"
            config={Object.fromEntries(
              SERIES.map((key) => [
                key,
                { label: labels[key], color: COLORS[key] },
              ]),
            )}
          >
            <ComposedChart
              accessibilityLayer
              data={chartData}
              margin={{ left: 12, right: 12, top: 12 }}
              stackOffset="sign"
              barCategoryGap={comparisonData ? "16%" : undefined}
              barGap={comparisonData ? 2 : 0}
              onMouseMove={(state) =>
                setHoveredIndex(
                  state?.isTooltipActive &&
                    typeof state.activeTooltipIndex === "number"
                    ? state.activeTooltipIndex
                    : null,
                )
              }
              onMouseLeave={() => setHoveredIndex(null)}
            >
              <CartesianGrid vertical={false} />
              <XAxis
                dataKey="timestampMs"
                tickFormatter={(value) =>
                  axisFormatter.format(new Date(Number(value ?? 0)))
                }
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                minTickGap={12}
              />
              <YAxis
                width={yAxisWidth}
                tickFormatter={(value) =>
                  numberFormatter.format(Number(value ?? 0))
                }
                tickLine={false}
                axisLine={false}
                tickMargin={4}
              />
              {comparisonData ? (
                <defs>
                  {(["gross", "refunds"] as const).map((key) => (
                    <pattern
                      key={key}
                      id={`${patternId}-${key}`}
                      patternUnits="userSpaceOnUse"
                      width="8"
                      height="8"
                    >
                      <rect
                        width="8"
                        height="8"
                        fill={COLORS[key]}
                        fillOpacity={0.28}
                      />
                      <path
                        d="M-2 2L2 -2M0 8L8 0M6 10L10 6"
                        fill="none"
                        stroke={COLORS[key]}
                        strokeOpacity={0.76}
                        strokeWidth={1.25}
                      />
                    </pattern>
                  ))}
                </defs>
              ) : null}
              <ReferenceLine y={0} stroke="var(--color-border)" />
              <ChartTooltip
                allowEscapeViewBox={{ x: false, y: true }}
                wrapperStyle={{ zIndex: 20 }}
                content={
                  <RevenueTrendTooltip
                    labels={labels}
                    formatAmount={formatAmount}
                    dateFormatter={tooltipFormatter}
                  />
                }
              />
              {comparisonData
                ? (["gross", "refunds"] as const).map((key) => (
                    <Bar
                      key={`comparison-${key}`}
                      dataKey={
                        key === "gross"
                          ? "comparisonGross"
                          : "comparisonRefunds"
                      }
                      stackId="comparison"
                      fill={`url(#${patternId}-${key})`}
                      stroke={COLORS[key]}
                      strokeWidth={1}
                      radius={0}
                    />
                  ))
                : null}
              <Bar
                dataKey="gross"
                stackId="current"
                fill={COLORS.gross}
                radius={0}
              />
              <Bar
                dataKey="refunds"
                stackId="current"
                fill={COLORS.refunds}
                radius={0}
              />
              <Line
                dataKey="net"
                type="linear"
                stroke={COLORS.net}
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 3, stroke: COLORS.net, fill: COLORS.net }}
              />
              {annotationLayer ? (
                <Customized
                  component={<ChartAnnotationLayer {...annotationLayer} />}
                />
              ) : null}
            </ComposedChart>
          </ChartContainer>
        ) : (
          <div className="flex h-full items-center justify-center text-muted-foreground">
            {labels.empty}
          </div>
        )}
        <AutoTransition
          initial={false}
          aria-hidden={!loading}
          className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-muted-foreground"
          transitionKey={loading ? "loading" : "ready"}
          duration={0.2}
          presenceMode="sync"
        >
          {loading ? (
            <Spinner key="revenue-trend-loading" className="size-5" />
          ) : null}
        </AutoTransition>
      </div>
      <TrendLegend
        items={SERIES.map((key) => ({
          key,
          label: labels[key],
          color: COLORS[key],
          value: formatAmount(shown[key]),
        }))}
        hoveredTimestampMs={hovered?.timestampMs ?? null}
        cumulativeLabel={labels.cumulative}
        dateFormatter={tooltipFormatter}
        loading={loading}
      />
    </div>
  );
});
