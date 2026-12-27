import { Fragment, type ReactNode, useId, useMemo } from "react";
import { Skeleton } from "@insightflare/ui/skeleton";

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
import { insightDayAt } from "@/lib/insights/calendar";

import { InsightCardSkeleton } from "./insight-card";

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

const GROUPS = ["open", "week", "month", "older"] as const;

/**
 * What is going on comes first, and the rest by time. A decision does not move
 * a card, which would be gone from under the hand that made it.
 */
function groupOf(
  { status, lastDay, timeZone }: InsightItem,
  now: number,
): (typeof GROUPS)[number] {
  if (status === "open") return "open";
  const age = insightDayAt(now, timeZone) - lastDay;
  return age <= 7 ? "week" : age <= 30 ? "month" : "older";
}

export function InsightGroups<Item extends InsightItem>({
  items,
  now,
  copy,
  isLoadingMore,
  renderItem,
}: {
  /** The latest first. */
  readonly items: readonly Item[];
  readonly now: number;
  readonly copy: AppMessages["insights"];
  readonly isLoadingMore: boolean;
  readonly renderItem: (item: Item) => ReactNode;
}) {
  const id = useId();
  // What is read next is older, so it goes on where the last group ends.
  const lastGroup = GROUPS.filter((group) =>
    items.some((item) => groupOf(item, now) === group),
  ).at(-1);
  return (
    <div className="space-y-8">
      {GROUPS.map((group) => {
        const ofGroup = items.filter((item) => groupOf(item, now) === group);
        if (ofGroup.length === 0) return null;
        const sorted =
          group === "open"
            ? ofGroup.sort(
                (left, right) =>
                  Number(right.important) - Number(left.important),
              )
            : ofGroup;
        return (
          <section
            key={group}
            aria-labelledby={`${id}-${group}`}
            className="space-y-3"
          >
            <h2 id={`${id}-${group}`} className="text-sm font-medium">
              {copy.groups[group]}
            </h2>
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {sorted.map((item) => (
                <Fragment key={item.id}>{renderItem(item)}</Fragment>
              ))}
              {isLoadingMore && group === lastGroup ? (
                <InsightSkeletons count={2 + (sorted.length % 2)} />
              ) : null}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function InsightSkeletons({ count }: { readonly count: number }) {
  return Array.from({ length: count }, (_, index) => (
    <InsightCardSkeleton key={index} />
  ));
}

/** The first look at the page, before anything is known. */
export function InsightsLoading({ label }: { readonly label: string }) {
  return (
    <div role="status" className="space-y-3">
      <span className="sr-only">{label}</span>
      <Skeleton className="h-5 w-24" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <InsightSkeletons count={4} />
      </div>
    </div>
  );
}
