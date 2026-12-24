import { describe, expect, it } from "vitest";

import { buildRealtimeOnlineSeries } from "@/lib/realtime/client";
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
});
