import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import { withFilters } from "@/lib/dashboard/client/utils";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";
import {
  type SessionPathOptions,
  sessionPathParams,
  type SessionPathReport,
} from "@/lib/session-paths/report";

/** The pages and events of sessions, in order. */
export async function fetchSessionPaths(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  options: SessionPathOptions,
  signal?: AbortSignal,
): Promise<SessionPathReport> {
  const response = await fetchPrivateJson<{ data: SessionPathReport }>(
    "/api/private/session-paths",
    withFilters(
      {
        siteId,
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
        ...sessionPathParams(options),
      },
      filters,
    ),
    { signal },
  );
  return response.data;
}
