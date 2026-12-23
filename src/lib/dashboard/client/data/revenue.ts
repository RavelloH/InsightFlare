import type { PrivateRequestParams } from "@/lib/dashboard/client/data/types";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import { withFilters } from "@/lib/dashboard/client/utils";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";
import type {
  RevenueBreakdown,
  RevenueBreakdownTrend,
  RevenueDimension,
  RevenueOrdersPage,
  RevenueRefundState,
  RevenueReport,
} from "@/lib/revenue/report";

async function read<T>(
  path: string,
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  params: PrivateRequestParams,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetchPrivateJson<{ data: T }>(
    `/api/private/${path}`,
    withFilters(
      {
        siteId,
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
        ...params,
      },
      filters,
    ),
    { signal },
  );
  return response.data;
}

export function fetchRevenueReport(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  signal?: AbortSignal,
): Promise<RevenueReport> {
  return read(
    "revenue-report",
    siteId,
    window,
    filters,
    { interval: window.interval },
    signal,
  );
}

export function fetchRevenueBreakdown(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  options: {
    readonly currency: string;
    readonly dimension: RevenueDimension;
    readonly signal?: AbortSignal;
  },
): Promise<RevenueBreakdown> {
  const { currency, dimension, signal } = options;
  return read(
    "revenue-breakdown",
    siteId,
    window,
    filters,
    { currency, dimension, limit: 200 },
    signal,
  );
}

/** The breakdown over time, for a chart of its largest values. */
export function fetchRevenueBreakdownTrend(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  options: {
    readonly currency: string;
    readonly dimension: RevenueDimension;
    readonly signal?: AbortSignal;
  },
): Promise<RevenueBreakdownTrend> {
  const { currency, dimension, signal } = options;
  return read(
    "revenue-breakdown",
    siteId,
    window,
    filters,
    { currency, dimension, limit: 50, interval: window.interval },
    signal,
  );
}

export function fetchRevenueOrders(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  options: {
    readonly currency: string;
    readonly search?: string;
    readonly refund?: RevenueRefundState;
    readonly cursor?: string | null;
    readonly signal?: AbortSignal;
  },
): Promise<RevenueOrdersPage> {
  const { currency, search, refund, cursor, signal } = options;
  return read(
    "revenue-orders",
    siteId,
    window,
    filters,
    {
      currency,
      ...(search ? { search } : {}),
      ...(refund ? { refund } : {}),
      ...(cursor ? { cursor } : {}),
    },
    signal,
  );
}
