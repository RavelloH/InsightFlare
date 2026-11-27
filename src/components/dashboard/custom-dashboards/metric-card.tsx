import { useMemo } from "react";
import { MetricAreaChart } from "@insightflare/product-ui/charts";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Spinner } from "@insightflare/ui/spinner";
import { RiArrowDownLine, RiArrowUpLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import type { DashboardCard } from "@/lib/custom-dashboards/contract/config";
import {
  changeTone,
  type DataDefinition,
  dataDefinition,
  relativeChange,
} from "@/lib/custom-dashboards/contract/definitions";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  isTrafficDefinition,
  projectTraffic,
} from "@/lib/custom-dashboards/query/traffic";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { siteOverviewQueryOptions, useBindingContext } from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import { definitionLabel, formatDefinitionValue } from "./format";

const AREA_COLOR = "var(--color-chart-1)";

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
  const Icon = change >= 0 ? RiArrowUpLine : RiArrowDownLine;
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
      <Icon className="size-3.5" aria-hidden />
      {`${Math.abs(change * 100).toFixed(1)}%`}
    </span>
  );
}

export function MetricCard({
  card,
  size,
  locale,
  messages,
  showComparison,
}: {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly showComparison: boolean;
}) {
  const copy = messages.customDashboards;
  const slot = card.slots.value;
  const binding = slot?.bindings[0];
  const definitionId = slot?.type?.definitionId ?? "";
  const definition = dataDefinition(definitionId);
  const context = useBindingContext(binding)();
  const supported = Boolean(
    context.siteId && definition && isTrafficDefinition(definitionId),
  );
  const query = useQuery(
    siteOverviewQueryOptions(
      context.siteId ?? "",
      context.window,
      context.effective.ok
        ? context.effective.filters
        : { version: FILTER_DOCUMENT_VERSION, root: null },
      context.queryReady && supported && context.effective.ok,
    ),
  );
  const series = useMemo(
    () => (query.data ? projectTraffic(definitionId, query.data) : null),
    [definitionId, query.data],
  );

  const label =
    card.title ||
    definitionLabel(copy.definitions as Record<string, string>, definitionId);
  const status: CardStatus = !supported
    ? "unsupported"
    : !context.effective.ok || query.isError
      ? "error"
      : query.isPending
        ? "loading"
        : series === null || series.value === null
          ? "empty"
          : "ready";
  const trend = (card.visualization.options.trend as string) ?? "area";
  const showArea = trend === "area" && status === "ready";
  const showSparkline = trend === "sparkline" && status === "ready";
  const change =
    showComparison && series
      ? relativeChange(series.value, series.reference)
      : null;
  const formatValue = (value: number) =>
    formatDefinitionValue(locale, definition, value);
  const large = size === "bigCube";

  return (
    <CardShell title={label} status={status} messages={messages}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="px-3">
          <AutoTransition
            transitionKey={status === "ready" ? "value" : "pending"}
            type="fade"
            duration={0.18}
            initial={false}
          >
            {status === "ready" && series?.value != null ? (
              <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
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
            showArea && "mt-2 flex-1",
            showSparkline && "mt-auto h-12 pb-2",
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
            />
          ) : null}
        </div>
      </div>
    </CardShell>
  );
}
