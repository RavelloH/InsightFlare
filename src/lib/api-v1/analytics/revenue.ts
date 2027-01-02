import type { AnalysisDefinitionReader } from "@/lib/api-v1/analytics/analysis-definition-reader";
import {
  SiteRevenueBreakdownQueryDtoSchema,
  SiteRevenueOrdersSearchQueryDtoSchema,
  SiteRevenueSummaryQueryDtoSchema,
  SiteRevenueTimeseriesQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import type { AnalyticsQueryExecutor } from "@/lib/edge/analytics/composition/query-runtime";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type {
  RevenueCurrencyBreakdown,
  RevenueDimension,
  RevenueOrdersPage,
  RevenueReport,
} from "@/lib/revenue/report";
import {
  projectRevenueBreakdown,
  projectRevenueOrders,
  projectRevenueSummary,
  projectRevenueTimeseries,
  type RevenueResult,
} from "@/lib/revenue/results";

import { handlePlannedSiteList } from "./site-list";

type Execution = Parameters<typeof handlePlannedSiteList>[6];

const response = ({ data, currencyConversion }: RevenueResult<unknown>) => ({
  data,
  meta: { currencyConversion },
});
/** The API never follows the reporting currency of the site by itself. */
const reportQuery = ({ convertTo }: { convertTo?: string }) => ({
  convert: convertTo ?? null,
});

export function handlePlannedSiteRevenueSummary(
  request: Request,
  principal: ApiKeyPrincipal,
  siteId: string,
  executor: AnalyticsQueryExecutor,
  execution?: Execution,
  definitions?: AnalysisDefinitionReader,
): Promise<Response> {
  return handlePlannedSiteList(
    request,
    principal,
    siteId,
    SiteRevenueSummaryQueryDtoSchema,
    "site.analytics.revenueSummary",
    executor,
    execution,
    definitions,
    {},
    {},
    {
      query: reportQuery,
      result: (value) =>
        response(projectRevenueSummary(value as RevenueReport)),
    },
  );
}
export function handlePlannedSiteRevenueTimeseries(
  request: Request,
  principal: ApiKeyPrincipal,
  siteId: string,
  executor: AnalyticsQueryExecutor,
  execution?: Execution,
  definitions?: AnalysisDefinitionReader,
): Promise<Response> {
  return handlePlannedSiteList(
    request,
    principal,
    siteId,
    SiteRevenueTimeseriesQueryDtoSchema,
    "site.analytics.revenueTimeseries",
    executor,
    execution,
    definitions,
    {},
    {},
    {
      query: (input) => ({
        ...reportQuery(input),
        // The points need the visitors of each bucket and nothing else.
        bucketVisitors: true,
        amountsOnly: true,
      }),
      result: (value, { interval }) =>
        response(projectRevenueTimeseries(value as RevenueReport, interval)),
    },
  );
}
export function handlePlannedSiteRevenueBreakdown(
  request: Request,
  principal: ApiKeyPrincipal,
  siteId: string,
  executor: AnalyticsQueryExecutor,
  execution: Execution,
  definitions: AnalysisDefinitionReader | undefined,
  dimension: RevenueDimension,
): Promise<Response> {
  return handlePlannedSiteList(
    request,
    principal,
    siteId,
    SiteRevenueBreakdownQueryDtoSchema,
    "site.analytics.revenueBreakdown",
    executor,
    execution,
    definitions,
    {},
    { dimension },
    {
      query: ({ convertTo }) => ({ convert: convertTo }),
      result: (value, { convertTo }) =>
        response(
          projectRevenueBreakdown(
            value as RevenueCurrencyBreakdown,
            dimension,
            convertTo,
          ),
        ),
    },
  );
}
export function handlePlannedSiteRevenueOrdersSearch(
  request: Request,
  principal: ApiKeyPrincipal,
  siteId: string,
  executor: AnalyticsQueryExecutor,
  execution?: Execution,
  definitions?: AnalysisDefinitionReader,
): Promise<Response> {
  return handlePlannedSiteList(
    request,
    principal,
    siteId,
    SiteRevenueOrdersSearchQueryDtoSchema,
    "site.analytics.revenueOrdersSearch",
    executor,
    execution,
    definitions,
    {},
    {},
    {
      query: ({ currency, convertTo, refundStatus, link }) => ({
        currency: convertTo ?? currency,
        convert: convertTo !== undefined,
        refund: refundStatus,
        link,
      }),
      result: (value, { convertTo }) =>
        response(projectRevenueOrders(value as RevenueOrdersPage, convertTo)),
    },
  );
}
