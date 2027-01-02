import type { z } from "zod";

import type { AnalysisDefinitionReader } from "@/lib/api-v1/analytics/analysis-definition-reader";
import {
  SiteAttributionPathsQueryDtoSchema,
  SiteAttributionReportQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/attribution";
import { fromInputIssues } from "@/lib/api-v1/contract/errors";
import type { AttributionPathReport } from "@/lib/attribution/paths";
import type { AttributionReport } from "@/lib/attribution/report";
import {
  attributionQuery,
  type AttributionRequest,
  projectAttributionPaths,
  projectAttributionReport,
} from "@/lib/attribution/results";
import type { AnalyticsQueryExecutor } from "@/lib/edge/analytics/composition/query-runtime";
import {
  GOAL_FILTER_DSL_VERSION,
  parseGoalFilter,
} from "@/lib/edge/analytics/contract";
import { assertAnalyticsFilterAccess } from "@/lib/edge/analytics/contract/filter-access";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";

import { handlePlannedSiteList } from "./site-list";

type Execution = Parameters<typeof handlePlannedSiteList>[6];

/** A condition that a goal can use, about fields that the key may read. */
export function isReadableCondition(
  expression: string,
  scopes: readonly string[],
): boolean {
  try {
    assertAnalyticsFilterAccess(
      parseGoalFilter({
        filterDslVersion: GOAL_FILTER_DSL_VERSION,
        filterDsl: expression,
      }),
      { kind: "apiKey", scopes },
    );
    return true;
  } catch {
    return false;
  }
}

/** A saved goal is a definition; a condition is checked like that of a goal. */
function checkConversion(
  { conversion }: AttributionRequest,
  scopes: readonly string[],
) {
  if (conversion.kind === "goal" && !scopes.includes("analysis:read"))
    return { code: "missing_scope" as const };
  if (
    conversion.kind !== "filter" ||
    isReadableCondition(conversion.expression, scopes)
  )
    return null;
  return {
    code: "validation_failed" as const,
    issues: fromInputIssues([
      { path: "conversion.expression", code: "invalid_filter" },
    ]),
  };
}
const response = ({
  data,
  ...meta
}: {
  readonly data: unknown;
  readonly currencyConversion?: unknown;
}) => ({ data, meta });

export function handlePlannedSiteAttributionReport(
  request: Request,
  principal: ApiKeyPrincipal,
  siteId: string,
  executor: AnalyticsQueryExecutor,
  execution?: Execution,
  definitions?: AnalysisDefinitionReader,
): Promise<Response> {
  return handlePlannedSiteList<
    z.output<typeof SiteAttributionReportQueryDtoSchema>
  >(
    request,
    principal,
    siteId,
    SiteAttributionReportQueryDtoSchema,
    "site.analytics.attributionReport",
    executor,
    execution,
    definitions,
    {},
    {},
    {
      check: checkConversion,
      query: (input) => ({
        ...attributionQuery(input),
        match: input.creditedTo,
        models: input.models,
        visitors: true,
      }),
      result: (value, { models }) =>
        response(projectAttributionReport(value as AttributionReport, models)),
    },
  );
}

export function handlePlannedSiteAttributionPaths(
  request: Request,
  principal: ApiKeyPrincipal,
  siteId: string,
  executor: AnalyticsQueryExecutor,
  execution?: Execution,
  definitions?: AnalysisDefinitionReader,
): Promise<Response> {
  return handlePlannedSiteList<
    z.output<typeof SiteAttributionPathsQueryDtoSchema>
  >(
    request,
    principal,
    siteId,
    SiteAttributionPathsQueryDtoSchema,
    "site.analytics.attributionPaths",
    executor,
    execution,
    definitions,
    {},
    {},
    {
      check: checkConversion,
      query: attributionQuery,
      result: (value) =>
        response(projectAttributionPaths(value as AttributionPathReport)),
    },
  );
}
