import { AgentValidationError } from "@/lib/agent/validation/issues";
import type { ComparisonBreakdownResult } from "@/lib/edge/analytics/contract";

type BreakdownMetric = "views" | "sessions" | "visitors";

/** The provider needs all three counts to sort and encode cursor keys. Project
 * only after it returns the authorized, paginated result. */
export function projectComparisonBreakdown(
  data: ComparisonBreakdownResult,
  metrics: readonly BreakdownMetric[],
): ComparisonBreakdownResult {
  return {
    ...data,
    items: data.items.map((item) => {
      const select = <T>(
        source: Readonly<Partial<Record<BreakdownMetric, T>>>,
      ) =>
        Object.fromEntries(metrics.map((metric) => [metric, source[metric]]));
      return {
        ...item,
        current: select(item.current),
        reference: select(item.reference),
        change: select(item.change),
      };
    }),
  };
}

/** Project only a previously authorized and audience-filtered response.
 * Pagination is retained even when the caller selects no result fields. */
export function projectQueryResult(
  data: unknown,
  fields: readonly string[] | undefined,
) {
  if (fields === undefined) return data;
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw Error("invalid_input");
  const record = data as Record<string, unknown>;
  const issues = fields.flatMap((field, index) =>
    Object.hasOwn(record, field)
      ? []
      : [{ path: ["resultFields", index], reason: "unknown_result_field" }],
  );
  if (issues.length) throw new AgentValidationError(issues, { topic: "query" });
  const projected = Object.fromEntries(
    fields.map((field) => [field, record[field]]),
  );
  if (Object.hasOwn(record, "pagination"))
    projected.pagination = record.pagination;
  const nested = record.data;
  if (
    !fields.includes("data") &&
    nested &&
    typeof nested === "object" &&
    !Array.isArray(nested) &&
    Object.hasOwn(nested, "pagination")
  )
    projected.data = {
      pagination: (nested as Record<string, unknown>).pagination,
    };
  return projected;
}
