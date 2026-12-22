import {
  emptyEventFieldValues,
  emptyEventRecordDetail,
  emptyEventsRecords,
  emptyEventsSummary,
  emptyEventsTrend,
  emptyEventTypeDetail,
  emptyJourneyEventDetail,
} from "@/lib/dashboard/client/data/empty";
import type {
  DashboardListRequestOptions,
  EventRecordSortKey,
  PrivateReadTransport,
  SortDirection,
} from "@/lib/dashboard/client/data/types";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import {
  normalizeOverviewRows,
  normalizePaginatedCollection,
  withComparison,
  withFilters,
  withPagination,
} from "@/lib/dashboard/client/utils";
import { resolveDashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import { isMediaReportKey } from "@/lib/dashboard/media-report-keys";
import {
  FORM_FIELD_EVENT_KEY,
  isObservationReportKey,
} from "@/lib/dashboard/observation-report-keys";
import {
  parseFilterDocumentFromSearchParams,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import { stage3ReportKind } from "@/lib/dashboard/stage3-report-keys";
import type {
  EventField,
  EventFieldValuesData,
  EventFieldValueStat,
  EventRecord,
  EventRecordDetailData,
  EventsRecordsData,
  EventsSummaryData,
  EventsTrendData,
  EventsTrendResponseData,
  EventTypeDetailData,
  EventTypeFieldsData,
  JourneyEvent,
  JourneyEventDetailData,
  OverviewTabData,
} from "@/lib/dashboard-api/client/edge";
import { isElementObservationKey } from "@/lib/edge/analytics/contract/element-observation-report";
import {
  FILE_DOWNLOAD_EVENT_KEY,
  NOT_FOUND_EVENT_KEY,
  OUTBOUND_EVENT_KEY,
} from "@/lib/edge/analytics/contract/event-identity";
import { SITE_SEARCH_REPORT_KEY } from "@/lib/events/site-search-identifiers";
import { WEBMCP_EVENT_KEY } from "@/lib/events/webmcp";
import type { FilterDocument, FilterScope } from "@/lib/filter-contract";
export { eventDisplayLabel };
function withEventDisplayLabels<T extends { label: string; kind?: string }>(
  rows: readonly T[],
): T[] {
  return rows.map((row) =>
    row.kind && row.kind !== "custom"
      ? { ...row, label: eventDisplayLabel(row.label, row.kind) }
      : row,
  );
}
function fallbackUnlessAborted<T>(error: unknown, fallback: () => T): T {
  if (error instanceof Error && error.name === "AbortError") throw error;
  if (
    error instanceof Error &&
    (error.message === "pagination_contract_violation" ||
      error.message === "events_trend_contract_violation")
  ) {
    throw error;
  }
  return fallback();
}
export async function fetchEventsSummary(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: { signal?: AbortSignal; transport?: PrivateReadTransport },
): Promise<EventsSummaryData> {
  const requestParams = withFilters(
    {
      siteId,
      from: window.from,
      to: window.to,
      timeZone: window.timeZone,
    },
    filters,
  );
  const request =
    options?.signal || options?.transport
      ? fetchPrivateJson<EventsSummaryData>(
          "/api/private/events-summary",
          requestParams,
          {
            signal: options.signal,
            ...(options.transport ? { transport: options.transport } : {}),
          },
        )
      : fetchPrivateJson<EventsSummaryData>(
          "/api/private/events-summary",
          requestParams,
        );
  return request
    .then((summary) =>
      summary?.cards?.event?.name
        ? {
            ...summary,
            cards: {
              ...summary.cards,
              event: {
                ...summary.cards.event,
                name: withEventDisplayLabels(summary.cards.event.name),
              },
            },
          }
        : summary,
    )
    .catch((error) => fallbackUnlessAborted(error, emptyEventsSummary));
}
export async function fetchEventsTrend(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    limit?: number;
    eventName?: string;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
  },
): Promise<EventsTrendData> {
  const params: Record<string, string | number> = {
    siteId,
    from: window.from,
    to: window.to,
    timeZone: window.timeZone,
    interval: window.interval,
    limit: options?.limit ?? 8,
  };
  const eventName = options?.eventName?.trim();
  if (eventName) Object.assign(params, eventSelectorParams(eventName));
  const requestParams = withFilters(params, filters);
  const request =
    options?.signal || options?.transport
      ? fetchPrivateJson<EventsTrendResponseData>(
          "/api/private/events-trend",
          requestParams,
          {
            signal: options.signal,
            ...(options.transport ? { transport: options.transport } : {}),
          },
        )
      : fetchPrivateJson<EventsTrendResponseData>(
          "/api/private/events-trend",
          requestParams,
        );
  return request
    .then((value) => {
      const payload = value as EventsTrendResponseData;
      const data = payload?.data;
      if (
        !data ||
        !(
          data.interval === "minute" ||
          data.interval === "hour" ||
          data.interval === "day" ||
          data.interval === "week" ||
          data.interval === "month"
        ) ||
        !Array.isArray(data.series) ||
        !Array.isArray(data.data)
      ) {
        throw new Error("events_trend_contract_violation");
      }
      return {
        ok: payload.ok,
        interval: data.interval,
        series: data.series.map((series) =>
          series.kind && series.kind !== "custom"
            ? {
                ...series,
                label: eventDisplayLabel(series.label, series.kind),
              }
            : series,
        ),
        data: data.data,
      } satisfies EventsTrendData;
    })
    .catch((error) =>
      fallbackUnlessAborted(error, () => emptyEventsTrend(window.interval)),
    );
}
// Only explicitly supported system reports use typed keys here; ordinary names
// retain their legacy treatment even when they contain a colon.
function eventSelectorParams(eventName: string): Record<string, string> {
  return eventName === SITE_SEARCH_REPORT_KEY ||
    eventName === WEBMCP_EVENT_KEY ||
    eventName === OUTBOUND_EVENT_KEY ||
    eventName === NOT_FOUND_EVENT_KEY ||
    isElementObservationKey(eventName) ||
    eventName === FILE_DOWNLOAD_EVENT_KEY ||
    isMediaReportKey(eventName) ||
    stage3ReportKind(eventName) ||
    isObservationReportKey(eventName)
    ? { eventKey: eventName }
    : { eventName };
}

export async function fetchEventsRecords(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    cursor?: string | null;
    limit?: number;
    sortBy?: EventRecordSortKey;
    sortDir?: SortDirection;
    search?: string;
    eventName?: string;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
    strict?: boolean;
  },
): Promise<EventsRecordsData> {
  const limit = options?.limit ?? 80;
  const params: Record<string, string | number> = {
    siteId,
    from: window.from,
    to: window.to,
    timeZone: window.timeZone,
    limit,
  };
  if (options?.cursor) params.cursor = options.cursor;
  if (options?.sortBy) params.sortBy = options.sortBy;
  if (options?.sortDir) params.sortDir = options.sortDir;
  const search = options?.search?.trim();
  if (search) params.search = search;
  const eventName = options?.eventName?.trim();
  if (eventName) Object.assign(params, eventSelectorParams(eventName));
  const requestParams = withFilters(params, filters);
  const request =
    options?.signal || options?.transport
      ? fetchPrivateJson<EventsRecordsData>(
          "/api/private/events-records",
          requestParams,
          {
            signal: options.signal,
            ...(options.transport ? { transport: options.transport } : {}),
          },
        )
      : fetchPrivateJson<EventsRecordsData>(
          "/api/private/events-records",
          requestParams,
        );
  if (options?.strict) {
    const payload = await request;
    if (!payload?.ok) throw new Error("List refresh failed");
    const data = normalizePaginatedCollection<EventRecord>(payload.data);
    if (
      data.items.some(
        (row) =>
          !row ||
          typeof row.eventId !== "string" ||
          !row.eventId ||
          !Number.isSafeInteger(row.occurredAt),
      )
    ) {
      throw new Error("List refresh failed");
    }
    return { ok: true, data };
  }
  return request
    .then((value) => {
      const payload = value as EventsRecordsData;
      return {
        ok: payload.ok,
        data: normalizePaginatedCollection<EventRecord>(payload.data),
      } satisfies EventsRecordsData;
    })
    .catch((error) =>
      fallbackUnlessAborted(error, () => emptyEventsRecords(limit)),
    );
}
export async function fetchEventTypeDetail(
  siteId: string,
  window: TimeWindow,
  eventName: string,
  filters?: FilterDocument,
  options?: {
    signal?: AbortSignal;
    preserveErrors?: boolean;
    typedEventSelector?: boolean;
  },
): Promise<EventTypeDetailData> {
  const normalizedEventName = eventName.trim();
  if (!normalizedEventName) {
    return emptyEventTypeDetail("");
  }
  const requestParams = withFilters(
    {
      siteId,
      from: window.from,
      to: window.to,
      timeZone: window.timeZone,
      interval: window.interval,
      ...(options?.typedEventSelector
        ? { eventKey: normalizedEventName }
        : eventSelectorParams(normalizedEventName)),
      includeContext: "false",
      includeBreakdowns: "false",
    },
    filters,
  );
  const request = options?.signal
    ? fetchPrivateJson<EventTypeDetailData>(
        "/api/private/event-type-detail",
        requestParams,
        { signal: options.signal },
      )
    : fetchPrivateJson<EventTypeDetailData>(
        "/api/private/event-type-detail",
        requestParams,
      );
  if (options?.preserveErrors) return request;
  if (
    normalizedEventName === SITE_SEARCH_REPORT_KEY ||
    isMediaReportKey(normalizedEventName) ||
    stage3ReportKind(normalizedEventName) ||
    normalizedEventName === WEBMCP_EVENT_KEY ||
    normalizedEventName === NOT_FOUND_EVENT_KEY ||
    normalizedEventName === FORM_FIELD_EVENT_KEY ||
    normalizedEventName === FILE_DOWNLOAD_EVENT_KEY ||
    normalizedEventName === OUTBOUND_EVENT_KEY ||
    isElementObservationKey(normalizedEventName) ||
    isObservationReportKey(normalizedEventName)
  )
    return request;
  return request.catch((error) =>
    fallbackUnlessAborted(error, () =>
      emptyEventTypeDetail(normalizedEventName),
    ),
  );
}
export async function fetchEventTypeFields(
  siteId: string,
  window: TimeWindow,
  eventName?: string,
  filters?: FilterDocument,
  options?: {
    limit?: number;
    cursor?: string | null;
    signal?: AbortSignal;
    resolvedScope?: FilterScope;
    preserveErrors?: boolean;
  },
): Promise<EventTypeFieldsData> {
  const normalizedEventName = eventName?.trim() ?? "";
  const payload = await fetchPrivateJson<EventTypeFieldsData>(
    "/api/private/event-type-fields",
    withFilters(
      withPagination(
        {
          siteId,
          from: window.from,
          to: window.to,
          timeZone: window.timeZone,
          ...(normalizedEventName
            ? eventSelectorParams(normalizedEventName)
            : {}),
        },
        options,
        100,
      ),
      filters,
      options?.resolvedScope,
    ),
    { signal: options?.signal },
  ).catch((error) => {
    if (options?.preserveErrors) throw error;
    return fallbackUnlessAborted(error, () => ({
      ok: true,
      eventName: normalizedEventName,
      data: {
        items: [],
        pagination: {
          limit: options?.limit ?? 100,
          returned: 0,
          hasMore: false,
          nextCursor: null,
        },
      },
    }));
  });
  const rawPayload = payload as EventTypeFieldsData & {
    fields?: unknown;
  };
  return {
    ...rawPayload,
    data: normalizePaginatedCollection<EventField>(
      rawPayload.data ?? rawPayload.fields,
    ),
  };
}
export async function fetchEventTypeContextCards(
  siteId: string,
  window: TimeWindow,
  eventName: string,
  cards: string,
  filters?: FilterDocument,
): Promise<EventTypeDetailData["cards"]> {
  const normalizedEventName = eventName.trim();
  const normalizedCards = cards.trim();
  if (!normalizedEventName || !normalizedCards) {
    return emptyEventTypeDetail(normalizedEventName).cards;
  }
  return fetchPrivateJson<Pick<EventTypeDetailData, "cards">>(
    "/api/private/event-type-context",
    withFilters(
      {
        siteId,
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
        interval: window.interval,
        ...eventSelectorParams(normalizedEventName),
        cards: normalizedCards,
      },
      filters,
    ),
  )
    .then((data) => data.cards)
    .catch(() => emptyEventTypeDetail(normalizedEventName).cards);
}
export async function fetchEventTypeFieldValues(
  siteId: string,
  window: TimeWindow,
  eventName: string | undefined,
  fieldPath: string,
  fieldValueType: EventField["valueType"],
  filters?: FilterDocument,
  options?: {
    limit?: number;
    cursor?: string | null;
    search?: string;
    signal?: AbortSignal;
    resolvedScope?: FilterScope;
    preserveErrors?: boolean;
    typedEventSelector?: boolean;
  },
): Promise<EventFieldValuesData> {
  const normalizedEventName = eventName?.trim() ?? "";
  const normalizedFieldPath = String(fieldPath ?? "");
  if (!normalizedFieldPath) {
    return emptyEventFieldValues(normalizedFieldPath, fieldValueType);
  }
  const payload = await fetchPrivateJson<EventFieldValuesData>(
    "/api/private/event-type-field-values",
    withFilters(
      withPagination(
        {
          siteId,
          from: window.from,
          to: window.to,
          timeZone: window.timeZone,
          ...(normalizedEventName
            ? options?.typedEventSelector
              ? { eventKey: normalizedEventName }
              : eventSelectorParams(normalizedEventName)
            : {}),
          fieldPath: normalizedFieldPath,
          fieldValueType,
          ...(options?.search?.trim() ? { search: options.search.trim() } : {}),
        },
        options,
        25,
      ),
      filters,
      options?.resolvedScope,
    ),
    { signal: options?.signal },
  ).catch((error) => {
    if (options?.preserveErrors) throw error;
    return fallbackUnlessAborted(error, () =>
      emptyEventFieldValues(normalizedFieldPath, fieldValueType),
    );
  });
  return {
    ...payload,
    data: normalizePaginatedCollection<EventFieldValueStat>(payload.data),
  };
}
export async function fetchEventRecordDetail(
  siteId: string,
  eventId: string,
  window?: TimeWindow,
  options?: { signal?: AbortSignal; preserveErrors?: boolean },
): Promise<EventRecordDetailData> {
  const normalizedEventId = eventId.trim();
  if (!normalizedEventId) return emptyEventRecordDetail();
  const request = fetchPrivateJson<EventRecordDetailData>(
    "/api/private/event-record-detail",
    {
      siteId,
      eventId: normalizedEventId,
      ...(window ? { from: window.from, to: window.to } : {}),
    },
    { signal: options?.signal },
  );
  return options?.preserveErrors
    ? request
    : request.catch((error) =>
        fallbackUnlessAborted(error, emptyEventRecordDetail),
      );
}
export async function fetchJourneyEventDetail(
  siteId: string,
  eventId: string,
  eventKind: Exclude<JourneyEvent["kind"], "custom">,
  window?: TimeWindow,
  options?: {
    sessionId?: string;
    visitId?: string;
    signal?: AbortSignal;
    preserveErrors?: boolean;
  },
): Promise<JourneyEventDetailData> {
  const normalizedEventId = eventId.trim();
  if (!normalizedEventId) return emptyJourneyEventDetail();

  const params = {
    siteId,
    eventId: normalizedEventId,
    eventKind,
    ...(window ? { from: window.from, to: window.to } : {}),
    ...(options?.sessionId?.trim()
      ? { sessionId: options.sessionId.trim() }
      : {}),
    ...(options?.visitId?.trim() ? { visitId: options.visitId.trim() } : {}),
  };
  const request = fetchPrivateJson<JourneyEventDetailData>(
    "/api/private/journey-event-detail",
    params,
    { signal: options?.signal },
  );
  return options?.preserveErrors
    ? request
    : request.catch((error) =>
        fallbackUnlessAborted(error, emptyJourneyEventDetail),
      );
}

