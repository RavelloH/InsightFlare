import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@insightflare/ui/chart";
import { RiBarChartLine } from "@remixicon/react";
import { Bar, BarChart, XAxis, YAxis } from "recharts";

import type { SmartIndexDiagnostics } from "@/lib/edge/events/smart-index-diagnostics";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

export function SmartIndexActivity({
  locale,
  t,
  activity,
}: {
  locale: Locale;
  t: AppMessages["managementPages"]["smartIndex"];
  activity: SmartIndexDiagnostics["activity"] | undefined;
}) {
  const format = new Intl.DateTimeFormat(locale, {
    month: "numeric",
    day: "numeric",
    timeZone: "UTC",
  });
  const data = (activity ?? []).map((entry) => ({
    day: format.format(entry.day),
    rewritten: entry.rewritten,
    other: Math.max(0, entry.statements - entry.rewritten),
  }));
  const config = {
    rewritten: { label: t.trendRewritten, color: "var(--primary)" },
    other: { label: t.trendOther, color: "var(--muted-foreground)" },
  } satisfies ChartConfig;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="inline-flex items-center gap-2">
          <RiBarChartLine className="size-4" />
          {t.trendTitle}
        </CardTitle>
        <CardDescription>{t.trendDescription}</CardDescription>
      </CardHeader>
      <CardContent>
        {activity?.some((entry) => entry.statements > 0) ? (
          <ChartContainer config={config} className="aspect-auto h-48 w-full">
            <BarChart data={data} margin={{ left: 0, right: 0 }}>
              <XAxis dataKey="day" tickLine={false} axisLine={false} />
              <YAxis
                allowDecimals={false}
                tickLine={false}
                axisLine={false}
                width={48}
              />
              <ChartTooltip content={<ChartTooltipContent locale={locale} />} />
              <Bar
                dataKey="rewritten"
                stackId="statements"
                fill="var(--color-rewritten)"
                isAnimationActive={false}
              />
              <Bar
                dataKey="other"
                stackId="statements"
                fill="var(--color-other)"
                fillOpacity={0.3}
                isAnimationActive={false}
              />
            </BarChart>
          </ChartContainer>
        ) : (
          <p className="flex h-48 items-center justify-center text-sm text-muted-foreground">
            {activity ? t.noActivity : null}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
