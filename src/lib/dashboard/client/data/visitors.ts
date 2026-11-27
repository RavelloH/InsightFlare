import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import {
  emptyVisitorDetail,
  emptyVisitors,
} from "@/lib/dashboard/client/data/empty";
import type {
  PrivateReadTransport,
  SortDirection,
  VisitorListSortKey,
} from "@/lib/dashboard/client/data/types";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import { withFilters, withPagination } from "@/lib/dashboard/client/utils";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import {
  parseFilterDocumentFromSearchParams,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import type {
  JourneyEventsData,
  VisitorDetailData,
  VisitorsData,
  VisitorSessionsData,
} from "@/lib/dashboard-api/client/edge";
import type { JourneyAnalysisContext } from "@/lib/edge/analytics/contract";
import {
  attachFilterScopePreference,
  type FilterDocument,
} from "@/lib/filter-contract";
function emptyVisitorsUnlessAborted(error: unknown): VisitorsData {
  if (error instanceof Error && error.name === "AbortError") throw error;
  return emptyVisitors();
}
export async function fetchVisitors(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    limit?: number;
    cursor?: string | null;
    sortBy?: VisitorListSortKey;
    sortDir?: SortDirection;
    search?: string;
    analysisContext?: JourneyAnalysisContext;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
    strict?: boolean;
  },
): Promise<VisitorsData> {
  const params: Record<string, string | number> = {
    siteId,
    from: window.from,
    to: window.to,
    timeZone: window.timeZone,
  };
  if (options?.cursor) params.cursor = options.cursor;
  params.limit = options?.limit ?? 100;
  if (options?.sortBy) params.sortBy = options.sortBy;
  if (options?.sortDir) params.sortDir = options.sortDir;
  if (options?.analysisContext) {
    params.analysisType = options.analysisContext.type;
    params.analysisId =
      options.analysisContext.type === "goal"
        ? options.analysisContext.goalId
        : options.analysisContext.funnelId;
    if (options.analysisContext.type === "funnel") {
      params.analysisStepId = options.analysisContext.stepId;
      params.analysisOutcome = options.analysisContext.outcome ?? "converted";
    }
  }
  const search = options?.search?.trim();
  if (search) params.search = search;
  const requestParams = withFilters(
    {
      ...params,
    },
    filters,
  );
  const request =
    options?.signal || options?.transport
      ? fetchPrivateJson<VisitorsData>("/api/private/visitors", requestParams, {
          signal: options.signal,
          ...(options.transport ? { transport: options.transport } : {}),
        })
      : fetchPrivateJson<VisitorsData>("/api/private/visitors", requestParams);
  if (options?.strict) {
    const result = await request;
    if (
      !result?.ok ||
      !Array.isArray(result.data?.items) ||
      !result.data.pagination
    )
      throw new Error("List refresh failed");
    return result;
  }
  return request.catch(emptyVisitorsUnlessAborted);
}
export async function fetchVisitorDetail(
  siteId: string,
  visitorId: string,
  timeZone?: string,
  window?: TimeWindow,
  options?: { signal?: AbortSignal },
): Promise<VisitorDetailData> {
  const normalizedVisitorId = visitorId.trim();
  if (!normalizedVisitorId) return emptyVisitorDetail();
  const result = await fetchPrivateJson<VisitorDetailData>(
    "/api/private/visitor-detail",
    {
      siteId,
      visitorId: normalizedVisitorId,
      ...(window ? { from: window.from, to: window.to } : {}),
      ...(timeZone ? { timeZone } : {}),
    },
    { signal: options?.signal, dedupe: false },
  );
  if (!result.data) return result;
  return {
    ...result,
    data: {
      ...result.data,
      sessions: result.data.sessions ?? [],
      events: result.data.events ?? [],
    },
  };
}
export async function fetchVisitorEvents(
  siteId: string,
  visitorId: string,
  window: TimeWindow,
  options?: {
    limit?: number;
    cursor?: string | null;
    signal?: AbortSignal;
  },
): Promise<JourneyEventsData> {
  return fetchPrivateJson<JourneyEventsData>(
    "/api/private/visitor-events",
    withPagination(
      {
        siteId,
        visitorId: visitorId.trim(),
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
      },
      options,
      100,
    ),
    { signal: options?.signal },
  );
}
export async function fetchVisitorSessions(
  siteId: string,
  visitorId: string,
  window: TimeWindow,
  options?: {
    limit?: number;
    cursor?: string | null;
    signal?: AbortSignal;
  },
): Promise<VisitorSessionsData> {
  return fetchPrivateJson<VisitorSessionsData>(
    "/api/private/visitor-sessions",
    withPagination(
      {
        siteId,
        visitorId: visitorId.trim(),
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
      },
      options,
      100,
    ),
    { signal: options?.signal },
  );
}

