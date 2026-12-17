import { z } from "zod";

import { AgentValidationError } from "@/lib/agent/validation/issues";
import { fromAnalyticsDomainError } from "@/lib/api-v1/contract/errors";
import type { AnalyticsDomainError } from "@/lib/edge/analytics/contract";
import { InvalidCursorError } from "@/lib/pagination";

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
export function describeMcpError(error: unknown, tool: string) {
  const code = mcpErrorCode(error);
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
            reason: issue.code,
          }))
        : undefined;
  return {
    code,
    ...(issues ? { issues } : {}),
    ...(recovery[code] ? { recovery: recovery[code] } : {}),
    help:
      error instanceof AgentValidationError && error.help
        ? { ...error.help, detail: "full" }
        : {
            topic: code === "invalid_topic" ? "get_help" : tool,
            detail: "schema",
          },
  };
}
