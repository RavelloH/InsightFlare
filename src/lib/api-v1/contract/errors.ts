import type { AnalyticsDomainError } from "@/lib/edge/analytics/contract";
import { describeQueryLimit } from "@/lib/edge/analytics/contract/query-limit";

export type ApiV1ErrorCode =
  | "validation_failed"
  | "invalid_json"
  | "batch_child_not_allowed"
  | "payload_too_large"
  | "method_not_allowed"
  | "not_acceptable"
  | "unsupported_media_type"
  | "invalid_cursor"
  | "missing_scope"
  | "resource_not_found"
  | "resource_limit"
  | "resource_exhausted"
  | "conflict"
  | "precondition_failed"
  | "unsupported_query"
  | "range_unavailable"
  | "query_too_expensive"
  | "range_too_wide"
  | "too_many_buckets"
  | "comparison_alignment_mismatch"
  | "dimension_not_supported"
  | "data_unavailable"
  | "temporarily_unavailable"
  | "request_cancelled"
  | "deadline_exceeded"
  | "internal_error";

export interface ApiV1ErrorDefinition {
  readonly status: number;
  readonly retryable: boolean;
  readonly message: string;
}

export const apiV1ErrorRegistry: Readonly<
  Record<ApiV1ErrorCode, ApiV1ErrorDefinition>
> = {
  validation_failed: {
    status: 400,
    retryable: false,
    message: "Request validation failed.",
  },
  invalid_json: {
    status: 400,
    retryable: false,
    message: "The request body is not valid JSON.",
  },
  batch_child_not_allowed: {
    status: 422,
    retryable: false,
    message: "A batch child is not eligible for batch execution.",
  },
  payload_too_large: {
    status: 413,
    retryable: false,
    message: "The request payload exceeds the configured size limit.",
  },
  method_not_allowed: {
    status: 405,
    retryable: false,
    message: "The HTTP method is not allowed for this route.",
  },
  not_acceptable: {
    status: 406,
    retryable: false,
    message: "The requested response media type is not acceptable.",
  },
  unsupported_media_type: {
    status: 415,
    retryable: false,
    message: "The request media type is unsupported.",
  },
  invalid_cursor: {
    status: 400,
    retryable: false,
    message: "The cursor is invalid for this query.",
  },
  missing_scope: {
    status: 403,
    retryable: false,
    message: "The API key lacks the required scope.",
  },
  resource_not_found: {
    status: 404,
    retryable: false,
    message: "Resource not found.",
  },
  resource_exhausted: {
    status: 429,
    retryable: true,
    message: "The ingestion buffer is temporarily full.",
  },
  resource_limit: {
    status: 429,
    retryable: false,
    message: "The project has reached the active analysis limit.",
  },
  conflict: {
    status: 409,
    retryable: false,
    message: "The requested resource conflicts with existing state.",
  },
  precondition_failed: {
    status: 412,
    retryable: false,
    message: "The resource version no longer matches If-Match.",
  },
  unsupported_query: {
    status: 422,
    retryable: false,
    message: "The query is not supported.",
  },
  range_unavailable: {
    status: 422,
    retryable: false,
    message: "The requested time range is unavailable.",
  },
  query_too_expensive: {
    status: 422,
    retryable: false,
    message: "The requested analytics query is too expensive.",
  },
  range_too_wide: {
    status: 422,
    retryable: false,
    message: "The requested comparison range is too wide.",
  },
  too_many_buckets: {
    status: 422,
    retryable: false,
    message: "The requested trend contains too many buckets.",
  },
  comparison_alignment_mismatch: {
    status: 422,
    retryable: false,
    message: "The comparison datasets cannot be aligned.",
  },
  dimension_not_supported: {
    status: 422,
    retryable: false,
    message: "The requested analytics dimension is not supported.",
  },
  data_unavailable: {
    status: 503,
    retryable: true,
    message: "Analytics data is temporarily unavailable.",
  },
  temporarily_unavailable: {
    status: 503,
    retryable: true,
    message: "The request could not be stored. Retry it unchanged.",
  },
  request_cancelled: {
    status: 499,
    retryable: false,
    message: "The request was cancelled by the client.",
  },
  deadline_exceeded: {
    status: 504,
    retryable: true,
    message: "The analytics query exceeded its deadline.",
  },
  internal_error: {
    status: 500,
    retryable: false,
    message: "An internal error occurred.",
  },
};

export interface ApiV1ErrorIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface ApiV1WireError {
  readonly code: ApiV1ErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly issues?: readonly ApiV1ErrorIssue[];
}

export function toJsonPointer(path: string): string {
  if (!path) return "";
  return `/${path
    .split(".")
    .filter(Boolean)
    .map((segment) => segment.replaceAll("~", "~0").replaceAll("/", "~1"))
    .join("/")}`;
}

function pathSegmentsToJsonPointer(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "";
  return `/${path
    .map((segment) =>
      String(segment).replaceAll("~", "~0").replaceAll("/", "~1"),
    )
    .join("/")}`;
}

/**
 * Keeps public validation responses useful without exposing the full Zod
 * issue object (which can contain echoed input values and version-specific
 * fields). The path, code, and message are the stable public projection.
 */
export function fromZodIssues(
  issues: readonly {
    readonly path: readonly PropertyKey[];
    readonly code: string;
    readonly message: string;
  }[],
): ApiV1ErrorIssue[] {
  return issues.map((issue) => ({
    path: pathSegmentsToJsonPointer(issue.path),
    code: issue.code,
    message: issue.message,
  }));
}