export type EventComparisonTab = "name" | "path" | "title" | "hostname";
export async function fetchEventComparisonTab(
  siteId: string,
  window: TimeWindow,
  tab: EventComparisonTab,
  filters: FilterDocument,
  options?: DashboardListRequestOptions & { resolvedScope?: FilterScope },
): Promise<OverviewTabData["data"]> {
  const payload = await fetchPrivateJson<OverviewTabData>(
    `/api/private/events-compare-${tab}`,
    withComparison(
      withFilters(
        withPagination(
          {
            siteId,
            from: window.from,
            to: window.to,
            timeZone: window.timeZone,
            ...(options?.search?.trim()
              ? { search: options.search.trim() }
              : {}),
            ...(options?.sort ? { sort: options.sort } : {}),
            ...(options?.direction ? { direction: options.direction } : {}),
          },
          options,
          100,
        ),
        filters,
        options?.resolvedScope,
      ),
      options?.comparison,
      { metric: options?.comparisonMetric, sortBy: options?.comparisonSortBy },
    ),
    { signal: options?.signal, transport: options?.transport },
  );
  const data = normalizePaginatedCollection<
    OverviewTabData["data"]["items"][number]
  >(payload.data);
  const items = normalizeOverviewRows(data.items);
  return {
    ...data,
    items:
      tab === "name"
        ? items.map((row) => {
            const kind = row.kind;
            return kind && kind !== "custom"
              ? {
                  ...row,
                  label: eventDisplayLabel(row.label, kind),
                  value: eventDisplayLabel(row.value ?? row.label, kind),
                }
              : row;
          })
        : items,
  };
}

