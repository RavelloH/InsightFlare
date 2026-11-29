import { MetricAreaChart } from "@insightflare/product-ui/charts";
import { RealtimeStatusDot } from "@insightflare/product-ui/realtime";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Spinner } from "@insightflare/ui/spinner";
import { RiArrowDownLine, RiArrowUpLine } from "@remixicon/react";

import { CALCULATED_DEFINITION_ID } from "@/lib/custom-dashboards/calc/formula";
import type {
  DashboardCard,
  SlotType,
} from "@/lib/custom-dashboards/contract/config";
import {
  changeTone,
  type DataDefinition,
  dataDefinition,
  isFlatChange,
  relativeChange,
} from "@/lib/custom-dashboards/contract/definitions";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import {
  calculatedParams,
  formatCalculated,
  useCalculatedSeries,
} from "./calc-data";
import { useBindingContext, useGoalName, withGoalName } from "./card-data";
import { CardShell } from "./card-shell";
import { definitionLabel, formatDefinitionValue } from "./format";
import { COMPARISON_COLOR, useHeaderComparison } from "./header-comparison";
import {
  performanceStatusColor,
  PerformanceStatusIcon,
  performanceStatusOf,
} from "./performance-status";
import { useScalarSeries } from "./scalar-data";

const AREA_COLOR = "var(--color-chart-1)";

/** Signed percentage like the overview metric grid ("+3.2%", "-1.4%"). */
export function formatSignedChange(change: number): string {
  if (isFlatChange(change)) return "0.0%";
  const percent = change * 100;
  return `${percent > 0 ? "+" : ""}${percent.toFixed(1)}%`;
}

function ChangeBadge({
  change,
  definition,
  label,
}: {
  change: number | null;
  definition: DataDefinition | undefined;
  label: string;
}) {
  if (change === null) return null;
  const tone = changeTone(change, definition?.polarity ?? "neutral");
  const Icon = isFlatChange(change)
    ? null
    : change > 0
      ? RiArrowUpLine
      : RiArrowDownLine;
  return (
    <span
      title={label}
      className={cn(
        "inline-flex items-center gap-0.5 font-mono text-xs leading-none tabular-nums",
        tone === "positive" && "text-emerald-600",
        tone === "negative" && "text-rose-600",
        tone === "neutral" && "text-muted-foreground",
      )}
    >
      {Icon ? <Icon className="size-3.5" aria-hidden /> : null}
      {formatSignedChange(change)}
    </span>
  );
}

interface MetricCardProps {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly showComparison: boolean;
}

/** Picks the data hook; remounts when switching so hook order is fixed. */
export function MetricCard(props: MetricCardProps) {
  const calculated =
    props.card.slots.value?.type?.definitionId === CALCULATED_DEFINITION_ID;
  return (
    <MetricCardBody
      key={calculated ? "calculated" : "plain"}
      {...props}
      useData={calculated ? useCalculatedSeries : useScalarSeries}
    />
  );
}

/** Formatting and polarity for both plain and calculated definitions. */
export function useValuePresentation(
  definitionId: string,
  type: SlotType | null | undefined,
  locale: Locale,
) {
  const calculated = definitionId === CALCULATED_DEFINITION_ID;
  const params = calculated ? calculatedParams(type) : null;
  const definition: DataDefinition | undefined = calculated
    ? params
      ? ({
          ...dataDefinition(definitionId),
          polarity: params.polarity,
        } as DataDefinition)
      : undefined
    : dataDefinition(definitionId);
  const formatValue = (value: number) =>
    calculated
      ? formatCalculated(locale, params, value)
      : formatDefinitionValue(locale, definition, value);
  return { definition, formatValue };
}

