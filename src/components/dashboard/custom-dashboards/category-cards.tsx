import { type ReactNode, useMemo, useState } from "react";
import { DonutChart } from "@insightflare/product-ui/charts";
import { useQuery } from "@tanstack/react-query";

import type { DashboardCard } from "@/lib/custom-dashboards/contract/config";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  categoryMeasure,
  type CategorySeries,
  categoryShareBasis,
  categorySlices,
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

import {
  scheduleCardRead,
  siteCategoryQueryOptions,
  useBindingContext,
} from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import { CategoryLabel, useCategoryPresentation } from "./category-labels";
import { useCategoryFilterAction } from "./filter-action";
import { definitionLabel } from "./format";
import { SERIES_COLORS } from "./time-series-card";
import { useFitCount } from "./use-fit-count";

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
  const team = useQuery(
    teamDashboardQueryOptions({
      teamId: teamId ?? "",
      window: context.window,
      enabled: context.queryReady && teamSites && context.effective.ok,
      filters: context.effective.ok ? context.effective.filters : undefined,
      schedule: scheduleCardRead,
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
            query.data.totalViews,
          )
        : null,
    [definitionId, dimension, query.data],
  );
  if (teamSites) {
    const rows = teamSiteRows(team.data?.data, measure ?? "visitors");
    const status: CardStatus =
      !context.effective.ok || team.isError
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
        truncated: rows.length !== (team.data?.data.sites.length ?? 0),
      } satisfies CategorySeries,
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
  const { title, metric } = cardHeading(
    card,
    messages,
    definitionId,
    dimension,
  );
  return metric && title !== metric ? `${title} · ${metric}` : title;
}

/**
 * Auto-generated heading split like the analysis cards: the dimension is the
 * title and the measure sits at the end of the header. A custom title keeps
 * the measure as secondary text.
 */
export function cardHeading(
  card: DashboardCard,
  messages: AppMessages,
  definitionId: string,
  dimension: unknown,
): { title: string; metric: string } {
  const copy = messages.customDashboards;
  const metric = definitionLabel(
    copy.definitions as Record<string, string>,
    definitionId,
  );
  const dimensionLabel =
    typeof dimension === "string"
      ? ((copy.dimensions as Record<string, string>)[dimension] ?? dimension)
      : "";
  return { title: card.title || dimensionLabel || metric, metric };
}

