import type { TrafficPairDataPoint } from "@insightflare/product-ui/charts";

import type { RealtimeEvent } from "@/lib/realtime/types";

export const TREND_WINDOW_MINUTES = 30;
export const MINUTE_MS = 60 * 1000;
const VIEW_EVENT_TYPES = new Set(["visit", "pageview"]);

export function floorToMinute(timestampMs: number): number {
  return Math.floor(timestampMs / MINUTE_MS) * MINUTE_MS;
}

/** Views and distinct visitors per minute over the last half hour. */
export function buildRealtimeTrendData(
  events: RealtimeEvent[],
  now: number,
): TrafficPairDataPoint[] {
  const rangeEnd = floorToMinute(now);
  const rangeStart = rangeEnd - (TREND_WINDOW_MINUTES - 1) * MINUTE_MS;
  const points = Array.from({ length: TREND_WINDOW_MINUTES }, (_, index) => ({
    timestampMs: rangeStart + index * MINUTE_MS,
    views: 0,
    visitors: 0,
  }));
  const pointIndexByTimestamp = new Map(
    points.map((point, index) => [point.timestampMs, index] as const),
  );
  const bucketVisitors = Array.from(
    { length: TREND_WINDOW_MINUTES },
    () => new Set<string>(),
  );

  for (const event of events) {
    if (!VIEW_EVENT_TYPES.has(event.eventType)) continue;

    const bucketTimestamp = floorToMinute(event.eventAt);
    const pointIndex = pointIndexByTimestamp.get(bucketTimestamp);
    if (pointIndex === undefined) continue;

    const point = points[pointIndex];
    if (!point) continue;

    point.views += 1;
    const visitorId = event.visitorId.trim();
    if (visitorId) {
      bucketVisitors[pointIndex]?.add(visitorId);
    }
  }

  return points.map((point, index) => ({
    ...point,
    visitors: bucketVisitors[index]?.size ?? 0,
  }));
}