function validationMessageForCode(code: string): string {
  const messages: Record<string, string> = {
    body_not_serializable: "The request body must be JSON-serializable.",
    body_too_complex: "The request body is too complex.",
    body_too_deep: "The request body is nested too deeply.",
    body_too_large: "The request body exceeds the maximum size.",
    schema_validation_failed:
      "The request body does not match the expected schema.",
    invalid_body: "The request body is invalid.",
    invalid_input: "The request input is invalid.",
    required: "This field is required.",
    unrecognized_key: "This field is not recognized.",
    invalid_filter: "The filter is invalid or not allowed.",
    invalid_or_unauthorized_filter: "The filter is invalid or not authorized.",
    invalid_time_range: "The requested time range is invalid.",
    invalid_time_zone: "The requested time zone is invalid.",
    too_many_filter_clauses: "The filter contains too many clauses.",
    invalid_filter_scope: "The requested filter scope is invalid.",
    scope_conflict: "The requested filter scopes are incompatible.",
    scoped_query_requires_time: "A scoped query requires a time range.",
    comparison_alignment_mismatch: "The comparison datasets cannot be aligned.",
    dimension_not_supported:
      "The requested analytics dimension is not supported.",
    estimated_cost_exceeded:
      "The estimated analytics query cost exceeds the allowed limit.",
    range_too_wide: "The comparison range is too wide.",
    too_many_buckets: "The requested trend contains too many buckets.",
  };
  return messages[code] ?? apiV1ErrorRegistry.validation_failed.message;
}

export function fromInputIssues(
  issues: readonly {
    readonly path: string;
    readonly code: string;
    readonly message?: string;
  }[],
): ApiV1ErrorIssue[] {
  return issues.map((issue) => ({
    path: issue.path.startsWith("/") ? issue.path : toJsonPointer(issue.path),
    code: issue.code,
    message: issue.message ?? validationMessageForCode(issue.code),
  }));
}

export function fromRequestBodyError(error: unknown): ApiV1ErrorIssue[] {
  const code = error instanceof Error ? error.message : "invalid_body";
  const message =
    code === "invalid_json"
      ? "The request body is not valid JSON."
      : code === "body_too_large"
        ? "The request body exceeds the maximum size."
        : "The request body could not be read.";
  return [{ path: "", code, message }];
}

/** Which limit a refused query went over, by how much, and what to narrow. */
export function fromQueryLimit(
  error: Extract<AnalyticsDomainError, { kind: "query-cost-exceeded" }>,
): readonly ApiV1ErrorIssue[] | undefined {
  if (!error.exceeded) return undefined;
  const { path, message, recovery } = describeQueryLimit(error.exceeded);
  return [
    {
      path: toJsonPointer(path),
      code: "query_too_expensive",
      message: `${message} ${recovery}`,
    },
  ];
}

export function fromAnalyticsDomainError(
  error: AnalyticsDomainError,
): ApiV1WireError {
  if (error.kind === "invalid-input") {
    return {
      code: "validation_failed",
      message: apiV1ErrorRegistry.validation_failed.message,
      retryable: false,
      issues: fromInputIssues(error.issues),
    };
  }
  if (error.kind === "invalid-cursor") {
    return {
      code: "invalid_cursor",
      message: apiV1ErrorRegistry.invalid_cursor.message,
      retryable: false,
    };
  }
  if (error.kind === "capability-denied") {
    return {
      code: "missing_scope",
      message: apiV1ErrorRegistry.missing_scope.message,
      retryable: false,
    };
  }
  if (error.kind === "not-found") {
    return {
      code: "resource_not_found",
      message: apiV1ErrorRegistry.resource_not_found.message,
      retryable: false,
    };
  }
  if (error.kind === "unsupported-operation") {
    return {
      code: "unsupported_query",
      message: apiV1ErrorRegistry.unsupported_query.message,
      retryable: false,
    };
  }
  if (error.kind === "range-not-supported") {
    return {
      code: error.reason === "too-wide" ? "range_too_wide" : "too_many_buckets",
      message:
        error.reason === "too-wide"
          ? apiV1ErrorRegistry.range_too_wide.message
          : apiV1ErrorRegistry.too_many_buckets.message,
      retryable: false,
    };
  }
  if (error.kind === "comparison-alignment-mismatch") {
    return {
      code: "comparison_alignment_mismatch",
      message: apiV1ErrorRegistry.comparison_alignment_mismatch.message,
      retryable: false,
    };
  }
  if (error.kind === "dimension-not-supported") {
    return {
      code: "dimension_not_supported",
      message: apiV1ErrorRegistry.dimension_not_supported.message,
      retryable: false,
    };
  }
  if (error.kind === "data-unavailable") {
    return {
      code: "data_unavailable",
      message: apiV1ErrorRegistry.data_unavailable.message,
      retryable: error.retryable,
    };
  }
  return {
    code: "internal_error",
    message: apiV1ErrorRegistry.internal_error.message,
    retryable: false,
  };
}

/**
 * Provider adapters can still surface a small set of legacy sentinel errors
 * while the application service intentionally collapses provider failures to
 * an internal domain result. Keep this mapping at the API boundary so those
 * errors retain their public contract without exposing provider details.
 */
export function apiV1ErrorCodeFromProviderError(
  error: unknown,
): ApiV1ErrorCode | undefined {
  if (
    error instanceof Error &&
    /^unsupported-dimension(?::|$)/.test(error.message)
  ) {
    return "dimension_not_supported";
  }
  return undefined;
}