/** Matches the analysis table row height. */
const RANKING_ROW_HEIGHT = 32;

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
  const [listRef, fit] = useFitCount<HTMLOListElement>(
    RANKING_ROW_HEIGHT,
    RANKING_ROWS[size],
  );
  const rows = series?.items.slice(0, fit) ?? [];
  const max = Math.max(1, ...rows.map((row) => row.value));
  const filterBy = useCategoryFilterAction(dimension);
  const present = useCategoryPresentation(dimension, locale, messages);
  const heading = cardHeading(card, messages, definitionId, dimension);
  return (
    <CardShell
      title={heading.title}
      meta={heading.metric}
      status={status}
      messages={messages}
    >
      <ol ref={listRef} className="h-full min-h-0 overflow-hidden px-2 pb-2">
        {status === "ready"
          ? rows.map((row) => {
              const presentation = present(row.label);
              return (
                <li
                  key={row.key}
                  style={{ height: RANKING_ROW_HEIGHT }}
                  className="border-b border-border/60 last:border-0"
                >
                  <CategoryButton
                    onSelect={
                      filterBy && row.key ? () => filterBy(row.key) : null
                    }
                    label={presentation.label}
                    className="relative flex h-full w-full items-center justify-between gap-3 px-2 text-xs"
                  >
                    <span
                      aria-hidden
                      className="absolute inset-y-1 left-0 bg-primary/10 transition-[width] duration-300"
                      style={{ width: `${(row.value / max) * 100}%` }}
                    />
                    <CategoryLabel
                      presentation={presentation}
                      className="relative"
                    />
                    <span className="relative shrink-0 font-mono tabular-nums text-muted-foreground">
                      {numberFormat(locale, row.value)}
                    </span>
                  </CategoryButton>
                </li>
              );
            })
          : null}
      </ol>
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
  const present = useCategoryPresentation(dimension, locale, messages);
  const data = useMemo(() => {
    return categorySlices(
      series,
      DONUT_SLICES,
      categoryShareBasis(series) === "all-views"
        ? copy.fullCategoryOther
        : copy.other,
    ).map((item, index) => ({
      ...item,
      presentation: item.synthetic
        ? { label: item.label, icon: null, mono: false }
        : present(item.label),
      color: SERIES_COLORS[index % SERIES_COLORS.length] as string,
    }));
  }, [copy.other, copy.fullCategoryOther, present, series]);
  const chartData = useMemo(
    () => data.map((slice) => ({ ...slice, label: slice.presentation.label })),
    [data],
  );
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const filterBy = useCategoryFilterAction(dimension);
  const heading = cardHeading(card, messages, definitionId, dimension);
  const valueLabel = definitionLabel(
    copy.definitions as Record<string, string>,
    definitionId,
  );
  const top = data[0];
  const ring = (
    <DonutChart
      data={chartData}
      locale={locale}
      valueLabel={valueLabel}
      innerRadius="68%"
      outerRadius="96%"
      highlightedKey={highlighted}
      onHighlightChange={setHighlighted}
      className="aspect-square h-full w-full"
    />
  );
  return (
    <CardShell
      title={heading.title}
      meta={heading.metric}
      status={status}
      messages={messages}
      note={
        status === "ready" && categoryShareBasis(series) === "returned-counts"
          ? copy.returnedCategoryShare
          : undefined
      }
    >
      {status === "ready" && size === "cube" ? (
        // No room for a legend: the ring names its largest slice and the
        // tooltip covers the rest.
        <div
          className="flex h-full min-h-0 items-center justify-center px-4 pb-4"
          style={{ containerType: "size" }}
        >
          <div
            className="relative aspect-square"
            style={{ width: "min(100cqw, 100cqh)" }}
          >
            {ring}
            {top ? (
              <div className="pointer-events-none absolute inset-[24%] flex flex-col items-center justify-center text-center">
                <span className="max-w-full truncate text-[11px] text-muted-foreground">
                  {top.presentation.label}
                </span>
                <span className="font-mono text-sm font-semibold tabular-nums">
                  {percentFormatWithOneDecimal(locale, top.share)}
                </span>
              </div>
            ) : null}
          </div>
        </div>
      ) : status === "ready" ? (
        <div
          className={cn(
            "flex h-full min-h-0 gap-4 px-4 pb-4",
            size === "tall" ? "flex-col" : "items-center",
          )}
          style={{ containerType: "size" }}
        >
          <div
            className="aspect-square shrink-0 self-center"
            style={{
              width:
                size === "tall" ? "min(100cqw, 55cqh)" : "min(48cqw, 100cqh)",
            }}
          >
            {ring}
          </div>
          <ul className="min-w-0 flex-1 self-center text-xs">
            {data.map((slice) => (
              <li
                key={slice.key}
                onMouseEnter={() => setHighlighted(slice.key)}
                onMouseLeave={() => setHighlighted(null)}
                className={cn(
                  "transition-opacity",
                  highlighted && highlighted !== slice.key && "opacity-50",
                )}
              >
                <CategoryButton
                  onSelect={
                    filterBy && !slice.synthetic
                      ? () => filterBy(slice.key)
                      : null
                  }
                  label={slice.presentation.label}
                  className="flex h-7 w-full items-center gap-2 px-1"
                >
                  <span
                    className="size-2 shrink-0"
                    style={{ background: slice.color }}
                  />
                  <CategoryLabel
                    presentation={slice.presentation}
                    className="flex-1"
                  />
                  <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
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
