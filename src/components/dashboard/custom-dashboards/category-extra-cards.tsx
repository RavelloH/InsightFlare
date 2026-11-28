import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";

import type { DashboardCard } from "@/lib/custom-dashboards/contract/config";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  categoryMeasure,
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

import { siteCategoryQueryOptions, useBindingContext } from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import { cardTitle, CategoryButton, useCategory } from "./category-cards";
import { useCategoryFilterAction } from "./filter-action";
import type { SourceCatalog } from "./source-catalog";
import { SERIES_COLORS } from "./time-series-card";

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
  const max = Math.max(
    1,
    ...rows.flatMap((row) => row.values.map((value) => value ?? 0)),
  );
  return (
    <CardShell
      title={cardTitle(card, messages, definitionId, dimension)}
      status={status}
      messages={messages}
    >
      {status === "ready" ? (
        <div className="flex h-full min-h-0 flex-col gap-1.5 overflow-hidden px-3 pb-2">
          {bindings.length > 1 ? (
            <div className="flex shrink-0 flex-wrap gap-x-3 text-[11px] text-muted-foreground">
              {bindings.map((binding, index) => (
                <span
                  key={binding.id}
                  className="inline-flex items-center gap-1"
                >
                  <span
                    className="size-2"
                    style={{
                      background: SERIES_COLORS[index % SERIES_COLORS.length],
                    }}
                  />
                  {binding.label || catalog.label(binding.source)}
                </span>
              ))}
            </div>
          ) : null}
          {rows.map((row) => (
            <div key={row.key} className="min-h-0 flex-1 space-y-0.5">
              <CategoryButton
                onSelect={filterBy && row.key ? () => filterBy(row.key) : null}
                label={row.label}
                className="flex w-full justify-between gap-2 text-xs"
              >
                <span className="min-w-0 truncate">{row.label || "—"}</span>
              </CategoryButton>
              {row.values.map((value, index) => (
                <div
                  key={bindings[index]?.id ?? index}
                  className="flex items-center gap-2"
                >
                  <div className="h-1.5 min-w-0 flex-1 bg-muted/50">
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
                  <span className="w-14 shrink-0 text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                    {value === null ? "—" : numberFormat(locale, value)}
                  </span>
                </div>
              ))}
            </div>
          ))}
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
  const slices = useMemo(() => {
    const items = series?.items ?? [];
    const total = items.reduce((sum, item) => sum + item.value, 0);
    if (total <= 0) return [];
    const named = RATIO_NAMED[size];
    const head = items.slice(0, named);
    const rest = items.slice(named).reduce((sum, item) => sum + item.value, 0);
    return [
      ...head,
      ...(rest > 0 ? [{ key: "__other", label: copy.other, value: rest }] : []),
    ].map((item, index) => ({
      ...item,
      share: item.value / total,
      color: SERIES_COLORS[index % SERIES_COLORS.length] as string,
    }));
  }, [copy.other, series, size]);
  return (
    <CardShell
      title={cardTitle(card, messages, definitionId, dimension)}
      status={status}
      messages={messages}
    >
      {status === "ready" ? (
        <div className="flex h-full min-h-0 flex-col gap-2 px-3 pb-2">
          <div className="flex h-3 w-full shrink-0 overflow-hidden">
            {slices.map((slice) => (
              <div
                key={slice.key}
                title={`${slice.label}: ${percentFormatWithOneDecimal(locale, slice.share)}`}
                style={{
                  width: `${slice.share * 100}%`,
                  background: slice.color,
                }}
              />
            ))}
          </div>
          <ul className="min-h-0 space-y-1 overflow-hidden text-xs">
            {slices.map((slice) => (
              <li key={slice.key}>
                <CategoryButton
                  onSelect={
                    ratioFilter && slice.key !== "__other" && slice.key
                      ? () => ratioFilter(slice.key)
                      : null
                  }
                  label={slice.label}
                  className="flex w-full items-center gap-1.5"
                >
                  <span
                    className="size-2 shrink-0"
                    style={{ background: slice.color }}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {slice.label || "—"}
                  </span>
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

/** Aggregated table: the dimension with views, visitors and sessions. */
export function TableCard({ card, size, locale, messages }: CardProps) {
  const copy = messages.customDashboards;
  const { definitionId, dimension, status, raw } = useCategory(card, "data");
  const tableFilter = useCategoryFilterAction(dimension);
  const rows = (raw ?? []).slice(0, TABLE_ROWS[size]);
  const definitions = copy.definitions as Record<string, string>;
  const columns = [
    "traffic.views",
    "traffic.visitors",
    "traffic.sessions",
  ] as const;
  return (
    <CardShell
      title={cardTitle(card, messages, definitionId, dimension)}
      status={status}
      messages={messages}
    >
      {status === "ready" ? (
        <div className="h-full min-h-0 overflow-hidden px-3 pb-2">
          <table className="w-full table-fixed text-xs">
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th className="py-1 text-left font-normal">
                  {typeof dimension === "string"
                    ? ((copy.dimensions as Record<string, string>)[dimension] ??
                      dimension)
                    : ""}
                </th>
                {columns.map((column) => (
                  <th
                    key={column}
                    className="w-16 py-1 text-right font-normal sm:w-20"
                  >
                    {definitions[column]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.key ?? row.label}
                  className="border-b border-border/60 last:border-0"
                >
                  <td className="py-0 pr-2">
                    <CategoryButton
                      onSelect={
                        tableFilter && row.key
                          ? () => tableFilter(row.key as string)
                          : null
                      }
                      label={row.label}
                      className="block w-full truncate py-1"
                    >
                      {row.label || "—"}
                    </CategoryButton>
                  </td>
                  <td className="py-1 text-right font-mono tabular-nums">
                    {numberFormat(locale, row.views)}
                  </td>
                  <td className="py-1 text-right font-mono tabular-nums">
                    {numberFormat(locale, row.visitors)}
                  </td>
                  <td className="py-1 text-right font-mono tabular-nums">
                    {numberFormat(locale, row.sessions)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </CardShell>
  );
}
