import { parseApiV1FilterDsl } from "@/lib/api-v1/analytics/overview";
import {
  createApiV1QueryApplicationAdapter,
  prepareApiV1Page,
} from "@/lib/api-v1/analytics/query-application";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { readBoundedJson } from "@/lib/api-v1/application/request-budget";
import {
  type TeamBreakdownQueryDto,
  TeamBreakdownQueryDtoSchema,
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
  type BreakdownResult,
  type FilterDocument,
  type FilterScopePreference,
  isReportingTimeZone,
  parseApiV1FilterDocument,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import { ANALYTICS_DIMENSIONS } from "@/lib/edge/analytics/contract/catalog";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import { InvalidCursorError } from "@/lib/pagination";
import type { SecretSource } from "@/lib/secrets";
const MAX_BODY_BYTES = 64 * 1024;
const DIMENSIONS = new Set<string>(ANALYTICS_DIMENSIONS);
export interface TeamBreakdownReaderInput {
  readonly teamId: string;
  readonly allowedSiteIds?: readonly string[];
  readonly dimension: string;
  readonly startMs: number;
  readonly endExclusiveMs: number;
  readonly timeZone: string;
  readonly limit: number;
  readonly filters: FilterDocument;
  readonly scopePreference?: FilterScopePreference;
  readonly signal?: AbortSignal;
}
export type TeamBreakdownReader = (
  input: TeamBreakdownReaderInput,
) => Promise<BreakdownResult>;
function response(
  status: number,
  body: unknown,
  requestId = crypto.randomUUID(),
) {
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
) {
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
function cancelledResponse() {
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
  return (
    !accept ||
    accept.split(",").some((part) => {
      const mediaType = part.split(";", 1)[0]?.trim().toLowerCase();
      return (
        mediaType === "application/json" ||
        mediaType === "application/*" ||
        mediaType === "*/*"
      );
    })
  );
}
function parseFilter(input: TeamBreakdownQueryDto): FilterDocument | null {
  if (!input.filter) return { version: 1, root: null };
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
/** Typed HTTP adapter for team dimension aggregation. */
export async function handleTeamBreakdown(
  request: Request,
  principal: ApiKeyPrincipal,
  dimension: string,
  executor: AnalyticsQueryExecutor,
  executionContext: {
    readonly paginationSecrets?: SecretSource;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
    readonly capturedAtMs?: number;
    readonly now?: () => number;
  } = {},
): Promise<Response> {
  if (request.method !== "POST") {
    const result = errorResponse("method_not_allowed");
    result.headers.set("Allow", "POST");
    return result;
  }
  if (request.headers.has("content-encoding"))
    return errorResponse("unsupported_media_type");
  if (
    !principal.scopes.includes("analytics:read") ||
    (principal.status ?? "active") !== "active"
  )
    return errorResponse("missing_scope");
  if (
    request.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() !== "application/json"
  )
    return errorResponse("unsupported_media_type");
  if (!acceptsJson(request)) return errorResponse("not_acceptable");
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

  let input: TeamBreakdownQueryDto;
  try {
    const parsed = TeamBreakdownQueryDtoSchema.safeParse(
      await readBoundedJson(request, MAX_BODY_BYTES),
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
  const filters = parseFilter(input);
  if (!filters) {
    return errorResponse(
      "validation_failed",
      fromInputIssues([{ path: "filter", code: "invalid_filter" }]),
    );
  }

  try {
    const captured = executionContext.capturedAtMs ?? Date.now();
    const rawRequest = { ...input, dimension };
    const snapshot = await prepareApiV1Page(
      executionContext.paginationSecrets,
      principal,
      "team.analytics.breakdown",
      principal.teamId,
      rawRequest,
      input.page,
      filters,
      captured,
    );
    const capturedAtMs = snapshot?.capturedAtMs ?? captured;
    const range = resolveApiV1TimeRange(input.timeRange, capturedAtMs);
    const startMs = range ? Date.parse(range.from) : NaN;
    const endExclusiveMs = range ? Date.parse(range.to) : NaN;
    const timeZone = range?.timeZone ?? "UTC";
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
      teamId: principal.teamId,
      allowedSiteIds:
        principal.siteIds.length > 0 ? principal.siteIds : undefined,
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
        operation: "team.analytics.breakdown",
        context: teamQueryContext(
          principal.teamId,
          "api-v1",
          principal.siteIds,
        ),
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
          siteCount: principal.siteIds.length || 1,
          metricCount: 3,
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
    if (executionContext.signal?.aborted) return cancelledResponse();
    if (
      typeof executionContext.deadlineMs === "number" &&
      (executionContext.now?.() ?? Date.now()) >= executionContext.deadlineMs
    )
      return errorResponse("deadline_exceeded");
    const result = snapshot
      ? await wrapAnalyticsPage(serviceResult.value, snapshot)
      : serviceResult.value;
    if (!("items" in result)) {
      return errorResponse("unsupported_query");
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
