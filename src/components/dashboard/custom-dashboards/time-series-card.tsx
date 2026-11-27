import { useMemo } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import { useQueries } from "@tanstack/react-query";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  XAxis,
  YAxis,
} from "recharts";

import type { DashboardCard } from "@/lib/custom-dashboards/contract/config";
import { dataDefinition } from "@/lib/custom-dashboards/contract/definitions";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  isTrafficDefinition,
  projectTraffic,
} from "@/lib/custom-dashboards/query/traffic";
import { shortDate, shortDateTime } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { siteOverviewQueryOptions, useBindingContext } from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import { formatDefinitionValue } from "./format";

/** Alternates the theme's green and complementary amber scales. */
export const SERIES_COLORS = [
  "var(--color-chart-3)",
  "var(--color-chart-secondary-3)",
  "var(--color-chart-5)",
  "var(--color-chart-secondary-5)",
  "var(--color-chart-1)",
  "var(--color-chart-secondary-1)",
  "var(--color-chart-4)",
  "var(--color-chart-secondary-4)",
];

export function TimeSeriesCard({
  card,
  size,
  locale,
  messages,
  sourceName,
}: {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly sourceName: (
    binding: DashboardCard["slots"][string]["bindings"][number],
  ) => string;
}) {
  const copy = messages.customDashboards;
  const slot = card.slots.series;
  const definitionId = slot?.type?.definitionId ?? "";
  const definition = dataDefinition(definitionId);
  const bindings = slot?.bindings ?? [];
  const contextFor = useBindingContext(bindings[0]);
  const contexts = bindings.map((binding) => contextFor(binding));
  const supported =
    isTrafficDefinition(definitionId) &&
    contexts.length > 0 &&
    contexts.every((context) => context.siteId);
  const results = useQueries({
    queries: contexts.map((context) =>
      siteOverviewQueryOptions(
        context.siteId ?? "",
        context.window,
        context.effective.ok
          ? context.effective.filters
          : { version: 1, root: null },
        supported && context.queryReady && context.effective.ok,
      ),
    ),
  });
  const window = contexts[0]?.window;
  const data = useMemo(() => {
    const rows = new Map<number, Record<string, number>>();
    results.forEach((result, index) => {
      const series = result.data
        ? projectTraffic(definitionId, result.data)
        : null;
      for (const point of series?.points ?? []) {
        const row = rows.get(point.timestampMs) ?? {
          timestampMs: point.timestampMs,
        };
        row[`s${index}`] = point.value;
        rows.set(point.timestampMs, row);
      }
    });
    return [...rows.values()].sort((a, b) => a.timestampMs - b.timestampMs);
  }, [definitionId, results]);

  const failed = results.some((result) => result.isError);
  const loading = results.some((result) => result.isPending);
  const status: CardStatus = !supported
    ? "unsupported"
    : contexts.some((context) => !context.effective.ok) || failed
      ? "error"
      : loading
        ? "loading"
        : data.length === 0
          ? "empty"
          : "ready";
  const label =
    card.title ||
    (copy.definitions as Record<string, string>)[definitionId] ||
    definitionId;
  const style = (card.visualization.options.style as string) ?? "line";
  const showAxes = size === "bigCube";
  const config = Object.fromEntries(
    bindings.map((binding, index) => [
      `s${index}`,
      {
        label: binding.label || sourceName(binding),
        color: SERIES_COLORS[index % SERIES_COLORS.length],
      },
    ]),
  );
  const formatValue = (value: number) =>
    formatDefinitionValue(locale, definition, value);
  const formatTick = (value: number) =>
    window?.interval === "hour" || window?.interval === "minute"
      ? shortDateTime(locale, value, window.timeZone)
      : shortDate(locale, value, window?.timeZone);
  const Chart =
    style === "bar" ? BarChart : style === "area" ? AreaChart : LineChart;

  return (
    <CardShell title={label} status={status} messages={messages}>
      {status === "ready" ? (
        <div className="flex h-full min-h-0 flex-col px-1 pb-2">
          {bindings.length > 1 ? (
            <div className="flex shrink-0 flex-wrap gap-x-3 gap-y-1 px-2 pb-1 text-[11px] text-muted-foreground">
              {bindings.map((binding, index) => (
                <span
                  key={binding.id}
                  className="inline-flex min-w-0 items-center gap-1"
                >
                  <span
                    className="size-2 shrink-0"
                    style={{
                      background: SERIES_COLORS[index % SERIES_COLORS.length],
                    }}
                  />
                  <span className="truncate">{config[`s${index}`]?.label}</span>
                </span>
              ))}
            </div>
          ) : null}
          <ChartContainer
            config={config}
            className="aspect-auto min-h-0 flex-1"
          >
            <Chart
              data={data}
              margin={{ top: 4, right: 8, left: 0, bottom: 0 }}
            >
              {/* Recharts finds axes by element type: no fragments here. */}
              {showAxes ? (
                <CartesianGrid vertical={false} strokeDasharray="3 3" />
              ) : null}
              <XAxis
                dataKey="timestampMs"
                hide={!showAxes}
                tickFormatter={formatTick}
                tickLine={false}
                axisLine={false}
                minTickGap={32}
                fontSize={11}
              />
              <YAxis
                hide={!showAxes}
                tickFormatter={formatValue}
                tickLine={false}
                axisLine={false}
                width={56}
                fontSize={11}
              />
              <ChartTooltip
                cursor={false}
                content={({ active, payload, label: timestamp }) =>
                  active && payload?.length ? (
                    <div className="grid min-w-36 gap-1 border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl">
                      <div className="font-medium">
                        {formatTick(Number(timestamp))}
                      </div>
                      {payload.map((entry) => (
                        <div
                          key={String(entry.dataKey)}
                          className="flex items-center justify-between gap-3"
                        >
                          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                            <span
                              className="size-2"
                              style={{ background: entry.color }}
                            />
                            {config[String(entry.dataKey)]?.label}
                          </span>
                          <span className="font-mono tabular-nums">
                            {formatValue(Number(entry.value))}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null
                }
              />
              {bindings.map((binding, index) => {
                const color = SERIES_COLORS[index % SERIES_COLORS.length];
                const key = `s${index}`;
                if (style === "bar")
                  return <Bar key={binding.id} dataKey={key} fill={color} />;
                if (style === "area")
                  return (
                    <Area
                      key={binding.id}
                      dataKey={key}
                      stroke={color}
                      fill={color}
                      fillOpacity={0.12}
                      type="linear"
                      isAnimationActive={false}
                    />
                  );
                return (
                  <Line
                    key={binding.id}
                    dataKey={key}
                    stroke={color}
                    dot={false}
                    strokeWidth={1.5}
                    type="linear"
                    isAnimationActive={false}
                  />
                );
              })}
            </Chart>
          </ChartContainer>
        </div>
      ) : null}
    </CardShell>
  );
}
