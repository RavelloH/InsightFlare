import { memo, useMemo } from "react";
import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@insightflare/ui/chart";
import { Bar, BarChart, XAxis } from "recharts";

import { hourLabel } from "./format";

const TICKS = Array.from({ length: 8 }, (_, index) => hourLabel(index * 3));

/** The hours of one day. */
export const DayHoursChart = memo(function DayHoursChart({
  values,
  label,
  locale,
}: {
  readonly values: readonly number[];
  readonly label: string;
  readonly locale: string;
}) {
  const data = useMemo(
    () => values.map((value, hour) => ({ hour: hourLabel(hour), value })),
    [values],
  );
  const config = {
    value: { label, color: "var(--primary)" },
  } satisfies ChartConfig;
  return (
    <ChartContainer config={config} className="aspect-auto h-28 w-full">
      <BarChart data={data} margin={{ left: 0, right: 0 }} barCategoryGap={1}>
        <XAxis
          dataKey="hour"
          tickLine={false}
          axisLine={false}
          ticks={TICKS}
          interval="preserveStartEnd"
        />
        <ChartTooltip content={<ChartTooltipContent locale={locale} />} />
        <Bar
          dataKey="value"
          fill="var(--color-value)"
          fillOpacity={0.4}
          isAnimationActive={false}
        />
      </BarChart>
    </ChartContainer>
  );
});
