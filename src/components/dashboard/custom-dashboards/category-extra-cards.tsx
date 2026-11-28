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
import { cn } from "@/lib/utils";

import { siteCategoryQueryOptions, useBindingContext } from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import { cardHeading, CategoryButton, useCategory } from "./category-cards";
import { CategoryLabel, useCategoryPresentation } from "./category-labels";
import { useCategoryFilterAction } from "./filter-action";
import type { SourceCatalog } from "./source-catalog";
import { SERIES_COLORS } from "./time-series-card";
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
  const contextFor = useBindingContext(bindings[0]);
  const contexts = bindings.map((binding) => contextFor(binding));
  const supported =
    Boolean(measure) &&
    isCategoryDimension(dimension) &&
    contexts.length > 0 &&
    contexts.every((context) => context.siteId);
  const results = useQueries({
    queries: contexts.map((context) =>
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
                      background: SERIES_COLORS[index % SERIES_COLORS.length],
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
                          className="h-full"
                          style={{
                            width: `${(value / max) * 100}%`,
                            background:
                              SERIES_COLORS[index % SERIES_COLORS.length],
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
  const named = Math.max(1, Math.min(RATIO_NAMED[size], fit - 1));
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
      color: SERIES_COLORS[index % SERIES_COLORS.length] as string,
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
          <div className="flex h-2.5 w-full shrink-0 gap-px overflow-hidden">
            {slices.map((slice) => (
              <div
                key={slice.key}
                title={`${slice.presentation.label}: ${percentFormatWithOneDecimal(locale, slice.share)}`}
                style={{
                  width: `${slice.share * 100}%`,
                  background: slice.color,
                }}
              />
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

const TABLE_ROWS: Record<CardSize, number> = {
  cube: 4,
  fat: 4,
  tall: 12,
  bigCube: 12,
};
const TABLE_ROW_HEIGHT = 32;

/** Aggregated table: the dimension with views, visitors and sessions. */
export function TableCard({ card, size, locale, messages }: CardProps) {
  const copy = messages.customDashboards;
  const { definitionId, dimension, status, raw } = useCategory(card, "data");
  const tableFilter = useCategoryFilterAction(dimension);
  const present = useCategoryPresentation(dimension, locale, messages);
  const [bodyRef, fit] = useFitCount<HTMLDivElement>(
    TABLE_ROW_HEIGHT,
    TABLE_ROWS[size] + 1,
  );
  // One row height goes to the column header.
  const rows = (raw ?? []).slice(0, Math.max(1, fit - 1));
  const definitions = copy.definitions as Record<string, string>;
  const columns = [
    "traffic.views",
    "traffic.visitors",
    "traffic.sessions",
  ] as const;
  const heading = cardHeading(card, messages, definitionId, dimension);
  return (
    <CardShell title={heading.title} status={status} messages={messages}>
      <div
        ref={bodyRef}
        className="@container/table h-full min-h-0 overflow-hidden px-4 pb-2"
      >
        {status === "ready" ? (
          <table className="w-full table-fixed text-xs">
            <thead>
              <tr
                style={{ height: TABLE_ROW_HEIGHT }}
                className="border-b border-border text-muted-foreground"
              >
                <th className="text-left font-normal">
                  {typeof dimension === "string"
                    ? ((copy.dimensions as Record<string, string>)[dimension] ??
                      dimension)
                    : ""}
                </th>
                {columns.map((column, index) => (
                  <th
                    key={column}
                    className={cn(
                      "w-20 text-right font-normal",
                      index === 2 && "hidden @sm/table:table-cell",
                    )}
                  >
                    {definitions[column]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const presentation = present(row.label);
                return (
                  <tr
                    key={row.key ?? row.label}
                    style={{ height: TABLE_ROW_HEIGHT }}
                    className="border-b border-border/60 last:border-0"
                  >
                    <td className="pr-2">
                      <CategoryButton
                        onSelect={
                          tableFilter && row.key
                            ? () => tableFilter(row.key as string)
                            : null
                        }
                        label={presentation.label}
                        className="flex h-7 w-full items-center"
                      >
                        <CategoryLabel presentation={presentation} />
                      </CategoryButton>
                    </td>
                    <td className="text-right font-mono tabular-nums">
                      {numberFormat(locale, row.views)}
                    </td>
                    <td className="text-right font-mono tabular-nums">
                      {numberFormat(locale, row.visitors)}
                    </td>
                    <td className="hidden text-right font-mono tabular-nums @sm/table:table-cell">
                      {numberFormat(locale, row.sessions)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : null}
      </div>
    </CardShell>
  );
}