/** The summary and cursor collections have independent server authorization.
 * Start all first-page reads together for the same ready reporting window. */
export function visitorDetailQueryOptions(input: {
  siteId: string;
  visitorId: string;
  window: TimeWindow;
  queryReady: boolean;
}) {
  const { siteId, window, queryReady } = input;
  const visitorId = input.visitorId.trim();
  const enabled = queryReady && Boolean(siteId && visitorId);
  const { timeZone, from, to } = window;
  return {
    detail: queryOptions({
      queryKey: [
        "dashboard",
        "visitor-detail",
        [siteId, visitorId, timeZone, from, to].join(":"),
      ],
      queryFn: ({ signal }) =>
        fetchVisitorDetail(siteId, visitorId, timeZone, window, { signal }),
      enabled,
    }),
    sessions: infiniteQueryOptions({
      queryKey: [
        "dashboard",
        "visitor-detail-sessions",
        siteId,
        visitorId,
        timeZone,
        from,
        to,
      ],
      queryFn: ({ pageParam, signal }) =>
        fetchVisitorSessions(siteId, visitorId, window, {
          cursor: pageParam,
          signal,
        }),
      initialPageParam: null as string | null,
      getNextPageParam: (lastPage) =>
        lastPage.data?.pagination?.hasMore
          ? lastPage.data.pagination.nextCursor
          : undefined,
      enabled,
    }),
    events: infiniteQueryOptions({
      queryKey: [
        "dashboard",
        "visitor-detail-events",
        siteId,
        visitorId,
        timeZone,
        from,
        to,
      ],
      queryFn: ({ pageParam, signal }) =>
        fetchVisitorEvents(siteId, visitorId, window, {
          cursor: pageParam,
          signal,
        }),
      initialPageParam: null as string | null,
      getNextPageParam: (lastPage) =>
        lastPage.data?.pagination?.hasMore
          ? lastPage.data.pagination.nextCursor
          : undefined,
      enabled,
    }),
  };
}

export const VISITOR_PAGE_SIZE = 50;
export const DEFAULT_VISITOR_SORT = {
  key: "lastSeenAt",
  direction: "desc",
} as const;
/** Shared normalized query identity for the route and the mounted list. */
export function visitorsListQueryOptions(input: {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  search?: string;
  sort?: { key: VisitorListSortKey; direction: SortDirection };
  transport?: PrivateReadTransport;
  enabled?: boolean;
}) {
  const {
    siteId,
    window,
    filters,
    search = "",
    sort = DEFAULT_VISITOR_SORT,
    transport,
  } = input;
  return infiniteQueryOptions({
    queryKey: [
      "dashboard",
      "visitors",
      siteId,
      window.from,
      window.to,
      window.timeZone,
      filterQueryKey(filters),
      search,
      sort.key,
      sort.direction,
    ],
    queryFn: ({ pageParam, signal }) =>
      fetchVisitors(siteId, window, filters, {
        cursor: pageParam,
        limit: VISITOR_PAGE_SIZE,
        sortBy: sort.key,
        sortDir: sort.direction,
        search,
        signal,
        transport,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      lastPage.data.pagination.hasMore
        ? lastPage.data.pagination.nextCursor
        : undefined,
    enabled: input.enabled ?? true,
  });
}
export function startVisitorsInitialReads(
  siteId: string,
  window: TimeWindow,
  search: URLSearchParams,
  transport: PrivateReadTransport,
): void {
  const document = parseFilterDocumentFromSearchParams(search);
  const filters = document.root
    ? document
    : attachFilterScopePreference(document, "auto");
  void fetchVisitors(siteId, window, filters, {
    limit: VISITOR_PAGE_SIZE,
    sortBy: DEFAULT_VISITOR_SORT.key,
    sortDir: DEFAULT_VISITOR_SORT.direction,
    transport,
  }).catch(() => undefined);
}
