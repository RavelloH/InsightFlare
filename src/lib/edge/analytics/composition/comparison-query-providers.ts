import type { ComparisonRuntime } from "@/lib/edge/analytics/application/comparison-runtime";
import {
  type AnalyticsProviderRegistry,
  typedQueryProviderFor,
} from "@/lib/edge/analytics/application/provider-registry";
import type {
  ComparisonBreakdownQuery,
  ComparisonTrendQuery,
} from "@/lib/edge/analytics/contract";
import {
  type ComparisonBreakdownSortKey,
  comparisonBreakdownSortKey,
  ComparisonDomainError,
  executeComparison,
  executeComparisonBreakdown,
  executeComparisonTrend,
} from "@/lib/edge/analytics/contract/comparison";
import { filterUsesRequestClock } from "@/lib/filter-contract/filter-types";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  pageResponse,
  pageResult,
  paginationBinding,
} from "@/lib/pagination";
import type { SecretSource } from "@/lib/secrets";

function decodeComparisonKey(
  value: unknown,
): ComparisonBreakdownSortKey | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const key = value as Record<string, unknown>;
  return hasExactKeys(key, ["key", "value"]) &&
    typeof key.key === "string" &&
    (key.value === null ||
      typeof key.value === "string" ||
      (typeof key.value === "number" && Number.isFinite(key.value)))
    ? { key: key.key, value: key.value }
    : null;
}

/** Register comparison operations beside the site's or team's canonical queries. */
export function registerComparisonQueryProviders(
  registry: AnalyticsProviderRegistry,
  runtime: ComparisonRuntime,
  secrets?: SecretSource,
): void {
  registry.register(
    "comparison",
    typedQueryProviderFor("comparison", async (query, execution) => {
      const report = await executeComparison(
        query,
        runtime.providers.overview,
        execution?.signal,
      );
      if (!query.interval) return report;

      const trendQuery: ComparisonTrendQuery = {
        ...query,
        interval: query.interval,
        trendMetrics: query.trendMetrics ?? query.metrics,
      };
      const trend = await executeComparisonTrend(
        trendQuery,
        runtime.providers.trend,
        execution?.signal,
      );

      return {
        value: {
          ...report.value,
          trend: trend.value,
        },
        source: report.source === trend.source ? report.source : "mixed",
        approximateVisitors:
          report.approximateVisitors || trend.approximateVisitors,
      };
    }),
  );

  registry.register(
    "comparison-breakdown",
    typedQueryProviderFor("comparison-breakdown", async (input, execution) => {
      const page = input.page;
      const { breakdown, list } = runtime.providers;
      if (input.list && !list) throw new Error("data-unavailable");
      const read = (
        query: ComparisonBreakdownQuery,
        after?: ComparisonBreakdownSortKey | null,
      ) =>
        input.list
          ? list!(query, after)
          : executeComparisonBreakdown(
              query,
              breakdown,
              execution?.signal,
              after,
            );
      if (!page) return read(input);
      if (!secrets) throw new Error("data-unavailable");
      const binding = await paginationBinding([
        "comparison-breakdown-page-v1",
        input.context.subject,
        input.context.policy.audience,
        input.context.policy.revision,
        input.dimension,
        input.sort,
        input.metrics,
        input.scopePreference ?? "auto",
        ...(input.list
          ? ["list", input.search?.trim().toLowerCase() ?? ""]
          : []),
        {
          range: input.current.time.range,
          zone: input.current.time.reportingTimeZone,
          filters: input.current.filters,
          ...(input.current.filters &&
          filterUsesRequestClock(input.current.filters)
            ? { capturedAtMs: input.current.time.capturedAtMs }
            : {}),
          scope: input.current.scopePreference ?? "auto",
        },
        {
          range: input.reference.time.range,
          zone: input.reference.time.reportingTimeZone,
          filters: input.reference.filters,
          ...(input.reference.filters &&
          filterUsesRequestClock(input.reference.filters)
            ? { capturedAtMs: input.reference.time.capturedAtMs }
            : {}),
          scope: input.reference.scopePreference ?? "auto",
        },
      ]);
      const cursor = await decodePageCursor(
        secrets,
        binding,
        page.cursor,
        "comparison-breakdown",
        decodeComparisonKey,
      );
      const result = await read({ ...input, limit: page.limit + 1 }, cursor);
      if (!result.value.complete)
        throw new ComparisonDomainError({
          kind: "query-cost-exceeded",
          cost: 0,
        });
      const sliced = pageResult(result.value.items, page.limit);
      const next =
        sliced.hasMore && sliced.last
          ? await encodePageCursor(
              secrets,
              binding,
              comparisonBreakdownSortKey(sliced.last, input),
            )
          : null;
      return {
        ...result,
        value: {
          ...result.value,
          ...pageResponse(sliced.rows, page.limit, next),
        },
      };
    }),
  );
}
