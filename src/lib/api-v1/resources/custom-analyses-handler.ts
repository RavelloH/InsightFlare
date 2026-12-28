import type { ApiV1CustomAnalysisRoute } from "@/lib/api-v1/application/custom-analysis-routes";
import { readBoundedJson } from "@/lib/api-v1/application/request-budget";
import {
  type ApiV1ErrorCode,
  apiV1ErrorRegistry,
} from "@/lib/api-v1/contract/errors";
import {
  jsonError,
  jsonSuccess,
  methodNotAllowed,
} from "@/lib/api-v1/contract/wire-helpers";
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import { customAnalysisIdSchema } from "@/lib/custom-dashboards/contract/custom-analysis";
import {
  customAnalysisCardReadSchema,
  customAnalysisDraftReadSchema,
  prepareCustomAnalysisSchema,
} from "@/lib/custom-dashboards/contract/custom-analysis-interfaces";
import { ANALYSIS_PRESETS } from "@/lib/custom-dashboards/presets/analyses";
import { runCustomAnalysisResource } from "@/lib/custom-dashboards/server/custom-analyses";
import {
  preparePrincipalCustomAnalysis,
  readPrincipalAnalysisCards,
  resolvePrincipalAnalysisProject,
} from "@/lib/custom-dashboards/server/custom-analysis-principal";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { Env } from "@/lib/edge/types";

const errorCodes = {
  invalid_input: "validation_failed",
  invalid_cursor: "invalid_cursor",
  invalid_config: "validation_failed",
  forbidden: "missing_scope",
  not_found: "resource_not_found",
  version_required: "precondition_failed",
  conflict: "conflict",
  config_unavailable: "data_unavailable",
  resource_limit: "resource_limit",
} as const satisfies Record<string, ApiV1ErrorCode>;

function fail(request: Request, code: ApiV1ErrorCode) {
  const { message, status } = apiV1ErrorRegistry[code];
  return jsonError(code, message, status, undefined, request);
}

