import type { TrafficPairDataPoint } from "@insightflare/product-ui/charts";

import {
  buildRealtimeOnlineSeries,
  REALTIME_ONLINE_TREND_MINUTES,
} from "@/lib/realtime/presence";
import {
  type RealtimeEvent,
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

interface BlockPageviewSummary {
  maxEventAt: number;
  countsByMinute: ReadonlyMap<number, number>;
}

const blockPageviewSummaryCache = new WeakMap<
  readonly RealtimeEvent[],
  BlockPageviewSummary
>();

function readBlockPageviewSummary(
  block: readonly RealtimeEvent[],
): BlockPageviewSummary {
  const cached = blockPageviewSummaryCache.get(block);
  if (cached) return cached;
  let maxEventAt = -Infinity;
  const countsByMinute = new Map<number, number>();
  for (let i = 0; i < block.length; i++) {
    const event = block[i]!;
    if (event.eventAt > maxEventAt) maxEventAt = event.eventAt;
    if (resolveRealtimeEventKind(event) !== "pageview") continue;
    const minuteTs = floorToMinute(event.eventAt);
    countsByMinute.set(minuteTs, (countsByMinute.get(minuteTs) ?? 0) + 1);
  }
  const summary = { maxEventAt, countsByMinute };
  blockPageviewSummaryCache.set(block, summary);
  return summary;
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
  const end = floorToMinute(now);
  const start = end - (TREND_WINDOW_MINUTES - 1) * MINUTE_MS;
  const views = new Array<number>(TREND_WINDOW_MINUTES).fill(0);

  if (events.forEachBlock) {
    const online = buildRealtimeOnlineSeries(events, now, TREND_WINDOW_MINUTES);
    events.forEachBlock((block) => {
      if (block.length === 0) return;
      const summary = readBlockPageviewSummary(block);
      if (summary.maxEventAt > now) {
        for (let i = 0; i < block.length; i++) {
          const event = block[i]!;
          if (
            event.eventAt > now ||
            resolveRealtimeEventKind(event) !== "pageview"
          )
            continue;
          const index = (floorToMinute(event.eventAt) - start) / MINUTE_MS;
          if (index >= 0 && index < TREND_WINDOW_MINUTES) {
            views[index] = (views[index] ?? 0) + 1;
          }
        }
        return;
      }
      for (const [minuteTs, count] of summary.countsByMinute) {
        const index = (minuteTs - start) / MINUTE_MS;
        if (index >= 0 && index < TREND_WINDOW_MINUTES) {
          views[index] = (views[index] ?? 0) + count;
        }
      }
    });
    return online.map((point, index) => ({
      timestampMs: point.timestampMs,
      views: views[index] ?? 0,
      visitors: point.online,
    }));
  }

  const online = buildRealtimeOnlineSeries(
    events,
    now,
    TREND_WINDOW_MINUTES,
    (event) => {
      if (resolveRealtimeEventKind(event) !== "pageview" || event.eventAt > now)
        return;
      const index = (floorToMinute(event.eventAt) - start) / MINUTE_MS;
      if (index >= 0 && index < TREND_WINDOW_MINUTES) {
        views[index] = (views[index] ?? 0) + 1;
      }
    },
  );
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
