import {
  Fragment,
  memo,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { AnimatedNumber } from "@insightflare/ui/animated-number";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Card, CardContent } from "@insightflare/ui/card";
import { Spinner } from "@insightflare/ui/spinner";
import { RiArrowDownLine, RiArrowUpLine } from "@remixicon/react";

import { MetricAreaChart, type MetricAreaPoint } from "../charts";
import type { ChartLocale, DashboardInterval } from "../charts/types";
import { cn } from "../utils/cn";

export const OVERVIEW_METRIC_KEYS = [
  "views",
  "visitors",
  "sessions",
  "bounceRate",
  "pagesPerSession",
  "avgDuration",
] as const;

export type OverviewMetricKey = (typeof OVERVIEW_METRIC_KEYS)[number];
export type OverviewMetricsLabels = Readonly<Record<OverviewMetricKey, string>>;

export interface OverviewMetricsViewItem {
  readonly key: OverviewMetricKey;
  readonly value: string;
  /** Stable only while updates come from the same verified realtime report. */
  readonly realtimeNumberKey?: string;
  readonly number?: number;
  readonly numberFormat?: Omit<Intl.NumberFormatOptions, "notation"> & {
    notation?: "compact" | "standard";
  };
  readonly valueNode?: ReactNode;
  readonly delta: number | null;
  readonly lowerIsBetter?: boolean;
  readonly trend: ReadonlyArray<MetricAreaPoint>;
  readonly comparisonTrend?: ReadonlyArray<MetricAreaPoint>;
  readonly formatTrendValue: (value: number) => string;
}

export interface OverviewMetricsViewProps {
  readonly items: ReadonlyArray<OverviewMetricsViewItem>;
  readonly labels: OverviewMetricsLabels;
  readonly loading: boolean;
  /** Changes only for ordinary report selection changes, not live facts. */
  readonly reportKey?: string;
  readonly locale: ChartLocale;
  readonly timeZone: string;
  readonly interval: DashboardInterval;
  readonly animationKey: string;
  readonly comparisonLabel?: string;
}

const METRIC_AREA_COLOR = "var(--color-chart-1)";
const COMPARISON_AREA_COLOR = "var(--color-chart-secondary-1)";

function metricCellBorderClasses(index: number): string {
  // Mobile (1-col): top border for all except first
  const mobileHasTop = index >= 1;
  // md (2-col): left border on odd indices, top border for row 2+
  const mdHasLeft = index % 2 !== 0;
  const mdHasTop = index >= 2;
  // lg (3-col): left border on col 2/3, top border for row 2+
  const lgHasLeft = index % 3 !== 0;
  const lgHasTop = index >= 3;

  return cn(
    mobileHasTop ? "border-t" : "",
    // md (2-col): reset mobile top for row 2+, apply left + top
    mdHasTop ? "md:border-t" : "md:border-t-0",
    mdHasLeft ? "md:border-l" : "md:border-l-0",
    // lg (3-col): override md borders
    lgHasTop ? "lg:border-t" : "lg:border-t-0",
    lgHasLeft ? "lg:border-l" : "lg:border-l-0",
  );
}

function changeRateClass(value: number, lowerIsBetter: boolean): string {
  const isImprovement = lowerIsBetter ? value <= 0 : value >= 0;
  return isImprovement ? "text-metric-positive" : "text-metric-negative";
}

const ChangeRateInline = memo(function ChangeRateInline({
  value,
  lowerIsBetter = false,
  realtime = false,
}: {
  value: number | null;
  lowerIsBetter?: boolean;
  realtime?: boolean;
}) {
  if (value === null) return null;
  const Icon = value >= 0 ? RiArrowUpLine : RiArrowDownLine;
  return (
    <span
      data-change-rate={`${value >= 0 ? "+" : ""}${value.toFixed(1)}%`}
      className={`inline-flex h-3.5 shrink-0 items-end gap-0.5 font-mono text-xs leading-none ${changeRateClass(value, lowerIsBetter)}`}
    >
      <Icon className="size-3.5" />
      <span className="inline-flex h-3 items-center">
        {realtime ? (
          <AnimatedNumber
            value={value === 0 ? 0 : Number(value.toFixed(1))}
            locales="en-US"
            format={{
              signDisplay: "always",
              useGrouping: false,
              minimumFractionDigits: 1,
              maximumFractionDigits: 1,
            }}
            suffix="%"
            continuous
          />
        ) : (
          `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`
        )}
      </span>
    </span>
  );
});

const METRIC_LOADING_MIN_MS = 320;

/** One shared presentation gate for the six metric rows. Cached report
 * changes can skip React Query's fetching render entirely; a report key
 * change still gets a bounded loading phase. A newer selection cancels
 * the prior timer. Never wait for animation completion to reveal values. */
