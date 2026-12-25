import { describe, expect, it } from "vitest";

import { buildRealtimeOnlineSeries } from "@/lib/realtime/client";
import {
  getHistoricalOnlineBucketCacheSize,
  MAX_HISTORICAL_ONLINE_BUCKET_CACHE_ENTRIES,
} from "@/lib/realtime/presence";
import type {
  RealtimeEvent,
  RealtimeEventCollection,
} from "@/lib/realtime/types";

const MINUTE = 60_000;
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % MINUTE);

function event(
  minute: number,
  visitorId: string,
  extra: Partial<RealtimeEvent> = {},
): RealtimeEvent {
  return {
    id: `${visitorId}-${minute}-${extra.eventType ?? "pageview"}`,
    eventAt: T0 + minute * MINUTE,
    eventType: "pageview",
    visitorId,
    visitId: `${visitorId}-visit`,
    ...extra,
  } as RealtimeEvent;
}

/** Newest first, as the channel keeps them. */
const newestFirst = (events: RealtimeEvent[]) =>
  [...events].sort((left, right) => right.eventAt - left.eventAt);

const online = (events: RealtimeEvent[], nowMinute: number) =>
  buildRealtimeOnlineSeries(newestFirst(events), T0 + nowMinute * MINUTE, 12)
    .map((point) => [(point.timestampMs - T0) / MINUTE, point.online])
    .filter(([minute]) => minute >= 0);

