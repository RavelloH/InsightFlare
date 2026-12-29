import type {
  ComparisonBreakdownSortKey,
  ComparisonProvider,
  ComparisonProviderResult,
} from "@/lib/edge/analytics/contract/comparison";
import type {
  ComparisonBreakdownQuery,
  ComparisonBreakdownResult,
  ComparisonQuery,
  ComparisonRawBreakdownResult,
  ComparisonRawMetrics,
  ComparisonRawTrendResult,
  ComparisonTrendQuery,
} from "@/lib/edge/analytics/contract/types";
export interface ComparisonProviderSet {
  readonly overview: ComparisonProvider<ComparisonRawMetrics, ComparisonQuery>;
  readonly trend: ComparisonProvider<
    ComparisonRawTrendResult,
    ComparisonTrendQuery
  >;
  readonly breakdown: ComparisonProvider<
    ComparisonRawBreakdownResult,
    ComparisonBreakdownQuery
  >;
  /** Reads both sides at once, and only the rows after a key up to the limit. */
  readonly list?: (
    query: ComparisonBreakdownQuery,
    after?: ComparisonBreakdownSortKey | null,
  ) => Promise<ComparisonProviderResult<ComparisonBreakdownResult>>;
}
/** Runtime ports needed by the API v1 comparison interface. */
export interface ComparisonRuntime {
  readonly providers: ComparisonProviderSet;
  readonly readSiteCount: () => Promise<number>;
  readonly readAuthorizedSiteIds: () => Promise<readonly string[]>;
}