function useMetricLoadingPhase(requestedLoading: boolean, reportKey?: string) {
  const [settledKey, setSettledKey] = useState(reportKey);
  const [holding, setHolding] = useState(requestedLoading);
  const startedAt = useRef<number | null>(null);
  const changed = settledKey !== reportKey;
  useEffect(() => {
    if (requestedLoading || changed) {
      startedAt.current ??= Date.now();
      setHolding(true);
    }
    if (requestedLoading || startedAt.current === null) return;
    const remaining = Math.max(
      0,
      METRIC_LOADING_MIN_MS - (Date.now() - startedAt.current),
    );
    const finish = () => {
      startedAt.current = null;
      setSettledKey(reportKey);
      setHolding(false);
    };
    const timer = setTimeout(finish, remaining);
    return () => clearTimeout(timer);
  }, [requestedLoading, changed, reportKey]);
  return requestedLoading || changed || holding;
}
export function OverviewMetricsView({
  items,
  labels,
  loading: requestedLoading,
  reportKey,
  locale,
  timeZone,
  interval,
  animationKey,
  comparisonLabel,
}: OverviewMetricsViewProps) {
  const loading = useMetricLoadingPhase(requestedLoading, reportKey);
  return (
    <Card className="gap-0 py-0">
      <CardContent className="px-0">
        <section
          className={cn(
            "grid content-start grid-cols-1 md:grid-cols-2 lg:grid-cols-3",
            // Each metric reserves 5rem (label, margin, value, padding).
            // Reserve all six cells even while streaming the initial HTML.
            items.length === 6 &&
              "min-h-[calc(30rem_+_5px)] md:min-h-[calc(15rem_+_2px)] lg:min-h-[calc(10rem_+_1px)]",
          )}
        >
          {items.map((item, index) => {
            const label = labels[item.key];
            const hasDelta =
              typeof item.delta === "number" && Number.isFinite(item.delta);
            const effectiveDelta = hasDelta ? (item.delta ?? 0) : null;
            const realtime = !loading && item.realtimeNumberKey !== undefined;
            // Loading is the only outer presence transition. Switching the
            // number renderer or replacing a realtime baseline is immediate.
            // Key just the numeric subtree so a new baseline cannot roll
            // digits from the preceding report.
            const numberKey = realtime
              ? "live:" + item.realtimeNumberKey
              : "static";

            return (
              <div
                key={item.key}
                id={`overview-metric-${item.key}`}
                className={metricCellBorderClasses(index)}
              >
                <div className="relative min-h-20">
                  <div className="absolute inset-y-0 right-0 w-1/2 min-w-0">
                    <MetricAreaChart
                      points={item.trend}
                      color={METRIC_AREA_COLOR}
                      locale={locale}
                      timeZone={timeZone}
                      interval={interval}
                      label={label}
                      formatValue={item.formatTrendValue}
                      animationKey={animationKey}
                      comparisonPoints={item.comparisonTrend}
                      comparisonColor={COMPARISON_AREA_COLOR}
                      comparisonLabel={comparisonLabel}
                    />
                  </div>
                  <div className="pointer-events-none relative z-10 flex min-h-20 min-w-0 flex-col justify-between p-3">
                    <p className="truncate text-xs text-muted-foreground mb-4">
                      {label}
                    </p>
                    {/* Reserve the same line box from SSR through hydration.
                        Only opacity changes; there is no measured height. */}
                    <div
                      data-slot="overview-metric-line"
                      className="relative h-6 shrink-0"
                    >
                      <AutoTransition
                        initial
                        transitionKey={loading ? "loading" : "value"}
                        presenceMode="sync"
                        duration={0.15}
                        className="absolute inset-0 flex items-center"
                      >
                        {loading ? (
                          <div
                            key="loading"
                            data-slot="overview-metric-loading"
                            className="flex h-6 items-center"
                          >
                            <Spinner className="size-5" />
                          </div>
                        ) : (
                          <p
                            key="value"
                            data-overview-number-mode={
                              realtime ? "realtime" : "static"
                            }
                            className="flex h-6 items-end gap-1.5 font-mono text-2xl font-semibold leading-none tracking-tight"
                          >
                            <Fragment key={numberKey}>
                              {/* NumberFlow adds vertical mask padding. Keep the
                                  metric's original 24px line box, and apply the
                                  outer gap only between the value and delta. */}
                              <span
                                data-slot="overview-metric-value"
                                className="inline-flex h-6 shrink-0 items-center gap-0 whitespace-pre"
                              >
                                {realtime
                                  ? (item.valueNode ??
                                    (typeof item.number === "number" ? (
                                      <AnimatedNumber
                                        value={item.number}
                                        locales={locale}
                                        format={item.numberFormat}
                                        continuous
                                      />
                                    ) : (
                                      item.value
                                    )))
                                  : item.value}
                              </span>
                              <ChangeRateInline
                                value={effectiveDelta}
                                lowerIsBetter={item.lowerIsBetter}
                                realtime={realtime}
                              />
                            </Fragment>
                          </p>
                        )}
                      </AutoTransition>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </section>
      </CardContent>
    </Card>
  );
}
