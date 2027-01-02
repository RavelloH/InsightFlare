import { z } from "zod";

import {
  type AgentIssue,
  AgentValidationError,
} from "@/lib/agent/validation/issues";
import { fromAnalyticsDomainError } from "@/lib/api-v1/contract/errors";
import { isD1Overload } from "@/lib/db/d1-overload-error";
import { isRecordNotFound } from "@/lib/edge/analytics/application/errors";
import {
  type AnalyticsDomainError,
  FilterValidationError,
  ScopedFilterPlanningError,
} from "@/lib/edge/analytics/contract";
import {
  describeQueryLimit,
  type QueryLimitExceeded,
} from "@/lib/edge/analytics/contract/query-limit";
import { InvalidCursorError } from "@/lib/pagination";

import { type ArgumentSchema, parameterHint } from "./parameter-hint";
import { readQueryType, renamedQuery } from "./query-registry";

// Preserve public validation errors without revealing resource existence,
// access-control decisions, provider errors or arbitrary exception text.
const publicCodes = new Set([
  "invalid_range",
  "invalid_time_zone",
  "invalid_dimensions",
  "invalid_topic",
  "invalid_input",
  "invalid_filter",
  "invalid_params",
  "invalid_cursor",
  "unsupported_subject",
  "duplicate_id",
  "conflict",
  "resource_limit",
  "response_too_large",
  "validation_failed",
  "unsupported_query",
  "range_too_wide",
  "too_many_buckets",
  "comparison_alignment_mismatch",
  "dimension_not_supported",
  "data_unavailable",
  "record_not_found",
  "temporarily_unavailable",
  "query_too_expensive",
  "request_cancelled",
  "deadline_exceeded",
  "budget_exceeded",
]);

const filterIssuePaths = {
  scope: ["scope"],
  filters: ["filter"],
  "current.filters": ["filter"],
  "reference.filters": ["compareTo", "filter"],
} as const;

const scopeRecovery = {
  scope_conflict:
    "Use a single compatible scope for the query and both saved filters, or select a different saved filter.",
  unsupported_filter_scope:
    "Choose a scope supported by this query type; see its schema in get_help.",
  relation_requires_session_or_visitor_scope:
    "Set scope to session or visitor, or anchor the relation inside an explicit SESSION or VISITOR selector.",
  invalid_time_scope:
    "Use session or visitor scope and place the time predicate in the top-level AND expression.",
  invalid_condition_entity_domain:
    "Move sibling Page and Event conditions under a SESSION or VISITOR selector.",
} as const;

function filterIssue(code: string, path: string) {
  if (
    !Object.hasOwn(scopeRecovery, code) ||
    !Object.hasOwn(filterIssuePaths, path)
  )
    return undefined;
  return {
    path: filterIssuePaths[path as keyof typeof filterIssuePaths],
    reason: code,
    recovery: scopeRecovery[code as keyof typeof scopeRecovery],
  };
}

/** A filter that the contract refuses before any data is read. */
export class McpFilterError extends Error {
  constructor(readonly issues: readonly AgentIssue[]) {
    super("invalid_filter");
  }
}

class McpFilterPlanningError extends Error {
  constructor(
    readonly issues: (Omit<
      NonNullable<ReturnType<typeof filterIssue>>,
      "path"
    > & { path: readonly string[] })[],
  ) {
    super("invalid_filter");
  }
}

/** A query that goes over a limit which the caller can act on. */
export class McpQueryLimitError extends Error {
  constructor(readonly exceeded: QueryLimitExceeded) {
    super("query_too_expensive");
  }
}

/** The error of a query for the reference, whose filter is in compareTo. */
export function referenceQueryError(error: unknown) {
  if (error instanceof McpFilterError)
    return new McpFilterError(
      error.issues.map((issue) => ({
        ...issue,
        path: ["compareTo", ...issue.path],
      })),
    );
  const issues = filterIssues(error);
  return issues
    ? new McpFilterPlanningError(
        issues.map((issue) => ({
          ...issue,
          path:
            issue.path[0] === "filter" ? ["compareTo", "filter"] : issue.path,
        })),
      )
    : error;
}

