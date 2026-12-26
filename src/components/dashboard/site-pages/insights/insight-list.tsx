import { Fragment, type ReactNode, useMemo } from "react";

import { SectionSelect } from "@/components/dashboard/site-pages/attribution/section-select";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import type { AppMessages } from "@/lib/i18n/messages";
import {
  INSIGHT_CATEGORIES,
  INSIGHT_STATUSES,
  type InsightFilters,
  type InsightItem,
} from "@/lib/insights/api";

export const ALL_INSIGHTS = "all";

function readFilters(params: URLSearchParams): InsightFilters {
  const category = INSIGHT_CATEGORIES.find(
    (value) => value === params.get("category"),
  );
  const status = INSIGHT_STATUSES.find(
    (value) => value === params.get("status"),
  );
  return {
    ...(category ? { category } : {}),
    ...(status ? { status } : {}),
    ...(params.get("important") === "1" ? { important: true } : {}),
  };
}

/** The filters live in the address of the page. */
export function useInsightFilters(path: string) {
  const searchParams = useLiveSearchParams();
  const filters = useMemo(() => readFilters(searchParams), [searchParams]);
  const setFilter = (key: string, value: string) => {
    const params = new URLSearchParams(globalThis.location.search);
    if (value === ALL_INSIGHTS) params.delete(key);
    else params.set(key, value);
    const query = serializeDashboardSearchParams(params);
    replaceUrlWithoutNavigation(path + (query ? `?${query}` : ""));
  };
  return { filters, setFilter, searchParams };
}

export function InsightFilterSelects({
  filters,
  copy,
  onChange,
}: {
  readonly filters: InsightFilters;
  readonly copy: AppMessages["insights"];
  readonly onChange: (key: string, value: string) => void;
}) {
  return (
    <>
      <SectionSelect
        label={copy.filters.category}
        value={filters.category ?? ALL_INSIGHTS}
        options={[
          [ALL_INSIGHTS, copy.filters.all],
          ...INSIGHT_CATEGORIES.map(
            (key) => [key, copy.categories[key]] as const,
          ),
        ]}
        onChange={(value) => onChange("category", value)}
      />
      <SectionSelect
        label={copy.filters.importance}
        value={filters.important ? "1" : ALL_INSIGHTS}
        options={[
          [ALL_INSIGHTS, copy.filters.allImportance],
          ["1", copy.filters.important],
        ]}
        onChange={(value) => onChange("important", value)}
      />
      <SectionSelect
        label={copy.filters.status}
        value={filters.status ?? ALL_INSIGHTS}
        options={[
          [ALL_INSIGHTS, copy.filters.allStatus],
          ...INSIGHT_STATUSES.map((key) => [key, copy.status[key]] as const),
        ]}
        onChange={(value) => onChange("status", value)}
      />
    </>
  );
}

/** The latest first, and of those from the same day the important ones. */
export function InsightGrid<Item extends InsightItem>({
  items,
  renderItem,
}: {
  readonly items: readonly Item[];
  readonly renderItem: (item: Item) => ReactNode;
}) {
  const isPressing = ({ important, handling }: Item) =>
    Number(important && !handling);
  const sorted = [...items].sort(
    (left, right) =>
      right.lastDay - left.lastDay || isPressing(right) - isPressing(left),
  );
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {sorted.map((item) => (
        <Fragment key={item.id}>{renderItem(item)}</Fragment>
      ))}
    </div>
  );
}
