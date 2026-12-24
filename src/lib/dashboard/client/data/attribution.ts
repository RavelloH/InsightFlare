import type { AttributionPathReport } from "@/lib/attribution/paths";
import {
  type AttributionCounting,
  type AttributionDimension,
  type AttributionLookback,
  type AttributionMatch,
  type AttributionReport,
  formatAttributionMatch,
} from "@/lib/attribution/report";
import {
  currencyParams,
  type RevenueCurrencySource,
} from "@/lib/dashboard/client/data/revenue";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import { withFilters } from "@/lib/dashboard/client/utils";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";

export interface AttributionRequest {
  /** As `parseAttributionConversion` reads it. */
  readonly conversion: string;
  readonly dimension: AttributionDimension;
  readonly lookback: AttributionLookback;
  /** For everything but purchases. */
  readonly counting: AttributionCounting;
  /** The rest is only for purchases. */
  readonly renewals: boolean;
  /** Without a source, the site decides whether to convert. */
  readonly source: RevenueCurrencySource | null;
}

async function fetchReport<Report>(
  name: "attribution-report" | "attribution-paths",
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  {
    conversion,
    dimension,
    lookback,
    counting,
    renewals,
    source,
  }: AttributionRequest,
  signal: AbortSignal | undefined,
  extra: Record<string, string> = {},
): Promise<Report> {
  const response = await fetchPrivateJson<{ data: Report }>(
    `/api/private/${name}`,
    withFilters(
      {
        siteId,
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
        conversion,
        dimension,
        lookback,
        ...extra,
        ...(conversion === "purchase"
          ? {
              ...(renewals ? { renewals: 1 } : {}),
              ...(source ? currencyParams(source) : {}),
            }
          : { counting }),
      },
      filters,
    ),
    { signal },
  );
  return response.data;
}

/** All models of one dimension in one report. */
export const fetchAttributionReport = (
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  {
    trend,
    match,
    ...request
  }: AttributionRequest & {
    /** Also the trend and the visitors under the filter. */
    readonly trend: boolean;
    /** Only what the models credit to these sessions. */
    readonly match?: AttributionMatch;
  },
  signal?: AbortSignal,
) =>
  fetchReport<AttributionReport>(
    "attribution-report",
    siteId,
    window,
    filters,
    request,
    signal,
    {
      ...(trend ? { interval: window.interval } : {}),
      ...(match ? { credited: formatAttributionMatch(match) } : {}),
    },
  );

/** The sessions before the conversions, in order. */
export const fetchAttributionPaths = (
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  request: AttributionRequest,
  signal?: AbortSignal,
) =>
  fetchReport<AttributionPathReport>(
    "attribution-paths",
    siteId,
    window,
    filters,
    request,
    signal,
  );