function filterIssues(error: unknown) {
  if (error instanceof McpFilterPlanningError) return error.issues;
  if (
    error instanceof ScopedFilterPlanningError ||
    error instanceof FilterValidationError
  ) {
    const issue = filterIssue(
      error.code,
      error instanceof ScopedFilterPlanningError ? error.path : "filters",
    );
    if (issue) return [issue];
  }
  return undefined;
}

export type McpHiddenClientReason = "resource_not_found" | "permission_denied";

/**
 * Internal-only error for expected missing-resource or permission results
 * whose public MCP error code must remain the opaque `"unavailable"` to avoid
 * leaking resource existence or authorization decisions.
 */
export class McpHiddenClientError extends Error {
  constructor(readonly reason: McpHiddenClientReason) {
    super("unavailable");
    this.name = "McpHiddenClientError";
  }
}

export function mcpResourceNotFoundError(): McpHiddenClientError {
  return new McpHiddenClientError("resource_not_found");
}

export function mcpPermissionDeniedError(): McpHiddenClientError {
  return new McpHiddenClientError("permission_denied");
}

export type McpFailureStage =
  | "authorization"
  | "input_validation"
  | "tool_execution"
  | "response_body"
  | "protocol";

export interface McpFailureEvent {
  readonly tool?: string;
  readonly errorCode: string;
  readonly stage: McpFailureStage;
  readonly severity: "error" | "warn";
  readonly error?: unknown;
}

export type McpFailureReporter = (event: McpFailureEvent) => void;

const MCP_SERVER_ERROR_CODES = new Set([
  "unavailable",
  "temporarily_unavailable",
  "deadline_exceeded",
  "data_unavailable",
  "response_too_large",
]);

export function isMcpServerErrorCode(errorCode: string): boolean {
  return MCP_SERVER_ERROR_CODES.has(errorCode);
}

/**
 * Classify internal failure severity from the raw error before public
 * normalization hides expected missing-resource or authorization denials
 * (such as `Error("denied")` or `McpHiddenClientError`) behind the
 * indistinguishable public `"unavailable"` code.
 */
export function classifyMcpFailure(
  error: unknown,
  publicErrorCode: string,
): {
  readonly errorCode: string;
  readonly stage: McpFailureStage;
  readonly severity: "error" | "warn";
} {
  if (error instanceof McpHiddenClientError) {
    return {
      errorCode: error.reason,
      stage:
        error.reason === "permission_denied"
          ? "authorization"
          : "tool_execution",
      severity: "warn",
    };
  }
  if (error instanceof Error) {
    if (error.message === "denied") {
      return {
        errorCode: "permission_denied",
        stage: "authorization",
        severity: "warn",
      };
    }
    if (error.message === "cancelled" || error.name === "AbortError") {
      return {
        errorCode: "request_cancelled",
        stage: "tool_execution",
        severity: "warn",
      };
    }
  }
  return {
    errorCode: publicErrorCode,
    stage: "tool_execution",
    severity: isMcpServerErrorCode(publicErrorCode) ? "error" : "warn",
  };
}

export function mcpErrorCode(error: unknown): string {
  if (filterIssues(error)) return "invalid_filter";
  if (error instanceof z.ZodError) return "invalid_params";
  if (error instanceof InvalidCursorError) return "invalid_cursor";
  if (error instanceof Error) {
    if (error.message === "missing_id") return "invalid_input";
    if (publicCodes.has(error.message)) return error.message;
    if (isD1Overload(error)) return "temporarily_unavailable";
  }
  return "unavailable";
}

