import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import { withFilters } from "@/lib/dashboard/client/utils";
import type { FilterDocument } from "@/lib/filter-contract";
import type {
  TrafficPatternsBasis,
  TrafficPatternsReport,
} from "@/lib/traffic-patterns/report";

/** Views and sessions by local hour. */
export async function fetchTrafficPatterns(
  siteId: string,
  window: { from: number; to: number; timeZone: string },
  filters: FilterDocument,
  basis: TrafficPatternsBasis,
  signal?: AbortSignal,
): Promise<TrafficPatternsReport> {
  const response = await fetchPrivateJson<{ data: TrafficPatternsReport }>(
    "/api/private/traffic-patterns",
    withFilters(
      {
        siteId,
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
        basis,
      },
      filters,
    ),
    { signal },
  );
  return response.data;
}