export const EVENT_PAGE_SIZE = 50;
export const DEFAULT_EVENT_RECORD_SORT = {
  key: "occurredAt",
  direction: "desc",
} as const;
export const EVENT_INITIAL_TREND_LIMIT = 18;
export function startEventsInitialReads(
  siteId: string,
  window: TimeWindow,
  search: URLSearchParams,
  transport: PrivateReadTransport,
): void {
  const filters = parseFilterDocumentFromSearchParams(search);
  const comparison = resolveDashboardComparisonQuery(search, window, filters);
  const ignore = (p: Promise<unknown>) => {
    void p.catch(() => undefined);
  };
  ignore(fetchEventsSummary(siteId, window, filters, { transport }));
  ignore(
    fetchEventsTrend(siteId, window, filters, {
      limit: EVENT_INITIAL_TREND_LIMIT,
      transport,
    }),
  );
  ignore(
    fetchEventsRecords(siteId, window, filters, {
      limit: EVENT_PAGE_SIZE,
      sortBy: DEFAULT_EVENT_RECORD_SORT.key,
      sortDir: DEFAULT_EVENT_RECORD_SORT.direction,
      transport,
    }),
  );
  if (comparison) {
    for (const tab of ["name", "path"] as const)
      ignore(
        fetchEventComparisonTab(siteId, window, tab, filters, {
          limit: 100,
          sort: "views",
          direction: "desc",
          comparison,
          comparisonMetric: "views",
          comparisonSortBy: "current",
          transport,
        }),
      );
    ignore(
      fetchEventsSummary(siteId, comparison.window, comparison.filters, {
        transport,
      }),
    );
    ignore(
      fetchEventsTrend(siteId, comparison.window, comparison.filters, {
        limit: EVENT_INITIAL_TREND_LIMIT,
        transport,
      }),
    );
  }
}
