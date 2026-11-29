import { useId } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceArea,
  XAxis,
  YAxis,
} from "recharts";

import { CALCULATED_DEFINITION_ID } from "@/lib/custom-dashboards/calc/formula";
import type { DashboardCard } from "@/lib/custom-dashboards/contract/config";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { shortDate, shortDateTime } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { useCalculatedSeries } from "./calc-data";
import { useBindingContext, useGoalName, withGoalName } from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import { COMPARISON_COLOR, useHeaderComparison } from "./header-comparison";
import { useValuePresentation } from "./metric-card";
import { sourceColors } from "./palette";
import { performanceBands, performanceStatusColor } from "./performance-status";
import { useScalarSeries } from "./scalar-data";

export function TimeSeriesCard({
  card,
  size,
  locale,
  messages,
  sourceName,
  unavailableSources = [],
}: {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly unavailableSources?: readonly string[];
  readonly sourceName: (
    binding: DashboardCard["slots"][string]["bindings"][number],
  ) => string;
}) {
  const copy = messages.customDashboards;
  const slot = card.slots.series;
  const definitionId = slot?.type?.definitionId ?? "";
  const bindings = slot?.bindings ?? [];
  // The renderer remounts this card when it switches to or from a
  // calculation, so the chosen hook is stable for this instance.
  const useData =
    definitionId === CALCULATED_DEFINITION_ID
      ? useCalculatedSeries
      : useScalarSeries;
  const window = useBindingContext(bindings[0])().window;
  const headerComparison = useHeaderComparison(messages);
  // Bindings are stable while mounted: the renderer keys this card by the
  // binding count, so this loop keeps a fixed hook order.
  const results = bindings.map((binding) =>
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useData(binding, slot?.type, {
      withSeries: true,
      withReference: headerComparison.active,
    }),
  );
  const compared = results.some(
    (result) => (result.series?.comparisonPoints?.length ?? 0) > 0,
  );
  const data = (() => {
    const rows = new Map<number, Record<string, number>>();
    results.forEach((result, index) => {
      const points = result.series?.points ?? [];
      // The comparison period lines up bucket by bucket with the current one.
      const comparisonPoints = result.series?.comparisonPoints ?? [];
      points.forEach((point, position) => {
        const row = rows.get(point.timestampMs) ?? {
          timestampMs: point.timestampMs,
        };
        row[`s${index}`] = point.value;
        const comparison = comparisonPoints[position];
        if (comparison) row[`c${index}`] = comparison.value;
        rows.set(point.timestampMs, row);
      });
    });
    return [...rows.values()].sort((a, b) => a.timestampMs - b.timestampMs);
  })();

  const status: CardStatus =
    results.length === 0 || results.some((r) => r.status === "unsupported")
      ? "unsupported"
      : results.some((r) => r.status === "filter-unsupported")
        ? "filter-unsupported"
        : results.some((r) => r.status === "error")
          ? "error"
          : results.some((r) => r.status === "realtime-limited")
            ? "realtime-limited"
            : results.some((r) => r.status === "loading")
              ? "loading"
              : data.length === 0
                ? "empty"
                : "ready";
  const goalName = useGoalName(slot?.bindings[0], definitionId);
  const label =
    card.title ||
    withGoalName(
      (copy.definitions as Record<string, string>)[definitionId] ||
        definitionId,
      goalName,
    );
  const style = (card.visualization.options.style as string) ?? "line";
  const colors = sourceColors(bindings.length);
  const showAxes = size === "bigCube";
  // A single series compares in amber, like the analysis pages; several
  // sources keep their own colour, dashed.
  const comparisonColor = (index: number) =>
    bindings.length > 1 ? colors[index % colors.length] : COMPARISON_COLOR;
  const config = Object.fromEntries(
    bindings.flatMap((binding, index) => {
      const name = binding.label || sourceName(binding);
      return [
        [`s${index}`, { label: name, color: colors[index % colors.length] }],
        [
          `c${index}`,
          {
            label:
              bindings.length > 1
                ? `${name} · ${headerComparison.label}`
                : headerComparison.label,
            color: comparisonColor(index),
          },
        ],
      ];
    }),
  );
  const gradientId = useId().replace(/:/g, "");
  const { definition, formatValue } = useValuePresentation(
    definitionId,
    slot?.type,
    locale,
  );
  const formatTick = (value: number) =>
    window?.interval === "hour" || window?.interval === "minute"
      ? shortDateTime(locale, value, window.timeZone)
      : shortDate(locale, value, window?.timeZone);
  // Comparison lines overlay any style, so the chart composes bars, areas
  // and lines.
  const Chart = ComposedChart;
  // Counts read from zero; rates, durations and latencies fit their range so
  // movement stays visible (bars always need a zero baseline).
  const fitDomain = style !== "bar" && definition?.unit !== "count";
  const domain = ((): [number, number] | [number, "auto"] => {
    if (!fitDomain) return [0, "auto"];
    const values = data.flatMap((row) =>
      Object.entries(row)
        .filter(([key]) => key !== "timestampMs")
        .map(([, value]) => value),
    );
    if (!values.length) return [0, "auto"];
    const min = Math.min(...values);
    const max = Math.max(...values);
    // Same rule as the metric tiles: at least a quarter of the peak as range.
    const span = Math.max(max - min, Math.abs(max) * 0.25) || 1;
    const slack = (span - (max - min)) / 2;
    return [Math.max(0, min - slack - span * 0.2), max + slack + span * 0.1];
  })();
  const bands = performanceBands(definitionId);
  const legendItems = [
    ...(bindings.length > 1
      ? bindings.map((binding, index) => ({
          key: binding.id,
          color: colors[index % colors.length],
          label: config[`s${index}`]?.label,
          dashed: false,
        }))
      : []),
    ...(compared
      ? bindings.length > 1
        ? [
            {
              key: "comparison",
              color: "var(--color-muted-foreground)",
              label: headerComparison.label,
              dashed: true,
            },
          ]
        : [
            {
              key: "current",
              color: colors[0],
              label: config.s0?.label,
              dashed: false,
            },
            {
              key: "comparison",
              color: COMPARISON_COLOR,
              label: headerComparison.label,
              dashed: true,
            },
          ]
      : []),
  ];
  const legend = legendItems.length ? (
    <div className="flex shrink-0 flex-wrap justify-center gap-x-4 gap-y-1 px-2 pt-2 text-xs text-muted-foreground">
      {legendItems.map((item) => (
        <span
          key={item.key}
          className="inline-flex min-w-0 items-center gap-1.5"
        >
          <span
            className="shrink-0"
            style={
              item.dashed
                ? {
                    width: 10,
                    borderTop: `2px dashed ${item.color}`,
                  }
                : { width: 8, height: 8, background: item.color }
            }
          />
          <span className="truncate">{item.label}</span>
        </span>
      ))}
    </div>
  ) : null;

  return (
    <CardShell
      title={label}
      status={status}
      messages={messages}
      note={
        unavailableSources.length
          ? `${copy.card.unavailable}: ${unavailableSources.join(", ")}`
          : undefined
      }
    >
      {status === "ready" ? (
        <div className="flex h-full min-h-0 flex-col px-2 pb-3">
          <ChartContainer
            config={config}
            className="aspect-auto min-h-0 flex-1"
          >
            <Chart
              data={data}
              margin={{ top: 4, right: 12, left: showAxes ? 0 : 12, bottom: 0 }}
            >
              <defs>
                {bindings.map((binding, index) => (
                  <linearGradient
                    key={binding.id}
                    id={`${gradientId}-${index}`}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop
                      offset="0%"
                      stopColor={colors[index % colors.length]}
                      stopOpacity={bindings.length > 1 ? 0.2 : 0.36}
                    />
                    <stop
                      offset="100%"
                      stopColor={colors[index % colors.length]}
                      stopOpacity={0.02}
                    />
                  </linearGradient>
                ))}
              </defs>
              {/* Recharts finds axes by element type: no fragments here. */}
              {showAxes ? (
                <CartesianGrid
                  vertical={false}
                  strokeDasharray="3 3"
                  stroke="var(--color-border)"
                />
              ) : null}
              <XAxis
                dataKey="timestampMs"
                hide={!showAxes}
                tickFormatter={formatTick}
                tickLine={false}
                axisLine={false}
                minTickGap={32}
                fontSize={11}
                tick={{ fill: "var(--color-muted-foreground)" }}
              />
              <YAxis
                hide={!showAxes}
                domain={domain}
                tick={{ fill: "var(--color-muted-foreground)" }}
                // Recharts wraps tick text at spaces ("2.80 s"); keep units
                // on the same line.
                tickFormatter={(value: number) =>
                  formatValue(value).replace(/ /g, " ")
                }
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
              {/* Web Vitals: the performance trend's rating bands. */}
              {bands.map((band) => (
                <ReferenceArea
                  key={band.status}
                  y1={band.from}
                  y2={band.to ?? undefined}
                  ifOverflow="hidden"
                  fill={performanceStatusColor(band.status)}
                  fillOpacity={0.08}
                  stroke="none"
                />
              ))}
              {bindings.map((binding, index) => {
                const color = colors[index % colors.length];
                const key = `s${index}`;
                if (style === "bar")
                  return (
                    <Bar
                      key={binding.id}
                      dataKey={key}
                      fill={color}
                      // Short ranges get the overview's broad columns, long
                      // ranges stay readable.
                      maxBarSize={48}
                      isAnimationActive
                      animationDuration={280}
                    />
                  );
                if (style === "area")
                  return (
                    <Area
                      key={binding.id}
                      dataKey={key}
                      stroke={color}
                      strokeWidth={1.5}
                      fill={`url(#${gradientId}-${index})`}
                      type="linear"
                      isAnimationActive
                      animationDuration={280}
                      activeDot={{ r: 2, stroke: color, fill: color }}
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
                    isAnimationActive
                    animationDuration={280}
                    activeDot={{ r: 2, stroke: color, fill: color }}
                  />
                );
              })}
              {compared
                ? bindings.map((binding, index) => {
                    const color = comparisonColor(index);
                    return (
                      <Line
                        key={`${binding.id}-comparison`}
                        dataKey={`c${index}`}
                        stroke={color}
                        strokeDasharray="4 3"
                        dot={false}
                        strokeWidth={1.5}
                        type="linear"
                        connectNulls
                        isAnimationActive
                        animationDuration={280}
                        activeDot={{ r: 2, stroke: color, fill: color }}
                      />
                    );
                  })
                : null}
            </Chart>
          </ChartContainer>
          {legend}
        </div>
      ) : null}
    </CardShell>
  );
}
