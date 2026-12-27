import { memo, useMemo } from "react";
import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@insightflare/ui/chart";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  XAxis,
  YAxis,
} from "recharts";

import type { TypicalHour } from "@/lib/traffic-patterns/analysis";

import { hourLabel, type PatternFormats } from "./format";

/** The usual shape of a day, with today on top where it is that kind of day. */
export const TypicalDayChart = memo(function TypicalDayChart({
  typical,
  today,
  formats,
  locale,
  labels,
}: {
  readonly typical: readonly TypicalHour[];
  /** Full hours of today only; null on the other kind of day. */
  readonly today: readonly number[] | null;
  readonly formats: PatternFormats;
  readonly locale: string;
  readonly labels: { usual: string; range: string; today: string };
}) {
  const data = useMemo(
    () =>
      typical.map((hour, index) => ({
        hour: hourLabel(index),
        usual: Number(hour.middle.toFixed(1)),
        range: hour.low === null ? null : [hour.low, hour.high],
        today: today?.[index] ?? null,
      })),
    [today, typical],
  );
  const config = {
    usual: { label: labels.usual, color: "var(--muted-foreground)" },
    range: { label: labels.range, color: "var(--muted-foreground)" },
    today: { label: labels.today, color: "var(--primary)" },
  } satisfies ChartConfig;
  const banded = typical.some((hour) => hour.low !== null);
  return (
    <div className="space-y-3">
      <ChartContainer config={config} className="aspect-auto h-72 w-full">
        <ComposedChart data={data} margin={{ top: 8, right: 16, left: 0 }}>
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis
            dataKey="hour"
            tickLine={false}
            axisLine={false}
            ticks={["00:00", "06:00", "12:00", "18:00"]}
            interval={0}
          />
          <YAxis
            width={56}
            tickLine={false}
            axisLine={false}
            tickFormatter={(value: number) => formats.compact(value)}
          />
          <ChartTooltip content={<ChartTooltipContent locale={locale} />} />
          <Area
            type="linear"
            dataKey="range"
            stroke="none"
            fill="var(--color-range)"
            fillOpacity={0.18}
            isAnimationActive={false}
          />
          <Line
            type="linear"
            dataKey="usual"
            stroke="var(--color-usual)"
            strokeDasharray="4 3"
            strokeWidth={2}
            dot={false}
            isAnimationActive={false}
          />
          <Line
            type="linear"
            dataKey="today"
            stroke="var(--color-today)"
            strokeWidth={2.5}
            dot={false}
            isAnimationActive={false}
          />
        </ComposedChart>
      </ChartContainer>
      <div className="flex flex-wrap justify-center gap-4 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="w-4 border-t-2 border-dashed border-muted-foreground" />
          {labels.usual}
        </span>
        {banded ? (
          <span className="flex items-center gap-1.5">
            <span className="h-3 w-4 bg-muted-foreground/25" />
            {labels.range}
          </span>
        ) : null}
        {today ? (
          <span className="flex items-center gap-1.5">
            <span className="w-4 border-t-2 border-primary" />
            {labels.today}
          </span>
        ) : null}
      </div>
    </div>
  );
});
