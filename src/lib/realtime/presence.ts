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

export const MAX_HISTORICAL_ONLINE_BUCKET_CACHE_ENTRIES = 256;

interface PresenceBlockMeta {
  id: number;
  minEventAt: number;
  maxEventAt: number;
}

let nextPresenceBlockId = 0;

const presenceBlockMetaCache = new WeakMap<
  readonly PresenceEvent[],
  PresenceBlockMeta
>();

// Primitive-only bounded LRU cache (signature -> online count) so historical
// bucket entries never retain event block references or form transitive chains.
const historicalOnlineBucketCache = new Map<string, number>();

export function getHistoricalOnlineBucketCacheSize(): number {
  return historicalOnlineBucketCache.size;
}

function readCachedHistoricalOnline(signature: string): number | undefined {
  const cached = historicalOnlineBucketCache.get(signature);
  if (cached === undefined) return undefined;
  historicalOnlineBucketCache.delete(signature);
  historicalOnlineBucketCache.set(signature, cached);
  return cached;
}

function writeCachedHistoricalOnline(signature: string, online: number): void {
  if (historicalOnlineBucketCache.has(signature)) {
    historicalOnlineBucketCache.delete(signature);
  }
  historicalOnlineBucketCache.set(signature, online);
  while (
    historicalOnlineBucketCache.size >
    MAX_HISTORICAL_ONLINE_BUCKET_CACHE_ENTRIES
  ) {
    const oldestKey = historicalOnlineBucketCache.keys().next().value;
    if (oldestKey === undefined) break;
    historicalOnlineBucketCache.delete(oldestKey);
  }
}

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
  const meta = { id: ++nextPresenceBlockId, minEventAt, maxEventAt };
  presenceBlockMetaCache.set(block, meta);
  return meta;
}

interface PresenceBlockEntry {
  block: readonly PresenceEvent[];
  id: number;
  minEventAt: number;
  maxEventAt: number;
}

function computeOnlineCountFromBlockEntries(
  blockEntries: readonly PresenceBlockEntry[],
  at: number,
  cutoff: number,
): number {
  const visibility = new Map<string, "hidden" | "visible">();
  const seenVisitors = new Set<string>();
  let online = 0;
  for (let b = 0; b < blockEntries.length; b++) {
    const entry = blockEntries[b]!;
    if (entry.maxEventAt < cutoff || entry.minEventAt > at) continue;
    const block = entry.block;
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
 * collections cache completed historical minute buckets in a bounded LRU map
 * keyed by sample timestamp and overlapping immutable block IDs (retaining no
 * block references) and rescan only blocks intersecting `[now - 5m, now]` for
 * the current minute. Collections without `forEachBlock` fall back to a single
 * traversal.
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
    const blockEntries: PresenceBlockEntry[] = [];
    events.forEachBlock((block) => {
      if (block.length === 0) return;
      const meta = readPresenceBlockMeta(block);
      blockEntries.push({
        block,
        id: meta.id,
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

      const isHistorical = index < minutes - 1 && at < now;
      if (isHistorical) {
        let signature = `${at}`;
        let overlapCount = 0;
        for (let b = 0; b < blockEntries.length; b++) {
          const entry = blockEntries[b]!;
          if (entry.maxEventAt >= cutoff && entry.minEventAt <= at) {
            signature += `,${entry.id}`;
            overlapCount++;
          }
        }
        if (overlapCount === 0) {
          series[index] = { timestampMs, online: 0 };
          continue;
        }
        const cached = readCachedHistoricalOnline(signature);
        if (cached !== undefined) {
          series[index] = { timestampMs, online: cached };
          continue;
        }
        const online = computeOnlineCountFromBlockEntries(
          blockEntries,
          at,
          cutoff,
        );
        writeCachedHistoricalOnline(signature, online);
        series[index] = { timestampMs, online };
      } else {
        series[index] = {
          timestampMs,
          online: computeOnlineCountFromBlockEntries(blockEntries, at, cutoff),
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