export async function handleApiV1CustomAnalysis(
  request: Request,
  env: Env,
  principal: ApiKeyPrincipal,
  route: ApiV1CustomAnalysisRoute,
  projectId: string,
  analysisId?: string,
) {
  if (request.method !== route.method)
    return methodNotAllowed(request, route.method);
  if (route.scopes.some((scope) => !principal.scopes.includes(scope)))
    return fail(request, "missing_scope");
  const accept = request.headers.get("accept");
  if (
    accept &&
    !accept
      .split(",")
      .some((value) =>
        ["application/json", "application/*", "*/*"].includes(
          value.split(";", 1)[0]?.trim().toLowerCase() ?? "",
        ),
      )
  )
    return fail(request, "not_acceptable");
  if (request.headers.has("content-encoding"))
    return fail(request, "unsupported_media_type");
  const { action } = route;
  const id = analysisId ?? "";
  if (
    !customAnalysisIdSchema.safeParse(projectId).success ||
    (route.path.includes("{analysisId}") &&
      !customAnalysisIdSchema.safeParse(id).success)
  )
    return fail(request, "resource_not_found");
  const access = await resolvePrincipalAnalysisProject(
    env,
    principal,
    projectId,
  );
  if (!access) return fail(request, "resource_not_found");
  if (import.meta.env.VITE_DEMO_MODE === "1")
    return fail(request, "data_unavailable");
  const params = new URL(request.url).searchParams;
  if (
    [...params.keys()].some(
      (key) =>
        action !== "list" ||
        !["limit", "cursor", "search", "sort"].includes(key) ||
        params.getAll(key).length !== 1,
    )
  )
    return fail(request, "validation_failed");

  let data: unknown;
  if (route.method === "POST" || route.method === "PATCH") {
    if (
      request.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    )
      return fail(request, "unsupported_media_type");
    try {
      data = await readBoundedJson(
        request,
        DASHBOARD_LIMITS.configBytes + 16_384,
        {
          maxNodes: 40_000,
          maxStringBytes: DASHBOARD_LIMITS.configBytes,
        },
      );
    } catch (error) {
      return fail(
        request,
        error instanceof Error && error.message === "body_too_large"
          ? "payload_too_large"
          : error instanceof Error && error.message === "invalid_json"
            ? "invalid_json"
            : "validation_failed",
      );
    }
  }
  if (action === "presets")
    return jsonSuccess({ items: ANALYSIS_PRESETS }, { request });
  if (action === "prepare") {
    const parsed = prepareCustomAnalysisSchema.safeParse(data);
    if (!parsed.success) return fail(request, "validation_failed");
    const prepared = await preparePrincipalCustomAnalysis(
      env,
      access,
      parsed.data,
      request.signal,
    );
    return prepared.ok
      ? jsonSuccess(
          {
            config: prepared.config,
            omittedFields: prepared.omittedFields,
            ...(prepared.catalog ? { catalog: prepared.catalog } : {}),
          },
          { request },
        )
      : fail(request, "validation_failed");
  }
  if (action === "data" || action === "preview") {
    let draft;
    let selection;
    if (action === "preview") {
      const parsed = customAnalysisDraftReadSchema.safeParse(data);
      if (!parsed.success) return fail(request, "validation_failed");
      const { config, ...bounds } = parsed.data;
      draft = { config, version: "draft" };
      selection = bounds;
    } else {
      const parsed = customAnalysisCardReadSchema.safeParse(data);
      if (!parsed.success) return fail(request, "validation_failed");
      selection = parsed.data;
      const read = await runCustomAnalysisResource(env, access, {
        action: "read",
        id,
      });
      if (!read.ok) return fail(request, errorCodes[read.code]);
      if (!("config" in read.data))
        throw new Error("Custom analysis detail unavailable");
      draft = read.data;
    }
    const cards = await readPrincipalAnalysisCards(
      env,
      access,
      draft.config,
      draft.version,
      selection,
      request.signal,
    );
    return cards.ok
      ? jsonSuccess(
          {
            cards: cards.data.cards.map((entry) => {
              if (!("data" in entry)) return entry;
              const { status, queries } = entry.data;
              return {
                cardId: entry.cardId,
                data: {
                  ...entry.data,
                  status: status === "ok" ? "complete" : status,
                  queries: queries.map((query) =>
                    query.status === "ok"
                      ? { ...query, status: "complete" }
                      : query,
                  ),
                },
              };
            }),
          },
          { request },
        )
      : fail(request, errorCodes[cards.code]);
  }
  const version = request.headers
    .get("if-match")
    ?.match(/^"([a-f0-9]{64})"$/)?.[1];
  if (
    (action === "update" || action === "archive" || action === "copy") &&
    !version
  )
    return fail(request, "precondition_failed");
  const idempotencyKey = request.headers.get("idempotency-key") ?? undefined;
  const result = await runCustomAnalysisResource(
    env,
    access,
    action === "list"
      ? {
          action,
          data: {
            limit: params.has("limit")
              ? Number(params.get("limit"))
              : undefined,
            cursor: params.get("cursor") ?? undefined,
            search: params.get("search") ?? undefined,
            sort: params.get("sort") ?? undefined,
          },
        }
      : action === "read"
        ? { action, id }
        : action === "create"
          ? { action, data, idempotencyKey }
          : action === "copy"
            ? { action, id, version, data, idempotencyKey }
            : action === "update"
              ? { action, id, version, data }
              : { action, id, version },
  );
  if (!result.ok)
    return fail(
      request,
      result.code === "conflict" &&
        (action === "update" || action === "archive")
        ? "precondition_failed"
        : errorCodes[result.code],
    );
  return jsonSuccess(result.data, {
    request,
    status: action === "create" || action === "copy" ? 201 : 200,
    ...("version" in result.data
      ? { headers: { ETag: `"${result.data.version}"` } }
      : {}),
  });
}