function MetricCardBody({
  card,
  size,
  locale,
  messages,
  showComparison,
  useData,
}: MetricCardProps & { readonly useData: typeof useScalarSeries }) {
  const copy = messages.customDashboards;
  const slot = card.slots.value;
  const binding = slot?.bindings[0];
  const definitionId = slot?.type?.definitionId ?? "";
  const trend = (card.visualization.options.trend as string) ?? "area";
  // The header Compare control always shows a change, whatever the
  // dashboard's saved default.
  const headerComparison = useHeaderComparison(messages);
  const withReference = showComparison || headerComparison.active;
  const { status, series } = useData(binding, slot?.type, {
    withSeries: trend !== "off",
    withReference,
  });
  const context = useBindingContext(binding)();
  const { definition, formatValue: present } = useValuePresentation(
    definitionId,
    slot?.type,
    locale,
  );

  const goalName = useGoalName(binding, definitionId);
  const label =
    card.title ||
    withGoalName(
      definitionLabel(copy.definitions as Record<string, string>, definitionId),
      goalName,
    );
  // Measures without a time series (e.g. visitors with events, realtime)
  // show no trend rather than a flat zero line.
  const hasTrend = (series?.points.length ?? 0) > 1;
  const showArea = trend === "area" && status === "ready" && hasTrend;
  const showSparkline = trend === "sparkline" && status === "ready" && hasTrend;
  const live = definitionId === "realtime.active-visitors";
  const numberOnly =
    trend === "off" || (status === "ready" && !hasTrend) || live;
  const change =
    withReference && series
      ? relativeChange(series.value, series.reference)
      : null;
  const comparisonPoints =
    headerComparison.active && series?.comparisonPoints?.length
      ? series.comparisonPoints
      : undefined;
  const formatValue = present;
  const large = size === "bigCube";
  // Web Vitals read like the performance page: rated value, rated colour.
  const rating =
    status === "ready"
      ? performanceStatusOf(definitionId, series?.value ?? null)
      : null;
  const trendColor = rating ? performanceStatusColor(rating) : AREA_COLOR;

  return (
    <CardShell
      title={label}
      status={status}
      messages={messages}
      loadingIndicator={false}
    >
      <div
        className={cn(
          "@container/metric flex h-full min-h-0 flex-col",
          // A number without a trend is the whole tile: centred in the body
          // (offset by the header height) instead of leaving a blank lower
          // half.
          numberOnly && "justify-center pb-10",
        )}
      >
        <div className="px-4">
          <AutoTransition
            transitionKey={status === "ready" ? "value" : "pending"}
            type="fade"
            duration={0.18}
            initial={false}
          >
            {status === "ready" && series?.value != null ? (
              <p className="flex flex-wrap items-end gap-x-1.5 gap-y-1">
                <span
                  className={cn(
                    "font-mono font-semibold leading-none tracking-tight tabular-nums",
                    numberOnly
                      ? large
                        ? "text-4xl @[20rem]/metric:text-5xl"
                        : "text-3xl @[13rem]/metric:text-4xl"
                      : large
                        ? "text-3xl"
                        : "text-2xl",
                  )}
                >
                  {formatValue(series.value)}
                </span>
                {change !== null ? (
                  <span
                    className={cn(
                      "inline-flex",
                      // Same place whatever the number's width: its own line
                      // under a large figure, beside a compact one.
                      numberOnly && "order-last basis-full pt-1",
                    )}
                  >
                    <ChangeBadge
                      change={change}
                      definition={definition}
                      label={copy.comparedToPrevious}
                    />
                  </span>
                ) : null}
                {rating ? (
                  <PerformanceStatusIcon
                    status={rating}
                    messages={messages}
                    className="ml-auto self-center"
                  />
                ) : null}
                {live ? (
                  // Only ready while the realtime channel is connected.
                  <span className="ml-auto self-center">
                    <RealtimeStatusDot status="connected" />
                  </span>
                ) : null}
              </p>
            ) : status === "loading" ? (
              // The overview metric tiles show a spinner, not a skeleton.
              <span className="inline-flex h-7 items-center">
                <Spinner className="size-5" />
              </span>
            ) : (
              <span className="block h-7" />
            )}
          </AutoTransition>
        </div>
        <div
          className={cn(
            "min-h-0",
            showArea && "mt-3 flex-1",
            // The sparkline fits its own range and fills the space below the
            // value, so a tile never has an empty band above a flat line.
            // Flush with the card's bottom edge, like the area trend.
            showSparkline && "mt-3 min-h-10 flex-1",
          )}
        >
          {(showArea || showSparkline) && series ? (
            <MetricAreaChart
              points={series.points}
              color={trendColor}
              comparisonPoints={comparisonPoints}
              comparisonColor={COMPARISON_COLOR}
              comparisonLabel={headerComparison.label}
              edgeFade={false}
              locale={locale}
              timeZone={context.window.timeZone}
              interval={context.window.interval}
              label={label}
              formatValue={formatValue}
              animationKey={`${card.id}:${context.window.from}:${context.window.to}`}
              valueDomain={
                definition?.unit === "count" && showArea ? "zero" : "data"
              }
            />
          ) : null}
        </div>
      </div>
    </CardShell>
  );
}
