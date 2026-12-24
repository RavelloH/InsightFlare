import "@tanstack/react-start/server-only";

import type {
  FilterDocument,
  OverviewMetrics,
  OverviewReader,
  OverviewReaderInput,
  TrendPoint,
  TrendReaderInput,
  TrendReaderResult,
} from "@/lib/edge/analytics/contract";
import type { QueryWindow } from "@/lib/edge/analytics/contract";
import { queryWindowToTime } from "@/lib/edge/analytics/contract";
import type { TrendAggregateRow } from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  createD1ReadDiagnostics,
  type D1ReadDiagnostics,
} from "@/lib/edge/analytics/providers/d1/internal/diagnostics";
import {
  queryLatestSiteActivity,
  queryOverviewAggregate,
  queryTrendAggregate,
} from "@/lib/edge/analytics/providers/d1/internal/overview";
import type { Env } from "@/lib/edge/types";
export const toQueryTime = queryWindowToTime;
function sourceFromDiagnostic(
  result: { diagnosticSource?: "raw" | "rollup" } | undefined,
): "raw" | "rollup" {
  return result?.diagnosticSource ?? "raw";
}
function mapTrendPoint(row: TrendAggregateRow): TrendPoint {
  return {
    bucket: row.bucket,
    timestampMs: row.timestampMs as TrendPoint["timestampMs"],
    views: row.views,
    sessions: row.sessions,
    visitors: row.visitors,
    bounces: row.bounces,
    totalDurationMs: row.totalDuration,
    durationViews: row.durationViews,
  };
}
export function createOverviewReader(
  env: Env,
  siteId: string,
  diagnostics: D1ReadDiagnostics = createD1ReadDiagnostics(),
): OverviewReader {
  return {
    async readOverview(input: OverviewReaderInput) {
      const result = await queryOverviewAggregate(
        env,
        siteId,
        {
          startMs: input.time.range.startMs,
          endExclusiveMs: input.time.range.endExclusiveMs,
          nowMs: input.time.capturedAtMs,
          timeZone: input.time.reportingTimeZone,
        },
        input.filters,
        diagnostics,
        input.viewsBaselineTailFromMs === undefined &&
          input.detailInterval === undefined
          ? undefined
          : {
              viewsBaselineTailFromMs: input.viewsBaselineTailFromMs,
              detailInterval: input.detailInterval,
            },
      );
      return {
        value: {
          views: result.value.views,
          sessions: result.value.sessions,
          visitors: result.value.visitors,
          bounces: result.value.bounces,
          totalDurationMs: result.value.totalDuration,
          durationViews: result.value.durationViews,
        },
        source: sourceFromDiagnostic(result),
        approximateVisitors: Boolean(result.approximateVisitors),
        ...(result.detailRows && input.detailInterval
          ? {
              detail: {
                interval: input.detailInterval,
                points: result.detailRows.map(mapTrendPoint),
              },
            }
          : {}),
        ...(result.viewsBaseline
          ? { viewsBaseline: result.viewsBaseline }
          : {}),
      };
    },
    async readTrend(input: TrendReaderInput): Promise<TrendReaderResult> {
      const result = await queryTrendAggregate(
        env,
        siteId,
        {
          startMs: input.time.range.startMs,
          endExclusiveMs: input.time.range.endExclusiveMs,
          nowMs: input.time.capturedAtMs,
          timeZone: input.time.reportingTimeZone,
        },
        input.interval,
        input.filters,
        diagnostics,
      );
      return {
        value: result.value.map(mapTrendPoint),
        source: sourceFromDiagnostic(result),
        approximateVisitors: Boolean(result.approximateVisitors),
      };
    },
  };
}
export async function readLatestSiteActivity(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  diagnostics: D1ReadDiagnostics = createD1ReadDiagnostics(),
): Promise<number | null> {
  return queryLatestSiteActivity(env, siteId, window, filters, diagnostics);
}
export type { OverviewMetrics };