describe("buildRealtimeOnlineSeries", () => {
  it("holds a visitor online across the active window, not one minute", () => {
    // One page view at 12:00 and nothing after: online until it ages out of
    // the five-minute window.
    expect(online([event(0, "a")], 8)).toEqual([
      [0, 1],
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 1],
      [5, 0],
      [6, 0],
      [7, 0],
      [8, 0],
    ]);
  });

  it("drops a visitor at their leave event and ignores hidden visits", () => {
    const events = [
      event(0, "a"),
      event(2, "a", { eventType: "__presence_leave", eventKind: "leave" }),
      event(1, "b"),
      event(3, "b", {
        eventType: "visibility",
        eventKind: "visibility",
        visibilityState: "hidden",
      }),
    ];
    expect(online(events, 4)).toEqual([
      [0, 1],
      [1, 2],
      [2, 1],
      [3, 0],
      [4, 0],
    ]);
  });

  it("reads block-backed events once and distinguishes explicit custom names from presence", () => {
    const now = T0 + 4 * MINUTE + 500;
    const events = newestFirst([
      event(0, "a"),
      event(2, "a", {
        eventType: "__presence_leave",
        eventKind: "custom_event",
      }),
      event(1, "b"),
      event(3, "b", {
        eventType: "visibility",
        eventKind: "visibility",
        visibilityState: "hidden",
      }),
      event(3, "c", { eventType: "identify", eventKind: "identify" }),
      event(4, "d", { eventAt: now + 1 }),
      event(4, "e", { eventAt: now - 1 }),
    ]);
    let traversals = 0;
    const collection: RealtimeEventCollection = {
      length: events.length,
      slice() {
        throw new Error("must not materialize");
      },
      find() {
        throw new Error("must not search independently");
      },
      forEach(callback) {
        traversals++;
        for (const record of events) callback(record);
      },
    };
    const points = buildRealtimeOnlineSeries(collection, now, 5);
    expect(traversals).toBe(1);
    expect(points.map((point) => point.online)).toEqual([1, 2, 2, 1, 2]);
    expect(points).toEqual(buildRealtimeOnlineSeries(events, now, 5));
  });

  it("counts each visitor once however many events they send", () => {
    const events = [event(0, "a"), event(0, "a"), event(1, "a"), event(1, "b")];
    expect(online(events, 1)).toEqual([
      [0, 1],
      [1, 2],
    ]);
  });

  it("matches full-array scans across incremental block updates, minute rollovers, late block edits, and future timestamps", () => {
    const blockCollection = (
      blocks: readonly (readonly RealtimeEvent[])[],
    ): RealtimeEventCollection => {
      const flat = blocks.flat();
      return {
        length: flat.length,
        slice: (start, end) => flat.slice(start, end),
        find: (predicate) => flat.find(predicate),
        forEach() {
          throw new Error(
            "block-backed series should not fall back to forEach",
          );
        },
        forEachBlock(callback) {
          for (const block of blocks) callback(block);
        },
      };
    };

    const b0 = [
      event(0, "a", { eventAt: T0 + 10_000 }),
      event(0, "b", { eventAt: T0 + 5_000 }),
    ];
    const b1 = [
      event(2, "a", {
        eventAt: T0 + 2 * MINUTE + 5_000,
        eventType: "__presence_leave",
        eventKind: "leave",
      }),
      event(2, "c", { eventAt: T0 + 2 * MINUTE + 2_000 }),
    ];
    const b2 = [
      event(4, "b", {
        eventAt: T0 + 4 * MINUTE + 8_000,
        eventType: "visibility",
        eventKind: "visibility",
        visibilityState: "hidden",
      }),
    ];
    const b3Initial = [
      event(6, "d", { eventAt: T0 + 6 * MINUTE + 500 }),
      event(6, "future", { eventAt: T0 + 6 * MINUTE + 5_000 }),
    ];

    const initialBlocks = [b3Initial, b2, b1, b0];
    const now1 = T0 + 6 * MINUTE + 1_000;
    const expected1 = buildRealtimeOnlineSeries(initialBlocks.flat(), now1, 10);
    expect(
      buildRealtimeOnlineSeries(blockCollection(initialBlocks), now1, 10),
    ).toEqual(expected1);

    // Same minute, 500ms later: newest block updated, historical blocks unchanged
    const b3Updated = [
      event(6, "e", { eventAt: T0 + 6 * MINUTE + 1_200 }),
      ...b3Initial,
    ];
    const tick2Blocks = [b3Updated, b2, b1, b0];
    const now2 = T0 + 6 * MINUTE + 1_500;
    expect(
      buildRealtimeOnlineSeries(blockCollection(tick2Blocks), now2, 10),
    ).toEqual(buildRealtimeOnlineSeries(tick2Blocks.flat(), now2, 10));

    // Minute rollover: previous current minute becomes historical, future event is now <= now3
    const now3 = T0 + 7 * MINUTE + 500;
    expect(
      buildRealtimeOnlineSeries(blockCollection(tick2Blocks), now3, 10),
    ).toEqual(buildRealtimeOnlineSeries(tick2Blocks.flat(), now3, 10));

    // Late out-of-order edit to historical block b1 invalidates affected historical buckets
    const b1Edited = [
      event(2, "late-visitor", { eventAt: T0 + 2 * MINUTE + 9_000 }),
      ...b1,
    ];
    const lateBlocks = [b3Updated, b2, b1Edited, b0];
    expect(
      buildRealtimeOnlineSeries(blockCollection(lateBlocks), now3, 10),
    ).toEqual(buildRealtimeOnlineSeries(lateBlocks.flat(), now3, 10));
  });

  it("keeps historical bucket cache strictly bounded across a long-running 90-minute sliding window with 30-minute eviction", () => {
    const BLOCK_MS = 10_000;
    const RETENTION_MS = 30 * MINUTE;
    const blocksByKey = new Map<number, RealtimeEvent[]>();
    const makeCollection = (
      blocks: readonly (readonly RealtimeEvent[])[],
    ): RealtimeEventCollection => {
      const flat = blocks.flat();
      return {
        length: flat.length,
        slice: (start, end) => flat.slice(start, end),
        find: (predicate) => flat.find(predicate),
        forEach() {
          throw new Error("should use block path");
        },
        forEachBlock(callback) {
          for (const block of blocks) callback(block);
        },
      };
    };

    // Advance 90 minutes (well past the 30-minute store eviction horizon and 256-entry cache bound)
    for (let minuteIndex = 0; minuteIndex < 90; minuteIndex++) {
      const now = T0 + minuteIndex * MINUTE + 35_000;
      const blockKey = Math.floor((now - 5_000) / BLOCK_MS);
      const existing = blocksByKey.get(blockKey) ?? [];
      const visitorId = `v-${minuteIndex % 15}`;
      const nextEvent = event(minuteIndex, visitorId, {
        id: `slide-${minuteIndex}`,
        eventAt: now - 5_000,
        eventKind: minuteIndex % 7 === 0 ? "leave" : "pageview",
        eventType: minuteIndex % 7 === 0 ? "__presence_leave" : "pageview",
      });
      // Replace with a new immutable block reference (matching RecentEventStore)
      blocksByKey.set(blockKey, [nextEvent, ...existing]);

      // Evict blocks older than 30 minutes
      const cutoffBlock = Math.floor((now - RETENTION_MS) / BLOCK_MS);
      for (const key of Array.from(blocksByKey.keys())) {
        if (key < cutoffBlock) blocksByKey.delete(key);
      }

      const orderedBlocks = Array.from(blocksByKey.keys())
        .sort((left, right) => right - left)
        .map((key) => blocksByKey.get(key)!);

      // Run two ticks per minute (same minute + 500ms later)
      const seriesA = buildRealtimeOnlineSeries(
        makeCollection(orderedBlocks),
        now,
        25,
      );
      const seriesB = buildRealtimeOnlineSeries(
        makeCollection(orderedBlocks),
        now + 500,
        25,
      );
      expect(seriesA).toEqual(
        buildRealtimeOnlineSeries(orderedBlocks.flat(), now, 25),
      );
      expect(seriesB).toEqual(
        buildRealtimeOnlineSeries(orderedBlocks.flat(), now + 500, 25),
      );
      expect(getHistoricalOnlineBucketCacheSize()).toBeLessThanOrEqual(
        MAX_HISTORICAL_ONLINE_BUCKET_CACHE_ENTRIES,
      );
    }
  });

  it("invalidates cached historical buckets on full snapshot refresh and late out-of-order visibility/leave events", () => {
    const makeCollection = (
      blocks: readonly (readonly RealtimeEvent[])[],
    ): RealtimeEventCollection => {
      const flat = blocks.flat();
      return {
        length: flat.length,
        slice: (start, end) => flat.slice(start, end),
        find: (predicate) => flat.find(predicate),
        forEach() {
          throw new Error("should use block path");
        },
        forEachBlock(callback) {
          for (const block of blocks) callback(block);
        },
      };
    };

    const now = T0 + 10 * MINUTE + 2_000;
    const initialBlocks: RealtimeEvent[][] = [
      [event(10, "live", { eventAt: T0 + 10 * MINUTE + 1_000 })],
      [event(7, "v1", { eventAt: T0 + 7 * MINUTE + 4_000 })],
      [event(5, "v2", { eventAt: T0 + 5 * MINUTE + 2_000 })],
    ];
    expect(
      buildRealtimeOnlineSeries(makeCollection(initialBlocks), now, 12),
    ).toEqual(buildRealtimeOnlineSeries(initialBlocks.flat(), now, 12));

    // Full snapshot refresh: brand-new block array references with an extra visitor in minute 5
    const snapshotBlocks: RealtimeEvent[][] = [
      [event(10, "live", { eventAt: T0 + 10 * MINUTE + 1_000 })],
      [event(7, "v1", { eventAt: T0 + 7 * MINUTE + 4_000 })],
      [
        event(5, "v3-snapshot", { eventAt: T0 + 5 * MINUTE + 8_000 }),
        event(5, "v2", { eventAt: T0 + 5 * MINUTE + 2_000 }),
      ],
    ];
    const afterSnapshot = buildRealtimeOnlineSeries(
      makeCollection(snapshotBlocks),
      now + 500,
      12,
    );
    expect(afterSnapshot).toEqual(
      buildRealtimeOnlineSeries(snapshotBlocks.flat(), now + 500, 12),
    );

    // Late out-of-order leave event arriving in minute 6 drops v2 from minutes 6..9
    const lateLeaveBlock: RealtimeEvent[] = [
      event(6, "v2", {
        eventAt: T0 + 6 * MINUTE + 5_000,
        eventType: "__presence_leave",
        eventKind: "leave",
      }),
    ];
    const afterLateLeave = [
      snapshotBlocks[0]!,
      snapshotBlocks[1]!,
      lateLeaveBlock,
      snapshotBlocks[2]!,
    ];
    expect(
      buildRealtimeOnlineSeries(
        makeCollection(afterLateLeave),
        now + 1_000,
        12,
      ),
    ).toEqual(
      buildRealtimeOnlineSeries(afterLateLeave.flat(), now + 1_000, 12),
    );
  });
});
