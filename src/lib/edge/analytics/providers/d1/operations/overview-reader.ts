import "@tanstack/react-start/server-only";

import type {
  FilterDocument,
  OverviewMetrics,
  OverviewReader,
  OverviewReaderInput,
  QueryTime,
  TrendPoint,
  TrendReaderInput,
  TrendReaderResult,
} from "@/lib/edge/analytics/contract";
import type { QueryWindow } from "@/lib/edge/analytics/contract";
import { queryWindowToTime } from "@/lib/edge/analytics/contract";
import type {
  OverviewAggregateRow,
  TrendAggregateRow,
} from "@/lib/edge/analytics/providers/d1/internal/core";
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
const mapWindow = (time: QueryTime): QueryWindow => ({
  startMs: time.range.startMs,
  endExclusiveMs: time.range.endExclusiveMs,
  nowMs: time.capturedAtMs,
  timeZone: time.reportingTimeZone,
});
const mapMetrics = (row: OverviewAggregateRow): OverviewMetrics => ({
  views: row.views,
  sessions: row.sessions,
  visitors: row.visitors,
  bounces: row.bounces,
  totalDurationMs: row.totalDuration,
  durationViews: row.durationViews,
});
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
        mapWindow(input.time),
        input.filters,
        diagnostics,
        input.viewsBaselineTailFromMs === undefined &&
          input.detailInterval === undefined &&
          input.previousTime === undefined
          ? undefined
          : {
              viewsBaselineTailFromMs: input.viewsBaselineTailFromMs,
              detailInterval: input.detailInterval,
              ...(input.previousTime
                ? { previousWindow: mapWindow(input.previousTime) }
                : {}),
            },
      );
      return {
        value: mapMetrics(result.value),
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
        ...(result.previous ? { previous: mapMetrics(result.previous) } : {}),
        ...(result.viewsBaseline
          ? { viewsBaseline: result.viewsBaseline }
          : {}),
      };
    },
    async readTrend(input: TrendReaderInput): Promise<TrendReaderResult> {
      const result = await queryTrendAggregate(
        env,
        siteId,
        mapWindow(input.time),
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