export function throwMcpAnalyticsError(error: AnalyticsDomainError): never {
  if (error.kind === "request-cancelled") throw Error("request_cancelled");
  if (error.kind === "deadline-exceeded") throw Error("deadline_exceeded");
  if (error.kind === "query-cost-exceeded")
    throw error.exceeded
      ? new McpQueryLimitError(error.exceeded)
      : Error("query_too_expensive");
  if (
    (error.kind === "internal" && error.overloaded) ||
    (error.kind === "data-unavailable" && error.retryable)
  )
    throw Error("temporarily_unavailable");
  if (isRecordNotFound(error)) throw Error("record_not_found");
  if (error.kind === "capability-denied") throw mcpPermissionDeniedError();
  if (error.kind === "not-found") throw mcpResourceNotFoundError();
  if (error.kind === "invalid-input") {
    const issues = error.issues.slice(0, 20).flatMap(({ code, path }) => {
      const issue = filterIssue(code, path);
      return issue ? [issue] : [];
    });
    if (issues.length) throw new McpFilterPlanningError(issues);
  }
  const { code } = fromAnalyticsDomainError(error);
  throw Error(publicCodes.has(code) ? code : "unavailable");
}

/** The same request can succeed later. */
const retryableCodes = new Set([
  "deadline_exceeded",
  "temporarily_unavailable",
]);
const recovery: Record<string, string> = {
  data_unavailable:
    "Check the resource identifier, access and selected time range.",
  record_not_found:
    "No visitor, session or event with this id has activity in the selected time range. Permissions are not the cause. Use the time range of the list that returned the id, or a range around the time of the activity.",
  temporarily_unavailable:
    "The analytics database is briefly overloaded. Access and parameters are not the cause. Wait at least 15 seconds, then repeat the same request once; if it fails again, wait longer or read less at a time.",
  invalid_params:
    "Correct the fields at the listed paths. allowed and expected say what each one takes; the exact input schema is in get_help.",
  invalid_input:
    "Check the operation-specific constraints and correct the request.",
  invalid_topic: "Read get_help without arguments to find available topics.",
  invalid_cursor:
    "Restart pagination with the same filters and a fresh first page.",
  conflict:
    "Read the resource again and reconcile changes with its latest version before retrying.",
  resource_limit:
    "Archive an analysis before creating another in this project.",
  unavailable:
    "Discover accessible resources and check the operation permissions. Do not probe hidden identifiers.",
  response_too_large:
    "Reduce page size, select a smaller help topic or split the batch.",
  invalid_filter:
    'Correct the filter. get_help({topic:"filter",item:"examples"}) shows how to write one, and discover(type=filter_field) lists the fields.',
  query_too_expensive: "Reduce the time range, dimensions or query count.",
  budget_exceeded:
    "Split the batch and retry only the failed items; consult query_batch full help and capability execution weights.",
  deadline_exceeded:
    "Reduce the time range or query complexity and retry failed reads.",
  request_cancelled: "Retry only if the requested analysis is still needed.",
};
function safePath(path: readonly PropertyKey[]) {
  return path
    .slice(0, 16)
    .map((part) =>
      typeof part === "number"
        ? part
        : typeof part === "string" &&
            /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(part)
          ? part
          : "<field>",
    );
}
/** The value at a path of the arguments, or undefined if there is none. */
function argumentAt(args: unknown, path: readonly PropertyKey[]) {
  let current = args;
  for (const key of path) {
    if (
      current === null ||
      typeof current !== "object" ||
      !Object.hasOwn(current, key)
    )
      return undefined;
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  return { value: current };
}

/** Whether a call may have been saved before D1 refused the read of its result.
 * Repeating a create is safe: its idempotencyKey returns the same resource. */
function mayBeSaved(tool: string, args: unknown): boolean {
  const { action, confirmId, dryRun } = (args ?? {}) as Record<string, unknown>;
  if (tool === "delete_resource") return confirmId !== undefined;
  return dryRun === false && tool !== "create_site" && action !== "create";
}
const unsureWrite =
  "The database is briefly overloaded and the change may already be saved. Wait at least 15 seconds, then read the resource and compare it before you save again.";

/** An issue whose texts come from the contract or the registry, never from input. */
function publicIssue(issue: AgentIssue) {
  const { path, reason, offset, expected } = issue;
  const suggestion =
    issue.suggestion ??
    (Object.hasOwn(scopeRecovery, reason)
      ? scopeRecovery[reason as keyof typeof scopeRecovery]
      : undefined);
  return {
    path: safePath(path),
    reason,
    ...(offset === undefined ? {} : { offset }),
    ...(expected ? { expected: expected.slice(0, 400) } : {}),
    ...(suggestion ? { suggestion: suggestion.slice(0, 400) } : {}),
  };
}

/** `schemaOf` finds the public schema that checked the arguments, for its choices and shapes. */
export function describeMcpError(
  error: unknown,
  tool: string,
  args?: unknown,
  schemaOf?: ArgumentSchema,
) {
  const code = mcpErrorCode(error);
  const queryType = tool === "query" ? readQueryType(args) : undefined;
  // Zod messages, received values, custom refinements and union internals may contain private data.
  // Only emit bounded field paths, stable issue codes and what the public schema takes there.
  const scopedIssues = filterIssues(error);
  // Data that is checked on its own has paths that are not those of the call.
  const isArgument = (path: readonly PropertyKey[]) =>
    (queryType !== undefined && path[0] === "params") ||
    (schemaOf?.(tool, args, path)?.depth ?? 0) > 0;
  const issues =
    scopedIssues?.map(({ path, reason }) => ({ path, reason })) ??
    (error instanceof AgentValidationError || error instanceof McpFilterError
      ? error.issues.slice(0, 20).map(publicIssue)
      : error instanceof z.ZodError
        ? error.issues.slice(0, 20).map((issue) => {
            const argument = argumentAt(args, issue.path);
            const suggestion = renamedQuery(argument?.value);
            return {
              path: safePath(issue.path),
              reason:
                isArgument(issue.path) &&
                ["invalid_type", "invalid_value", "invalid_union"].includes(
                  issue.code,
                ) &&
                !argument
                  ? "required"
                  : issue.code,
              ...(issue.code === "invalid_value" && suggestion
                ? { suggestion }
                : parameterHint(issue, tool, args, schemaOf)),
            };
          })
        : undefined);
  const limit =
    error instanceof McpQueryLimitError
      ? describeQueryLimit(error.exceeded)
      : undefined;
  const unsure = code === "temporarily_unavailable" && mayBeSaved(tool, args);
  const advice = unsure ? unsureWrite : recovery[code];
  return {
    code,
    message: scopedIssues
      ? "The filter is incompatible with the selected scope."
      : (limit?.message ?? advice ?? "The operation could not be completed."),
    retryable: retryableCodes.has(code) && !unsure,
    ...(issues ? { issues } : {}),
    ...(scopedIssues?.[0] || limit
      ? {
          recovery:
            scopedIssues?.[0]?.recovery ??
            `${limit!.recovery}${tool === "query_scoped_explore" ? " Fewer sites help too." : ""}`,
        }
      : code === "query_too_expensive" && tool === "query_scoped_explore"
        ? {
            recovery:
              "Use a shorter time window or select fewer accessible sites.",
          }
        : code === "invalid_filter" &&
            queryType === "explore" &&
            !(error instanceof McpFilterError)
          ? {
              recovery:
                "Use query(type=explore, mode=validate) with the intended source, grain and filter; process_filter validates traffic queries, not Explore.",
            }
          : advice
            ? { recovery: advice }
            : {}),
    help:
      error instanceof AgentValidationError && error.help
        ? { ...error.help, detail: "full" }
        : error instanceof McpFilterError
          ? { topic: "filter", item: "syntax", detail: "full" }
          : {
              topic: code === "invalid_topic" ? "get_help" : tool,
              ...(queryType && code !== "invalid_topic"
                ? { item: queryType }
                : {}),
              detail: [
                "budget_exceeded",
                "deadline_exceeded",
                "query_too_expensive",
                "response_too_large",
              ].includes(code)
                ? "full"
                : "schema",
            },
  };
}
