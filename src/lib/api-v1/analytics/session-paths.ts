import type { z } from "zod";

import type { AnalysisDefinitionReader } from "@/lib/api-v1/analytics/analysis-definition-reader";
import { SiteSessionPathsQueryDtoSchema } from "@/lib/api-v1/contract/dto/session-paths";
import type { AnalyticsQueryExecutor } from "@/lib/edge/analytics/composition/query-runtime";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { SessionPathReport } from "@/lib/session-paths/report";
import {
  projectSessionPaths,
  sessionPathOptions,
} from "@/lib/session-paths/results";

import { handlePlannedSiteList } from "./site-list";

export function handlePlannedSiteSessionPaths(
  request: Request,
  principal: ApiKeyPrincipal,
  siteId: string,
  executor: AnalyticsQueryExecutor,
  execution?: Parameters<typeof handlePlannedSiteList>[6],
  definitions?: AnalysisDefinitionReader,
): Promise<Response> {
  return handlePlannedSiteList<z.output<typeof SiteSessionPathsQueryDtoSchema>>(
    request,
    principal,
    siteId,
    SiteSessionPathsQueryDtoSchema,
    "site.analytics.sessionPaths",
    executor,
    execution,
    definitions,
    {},
    {},
    {
      query: (input) => ({ ...sessionPathOptions(input) }),
      result: (value, input) => ({
        data: projectSessionPaths(value as SessionPathReport, input),
        meta: {},
      }),
    },
  );
}
