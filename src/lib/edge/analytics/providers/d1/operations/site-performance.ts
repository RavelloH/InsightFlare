import "@tanstack/react-start/server-only";

import type { Interval } from "@/lib/edge/analytics/contract";
import {
  analyticsFilterRegistry,
  effectiveScopeForPagination,
  type FilterDocument,
  filterFingerprint,
  type PerformanceBreakdownResult,
  type QueryAudience,
} from "@/lib/edge/analytics/contract";
import { SitePerformanceBreakdownDimensionSchema } from "@/lib/edge/analytics/contract/performance-dimensions";
import type { QueryWindow } from "@/lib/edge/analytics/providers/d1/internal/core";
import type {
  PerformanceMetricKey,
  PerformanceSummaryRow,
  PerformanceTrendPointRow,
} from "@/lib/edge/analytics/providers/d1/internal/core-types";
import {
  type PerformanceBreakdownKey,
  queryAllPerformanceTrendsFromD1,
  queryPerformanceCountriesFromD1,
  queryPerformanceRoutesFromD1,
  queryPerformanceSummariesFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/performance";
import type { Env } from "@/lib/edge/types";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  type PageRequest,
  pageResponse,
  pageResult,
  paginationBindingForWindow,
} from "@/lib/pagination";
type PerformanceMetrics = Record<PerformanceMetricKey, PerformanceSummaryRow>;
type PerformanceSeries = Record<
  PerformanceMetricKey,
  readonly {
    readonly timestamp: string;
    readonly avg: number | null;
    readonly p50: number | null;
    readonly p75: number | null;
    readonly p95: number | null;
    readonly samples: number;
  }[]
>;
export interface ReadSitePerformanceInput {
  readonly env: Env;
  readonly siteId: string;
  readonly window: QueryWindow;
  readonly filters: FilterDocument;
}
export interface ReadSitePerformanceTimeseriesInput extends ReadSitePerformanceInput {
  readonly interval: "minute" | "hour" | "day" | "week" | "month";
}
export interface ReadSitePerformanceBreakdownInput extends ReadSitePerformanceInput {
  readonly dimension: string;
  readonly metric: PerformanceMetricKey;
  readonly limit: number;
  readonly page?: PageRequest;
  readonly audience?: QueryAudience;
}
export async function readSitePerformanceSummary(
  input: ReadSitePerformanceInput,
): Promise<{ readonly metrics: PerformanceMetrics }> {
  return {
    metrics: await queryPerformanceSummariesFromD1(
      input.env,
      input.siteId,
      input.window,
      input.filters,
    ),
  };
}
function serializePoint(point: PerformanceTrendPointRow) {
  return {
    timestamp: new Date(point.timestampMs).toISOString(),
    avg: point.avg,
    p50: point.p50,
    p75: point.p75,
    p95: point.p95,
    samples: point.samples,
  };
}
export async function readSitePerformanceTimeseries(
  input: ReadSitePerformanceTimeseriesInput,
): Promise<{
  readonly interval: Interval;
  readonly series: PerformanceSeries;
}> {
  const result = await queryAllPerformanceTrendsFromD1(
    input.env,
    input.siteId,
    input.window,
    input.interval,
    input.filters,
  );
  return {
    interval: input.interval,
    series: {
      ttfb: result.ttfb.map(serializePoint),
      fcp: result.fcp.map(serializePoint),
      lcp: result.lcp.map(serializePoint),
      cls: result.cls.map(serializePoint),
      inp: result.inp.map(serializePoint),
    },
  };
}
function decodePerformanceBreakdownKey(
  value: unknown,
): PerformanceBreakdownKey | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const key = value as Record<string, unknown>;
  return hasExactKeys(key, ["views", "key"]) &&
    typeof key.views === "number" &&
    Number.isSafeInteger(key.views) &&
    key.views >= 0 &&
    typeof key.key === "string"
    ? { views: key.views, key: key.key }
    : null;
}
export async function readSitePerformanceBreakdown(
  input: ReadSitePerformanceBreakdownInput,
): Promise<PerformanceBreakdownResult> {
  const dimension = SitePerformanceBreakdownDimensionSchema.safeParse(
    input.dimension,
  );
  if (!dimension.success) throw new Error("unsupported-dimension");
  const page = input.page;
  const binding = page
    ? await paginationBindingForWindow(input.window, [
        "analytics-performance-breakdown-v1",
        input.audience ?? "private-dashboard",
        input.siteId,
        dimension.data,
        input.metric,
        input.window.startMs,
        input.window.endExclusiveMs,
        input.window.timeZone,
        filterFingerprint(input.filters, analyticsFilterRegistry),
        effectiveScopeForPagination(input.filters),
      ])
    : null;
  const cursor = binding
    ? await decodePageCursor(
        input.env,
        binding,
        page?.cursor,
        "performance-breakdown",
        decodePerformanceBreakdownKey,
      )
    : null;
  const limit = page ? page.limit + 1 : input.limit;
  const result =
    dimension.data === "page.path"
      ? await queryPerformanceRoutesFromD1(
          input.env,
          input.siteId,
          input.window,
          input.filters,
          limit,
          input.metric,
          ...(page ? ([{ cursor }] as const) : []),
        )
      : await queryPerformanceCountriesFromD1(
          input.env,
          input.siteId,
          input.window,
          input.filters,
          limit,
          input.metric,
          ...(page ? ([{ cursor }] as const) : []),
        );
  const items = result.map((row) => ({
    key: "pathname" in row ? row.pathname : row.country,
    label: "pathname" in row ? row.pathname : row.country,
    views: row.views,
    ...row.metrics[input.metric],
  }));
  if (!page || !binding)
    return { dimension: dimension.data, metric: input.metric, items };
  const resultPage = pageResult(items, page.limit);
  const nextCursor =
    resultPage.hasMore && resultPage.last
      ? await encodePageCursor(input.env, binding, {
          views: resultPage.last.views,
          key: resultPage.last.key,
        })
      : null;
  return {
    dimension: dimension.data,
    metric: input.metric,
    ...pageResponse(resultPage.rows, page.limit, nextCursor),
  };
}
