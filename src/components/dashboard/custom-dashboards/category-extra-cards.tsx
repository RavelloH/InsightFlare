import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";

import type { DashboardCard } from "@/lib/custom-dashboards/contract/config";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  categoryMeasure,
  categoryShareBasis,
  categorySlices,
  isCategoryDimension,
  projectCategory,
} from "@/lib/custom-dashboards/query/category";
import {
  numberFormat,
  percentFormatWithOneDecimal,
} from "@/lib/dashboard/format";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import {
  useDashboardRefreshSnapshot,
  withRefreshPlaceholder,
} from "./auto-refresh-state";
import { siteCategoryQueryOptions, useBindingContext } from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import {
  cardHeading,
  CategoryButton,
  dimensionTitle,
  useCategory,
} from "./category-cards";
import { CategoryLabel, useCategoryPresentation } from "./category-labels";
import { CategoryTable, categoryTableState } from "./category-table";
import { useCategoryFilterAction } from "./filter-action";
import { HoverHint } from "./hover-hint";
import { distributionColor, MAX_NAMED_SLICES, sourceColors } from "./palette";
import type { SourceCatalog } from "./source-catalog";
import { useFitCount } from "./use-fit-count";

interface CardProps {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly catalog: SourceCatalog;
}

/**
 * Body height in px at the smallest cell of a six-column grid. Each row needs
 * a label line plus one bar line per source, so the row count follows the
 * number of sources instead of a fixed count that could overflow.
 */
const BAR_BODY_HEIGHT: Record<CardSize, number> = {
  cube: 104,
  fat: 104,
  tall: 280,
  bigCube: 280,
};
const BAR_LABEL_HEIGHT = 18;
const BAR_LINE_HEIGHT = 12;
const BAR_MAX_ROWS = 10;

function categoryBarRows(size: CardSize, sources: number): number {
  const legend = sources > 1 ? 18 : 0;
  const perRow = BAR_LABEL_HEIGHT + BAR_LINE_HEIGHT * Math.max(1, sources);
  return Math.max(
    1,
    Math.min(
      BAR_MAX_ROWS,
      Math.floor((BAR_BODY_HEIGHT[size] - legend) / perRow),
    ),
  );
}

/**
 * Grouped horizontal bars: one bar per source for each category. Categories
 * align by stable key; a category missing from one source's top-N is shown
 * as absent, never as zero.
 */
