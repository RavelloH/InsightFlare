import { queryOptions } from "@tanstack/react-query";

import { useDashboardQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import type { Binding } from "@/lib/custom-dashboards/contract/config";
import type { CategoryDimension } from "@/lib/custom-dashboards/query/category";
import {
  effectiveBindingFilters,
  type EffectiveFilters,
} from "@/lib/custom-dashboards/query/effective-filters";
import {
  fetchSiteCategory,
  fetchSiteOverview,
} from "@/lib/custom-dashboards/query/site-reads";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";

import { useCardReadState } from "./read-transport";

export { CATEGORY_LIMIT } from "@/lib/custom-dashboards/query/site-reads";

/**
 * Query identity never includes card, binding, layout or styling: every card
 * reading the same source, window and effective filter shares one request.
 * The SSR transport is not part of the identity; it only serves the first
 * read when the server already streamed it.
 */
export function siteOverviewQueryOptions(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  enabled: boolean,
  transport?: PrivateReadTransport,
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
      fetchSiteOverview(siteId, window, filters, { signal, transport }),
    enabled,
    staleTime: 60_000,
  });
}

export function siteCategoryQueryOptions(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  dimension: CategoryDimension,
  measure: "views" | "visitors" | "sessions",
  enabled: boolean,
  transport?: PrivateReadTransport,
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
    queryFn: ({ signal }) =>
      fetchSiteCategory(siteId, window, filters, dimension, measure, {
        signal,
        transport,
      }),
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
  /** SSR handoff for the first render; undefined after it retires. */
  readonly transport: PrivateReadTransport | undefined;
}

export function useBindingContext(binding: Binding | undefined) {
  const { window, filters, scopePreference, queryReady } = useDashboardQuery();
  const { ready, transport } = useCardReadState();
  return (target: Binding | undefined = binding): BindingQueryContext => ({
    window,
    queryReady: queryReady && ready,
    effective: target
      ? effectiveBindingFilters(filters, scopePreference, target.context)
      : { ok: false, reason: "invalid-filter" },
    siteId: target?.source.type === "site" ? target.source.siteId : undefined,
    transport,
  });
}
