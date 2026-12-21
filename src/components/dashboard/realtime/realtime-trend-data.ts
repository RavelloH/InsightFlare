import type { TrafficPairDataPoint } from "@insightflare/product-ui/charts";

import {
  buildRealtimeOnlineSeries,
  REALTIME_ONLINE_TREND_MINUTES,
} from "@/lib/realtime/presence";
import {
  type RealtimeEventCollection,
  resolveRealtimeEventKind,
} from "@/lib/realtime/types";

/**
 * Events are retained for 30 minutes and "online" looks back 5, so the last
 * 25 minutes are the span where every point has its full window.
 */
export const TREND_WINDOW_MINUTES = REALTIME_ONLINE_TREND_MINUTES;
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

/**
 * A published collection is immutable and shared by all consumers of one
 * channel. Keep only the latest projection per collection, weakly keyed so
 * retired generations are not retained. The last bucket uses the authoritative
 * presence count (including expiry without a new event).
 */
const onlineTrendCache = new WeakMap<
  RealtimeEventCollection,
  {
    minute: number;
    activeNow: number;
    points: readonly { timestampMs: number; value: number }[];
  }
>();

export function readRealtimeOnlineTrend(
  events: RealtimeEventCollection,
  now: number,
  activeNow: number,
): readonly { timestampMs: number; value: number }[] {
  const minute = floorToMinute(now);
  const cached = onlineTrendCache.get(events);
  if (cached?.minute === minute && cached.activeNow === activeNow)
    return cached.points;
  const points =
    cached?.minute === minute
      ? cached.points.map((point, index) =>
          index === cached.points.length - 1
            ? { ...point, value: activeNow }
            : point,
        )
      : buildRealtimeOnlineSeries(events, minute, TREND_WINDOW_MINUTES).map(
          (point, index) => ({
            timestampMs: point.timestampMs,
            value:
              index === TREND_WINDOW_MINUTES - 1 ? activeNow : point.online,
          }),
        );
  onlineTrendCache.set(events, { minute, activeNow, points });
  return points;
}
