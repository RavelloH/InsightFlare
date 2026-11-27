import { useMemo } from "react";
import { MetricAreaChart } from "@insightflare/product-ui/charts";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Spinner } from "@insightflare/ui/spinner";
import { RiArrowDownLine, RiArrowUpLine } from "@remixicon/react";
import { queryOptions, useQuery } from "@tanstack/react-query";

import { useDashboardQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import type { DashboardCard } from "@/lib/custom-dashboards/contract/config";
import {
  changeTone,
  type DataDefinition,
  dataDefinition,
  relativeChange,
} from "@/lib/custom-dashboards/contract/definitions";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { effectiveBindingFilters } from "@/lib/custom-dashboards/query/effective-filters";
import {
  isTrafficDefinition,
  projectTraffic,
} from "@/lib/custom-dashboards/query/traffic";
import { fetchOverview } from "@/lib/dashboard/client/data";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import {
  durationFormat,
  intlLocale,
  numberFormat,
  percentFormatWithOneDecimal,
} from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { CardShell, type CardStatus } from "./card-shell";

const AREA_COLOR = "var(--color-chart-1)";
const COMPARISON_COLOR = "var(--color-chart-secondary-1)";

function siteOverviewQueryOptions(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  enabled: boolean,
) {
  return queryOptions({
    // Shared by every traffic card on the same source, window and filter.
    queryKey: [
      "custom-dashboard",
      "site-overview",
      siteId,
      window.from,
      window.to,
      window.interval,
      window.timeZone,
      filterQueryKey(filters),
    ],
    queryFn: ({ signal }) =>
      fetchOverview(siteId, window, filters, {
        includeChange: true,
        includeDetail: true,
        signal,
      }),
    enabled,
    staleTime: 60_000,
  });
}

export function formatDefinitionValue(
  locale: Locale,
  definition: DataDefinition | undefined,
  value: number,
): string {
  switch (definition?.unit) {
    case "ratio":
      return percentFormatWithOneDecimal(locale, value);
    case "duration-ms":
      return durationFormat(locale, value);
    case "decimal":
      return new Intl.NumberFormat(intlLocale(locale), {
        maximumFractionDigits: 2,
      }).format(value);
    default:
      return numberFormat(locale, Math.round(value));
  }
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
  const { window, filters, scopePreference, queryReady } = useDashboardQuery();
  const effective = binding
    ? effectiveBindingFilters(filters, scopePreference, binding.context)
    : null;
  const siteId =
    binding?.source.type === "site" ? binding.source.siteId : undefined;
  const supported = Boolean(
    siteId && definition && isTrafficDefinition(definitionId),
  );
  const query = useQuery(
    siteOverviewQueryOptions(
      siteId ?? "",
      window,
      effective?.ok ? effective.filters : filters,
      queryReady && supported && effective?.ok === true,
    ),
  );
  const series = useMemo(
    () => (query.data ? projectTraffic(definitionId, query.data) : null),
    [definitionId, query.data],
  );

  const label =
    card.title ||
    (copy.definitions as Record<string, string>)[definitionId] ||
    definitionId;
  const status: CardStatus = !supported
    ? "unsupported"
    : effective && !effective.ok
      ? "error"
      : query.isError
        ? "error"
        : query.isPending
          ? "loading"
          : series?.value === null || series === null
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
            showSparkline && "mt-auto h-10 pb-2",
          )}
        >
          {(showArea || showSparkline) && series ? (
            <MetricAreaChart
              points={series.points}
              color={AREA_COLOR}
              comparisonColor={COMPARISON_COLOR}
              locale={locale}
              timeZone={window.timeZone}
              interval={window.interval}
              label={label}
              formatValue={formatValue}
              animationKey={`${card.id}:${window.from}:${window.to}`}
            />
          ) : null}
        </div>
      </div>
    </CardShell>
  );
}
