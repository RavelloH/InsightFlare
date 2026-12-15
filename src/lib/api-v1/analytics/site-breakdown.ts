import {
  AnalysisDefinitionIntegrityError,
  AnalysisDefinitionReadCancelledError,
  type AnalysisDefinitionReader,
} from "@/lib/api-v1/analytics/analysis-definition-reader";
import { parseApiV1FilterDsl } from "@/lib/api-v1/analytics/overview";
import {
  createApiV1QueryApplicationAdapter,
  prepareApiV1Page,
} from "@/lib/api-v1/analytics/query-application";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { readBoundedJson } from "@/lib/api-v1/application/request-budget";
import {
  type SiteBreakdownQueryDto,
  SiteBreakdownQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import {
  type ApiV1ErrorIssue,
  apiV1ErrorRegistry,
  fromInputIssues,
  fromRequestBodyError,
  fromZodIssues,
} from "@/lib/api-v1/contract/errors";
import { wrapAnalyticsPage } from "@/lib/edge/analytics/application/page-snapshot";
import type { AnalyticsQueryExecutor } from "@/lib/edge/analytics/composition/query-runtime";
import {
  attachSavedFilterScopePreference,
  type BreakdownResult,
  type FilterDocument,
  isReportingTimeZone,
  parseApiV1FilterDocument,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { ANALYTICS_DIMENSIONS } from "@/lib/edge/analytics/contract/catalog";
import {
  type ApiKeyPrincipal,
  canAccessSiteId,
} from "@/lib/edge/auth/api-key-auth";
import { InvalidCursorError } from "@/lib/pagination";
import type { SecretSource } from "@/lib/secrets";
const MAX_BODY_BYTES = 64 * 1024;
const DIMENSIONS = new Set<string>(ANALYTICS_DIMENSIONS);
export interface SiteBreakdownReaderInput {
  readonly siteId: string;
  readonly dimension: string;
  readonly startMs: number;
  readonly endExclusiveMs: number;
  readonly timeZone: string;
  readonly limit: number;
  readonly filters: FilterDocument;
  readonly signal?: AbortSignal;
}
export type SiteBreakdownReader = (
  input: SiteBreakdownReaderInput,
) => Promise<BreakdownResult>;
function response(
  status: number,
  body: unknown,
  requestId = crypto.randomUUID(),
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Request-Id": requestId,
    },
  });
}
function errorResponse(
  code: keyof typeof apiV1ErrorRegistry,
  issues?: readonly ApiV1ErrorIssue[],
): Response {
  const requestId = crypto.randomUUID();
  const definition = apiV1ErrorRegistry[code];
  return response(
    definition.status,
    {
      error: {
        code,
        message: definition.message,
        retryable: definition.retryable,
        ...(issues && issues.length > 0 ? { issues } : {}),
      },
      meta: { requestId },
    },
    requestId,
  );
}
function cancelledResponse(): Response {
  const requestId = crypto.randomUUID();
  return response(
    499,
    {
      error: {
        code: "request_cancelled",
        message: "The request was cancelled by the client.",
        retryable: false,
      },
      meta: { requestId },
    },
    requestId,
  );
}
function acceptsJson(request: Request): boolean {
  const accept = request.headers.get("accept");
  if (!accept) return true;
  return accept.split(",").some((part) => {
    const mediaType = part.split(";", 1)[0]?.trim().toLowerCase();
    return (
      mediaType === "application/json" ||
      mediaType === "application/*" ||
      mediaType === "*/*"
    );
  });
}
async function readBody(request: Request): Promise<unknown> {
  return readBoundedJson(request, MAX_BODY_BYTES);
}
async function resolveFilter(
  input: SiteBreakdownQueryDto,
  siteId: string,
  definitions: AnalysisDefinitionReader | undefined,
  signal: AbortSignal | undefined,
): Promise<FilterDocument | null> {
  if (!input.filter) return { version: 1, root: null };
  if (input.filter.type === "saved") {
    if (!definitions) return null;
    return definitions
      .resolveTeamVisibleSavedFilter({
        siteId,
        id: input.filter.id,
        signal,
      })
      .then((resolved) =>
        resolved
          ? attachSavedFilterScopePreference(
              resolved.document,
              resolved.scopePreference ?? "auto",
            )
          : null,
      );
  }
  if (input.filter.type === "dsl") {
    try {
      return parseApiV1FilterDsl(input.filter.expression);
    } catch {
      return null;
    }
  }
  try {
    return parseApiV1FilterDocument({
      version: 1,
      root: input.filter.expression,
    });
  } catch {
    return null;
  }
}
/** Planned typed breakdown adapter; Hono registration stays lifecycle-gated. */
export async function handlePlannedSiteBreakdown(
  request: Request,
  principal: ApiKeyPrincipal,
  siteId: string,
  dimension: string,
  executor: AnalyticsQueryExecutor,
  executionContext: {
    readonly paginationSecrets?: SecretSource;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
    readonly capturedAtMs?: number;
    readonly now?: () => number;
  } = {},
  definitions?: AnalysisDefinitionReader,
): Promise<Response> {
  if (request.method !== "POST") {
    const result = errorResponse("method_not_allowed");
    result.headers.set("Allow", "POST");
    return result;
  }
  if (request.headers.has("content-encoding")) {
    return errorResponse("unsupported_media_type");
  }
  if (
    request.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() !== "application/json"
  ) {
    return errorResponse("unsupported_media_type");
  }
  if (!acceptsJson(request)) return errorResponse("not_acceptable");

  let input: SiteBreakdownQueryDto;
  try {
    const parsed = SiteBreakdownQueryDtoSchema.safeParse(
      await readBody(request),
    );
    if (!parsed.success) {
      return errorResponse(
        "validation_failed",
        fromZodIssues(parsed.error.issues),
      );
    }
    input = parsed.data;
  } catch (error) {
    return errorResponse("validation_failed", fromRequestBodyError(error));
  }
  if (!principal.scopes.includes("analytics:read")) {
    return errorResponse("missing_scope");
  }
  if ((principal.status ?? "active") !== "active") {
    return errorResponse("missing_scope");
  }
  if (!canAccessSiteId(principal, siteId)) {
    return errorResponse("resource_not_found");
  }
  if (
    input.filter?.type === "saved" &&
    !principal.scopes.includes("analysis:read")
  ) {
    return errorResponse("missing_scope");
  }
  if (!DIMENSIONS.has(dimension)) {
    return errorResponse(
      "validation_failed",
      fromInputIssues([
        {
          path: "dimension",
          code: "dimension_not_supported",
          message: "The requested analytics dimension is not supported.",
        },
      ]),
    );
  }

  let filters: FilterDocument | null;
  try {
    filters = await resolveFilter(
      input,
      siteId,
      definitions,
      executionContext.signal,
    );
  } catch (error) {
    if (error instanceof AnalysisDefinitionReadCancelledError) {
      return cancelledResponse();
    }
    if (error instanceof AnalysisDefinitionIntegrityError) {
      return errorResponse("internal_error");
    }
    return errorResponse("internal_error");
  }
  if (!filters) {
    return errorResponse(
      input.filter?.type === "saved"
        ? "resource_not_found"
        : "validation_failed",
      input.filter?.type === "saved"
        ? undefined
        : fromInputIssues([{ path: "filter", code: "invalid_filter" }]),
    );
  }
  try {
    const captured = executionContext.capturedAtMs ?? Date.now();
    const rawRequest = { ...input, dimension };
    const snapshot = await prepareApiV1Page(
      executionContext.paginationSecrets,
      principal,
      "site.analytics.breakdown",
      siteId,
      rawRequest,
      input.page,
      filters,
      captured,
    );
    const capturedAtMs = snapshot?.capturedAtMs ?? captured;
    const resolvedTimeRange = resolveApiV1TimeRange(
      input.timeRange,
      capturedAtMs,
    );
    const startMs = resolvedTimeRange
      ? Date.parse(resolvedTimeRange.from)
      : NaN;
    const endExclusiveMs = resolvedTimeRange
      ? Date.parse(resolvedTimeRange.to)
      : NaN;
    const timeZone = resolvedTimeRange?.timeZone ?? "UTC";
    if (
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endExclusiveMs) ||
      endExclusiveMs <= startMs ||
      !isReportingTimeZone(timeZone)
    ) {
      return errorResponse(
        "validation_failed",
        fromInputIssues([{ path: "timeRange", code: "invalid_time_range" }]),
      );
    }
    const query = {
      siteId,
      dimension,
      startMs,
      endExclusiveMs,
      timeZone,
      limit: input.page?.limit ?? input.limit,
      ...(input.page
        ? {
            page: {
              ...input.page,
              cursor: snapshot?.cursor ?? input.page.cursor,
            },
          }
        : {}),
      filters,
      scopePreference: input.scope ?? "auto",
    };
    const serviceResult = await createApiV1QueryApplicationAdapter().execute(
      {
        operation: "site.analytics.breakdown",
        context: siteQueryContext(siteId, "api-v1"),
        query,
        rawRequest,
        executor,
      },
      {
        signal: executionContext.signal,
        deadlineMs: executionContext.deadlineMs,
        capturedAtMs,
        now: executionContext.now,
        cost: {
          rangeMs: endExclusiveMs - startMs,
          siteCount: 1,
          metricCount: 1,
          dimensionCardinality: input.page?.limit ?? input.limit,
          pageLimit: input.page?.limit ?? input.limit,
          provider: "d1",
        },
      },
    );
    if (!serviceResult.ok) {
      if (serviceResult.error.kind === "request-cancelled")
        return cancelledResponse();
      if (serviceResult.error.kind === "deadline-exceeded")
        return errorResponse("deadline_exceeded");
      if (serviceResult.error.kind === "invalid-cursor")
        return errorResponse("invalid_cursor");
      return errorResponse("unsupported_query");
    }
    const result = snapshot
      ? await wrapAnalyticsPage(serviceResult.value, snapshot)
      : serviceResult.value;
    if (!("items" in result)) return errorResponse("unsupported_query");
    if (executionContext.signal?.aborted) return cancelledResponse();
    if (
      typeof executionContext.deadlineMs === "number" &&
      (executionContext.now?.() ?? Date.now()) >= executionContext.deadlineMs
    ) {
      return errorResponse("deadline_exceeded");
    }
    const requestId = crypto.randomUUID();
    return response(
      200,
      {
        data: {
          dimension,
          items: result.items,
          ...(input.page && result.pagination
            ? { pagination: result.pagination }
            : {}),
        },
        meta: {
          requestId,
          generatedAt: new Date().toISOString(),
          timeRange: {
            from: new Date(startMs).toISOString(),
            to: new Date(endExclusiveMs).toISOString(),
            timeZone,
          },
          source: "raw",
          accuracy: "exact",
          ...(serviceResult.meta?.filterScope
            ? { filterScope: serviceResult.meta.filterScope }
            : {}),
        },
      },
      requestId,
    );
  } catch (error) {
    if (executionContext.signal?.aborted) return cancelledResponse();
    if (error instanceof InvalidCursorError)
      return errorResponse("invalid_cursor");
    return errorResponse("internal_error");
  }
}
