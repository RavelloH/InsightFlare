import { z } from "zod";

import type { ApiV1ErrorCode } from "@/lib/api-v1/contract/errors";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import {
  copyCustomAnalysisSchema,
  createCustomAnalysisSchema,
  customAnalysisIdSchema,
  customAnalysisVersionSchema,
  listCustomAnalysesSchema,
  updateCustomAnalysisSchema,
} from "@/lib/custom-dashboards/contract/custom-analysis";
import {
  customAnalysisCardReadSchema,
  customAnalysisDraftReadSchema,
  generationCatalogSchema,
  prepareCustomAnalysisSchema,
} from "@/lib/custom-dashboards/contract/custom-analysis-interfaces";
import type { ApiKeyScope } from "@/lib/edge/auth/api-key-store";

const summary = z.strictObject({
  id: customAnalysisIdSchema,
  siteId: z.string(),
  name: z.string(),
  description: z.string(),
  updatedAt: z.number().int(),
});
const detail = summary.extend({
  createdAt: z.number().int(),
  configVersion: z.literal(2),
  version: customAnalysisVersionSchema,
  canEdit: z.boolean(),
  config: dashboardConfigV2Schema,
});
const page = z.strictObject({
  limit: z.number().int(),
  returned: z.number().int(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
});
const preset = z.strictObject({
  id: z.string(),
  version: z.number().int(),
  title: z.string(),
  description: z.string(),
  category: z.string(),
  events: z.strictObject({ min: z.number().int(), max: z.number().int() }),
  params: z.array(z.record(z.string(), z.json())),
});
const cardData = z
  .object({
    cardId: z.string(),
    status: z.enum(["complete", "partial", "unavailable", "not_applicable"]),
    queriesExecuted: z.number().int(),
    queryLimit: z.number().int(),
    queries: z.array(z.json()),
    datasets: z.array(z.json()),
    referenceDatasets: z.array(z.json()),
    transformIssues: z.array(z.json()),
  })
  .loose();
const cardResults = z.strictObject({
  cards: z.array(
    z.union([
      z.strictObject({ cardId: z.string(), data: cardData }),
      z.strictObject({
        cardId: z.string(),
        error: z.strictObject({ status: z.number().int(), code: z.string() }),
      }),
    ]),
  ),
});
const readScopes = ["analysis:read"] as const;
const writeScopes = ["analysis:read", "analysis:write"] as const;
// Saving validates every query against the caller's own analytics access.
const saveScopes = [...writeScopes, "analytics:read"] as const;
const dataScopes = ["analysis:read", "analytics:read"] as const;
const errors: readonly ApiV1ErrorCode[] = [
  "missing_scope",
  "resource_not_found",
  "validation_failed",
  "invalid_json",
  "invalid_cursor",
  "payload_too_large",
  "unsupported_media_type",
  "not_acceptable",
  "precondition_failed",
  "conflict",
  "resource_limit",
  "data_unavailable",
  "internal_error",
];

const projectAnalyses = "/api/v1/projects/{projectId}/custom-analyses";
function route<Action extends string>(
  action: Action,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  suffix: string,
  scopes: readonly ApiKeyScope[],
  requestSchema: z.ZodType,
  responseSchema: z.ZodType,
) {
  return {
    action,
    id: `customAnalyses.${action}` as const,
    lifecycle: "exposed" as const,
    path: projectAnalyses + suffix,
    method,
    scopes,
    requestSchema,
    responseSchema,
    declaredErrors: errors,
    pathParameterSchemas: {
      projectId: z.string().min(1).max(120),
      analysisId: customAnalysisIdSchema,
    },
  };
}

export const apiV1CustomAnalysisRoutes = [
  route(
    "list",
    "GET",
    "",
    readScopes,
    listCustomAnalysesSchema.extend({
      sort: listCustomAnalysesSchema.shape.sort.unwrap().optional(),
    }),
    z.strictObject({
      items: z.array(summary),
      pagination: page,
      canCreate: z.boolean(),
    }),
  ),
  route("create", "POST", "", saveScopes, createCustomAnalysisSchema, detail),
  route(
    "presets",
    "GET",
    "/presets",
    readScopes,
    z.strictObject({}),
    z.strictObject({ items: z.array(preset) }),
  ),
  route(
    "prepare",
    "POST",
    "/prepare",
    dataScopes,
    prepareCustomAnalysisSchema,
    z.strictObject({
      config: dashboardConfigV2Schema,
      omittedFields: z.array(z.json()),
      catalog: generationCatalogSchema.optional(),
    }),
  ),
  route(
    "preview",
    "POST",
    "/preview",
    dataScopes,
    customAnalysisDraftReadSchema,
    cardResults,
  ),
  route("read", "GET", "/{analysisId}", readScopes, z.strictObject({}), detail),
  route(
    "update",
    "PATCH",
    "/{analysisId}",
    saveScopes,
    updateCustomAnalysisSchema,
    detail,
  ),
  route(
    "archive",
    "DELETE",
    "/{analysisId}",
    writeScopes,
    z.strictObject({}),
    z.strictObject({ id: customAnalysisIdSchema }),
  ),
  route(
    "copy",
    "POST",
    "/{analysisId}/copy",
    saveScopes,
    copyCustomAnalysisSchema,
    detail,
  ),
  route(
    "data",
    "POST",
    "/{analysisId}/data",
    dataScopes,
    customAnalysisCardReadSchema,
    cardResults,
  ),
] as const;

export type ApiV1CustomAnalysisRoute =
  (typeof apiV1CustomAnalysisRoutes)[number];