export function CategoryBarCard({
  card,
  size,
  locale,
  messages,
  catalog,
}: CardProps) {
  const slot = card.slots.series;
  const definitionId = slot?.type?.definitionId ?? "";
  const dimension = slot?.type?.semanticParams.dimension;
  const measure = categoryMeasure(definitionId);
  const bindings = slot?.bindings ?? [];
  const refresh = useDashboardRefreshSnapshot();
  const contextFor = useBindingContext(bindings[0]);
  const contexts = bindings.map((binding) => contextFor(binding));
  const supported =
    Boolean(measure) &&
    isCategoryDimension(dimension) &&
    contexts.length > 0 &&
    contexts.every((context) => context.siteId);
  const results = useQueries({
    queries: contexts.map((context) =>
      withRefreshPlaceholder(
        siteCategoryQueryOptions(
          context.siteId ?? "",
          context.window,
          context.effective.ok
            ? context.effective.filters
            : { version: FILTER_DOCUMENT_VERSION, root: null },
          isCategoryDimension(dimension) ? dimension : "page.path",
          measure ?? "views",
          supported && context.queryReady && context.effective.ok,
          context.transport,
        ),
        refresh,
      ),
    ),
  });
  const rows = useMemo(() => {
    if (!isCategoryDimension(dimension)) return [];
    const series = results.map((result) =>
      result.data
        ? projectCategory(
            dimension,
            definitionId,
            result.data.items,
            result.data.pagination.hasMore,
          )
        : null,
    );
    // Order by the first source, then add other sources' leaders.
    const keys: string[] = [];
    const labels = new Map<string, string>();
    for (const item of series.flatMap((entry) => entry?.items ?? [])) {
      if (!labels.has(item.key)) {
        labels.set(item.key, item.label);
        keys.push(item.key);
      }
    }
    return keys.slice(0, categoryBarRows(size, series.length)).map((key) => ({
      key,
      label: labels.get(key) ?? key,
      values: series.map(
        (entry) => entry?.items.find((item) => item.key === key)?.value ?? null,
      ),
    }));
  }, [definitionId, dimension, results, size]);
  const status: CardStatus = !supported
    ? "unsupported"
    : contexts.some((context) => !context.effective.ok) ||
        results.some((result) => result.isError)
      ? "error"
      : results.some((result) => result.isPending)
        ? "loading"
        : rows.length === 0
          ? "empty"
          : "ready";
  const filterBy = useCategoryFilterAction(dimension);
  const present = useCategoryPresentation(dimension, locale, messages);
  const heading = cardHeading(card, messages, definitionId, dimension);
  const colors = sourceColors(bindings.length);
  const max = Math.max(
    1,
    ...rows.flatMap((row) => row.values.map((value) => value ?? 0)),
  );
  return (
    <CardShell
      title={heading.title}
      meta={heading.metric}
      status={status}
      messages={messages}
    >
      {status === "ready" ? (
        <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden px-4 pb-3">
          {bindings.length > 1 ? (
            <div className="flex shrink-0 flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {bindings.map((binding, index) => (
                <span
                  key={binding.id}
                  className="inline-flex items-center gap-1"
                >
                  <span
                    className="size-2 shrink-0"
                    style={{
                      background: colors[index % colors.length],
                    }}
                  />
                  <span className="truncate">
                    {binding.label || catalog.label(binding.source)}
                  </span>
                </span>
              ))}
            </div>
          ) : null}
          {rows.map((row) => {
            const presentation = present(row.label);
            return (
              <div key={row.key} className="min-h-0 flex-1 space-y-1">
                <CategoryButton
                  onSelect={
                    filterBy && row.key ? () => filterBy(row.key) : null
                  }
                  label={presentation.label}
                  className="flex w-full justify-between gap-2 text-xs"
                >
                  <CategoryLabel presentation={presentation} />
                </CategoryButton>
                {row.values.map((value, index) => (
                  <div
                    key={bindings[index]?.id ?? index}
                    className="flex items-center gap-2"
                  >
                    <div className="h-2 min-w-0 flex-1 bg-muted/60">
                      {value !== null ? (
                        <div
                          className="h-full transition-[width] duration-300 ease-out motion-reduce:transition-none"
                          style={{
                            width: `${(value / max) * 100}%`,
                            background: colors[index % colors.length],
                          }}
                        />
                      ) : null}
                    </div>
                    <span className="w-16 shrink-0 text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {value === null ? "—" : numberFormat(locale, value)}
                    </span>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      ) : null}
    </CardShell>
  );
}

/** One stacked bar of shares; only for additive measures (views/sessions). */
/** Named slices that fit the legend; the rest is grouped as "other". */
const RATIO_NAMED: Record<CardSize, number> = {
  cube: 3,
  fat: 3,
  tall: 8,
  bigCube: 8,
};

export function RatioBarCard({ card, size, locale, messages }: CardProps) {
  const copy = messages.customDashboards;
  const { definitionId, dimension, series, status } = useCategory(
    card,
    "distribution",
  );
  const ratioFilter = useCategoryFilterAction(dimension);
  const present = useCategoryPresentation(dimension, locale, messages);
  const heading = cardHeading(card, messages, definitionId, dimension);
  // Legend rows that fit; one is kept for the grouped "other" slice.
  const [legendRef, fit] = useFitCount<HTMLUListElement>(
    28,
    RATIO_NAMED[size] + 1,
  );
  const named = Math.max(
    1,
    Math.min(RATIO_NAMED[size], MAX_NAMED_SLICES, fit - 1),
  );
  const slices = useMemo(() => {
    return categorySlices(
      series,
      named,
      categoryShareBasis(series) === "all-views"
        ? copy.fullCategoryOther
        : copy.other,
    ).map((item, index) => ({
      ...item,
      presentation: item.synthetic
        ? { label: item.label, icon: null, mono: false }
        : present(item.label),
      color: distributionColor(index, item.synthetic),
    }));
  }, [copy.other, copy.fullCategoryOther, named, present, series]);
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
      {status === "ready" ? (
        <div className="flex h-full min-h-0 flex-col gap-3 px-4 pb-3">
          {/* Same anatomy as the device share bars: a solid segmented bar
              with hairline gaps, segments growing in on change. */}
          <div className="flex h-5 w-full shrink-0 gap-px overflow-hidden">
            {slices.map((slice) => (
              <HoverHint
                key={slice.key}
                content={`${slice.presentation.label}: ${percentFormatWithOneDecimal(locale, slice.share)}`}
              >
                <div
                  className="h-full transition-[width] duration-300 ease-out motion-reduce:transition-none"
                  style={{
                    width: `${slice.share * 100}%`,
                    background: slice.color,
                  }}
                />
              </HoverHint>
            ))}
          </div>
          <ul
            ref={legendRef}
            className="min-h-0 flex-1 overflow-hidden text-xs"
          >
            {slices.map((slice) => (
              <li key={slice.key}>
                <CategoryButton
                  onSelect={
                    ratioFilter && !slice.synthetic && slice.key
                      ? () => ratioFilter(slice.key)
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
                    {numberFormat(locale, slice.value)}
                  </span>
                  <span className="w-12 shrink-0 text-right font-mono font-medium tabular-nums">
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

/** Aggregated table: the dimension with views, visitors and sessions. */
export function TableCard({ card, locale, messages }: CardProps) {
  const copy = messages.customDashboards;
  const { definitionId, dimension, status, raw } = useCategory(card, "data");
  const tableFilter = useCategoryFilterAction(dimension);
  const definitions = copy.definitions as Record<string, string>;
  const heading = cardHeading(card, messages, definitionId, dimension);
  const rows = useMemo(
    () =>
      (raw ?? []).map((row) => ({
        key: String(row.key ?? row.label),
        label: row.label,
        values: {
          views: row.views,
          visitors: row.visitors,
          sessions: row.sessions,
        },
      })),
    [raw],
  );
  const state = categoryTableState(status);
  return (
    <CardShell
      title={heading.title}
      status={state ? "ready" : status}
      messages={messages}
    >
      {state ? (
        <CategoryTable
          rows={rows}
          columns={[
            { key: "views", label: definitions["traffic.views"] ?? "" },
            { key: "visitors", label: definitions["traffic.visitors"] ?? "" },
            { key: "sessions", label: definitions["traffic.sessions"] ?? "" },
          ]}
          dimension={dimension}
          dimensionLabel={dimensionTitle(messages, dimension)}
          state={state}
          locale={locale}
          messages={messages}
          onSelect={
            tableFilter ? (key) => (key ? tableFilter(key) : undefined) : null
          }
        />
      ) : null}
    </CardShell>
  );
}
