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

interface PresenceEventCollection {
  forEach(callback: (event: PresenceEvent) => void): void;
  forEachBlock?(callback: (block: readonly PresenceEvent[]) => void): void;
}

interface PresenceBlockMeta {
  minEventAt: number;
  maxEventAt: number;
}

interface CachedHistoricalOnlineBucket {
  blocks: readonly (readonly PresenceEvent[])[];
  online: number;
}

const presenceBlockMetaCache = new WeakMap<
  readonly PresenceEvent[],
  PresenceBlockMeta
>();

const historicalOnlineBucketCache = new WeakMap<
  readonly PresenceEvent[],
  Map<number, CachedHistoricalOnlineBucket>
>();

function readPresenceBlockMeta(
  block: readonly PresenceEvent[],
): PresenceBlockMeta {
  const cached = presenceBlockMetaCache.get(block);
  if (cached) return cached;
  let minEventAt = Infinity;
  let maxEventAt = -Infinity;
  for (let i = 0; i < block.length; i++) {
    const eventAt = block[i]!.eventAt;
    if (eventAt < minEventAt) minEventAt = eventAt;
    if (eventAt > maxEventAt) maxEventAt = eventAt;
  }
  const meta = { minEventAt, maxEventAt };
  presenceBlockMetaCache.set(block, meta);
  return meta;
}

function sameBlockReferences(
  left: readonly (readonly PresenceEvent[])[],
  right: readonly (readonly PresenceEvent[])[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function computeOnlineCountFromBlocks(
  blocks: readonly (readonly PresenceEvent[])[],
  at: number,
): number {
  const cutoff = at - REALTIME_ACTIVE_WINDOW_MS;
  const visibility = new Map<string, "hidden" | "visible">();
  const seenVisitors = new Set<string>();
  let online = 0;
  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b]!;
    for (let i = 0; i < block.length; i++) {
      const event = block[i]!;
      if (event.eventAt > at || event.eventAt < cutoff) continue;
      const kind = resolveRealtimeEventKind(event);
      if (kind === "identify") continue;
      if (kind === "visibility") {
        if (event.visitId && !visibility.has(event.visitId)) {
          visibility.set(
            event.visitId,
            event.visibilityState === "visible" ? "visible" : "hidden",
          );
        }
        continue;
      }
      if (
        !event.visitorId ||
        event.status === "hidden_pending" ||
        visibility.get(event.visitId) === "hidden" ||
        seenVisitors.has(event.visitorId)
      )
        continue;
      seenVisitors.add(event.visitorId);
      if (kind !== "leave") online++;
    }
  }
  return online;
}

/**
 * Online counts at minute boundaries use the same newest-first visibility,
 * identity and leave rules as the current presence projection. Block-backed
 * collections cache completed historical minute buckets by their overlapping
 * immutable block references and rescan only blocks intersecting `[now - 5m, now]`
 * for the current minute. Collections without `forEachBlock` fall back to a
 * single traversal.
 */
export function buildRealtimeOnlineSeries(
  events: PresenceEventCollection,
  now: number,
  minutes = 30,
  onFallbackEvent?: (event: PresenceEvent) => void,
): Array<{ timestampMs: number; online: number }> {
  if (minutes <= 0) return [];
  const minute = 60_000;
  const end = Math.floor(now / minute) * minute;
  const start = end - (minutes - 1) * minute;

  if (events.forEachBlock && !onFallbackEvent) {
    const blockEntries: Array<{
      block: readonly PresenceEvent[];
      minEventAt: number;
      maxEventAt: number;
    }> = [];
    events.forEachBlock((block) => {
      if (block.length === 0) return;
      const meta = readPresenceBlockMeta(block);
      blockEntries.push({
        block,
        minEventAt: meta.minEventAt,
        maxEventAt: meta.maxEventAt,
      });
    });

    const series: Array<{ timestampMs: number; online: number }> = new Array(
      minutes,
    );
    for (let index = 0; index < minutes; index++) {
      const timestampMs = start + index * minute;
      const at = Math.min(now, timestampMs + minute - 1);
      const cutoff = at - REALTIME_ACTIVE_WINDOW_MS;
      const overlapping: (readonly PresenceEvent[])[] = [];
      for (let b = 0; b < blockEntries.length; b++) {
        const entry = blockEntries[b]!;
        if (entry.maxEventAt >= cutoff && entry.minEventAt <= at) {
          overlapping.push(entry.block);
        }
      }

      if (overlapping.length === 0) {
        series[index] = { timestampMs, online: 0 };
        continue;
      }

      const isHistorical = index < minutes - 1 && at < now;
      if (isHistorical) {
        const headBlock = overlapping[0]!;
        let byTimestamp = historicalOnlineBucketCache.get(headBlock);
        const cached = byTimestamp?.get(at);
        if (cached && sameBlockReferences(cached.blocks, overlapping)) {
          series[index] = { timestampMs, online: cached.online };
          continue;
        }
        const online = computeOnlineCountFromBlocks(overlapping, at);
        if (!byTimestamp) {
          byTimestamp = new Map();
          historicalOnlineBucketCache.set(headBlock, byTimestamp);
        }
        byTimestamp.set(at, { blocks: overlapping, online });
        series[index] = { timestampMs, online };
      } else {
        series[index] = {
          timestampMs,
          online: computeOnlineCountFromBlocks(overlapping, at),
        };
      }
    }
    return series;
  }

  const buckets = Array.from({ length: minutes }, (_, index) => ({
    timestampMs: start + index * minute,
    at: Math.min(now, start + (index + 1) * minute - 1),
    online: 0,
    visibility: new Map<string, "hidden" | "visible">(),
    seenVisitors: new Set<string>(),
  }));
  events.forEach((event) => {
    onFallbackEvent?.(event);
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
