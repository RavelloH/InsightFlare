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
import { useHeaderComparison } from "./header-comparison";
import { HoverHint } from "./hover-hint";
import { KPI_AREA_COLOR, KPI_COMPARISON_COLOR } from "./palette";
import {
  performanceStatusColor,
  PerformanceStatusIcon,
  performanceStatusOf,
} from "./performance-status";
import { useScalarSeries } from "./scalar-data";

/** Green step 1 like the overview KPI area; its comparison takes gold step 1. */
const AREA_COLOR = KPI_AREA_COLOR;
const COMPARISON_COLOR = KPI_COMPARISON_COLOR;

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
    <HoverHint content={label}>
      <span
        className={cn(
          "inline-flex items-center gap-0.5 font-mono text-xs leading-none tabular-nums",
          tone === "positive" && "text-metric-positive",
          tone === "negative" && "text-metric-negative",
          tone === "neutral" && "text-muted-foreground",
        )}
      >
        {Icon ? <Icon className="size-3.5" aria-hidden /> : null}
        {formatSignedChange(change)}
      </span>
    </HoverHint>
  );
}

/**
 * This period against its reference as two bars, for tiles without a trend:
 * the reference uses the comparison amber, like the trend overlays.
 */
function ReferenceBars({
  value,
  reference,
  color,
  currentLabel,
  referenceLabel,
  formatValue,
}: {
  readonly value: number;
  readonly reference: number;
  readonly color: string;
  readonly currentLabel: string;
  readonly referenceLabel: string;
  readonly formatValue: (value: number) => string;
}) {
  const max = Math.max(Math.abs(value), Math.abs(reference)) || 1;
  const rows = [
    { key: "current", label: currentLabel, value, color },
    {
      key: "reference",
      label: referenceLabel,
      value: reference,
      color: COMPARISON_COLOR,
    },
  ];
  return (
    <div className="space-y-2.5 px-4 pb-4">
      {rows.map((row) => (
        <div key={row.key} className="space-y-1">
          <div className="flex items-baseline justify-between gap-2 text-xs">
            <span className="truncate text-muted-foreground">{row.label}</span>
            <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
              {formatValue(row.value)}
            </span>
          </div>
          <div className="h-1.5 bg-muted">
            <div
              className="h-full transition-[width] duration-300"
              style={{
                width: `${Math.max(2, (Math.abs(row.value) / max) * 100)}%`,
                background: row.color,
              }}
            />
          </div>
        </div>
      ))}
    </div>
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
  // Without a trend, the space below the value shows this period against the
  // reference, so every tile in a row carries a figure of similar weight.
  const showReferenceBars =
    status === "ready" &&
    !showArea &&
    !showSparkline &&
    series?.value != null &&
    series.reference != null &&
    withReference;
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
      {/* One frame for every metric tile: the value sits top-left at one
          size, so values line up across a row whatever fills the space
          below. */}
      <div className="flex h-full min-h-0 flex-col">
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
                    large ? "text-3xl" : "text-2xl",
                  )}
                >
                  {formatValue(series.value)}
                </span>
                <ChangeBadge
                  change={change}
                  definition={definition}
                  label={copy.comparedToPrevious}
                />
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
            showReferenceBars && "mt-auto",
          )}
        >
          {/* Trend, reference bars or nothing: the lower half cross-fades
              when what it shows changes (e.g. a comparison arriving). */}
          <AutoTransition
            transitionKey={
              showArea || showSparkline
                ? "trend"
                : showReferenceBars
                  ? "bars"
                  : "none"
            }
            type="fade"
            duration={0.18}
            initial={false}
            className="h-full"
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
                // The live tile charts the last 25 minutes by minute.
                interval={live ? "minute" : context.window.interval}
                label={label}
                formatValue={formatValue}
                animationKey={`${card.id}:${context.window.from}:${context.window.to}`}
                // Live visitors draw the realtime page's steps from zero.
                curve={live ? "step" : "linear"}
                valueDomain={
                  live || (definition?.unit === "count" && showArea)
                    ? "zero"
                    : "data"
                }
              />
            ) : showReferenceBars ? (
              <ReferenceBars
                value={series.value ?? 0}
                reference={series.reference ?? 0}
                color={trendColor}
                currentLabel={copy.card.currentPeriod}
                referenceLabel={
                  headerComparison.active
                    ? headerComparison.label
                    : messages.dashboardHeader.previousPeriod
                }
                formatValue={formatValue}
              />
            ) : (
              <span />
            )}
          </AutoTransition>
        </div>
      </div>
    </CardShell>
  );
}
