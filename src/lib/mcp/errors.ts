import { z } from "zod";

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
