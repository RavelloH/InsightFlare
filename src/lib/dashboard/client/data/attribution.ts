import type {
  AttributionCounting,
  AttributionDimension,
  AttributionLookback,
  AttributionReport,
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
  /** Also read the trend and the visitors under the filter. */
  readonly trend: boolean;
  /** For everything but purchases. */
  readonly counting: AttributionCounting;
  /** The rest is only for purchases. */
  readonly renewals: boolean;
  /** Without a source, the site decides whether to convert. */
  readonly source: RevenueCurrencySource | null;
}

/** All models of one dimension in one report. */
export async function fetchAttributionReport(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  {
    conversion,
    dimension,
    lookback,
    trend,
    counting,
    renewals,
    source,
  }: AttributionRequest,
  signal?: AbortSignal,
): Promise<AttributionReport> {
  const response = await fetchPrivateJson<{ data: AttributionReport }>(
    "/api/private/attribution-report",
    withFilters(
      {
        siteId,
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
        conversion,
        dimension,
        lookback,
        ...(trend ? { interval: window.interval } : {}),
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
