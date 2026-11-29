import type { TrafficPairDataPoint } from "@insightflare/product-ui/charts";

import { buildRealtimeOnlineSeries } from "@/lib/realtime/client";
import {
  type RealtimeEventCollection,
  resolveRealtimeEventKind,
} from "@/lib/realtime/types";

/**
 * Events are retained for 30 minutes and "online" looks back 5, so the last
 * 25 minutes are the span where every point has its full window.
 */
export const TREND_WINDOW_MINUTES = 25;
export const MINUTE_MS = 60 * 1000;

export function floorToMinute(timestampMs: number): number {
  return Math.floor(timestampMs / MINUTE_MS) * MINUTE_MS;
}

/**
 * The last 25 minutes by minute: views recorded in each minute, and
 * `visitors` = visitors online at the end of it (the "Active now" rule), so a
 * visit holds a flat run until the visitor leaves or goes idle.
 */
export function buildRealtimeTrendData(
  events: RealtimeEventCollection,
  now: number,
): TrafficPairDataPoint[] {
  const online = buildRealtimeOnlineSeries(events, now, TREND_WINDOW_MINUTES);
  const indexByTimestamp = new Map(
    online.map((point, index) => [point.timestampMs, index] as const),
  );
  const views = online.map(() => 0);
  events.forEach((event) => {
    if (resolveRealtimeEventKind(event) !== "pageview" || event.eventAt > now)
      return;
    const index = indexByTimestamp.get(floorToMinute(event.eventAt));
    if (index !== undefined) views[index] = (views[index] ?? 0) + 1;
  });
  return online.map((point, index) => ({
    timestampMs: point.timestampMs,
    views: views[index] ?? 0,
    visitors: point.online,
  }));
}
