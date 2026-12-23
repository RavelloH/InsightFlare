import type { RealtimeEvent } from "./types";
import { resolveRealtimeEventKind } from "./types";

export const REALTIME_ACTIVE_WINDOW_MS = 5 * 60 * 1000;
export const REALTIME_ONLINE_TREND_MINUTES = 25;
export const REALTIME_ONLINE_TREND_LOOKBACK_MS =
  REALTIME_ONLINE_TREND_MINUTES * 60_000 + REALTIME_ACTIVE_WINDOW_MS;

type PresenceEvent = Pick<
  RealtimeEvent,
  | "eventAt"
  | "eventKind"
  | "eventType"
  | "status"
  | "visibilityState"
  | "visitId"
  | "visitorId"
>;

/**
 * Single presence rule shared by the channel counter and detailed views.
 * Feed events newest first. The first eligible record per visitor decides:
 * a leave consumes the visitor, hidden visits are skipped, and older
 * visibility records cannot override a newer one.
 */
export function createPresenceScanner(now: number) {
  const cutoff = now - REALTIME_ACTIVE_WINDOW_MS;
  const seenVisitors = new Set<string>();
  const latestVisitVisibility = new Map<string, "hidden" | "visible">();
  const active: RealtimeEvent[] = [];
  return {
    active,
    /** Returns false once the event is older than the active window. */
    accept(event: RealtimeEvent): boolean {
      if (event.eventAt < cutoff) return false;
      const kind = resolveRealtimeEventKind(event);
      if (kind === "visibility") {
        if (event.visitId && !latestVisitVisibility.has(event.visitId)) {
          latestVisitVisibility.set(
            event.visitId,
            event.visibilityState === "visible" ? "visible" : "hidden",
          );
        }
        return true;
      }
      if (kind === "identify") return true;
      if (
        !event.visitorId ||
        event.status === "hidden_pending" ||
        latestVisitVisibility.get(event.visitId) === "hidden" ||
        seenVisitors.has(event.visitorId)
      )
        return true;
      seenVisitors.add(event.visitorId);
      if (kind !== "leave") active.push(event);
      return true;
    },
  };
}

/**
 * Online counts at minute boundaries use the same newest-first visibility,
 * identity and leave rules as the current presence projection. Each event
 * only contributes to the sample windows that can contain it, without
 * flattening a block-backed event collection or rescanning it per minute.
 */
export function buildRealtimeOnlineSeries(
  events: { forEach(callback: (event: PresenceEvent) => void): void },
  now: number,
  minutes = 30,
): Array<{ timestampMs: number; online: number }> {
  const minute = 60_000;
  const end = Math.floor(now / minute) * minute;
  const start = end - (minutes - 1) * minute;
  const buckets = Array.from({ length: minutes }, (_, index) => ({
    timestampMs: start + index * minute,
    at: Math.min(now, start + (index + 1) * minute - 1),
    online: 0,
    visibility: new Map<string, "hidden" | "visible">(),
    seenVisitors: new Set<string>(),
  }));
  events.forEach((event) => {
    const first = Math.max(0, Math.floor((event.eventAt - start) / minute));
    const last = Math.min(
      buckets.length - 1,
      Math.floor((event.eventAt + REALTIME_ACTIVE_WINDOW_MS - start) / minute),
    );
    const kind = resolveRealtimeEventKind(event);
    if (kind === "identify") return;
    for (let index = first; index <= last; index++) {
      const bucket = buckets[index]!;
      if (
        event.eventAt > bucket.at ||
        event.eventAt < bucket.at - REALTIME_ACTIVE_WINDOW_MS
      )
        continue;
      if (kind === "visibility") {
        if (event.visitId && !bucket.visibility.has(event.visitId)) {
          bucket.visibility.set(
            event.visitId,
            event.visibilityState === "visible" ? "visible" : "hidden",
          );
        }
        continue;
      }
      if (
        !event.visitorId ||
        event.status === "hidden_pending" ||
        bucket.visibility.get(event.visitId) === "hidden" ||
        bucket.seenVisitors.has(event.visitorId)
      )
        continue;
      bucket.seenVisitors.add(event.visitorId);
      if (kind !== "leave") bucket.online++;
    }
  });
  return buckets.map(({ timestampMs, online }) => ({ timestampMs, online }));
}

export function projectRealtimeOnlineTrend(
  events: readonly PresenceEvent[],
  now: number,
  activeNow: number,
  limit: number,
) {
  // A full snapshot page may have omitted older events. Keep only minutes
  // whose full presence window is newer than the oldest returned record.
  const oldest = events.length >= limit ? events.at(-1)?.eventAt : undefined;
  return buildRealtimeOnlineSeries(
    events,
    now,
    REALTIME_ONLINE_TREND_MINUTES,
  ).flatMap(({ timestampMs, online }, index) =>
    index === REALTIME_ONLINE_TREND_MINUTES - 1
      ? [{ timestampMs, value: activeNow }]
      : oldest === undefined ||
          timestampMs + 59_999 - REALTIME_ACTIVE_WINDOW_MS > oldest
        ? [{ timestampMs, value: online }]
        : [],
  );
}
