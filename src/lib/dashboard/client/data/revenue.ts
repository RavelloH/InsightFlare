import type { PrivateRequestParams } from "@/lib/dashboard/client/data/types";
import {
  fetchPrivateJson,
  fetchPrivateJsonMutate,
} from "@/lib/dashboard/client/request";
import { withFilters } from "@/lib/dashboard/client/utils";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";
import type { RevenueOrderDistribution } from "@/lib/revenue/distribution";
import type {
  RevenueBreakdown,
  RevenueBreakdownTrend,
  RevenueDimension,
  RevenueIdentity,
  RevenueOrdersPage,
  RevenueRefundState,
  RevenueReport,
  RevenueSort,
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

const isDemo = import.meta.env.VITE_DEMO_MODE === "1";
/** The demo keeps nothing on its server, so the page remembers what it ignored. */
const demoDismissed = new Set<string>();

function withoutDismissed(siteId: string, report: RevenueReport) {
  const diagnostics = report.diagnostics;
  if (!diagnostics) return report;
  const issues = diagnostics.issues.filter(
    (item) => !demoDismissed.has(`${siteId}:${item.conflictId}`),
  );
  return {
    ...report,
    diagnostics: {
      ...diagnostics,
      issues,
      conflictingReports:
        diagnostics.conflictingReports -
        (diagnostics.issues.length - issues.length),
    },
  };
}

/** The orders of one currency, or all orders converted to it. */
export interface RevenueCurrencySource {
  readonly currency: string;
  readonly converted: boolean;
}

export const currencyParams = ({
  currency,
  converted,
}: RevenueCurrencySource): PrivateRequestParams =>
  converted ? { convert: currency } : { currency };

/** Without a source, the site decides whether to convert. */
export function fetchRevenueReport(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  source: RevenueCurrencySource | null,
  signal?: AbortSignal,
): Promise<RevenueReport> {
  const report = read<RevenueReport>(
    "revenue-report",
    siteId,
    window,
    filters,
    { interval: window.interval, ...(source && currencyParams(source)) },
    signal,
  );
  return isDemo
    ? report.then((value) => withoutDismissed(siteId, value))
    : report;
}

export function fetchRevenueBreakdown(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  options: RevenueCurrencySource & {
    readonly dimension: RevenueDimension;
    readonly sort?: RevenueSort;
    readonly signal?: AbortSignal;
  },
): Promise<RevenueBreakdown> {
  const { dimension, sort, signal } = options;
  return read(
    "revenue-breakdown",
    siteId,
    window,
    filters,
    {
      ...currencyParams(options),
      dimension,
      limit: 200,
      ...(sort ? { sort: sort.key, direction: sort.direction } : {}),
    },
    signal,
  );
}

/** The breakdown over time, for a chart of its largest values. */
export function fetchRevenueBreakdownTrend(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  options: RevenueCurrencySource & {
    readonly dimension: RevenueDimension;
    readonly signal?: AbortSignal;
  },
): Promise<RevenueBreakdownTrend> {
  const { dimension, signal } = options;
  return read(
    "revenue-breakdown",
    siteId,
    window,
    filters,
    {
      ...currencyParams(options),
      dimension,
      limit: 50,
      interval: window.interval,
    },
    signal,
  );
}

export function fetchRevenueDistribution(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  options: RevenueCurrencySource & { readonly signal?: AbortSignal },
): Promise<RevenueOrderDistribution> {
  return read(
    "revenue-distribution",
    siteId,
    window,
    filters,
    currencyParams(options),
    options.signal,
  );
}

export function fetchRevenueOrders(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  options: RevenueCurrencySource & {
    readonly search?: string;
    readonly refund?: RevenueRefundState;
    readonly link?: RevenueIdentity;
    readonly cursor?: string | null;
    readonly signal?: AbortSignal;
  },
): Promise<RevenueOrdersPage> {
  const { search, refund, link, cursor, signal } = options;
  return read(
    "revenue-orders",
    siteId,
    window,
    filters,
    {
      ...currencyParams(options),
      ...(search ? { search } : {}),
      ...(refund ? { refund } : {}),
      ...(link ? { link } : {}),
      ...(cursor ? { cursor } : {}),
    },
    signal,
  );
}

export async function dismissRevenueConflict(
  siteId: string,
  id: number,
): Promise<void> {
  await fetchPrivateJsonMutate("/api/private/revenue-conflicts", "DELETE", {
    siteId,
    id,
  });
  if (isDemo) demoDismissed.add(`${siteId}:${id}`);
}
