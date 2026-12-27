import { memo, useMemo } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import {
  Bar,
  BarChart,
  Cell,
  ReferenceArea,
  ReferenceLine,
  type TooltipProps,
  XAxis,
  YAxis,
} from "recharts";

import {
  CHART_COMPARISON_DASH,
  CHART_MIN_TICK_GAP,
  CHART_TICK,
  chartFlushBarTop,
  ChartTooltipBox,
} from "./chart-chrome";
import { intlLocale } from "./chart-format";
import { createChartTooltipDateFormatter } from "./chart-time";
import type { ChartLocale, DashboardInterval } from "./types";

export interface ChangeBarPoint {
  readonly timestampMs: number;
  /** Null when nothing is known, which is not zero. */
  readonly value: number | null;
  /** Part of the change; the others are drawn as background. */
  readonly changed: boolean;
}

export interface ChangeBarChartProps {
  /** One per day, unless there is another interval, in order. */
  readonly points: readonly ChangeBarPoint[];
  readonly interval?: DashboardInterval;
  /** What a day usually has: a dashed line across the chart. */
  readonly expected?: number;
  /**
   * First and last point of the change. The time is shaded, so days without any
   * data can be seen as well.
   */
  readonly range?: readonly [fromMs: number, toMs: number];
  readonly color: string;
  readonly label: string;
  readonly expectedLabel?: string;
  readonly locale: ChartLocale;
  readonly timeZone: string;
  readonly formatValue: (value: number) => string;
}

const QUIET_COLOR =
  "color-mix(in oklab, var(--color-muted-foreground) 40%, transparent)";

/** Days as bars, with those that differ from the usual level in color. */
export const ChangeBarChart = memo(function ChangeBarChart({
  points,
  interval = "day",
  expected,
  range,
  color,
  label,
  expectedLabel = "",
  locale,
  timeZone,
  formatValue,
}: ChangeBarChartProps) {
  const [tickDate, tooltipDate] = useMemo(
    () => [
      new Intl.DateTimeFormat(intlLocale(locale), {
        ...(interval === "hour"
          ? { hour: "2-digit", minute: "2-digit" }
          : { month: "short", day: "numeric" }),
        timeZone,
      }),
      createChartTooltipDateFormatter(locale, interval, timeZone),
    ],
    [interval, locale, timeZone],
  );
  const top = chartFlushBarTop(
    0,
    Math.max(expected ?? 0, ...points.map(({ value }) => value ?? 0)) || 1,
  );
  const tooltip = ({ active, payload }: TooltipProps<number, string>) => {
    const point = payload?.[0]?.payload as ChangeBarPoint | undefined;
    if (!active || !point || point.value === null) return null;
    return (
      <ChartTooltipBox
        title={tooltipDate.format(point.timestampMs)}
        rows={[
          {
            key: "value",
            label,
            color: point.changed ? color : QUIET_COLOR,
            value: formatValue(point.value),
          },
          ...(expected === undefined
            ? []
            : [
                {
                  key: "expected",
                  label: expectedLabel,
                  color: "transparent",
                  value: formatValue(expected),
                },
              ]),
        ]}
      />
    );
  };
  return (
    <ChartContainer
      className="aspect-auto h-full w-full"
      config={{ value: { label, color } }}
    >
      <BarChart
        data={points as ChangeBarPoint[]}
        margin={{ top: 0, right: 0, bottom: 0, left: 0 }}
        barCategoryGap="18%"
      >
        <XAxis
          dataKey="timestampMs"
          height={20}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={{ stroke: "var(--color-border)" }}
          minTickGap={CHART_MIN_TICK_GAP}
          tickFormatter={(value: number) => tickDate.format(value)}
        />
        <YAxis hide domain={[0, top]} />
        {range ? (
          <ReferenceArea
            x1={range[0]}
            x2={range[1]}
            fill={color}
            fillOpacity={0.1}
            strokeOpacity={0}
            // The last bar may end a fraction outside, which would drop it all.
            ifOverflow="hidden"
          />
        ) : null}
        <ChartTooltip
          cursor={{ fill: "var(--color-muted)", fillOpacity: 0.6 }}
          allowEscapeViewBox={{ x: false, y: true }}
          wrapperStyle={{ zIndex: 20 }}
          content={tooltip}
        />
        <Bar dataKey="value" name={label} isAnimationActive={false}>
          {points.map(({ timestampMs, changed }) => (
            <Cell key={timestampMs} fill={changed ? color : QUIET_COLOR} />
          ))}
        </Bar>
        {expected === undefined ? null : (
          <ReferenceLine
            y={expected}
            stroke="var(--color-muted-foreground)"
            strokeDasharray={CHART_COMPARISON_DASH}
          />
        )}
      </BarChart>
    </ChartContainer>
  );
});
