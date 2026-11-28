import { type ReactNode, useMemo } from "react";
import { DonutChart } from "@insightflare/product-ui/charts";
import { useQuery } from "@tanstack/react-query";

import type { DashboardCard } from "@/lib/custom-dashboards/contract/config";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  categoryMeasure,
  type CategorySeries,
  isCategoryDimension,
  isTeamSiteDimension,
  projectCategory,
} from "@/lib/custom-dashboards/query/category";
import { teamSiteRows } from "@/lib/custom-dashboards/query/domains";
import {
  numberFormat,
  percentFormatWithOneDecimal,
} from "@/lib/dashboard/format";
import { teamDashboardQueryOptions } from "@/lib/dashboard/team-dashboard-query";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { siteCategoryQueryOptions, useBindingContext } from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import { useCategoryFilterAction } from "./filter-action";
import { definitionLabel } from "./format";
import { SERIES_COLORS } from "./time-series-card";

/**
 * A category that can filter the dashboard renders as a button; one that
 * cannot (unmapped dimension, "other", empty key) stays plain text.
 */
export function CategoryButton({
  onSelect,
  label,
  className,
  children,
}: {
  readonly onSelect: (() => void) | null;
  readonly label: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  if (!onSelect)
    return (
      <div className={className} title={label}>
        {children}
      </div>
    );
  return (
    <button
      type="button"
      className={cn(
        className,
        "cursor-pointer text-left hover:bg-muted/50 focus-visible:outline-1 focus-visible:outline-ring",
      )}
      title={label}
      onClick={onSelect}
    >
      {children}
    </button>
  );
}

/** Rows that fit each size without scrolling. */
const RANKING_ROWS: Record<CardSize, number> = {
  cube: 4,
  fat: 4,
  tall: 10,
  bigCube: 10,
};

export function useCategory(card: DashboardCard, slotId: string) {
  const slot = card.slots[slotId];
  const binding = slot?.bindings[0];
  const definitionId = slot?.type?.definitionId ?? "";
  const dimension = slot?.type?.semanticParams.dimension;
  const measure = categoryMeasure(definitionId);
  const context = useBindingContext(binding)();
  const teamId =
    binding?.source.type === "team" ? binding.source.teamId : undefined;
  const teamSites = Boolean(
    teamId && measure && isTeamSiteDimension(dimension),
  );
  // The team snapshot cannot apply filters: refuse rather than ignore them.
  const teamFilterConflict =
    teamSites &&
    context.effective.ok &&
    context.effective.filters.root !== null;
  const team = useQuery(
    teamDashboardQueryOptions({
      teamId: teamId ?? "",
      window: context.window,
      enabled: context.queryReady && teamSites && !teamFilterConflict,
    }),
  );
  const supported = Boolean(
    context.siteId && measure && isCategoryDimension(dimension),
  );
  const query = useQuery(
    siteCategoryQueryOptions(
      context.siteId ?? "",
      context.window,
      context.effective.ok
        ? context.effective.filters
        : { version: FILTER_DOCUMENT_VERSION, root: null },
      isCategoryDimension(dimension) ? dimension : "page.path",
      measure ?? "views",
      context.queryReady && supported && context.effective.ok,
      context.transport,
    ),
  );
  const series: CategorySeries | null = useMemo(
    () =>
      query.data && isCategoryDimension(dimension)
        ? projectCategory(
            dimension,
            definitionId,
            query.data.items,
            query.data.pagination.hasMore,
          )
        : null,
    [definitionId, dimension, query.data],
  );
  if (teamSites) {
    const rows = teamSiteRows(team.data?.data, measure ?? "visitors");
    const status: CardStatus = teamFilterConflict
      ? "filter-unsupported"
      : team.isError
        ? "error"
        : team.isPending
          ? "loading"
          : rows.length === 0
            ? "empty"
            : "ready";
    return {
      definitionId,
      dimension,
      series: {
        dimension: "site",
        items: rows.map((row) => ({
          key: row.key,
          label: row.label,
          value: row[measure ?? "visitors"],
        })),
        truncated: false,
      } as unknown as CategorySeries,
      status,
      raw: rows,
    };
  }
  const status: CardStatus = !supported
    ? "unsupported"
    : !context.effective.ok || query.isError
      ? "error"
      : query.isPending
        ? "loading"
        : !series || series.items.length === 0
          ? "empty"
          : "ready";
  return {
    definitionId,
    dimension,
    series,
    status,
    /** All measures per row, for tables. */
    raw: query.data?.items,
  };
}

export function cardTitle(
  card: DashboardCard,
  messages: AppMessages,
  definitionId: string,
  dimension: unknown,
): string {
  if (card.title) return card.title;
  const copy = messages.customDashboards;
  const metric = definitionLabel(
    copy.definitions as Record<string, string>,
    definitionId,
  );
  const dimensionLabel =
    typeof dimension === "string"
      ? ((copy.dimensions as Record<string, string>)[dimension] ?? dimension)
      : "";
  return dimensionLabel ? `${dimensionLabel} · ${metric}` : metric;
}

export function RankingCard({
  card,
  size,
  locale,
  messages,
}: {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const { definitionId, dimension, series, status } = useCategory(
    card,
    "items",
  );
  const rows = series?.items.slice(0, RANKING_ROWS[size]) ?? [];
  const max = Math.max(1, ...rows.map((row) => row.value));
  const filterBy = useCategoryFilterAction(dimension);
  return (
    <CardShell
      title={cardTitle(card, messages, definitionId, dimension)}
      status={status}
      messages={messages}
    >
      {status === "ready" ? (
        <ol className="flex h-full min-h-0 flex-col gap-px px-2 pb-2">
          {rows.map((row) => (
            <li key={row.key} className="flex min-h-0 flex-1">
              <CategoryButton
                onSelect={filterBy && row.key ? () => filterBy(row.key) : null}
                label={row.label}
                className="relative flex w-full items-center justify-between gap-2 px-1.5 text-xs"
              >
                <span
                  aria-hidden
                  className="absolute inset-y-0.5 left-0 bg-primary/10"
                  style={{ width: `${(row.value / max) * 100}%` }}
                />
                <span className="relative min-w-0 truncate">
                  {row.label || "—"}
                </span>
                <span className="relative shrink-0 font-mono tabular-nums text-muted-foreground">
                  {numberFormat(locale, row.value)}
                </span>
              </CategoryButton>
            </li>
          ))}
        </ol>
      ) : null}
    </CardShell>
  );
}

/** Up to this many slices; the rest is grouped as "other". */
const DONUT_SLICES = 6;

export function DonutCard({
  card,
  size,
  locale,
  messages,
}: {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const copy = messages.customDashboards;
  const { definitionId, dimension, series, status } = useCategory(
    card,
    "distribution",
  );
  const data = useMemo(() => {
    const items = series?.items ?? [];
    const total = items.reduce((sum, item) => sum + item.value, 0);
    if (total <= 0) return [];
    const head = items.slice(0, DONUT_SLICES);
    const rest = items.slice(DONUT_SLICES).reduce((s, i) => s + i.value, 0);
    // Truncated breakdowns have an unknown tail: keep shares relative to
    // the rows actually returned and label the remainder honestly.
    const slices =
      rest > 0
        ? [...head, { key: "__other", label: copy.other, value: rest }]
        : head;
    return slices.map((item, index) => ({
      key: item.key,
      label: item.label || "—",
      value: item.value,
      share: item.value / total,
      color: SERIES_COLORS[index % SERIES_COLORS.length] as string,
    }));
  }, [copy.other, series]);
  const filterBy = useCategoryFilterAction(dimension);
  return (
    <CardShell
      title={cardTitle(card, messages, definitionId, dimension)}
      status={status}
      messages={messages}
    >
      {status === "ready" && size === "cube" ? (
        // No room for a legend: the ring names its largest slice instead,
        // and the tooltip covers the rest.
        <div className="relative h-full min-h-0 px-3 pb-2">
          <DonutChart
            data={data}
            locale={locale}
            valueLabel={definitionLabel(
              copy.definitions as Record<string, string>,
              definitionId,
            )}
            innerRadius="66%"
            outerRadius="92%"
          />
          {data[0] ? (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-10 pb-2 text-center">
              <span className="max-w-full truncate text-xs text-muted-foreground">
                {data[0].label}
              </span>
              <span className="font-mono text-sm font-medium tabular-nums">
                {percentFormatWithOneDecimal(locale, data[0].share)}
              </span>
            </div>
          ) : null}
        </div>
      ) : status === "ready" ? (
        // The ring is as large as fits (at most 55% of the width), leaving
        // the legend readable in square and wide cards alike.
        <div
          className="flex h-full min-h-0 items-center gap-3 px-3 pb-2"
          style={{ containerType: "size" }}
        >
          <div
            className="aspect-square shrink-0"
            style={{ width: "min(55cqw, 100cqh)" }}
          >
            <DonutChart
              data={data}
              locale={locale}
              valueLabel={definitionLabel(
                copy.definitions as Record<string, string>,
                definitionId,
              )}
              innerRadius="58%"
              outerRadius="92%"
            />
          </div>
          <ul className="min-w-0 flex-1 space-y-1 text-xs">
            {data.map((slice) => (
              <li key={slice.key}>
                <CategoryButton
                  onSelect={
                    filterBy && slice.key !== "__other"
                      ? () => filterBy(slice.key)
                      : null
                  }
                  label={slice.label}
                  className="flex w-full items-center gap-1.5"
                >
                  <span
                    className="size-2 shrink-0"
                    style={{ background: slice.color }}
                  />
                  <span className="min-w-0 flex-1 truncate">{slice.label}</span>
                  <span className="font-mono tabular-nums text-muted-foreground">
                    {percentFormatWithOneDecimal(locale, slice.share)}
                  </span>
                </CategoryButton>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </CardShell>
  );
}
