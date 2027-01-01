import type { z } from "zod";

import { type ApiV1ApplicationOperationId } from "@/lib/api-v1/application/registry";
import { readBoundedJson } from "@/lib/api-v1/application/request-budget";
import {
  type ApiV1ErrorIssue,
  fromInputIssues,
  fromRequestBodyError,
  fromZodIssues,
} from "@/lib/api-v1/contract/errors";
import {
  CreateAnnotationInputSchema,
  CreateFunnelInputSchema,
  CreateGoalInputSchema,
  CreateProjectInputSchema,
  CreateSiteInputSchema,
  DeleteProjectInputSchema,
  DeleteSiteInputSchema,
  FunnelResourceSchema,
  GetAnnotationInputSchema,
  GetFunnelInputSchema,
  GetGoalInputSchema,
  GetPrivacySettingsInputSchema,
  GetProjectInputSchema,
  GetSiteInputSchema,
  GoalResourceSchema,
  ListAnnotationsInputSchema,
  ListFunnelsInputSchema,
  ListGoalsInputSchema,
  ListProjectsInputSchema,
  ListSitesInputSchema,
  SiteSettingsInputSchema,
  TrackingScriptInputSchema,
  UpdateAnnotationInputSchema,
  UpdateFunnelInputSchema,
  UpdateGoalInputSchema,
  UpdatePrivacySettingsInputSchema,
  UpdateProjectInputSchema,
  UpdateSharingSettingsInputSchema,
  UpdateSiteInputSchema,
  UpdateTrackingSettingsInputSchema,
} from "@/lib/api-v1/contract/resources";
import {
  jsonError,
  jsonSuccess,
  methodNotAllowed,
} from "@/lib/api-v1/contract/wire-helpers";
import {
  createResourceApplicationService,
  funnelVersion,
  goalVersion,
} from "@/lib/api-v1/resources/application-service";
import { validateD1FunnelConfigForWrite } from "@/lib/edge/analytics/composition/d1";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import { canAccessSiteId } from "@/lib/edge/auth/api-key-auth";
import type { Env } from "@/lib/edge/types";
type ResourceRouteId =
  | "sites.list"
  | "sites.create"
  | "sites.get"
  | "sites.update"
  | "sites.delete"
  | "projects.list"
  | "projects.create"
  | "projects.get"
  | "projects.update"
  | "projects.delete"
  | "settings.tracking.get"
  | "settings.tracking.update"
  | "settings.privacy.get"
  | "settings.privacy.update"
  | "settings.sharing.get"
  | "settings.sharing.update"
  | "settings.trackingScript.get"
  | "funnels.list"
  | "funnels.create"
  | "funnels.get"
  | "funnels.update"
  | "funnels.delete"
  | "annotations.list"
  | "annotations.create"
  | "annotations.get"
  | "annotations.update"
  | "annotations.delete"
  | "goals.list"
  | "goals.create"
  | "goals.get"
  | "goals.update"
  | "goals.delete";
