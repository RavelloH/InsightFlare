import type {
  OverviewData,
  OverviewDetailPoint,
  OverviewMetrics,
} from "@/lib/dashboard-api/contract/types";

export interface SeriesPoint {
  readonly timestampMs: number;
  readonly value: number;
}

/** A total, its previous-period reference and its time series. */
export interface ScalarSeries {
  /** null = no sample (e.g. no sessions), distinct from a real zero. */
  readonly value: number | null;
  readonly reference: number | null;
  readonly points: readonly SeriesPoint[];
  /** The header comparison's series, aligned to `points` by position. */
  readonly comparisonPoints?: readonly SeriesPoint[];
}

type Totals = Pick<
  OverviewMetrics,
  "views" | "sessions" | "visitors" | "bounces" | "avgDurationMs"
>;

const TOTALS: Record<string, (metrics: Totals) => number | null> = {
  "traffic.visitors": (m) => m.visitors,
  "traffic.views": (m) => m.views,
  "traffic.sessions": (m) => m.sessions,
  "traffic.bounces": (m) => m.bounces,
  // Ratios are recomputed from additive parts; an empty denominator is null.
  "traffic.bounce-rate": (m) =>
    m.sessions > 0 ? m.bounces / m.sessions : null,
  "traffic.avg-duration": (m) => (m.sessions > 0 ? m.avgDurationMs : null),
  "traffic.views-per-session": (m) =>
    m.sessions > 0 ? m.views / m.sessions : null,
};

const POINTS: Record<string, (point: OverviewDetailPoint) => number | null> = {
  ...TOTALS,
};

/** Shared projection for browser and other authorized analytics adapters. */
export function trafficMetricValue(
  definitionId: string,
  metrics: Totals,
): number | null {
  return TOTALS[definitionId]?.(metrics) ?? null;
}
export function isTrafficDefinition(definitionId: string): boolean {
  return Object.hasOwn(TOTALS, definitionId);
}

/**
 * Projects one overview response (current, previous period and detail
 * buckets) onto a traffic definition. Many cards share the same response.
 */
export function projectTraffic(
  definitionId: string,
  overview: OverviewData,
): ScalarSeries | null {
  const total = TOTALS[definitionId];
  const pointValue = POINTS[definitionId];
  if (!total || !pointValue) return null;
  const points: SeriesPoint[] = [];
  for (const point of overview.detail?.data ?? []) {
    const value = pointValue(point);
    if (value !== null && Number.isFinite(value))
      points.push({ timestampMs: point.timestampMs, value });
  }
  return {
    value: total(overview.data),
    reference: overview.previousData ? total(overview.previousData) : null,
    points,
  };
}
