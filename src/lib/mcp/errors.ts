import { z } from "zod";

import { AgentValidationError } from "@/lib/agent/validation/issues";
import { fromAnalyticsDomainError } from "@/lib/api-v1/contract/errors";
import type { AnalyticsDomainError } from "@/lib/edge/analytics/contract";
import { InvalidCursorError } from "@/lib/pagination";

import { queryTypes } from "./query-registry";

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
  "response_too_large",
  "validation_failed",
  "unsupported_query",
  "range_too_wide",
  "too_many_buckets",
  "comparison_alignment_mismatch",
  "dimension_not_supported",
  "data_unavailable",
  "query_too_expensive",
  "request_cancelled",
  "deadline_exceeded",
  "budget_exceeded",
]);

export function mcpErrorCode(error: unknown): string {
  if (error instanceof z.ZodError) return "invalid_params";
  if (error instanceof InvalidCursorError) return "invalid_cursor";
  if (error instanceof Error) {
    if (error.message === "missing_id") return "invalid_input";
    if (publicCodes.has(error.message)) return error.message;
  }
  return "unavailable";
}

export function throwMcpAnalyticsError(error: AnalyticsDomainError): never {
  if (error.kind === "request-cancelled") throw Error("request_cancelled");
  if (error.kind === "deadline-exceeded") throw Error("deadline_exceeded");
  if (error.kind === "query-cost-exceeded") throw Error("query_too_expensive");
  const { code } = fromAnalyticsDomainError(error);
  throw Error(publicCodes.has(code) ? code : "unavailable");
}

const recovery: Record<string, string> = {
  invalid_params: "Check the field paths and consult the exact input schema.",
  invalid_input:
    "Check the operation-specific constraints and correct the request.",
  invalid_topic: "Read get_help without arguments to find available topics.",
  invalid_cursor:
    "Restart pagination with the same filters and a fresh first page.",
  conflict:
    "Read the resource again and reconcile changes with its latest version before retrying.",
  unavailable:
    "Discover accessible resources and check the operation permissions. Do not probe hidden identifiers.",
  response_too_large:
    "Reduce page size, select a smaller help topic or split the batch.",
  invalid_filter:
    "Use process_filter to validate the expression and inspect the supported fields.",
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
function missingQueryParam(args: unknown, path: readonly PropertyKey[]) {
  if (path[0] !== "params") return false;
  let current = args;
  for (const key of path) {
    if (
      current === null ||
      typeof current !== "object" ||
      !Object.hasOwn(current, key)
    )
      return true;
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  return false;
}

export function describeMcpError(error: unknown, tool: string, args?: unknown) {
  const code = mcpErrorCode(error);
  const queryType = queryTypes.safeParse(
    tool === "query" && args && typeof args === "object" && "type" in args
      ? args.type
      : undefined,
  );
  // Zod messages, received values, custom refinements and union internals may contain private data.
  // Only emit bounded field paths and stable issue codes.
  const issues =
    error instanceof AgentValidationError
      ? error.issues.slice(0, 20).map((issue) => ({
          path: safePath(issue.path),
          reason: issue.reason,
          ...(issue.suggestion
            ? { suggestion: issue.suggestion.slice(0, 200) }
            : {}),
        }))
      : error instanceof z.ZodError
        ? error.issues.slice(0, 20).map((issue) => ({
            path: safePath(issue.path),
            reason:
              queryType.success &&
              (issue.code === "invalid_type" ||
                issue.code === "invalid_value") &&
              missingQueryParam(args, issue.path)
                ? "required"
                : issue.code,
          }))
        : undefined;
  return {
    code,
    ...(issues ? { issues } : {}),
    ...(code === "query_too_expensive" && tool === "query_scoped_explore"
      ? {
          recovery:
            "Use a shorter time window or select fewer accessible sites.",
        }
      : code === "invalid_filter" &&
          queryType.success &&
          queryType.data === "explore"
        ? {
            recovery:
              "Use query(type=explore, mode=validate) with the intended source, grain and filter; process_filter validates overview, not Explore.",
          }
        : recovery[code]
          ? { recovery: recovery[code] }
          : {}),
    help:
      error instanceof AgentValidationError && error.help
        ? { ...error.help, detail: "full" }
        : {
            topic: code === "invalid_topic" ? "get_help" : tool,
            ...(queryType.success && code !== "invalid_topic"
              ? { item: queryType.data }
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