interface ResourceRouteConfig {
  readonly operation: ResourceRouteId;
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly scope:
    | "site:read"
    | "site:write"
    | "site_config:read"
    | "site_config:write"
    | "analysis:read"
    | "analysis:write";
  readonly schema: z.ZodType;
  readonly successStatus?: 200 | 201 | 204;
}
const routeConfigs: Record<ResourceRouteId, ResourceRouteConfig> = {
  "sites.list": {
    operation: "sites.list",
    method: "GET",
    scope: "site:read",
    schema: ListSitesInputSchema,
  },
  "sites.create": {
    operation: "sites.create",
    method: "POST",
    scope: "site:write",
    schema: CreateSiteInputSchema,
    successStatus: 201,
  },
  "sites.get": {
    operation: "sites.get",
    method: "GET",
    scope: "site:read",
    schema: GetSiteInputSchema,
  },
  "sites.update": {
    operation: "sites.update",
    method: "PATCH",
    scope: "site:write",
    schema: UpdateSiteInputSchema,
  },
  "sites.delete": {
    operation: "sites.delete",
    method: "DELETE",
    scope: "site:write",
    schema: DeleteSiteInputSchema,
    successStatus: 204,
  },
  "projects.list": {
    operation: "projects.list",
    method: "GET",
    scope: "site:read",
    schema: ListProjectsInputSchema,
  },
  "projects.create": {
    operation: "projects.create",
    method: "POST",
    scope: "site:write",
    schema: CreateProjectInputSchema,
    successStatus: 201,
  },
  "projects.get": {
    operation: "projects.get",
    method: "GET",
    scope: "site:read",
    schema: GetProjectInputSchema,
  },
  "projects.update": {
    operation: "projects.update",
    method: "PATCH",
    scope: "site:write",
    schema: UpdateProjectInputSchema,
  },
  "projects.delete": {
    operation: "projects.delete",
    method: "DELETE",
    scope: "site:write",
    schema: DeleteProjectInputSchema,
    successStatus: 204,
  },
  "settings.tracking.get": {
    operation: "settings.tracking.get",
    method: "GET",
    scope: "site_config:read",
    schema: SiteSettingsInputSchema,
  },
  "settings.tracking.update": {
    operation: "settings.tracking.update",
    method: "PATCH",
    scope: "site_config:write",
    schema: UpdateTrackingSettingsInputSchema,
  },
  "settings.privacy.get": {
    operation: "settings.privacy.get",
    method: "GET",
    scope: "site_config:read",
    schema: GetPrivacySettingsInputSchema,
  },
  "settings.privacy.update": {
    operation: "settings.privacy.update",
    method: "PATCH",
    scope: "site_config:write",
    schema: UpdatePrivacySettingsInputSchema,
  },
  "settings.sharing.get": {
    operation: "settings.sharing.get",
    method: "GET",
    scope: "site_config:read",
    schema: SiteSettingsInputSchema,
  },
  "settings.sharing.update": {
    operation: "settings.sharing.update",
    method: "PATCH",
    scope: "site_config:write",
    schema: UpdateSharingSettingsInputSchema,
  },
  "settings.trackingScript.get": {
    operation: "settings.trackingScript.get",
    method: "GET",
    scope: "site_config:read",
    schema: TrackingScriptInputSchema,
  },
  "funnels.list": {
    operation: "funnels.list",
    method: "GET",
    scope: "analysis:read",
    schema: ListFunnelsInputSchema,
  },
  "funnels.create": {
    operation: "funnels.create",
    method: "POST",
    scope: "analysis:write",
    schema: CreateFunnelInputSchema,
    successStatus: 201,
  },
  "funnels.get": {
    operation: "funnels.get",
    method: "GET",
    scope: "analysis:read",
    schema: GetFunnelInputSchema,
  },
  "funnels.update": {
    operation: "funnels.update",
    method: "PATCH",
    scope: "analysis:write",
    schema: UpdateFunnelInputSchema,
  },
  "funnels.delete": {
    operation: "funnels.delete",
    method: "DELETE",
    scope: "analysis:write",
    schema: GetFunnelInputSchema,
    successStatus: 204,
  },
  "annotations.list": {
    operation: "annotations.list",
    method: "GET",
    scope: "analysis:read",
    schema: ListAnnotationsInputSchema,
  },
  "annotations.create": {
    operation: "annotations.create",
    method: "POST",
    scope: "analysis:write",
    schema: CreateAnnotationInputSchema,
    successStatus: 201,
  },
  "annotations.get": {
    operation: "annotations.get",
    method: "GET",
    scope: "analysis:read",
    schema: GetAnnotationInputSchema,
  },
  "annotations.update": {
    operation: "annotations.update",
    method: "PATCH",
    scope: "analysis:write",
    schema: UpdateAnnotationInputSchema,
  },
  "annotations.delete": {
    operation: "annotations.delete",
    method: "DELETE",
    scope: "analysis:write",
    schema: GetAnnotationInputSchema,
    successStatus: 204,
  },
  "goals.list": {
    operation: "goals.list",
    method: "GET",
    scope: "analysis:read",
    schema: ListGoalsInputSchema,
  },
  "goals.create": {
    operation: "goals.create",
    method: "POST",
    scope: "analysis:write",
    schema: CreateGoalInputSchema,
    successStatus: 201,
  },
  "goals.get": {
    operation: "goals.get",
    method: "GET",
    scope: "analysis:read",
    schema: GetGoalInputSchema,
  },
  "goals.update": {
    operation: "goals.update",
    method: "PATCH",
    scope: "analysis:write",
    schema: UpdateGoalInputSchema,
  },
  "goals.delete": {
    operation: "goals.delete",
    method: "DELETE",
    scope: "analysis:write",
    schema: GetGoalInputSchema,
    successStatus: 204,
  },
};
function acceptsJson(request: Request): boolean {
  const accept = request.headers.get("accept");
  return (
    !accept ||
    accept.split(",").some((part) => {
      const type = part.split(";", 1)[0]?.trim().toLowerCase();
      return (
        type === "application/json" ||
        type === "application/*" ||
        type === "*/*"
      );
    })
  );
}
function error(
  request: Request,
  code:
    | "validation_failed"
    | "payload_too_large"
    | "resource_not_found"
    | "missing_scope"
    | "unsupported_media_type"
    | "not_acceptable"
    | "invalid_cursor"
    | "invalid_input"
    | "internal_error"
    | "conflict"
    | "precondition_failed",
  issues?: readonly ApiV1ErrorIssue[],
): Response {
  const map = {
    validation_failed: [400, "Request validation failed"],
    payload_too_large: [
      413,
      "The request payload exceeds the configured size limit",
    ],
    resource_not_found: [404, "Resource not found"],
    missing_scope: [403, "The API key lacks the required scope"],
    unsupported_media_type: [415, "Expected application/json"],
    not_acceptable: [406, "Only application/json is supported"],
    invalid_cursor: [400, "The pagination cursor is invalid"],
    invalid_input: [400, "The analysis configuration is invalid"],
    internal_error: [500, "An internal error occurred"],
    conflict: [409, "The resource conflicts with an existing resource"],
    precondition_failed: [
      412,
      "The resource version no longer matches If-Match",
    ],
  } as const;
  const [status, message] = map[code];
  return jsonError(code, message, status, undefined, request, issues);
}
/** Strict HTTP adapter for typed non-analytics API v1 resources. */
export async function handlePlannedResourceRoute(input: {
  readonly request: Request;
  readonly env: Env;
  readonly principal: ApiKeyPrincipal;
  readonly routeId: ResourceRouteId;
  readonly siteId?: string;
  readonly projectId?: string;
  readonly funnelId?: string;
  readonly goalId?: string;
  readonly annotationId?: string;
  readonly allow?: string;
}): Promise<Response> {
  const config = routeConfigs[input.routeId];
  const { request, principal } = input;
  if (request.method !== config.method) {
    return methodNotAllowed(request, input.allow ?? config.method);
  }
  if (request.headers.has("content-encoding")) {
    return error(request, "unsupported_media_type");
  }
  if (!principal.scopes.includes(config.scope))
    return error(request, "missing_scope");
  if (input.siteId && !canAccessSiteId(principal, input.siteId))
    return error(request, "resource_not_found");
  if (input.projectId && !canAccessSiteId(principal, input.projectId))
    return error(request, "resource_not_found");
  if (!acceptsJson(request)) return error(request, "not_acceptable");
  if (config.method !== "GET" && config.method !== "DELETE") {
    if (
      request.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    ) {
      return error(request, "unsupported_media_type");
    }
  }
  let body: unknown = {};
  if (config.method === "POST" || config.method === "PATCH") {
    try {
      body = await readBoundedJson(request);
    } catch (readError) {
      return error(
        request,
        readError instanceof Error && readError.message === "body_too_large"
          ? "payload_too_large"
          : "validation_failed",
        fromRequestBodyError(readError),
      );
    }
  }
  const isPaginatedCollection =
    config.operation === "sites.list" ||
    config.operation === "projects.list" ||
    config.operation === "funnels.list" ||
    config.operation === "goals.list" ||
    config.operation === "annotations.list";
  const query = new URL(request.url).searchParams;
  const isAnnotationsList = config.operation === "annotations.list";
  const isProjectsList = config.operation === "projects.list";
  const allowedQueryKeys = isAnnotationsList
    ? ["limit", "cursor", "from", "to"]
    : isProjectsList
      ? ["limit", "cursor", "search"]
      : ["limit", "cursor"];
  if (
    (isAnnotationsList || isProjectsList) &&
    [...query.keys()].some(
      (key) =>
        !allowedQueryKeys.includes(key) ||
        query.getAll(key).length !== 1 ||
        query.get(key)?.trim() === "",
    )
  ) {
    return error(request, "validation_failed");
  }
  const queryInput = isPaginatedCollection
    ? [...query.keys()].every((key) => allowedQueryKeys.includes(key))
      ? {
          ...(isAnnotationsList && query.has("from")
            ? { from: Number(query.get("from")) }
            : {}),
          ...(isAnnotationsList && query.has("to")
            ? { to: Number(query.get("to")) }
            : {}),
          page: {
            ...(query.has("limit")
              ? { limit: Number(query.get("limit")) }
              : {}),
            ...(query.has("cursor") ? { cursor: query.get("cursor") } : {}),
            ...(isProjectsList && query.has("search")
              ? { search: query.get("search") }
              : {}),
          },
        }
      : null
    : {};
  const isPrivacySettings =
    config.operation === "settings.privacy.get" ||
    config.operation === "settings.privacy.update";
  let privacyQueryInput: { includeDetails?: boolean } = {};
  if (isPrivacySettings) {
    if (
      config.operation === "settings.privacy.update" &&
      body &&
      typeof body === "object" &&
      "includeDetails" in body
    ) {
      return error(request, "validation_failed");
    }
    if (query.has("includeDetails")) {
      const values = query.getAll("includeDetails");
      const raw = values.length === 1 ? values[0] : null;
      if (raw !== "true" && raw !== "false") {
        return error(request, "validation_failed");
      }
      privacyQueryInput = { includeDetails: raw === "true" };
    }
  }
  const base = {
    ...(body && typeof body === "object" ? body : {}),
    ...(queryInput ?? {}),
    ...privacyQueryInput,
    ...(input.siteId ? { siteId: input.siteId } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.funnelId ? { funnelId: input.funnelId } : {}),
    ...(input.goalId ? { goalId: input.goalId } : {}),
    ...(input.annotationId ? { annotationId: input.annotationId } : {}),
    ...(config.operation === "settings.trackingScript.get"
      ? { origin: new URL(request.url).origin }
      : {}),
  };
  const parsed = config.schema.safeParse(base);
  if (!parsed.success) {
    return error(
      request,
      "validation_failed",
      fromZodIssues(parsed.error.issues),
    );
  }
  const service = createResourceApplicationService(input.env, {
    validateFunnelConfigForStorage: validateD1FunnelConfigForWrite,
  });
  const kind = config.operation.startsWith("goals.")
    ? "goal"
    : config.operation.startsWith("funnels.")
      ? "funnel"
      : null;
  const conditional =
    config.operation === "projects.update" ||
    (kind !== null &&
      (config.method === "PATCH" || config.method === "DELETE"));
  const idempotent = kind !== null && config.method === "POST";
  const match = conditional ? request.headers.get("if-match") : null;
  const idempotency = idempotent
    ? request.headers.get("idempotency-key")
    : null;
  if (match !== null && !/^"[a-f0-9]{64}"$/.test(match))
    return error(request, "validation_failed");
  if (idempotency !== null && !/^[!-~]{8,128}$/.test(idempotency))
    return error(request, "validation_failed");
  const version = match?.slice(1, -1);
  const createKey =
    idempotency === null
      ? undefined
      : JSON.stringify(["api-v1", principal.keyId, idempotency]);
  const result = await service.execute(
    {
      teamId: principal.teamId,
      siteIds: principal.siteIds,
      ...(config.operation === "projects.update" && version
        ? { expectedSiteVersion: version }
        : {}),
      ...(kind === "goal"
        ? {
            ...(version ? { expectedGoalVersion: version } : {}),
            ...(createKey
              ? {
                  goalCreateKey: createKey,
                  creationPrincipal: { apiKeyId: principal.keyId },
                }
              : {}),
          }
        : kind === "funnel"
          ? {
              ...(version ? { expectedFunnelVersion: version } : {}),
              ...(createKey
                ? {
                    funnelCreateKey: createKey,
                    creationPrincipal: { apiKeyId: principal.keyId },
                  }
                : {}),
            }
          : {}),
    },
    config.operation as ApiV1ApplicationOperationId,
    parsed.data as never,
    { signal: request.signal },
  );
  if (!result.ok) {
    const code = result.error.code;
    return error(
      request,
      code === "not_found"
        ? "resource_not_found"
        : code === "precondition_failed"
          ? "precondition_failed"
          : code === "conflict"
            ? version && kind !== null
              ? "precondition_failed"
              : "conflict"
            : code === "forbidden"
              ? "missing_scope"
              : code === "invalid_cursor"
                ? "invalid_cursor"
                : code === "invalid_input"
                  ? "validation_failed"
                  : "internal_error",
      code === "invalid_input"
        ? fromInputIssues([
            {
              path: "",
              code: "invalid_input",
              message: "The resource request is invalid.",
            },
          ])
        : undefined,
    );
  }
  if (config.successStatus === 204) return new Response(null, { status: 204 });
  const etag =
    kind === "goal" && !config.operation.endsWith(".list")
      ? await goalVersion(GoalResourceSchema.parse(result.value))
      : kind === "funnel" && !config.operation.endsWith(".list")
        ? await funnelVersion(FunnelResourceSchema.parse(result.value))
        : result.version;
  return jsonSuccess(result.value, {
    ...(etag ? { headers: { etag: '"' + etag + '"' } } : {}),
    request,
    status: config.successStatus,
    includeGeneratedAt: !config.operation.startsWith("annotations."),
  });
}
