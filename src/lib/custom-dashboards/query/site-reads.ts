import {
  CATEGORY_DIMENSIONS,
  type CategoryDimension,
  categoryRequestsComparison,
  supportsFullViewDistribution,
} from "@/lib/custom-dashboards/query/category";
import { fetchOverview } from "@/lib/dashboard/client/data";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import { withFilters } from "@/lib/dashboard/client/utils";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { OverviewTabData } from "@/lib/dashboard-api/contract/types";
import type { FilterDocument } from "@/lib/filter-contract";

/** Top rows of one dimension, sorted by the measure the card shows. */
export const CATEGORY_LIMIT = 20;

export interface SiteReadOptions {
  readonly signal?: AbortSignal;
  /** SSR handoff; requests are identical with or without it. */
  readonly transport?: PrivateReadTransport;
}

/**
 * The browser queries and the SSR planner both call these, so a streamed
 * read and the later client request always share one request identity.
 */
export function fetchSiteOverview(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  options: SiteReadOptions = {},
) {
  return fetchOverview(siteId, window, filters, {
    includeChange: true,
    includeDetail: true,
    ...options,
  });
}

export async function fetchSiteCategory(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  dimension: CategoryDimension,
  measure: "views" | "visitors" | "sessions",
  options: SiteReadOptions = {},
) {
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
        strictFilters: 1,
        ...(measure === "views" && supportsFullViewDistribution(dimension)
          ? { includeTotalViews: 1 }
          : {}),
        ...(categoryRequestsComparison(dimension)
          ? { compare: "previous" }
          : {}),
      },
      filters,
    ),
    // Filtered breakdowns of one site share the existing query-batch.
    { ...options, batchOverview: true },
  );
  return response.data;
}
