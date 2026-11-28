import { MetricAreaChart } from "@insightflare/product-ui/charts";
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
  const { status, series } = useData(binding, slot?.type, {
    withSeries: trend !== "off",
    withReference: showComparison,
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
  const showArea = trend === "area" && status === "ready";
  const showSparkline = trend === "sparkline" && status === "ready";
  const change =
    showComparison && series
      ? relativeChange(series.value, series.reference)
      : null;
  const formatValue = present;
  const large = size === "bigCube";

  return (
    <CardShell
      title={label}
      status={status}
      messages={messages}
      loadingIndicator={false}
    >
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
            showSparkline && "mt-auto h-2/5 min-h-10 pb-3",
          )}
        >
          {(showArea || showSparkline) && series ? (
            <MetricAreaChart
              points={series.points}
              color={AREA_COLOR}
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
