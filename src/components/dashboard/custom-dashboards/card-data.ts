import { queryOptions } from "@tanstack/react-query";

import { useDashboardQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import type { Binding } from "@/lib/custom-dashboards/contract/config";
import {
  CATEGORY_DIMENSIONS,
  type CategoryDimension,
  categoryRequestsComparison,
} from "@/lib/custom-dashboards/query/category";
import {
  effectiveBindingFilters,
  type EffectiveFilters,
} from "@/lib/custom-dashboards/query/effective-filters";
import { fetchOverview } from "@/lib/dashboard/client/data";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import { withFilters } from "@/lib/dashboard/client/utils";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { OverviewTabData } from "@/lib/dashboard-api/contract/types";
import type { FilterDocument } from "@/lib/filter-contract";

/**
 * Query identity never includes card, binding, layout or styling: every card
 * reading the same source, window and effective filter shares one request.
 */
export function siteOverviewQueryOptions(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  enabled: boolean,
) {
  return queryOptions({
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

/** Top rows of one dimension, sorted by the measure the card shows. */
export const CATEGORY_LIMIT = 20;

export function siteCategoryQueryOptions(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  dimension: CategoryDimension,
  measure: "views" | "visitors" | "sessions",
  enabled: boolean,
) {
  return queryOptions({
    queryKey: [
      "custom-dashboard",
      "site-category",
      siteId,
      dimension,
      measure,
      window.from,
      window.to,
      window.timeZone,
      filterQueryKey(filters),
    ],
    queryFn: async ({ signal }) => {
      const response = await fetchPrivateJson<OverviewTabData>(
        `/api/private/${CATEGORY_DIMENSIONS[dimension]}`,
        withFilters(
          {
            siteId,
            from: window.from,
            to: window.to,
            timeZone: window.timeZone,
            limit: CATEGORY_LIMIT,
            sort: measure,
            direction: "desc",
            ...(categoryRequestsComparison(dimension)
              ? { compare: "previous" }
              : {}),
          },
          filters,
        ),
        // Filtered breakdowns of one site share the existing query-batch.
        { signal, batchOverview: true },
      );
      return response.data;
    },
    enabled,
    staleTime: 60_000,
  });
}

export interface BindingQueryContext {
  readonly window: TimeWindow;
  readonly queryReady: boolean;
  readonly effective: EffectiveFilters;
  /** Only site sources have adapters today. */
  readonly siteId: string | undefined;
}

export function useBindingContext(binding: Binding | undefined) {
  const { window, filters, scopePreference, queryReady } = useDashboardQuery();
  return (target: Binding | undefined = binding): BindingQueryContext => ({
    window,
    queryReady,
    effective: target
      ? effectiveBindingFilters(filters, scopePreference, target.context)
      : { ok: false, reason: "invalid-filter" },
    siteId: target?.source.type === "site" ? target.source.siteId : undefined,
  });
}
