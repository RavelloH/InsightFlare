import { describe, expect, it } from "vitest";

import {
  COMPACT_SNAPSHOT_PROTOCOL,
  decodeSnapshotBlocks,
  encodeCompactRealtimeSnapshot,
  SNAPSHOT_BLOCK_ROWS,
  WS_SNAPSHOT_EVENT_LIMIT,
  WS_SNAPSHOT_VISIT_LIMIT,
} from "@/lib/realtime/snapshot-codec";

const roundTrip = (
  events: Record<string, unknown>[],
  visits: Record<string, unknown>[] = [],
  byteLimit?: number,
) => {
  const payload = encodeCompactRealtimeSnapshot(
    events,
    visits,
    1,
    100,
    1800100,
    byteLimit,
  );
  const data = JSON.parse(payload).data;
  expect(data.encoding).toBe(COMPACT_SNAPSHOT_PROTOCOL);
  return {
    payload,
    data,
    events: decodeSnapshotBlocks(data.eventBlocks, WS_SNAPSHOT_EVENT_LIMIT),
    visits: decodeSnapshotBlocks(data.visitBlocks, WS_SNAPSHOT_VISIT_LIMIT),
  };
};

describe("compact realtime snapshot", () => {
  it("round trips arbitrary JSON fields including missing, null, nested, numeric keys and non-ASCII values", () => {
    const base = {
      id: "base",
      userId: "",
      status: null,
      undefinedField: undefined,
      eventData: { x: [1, null, "中文"] },
      zero: 0,
      yes: false,
    };
    const events = Array.from({ length: 150 }, (_, i) => ({
      ...base,
      id: String(i),
      status: i % 3 === 0 ? null : "open",
      userId: i % 2 === 0 ? "" : "访客",
      zero: i % 2 === 0 ? 0 : 1,
      yes: i % 4 === 0,
      eventData: { x: [i, null, "中文"] },
    }));
    const unusual = [
      { id: "other", newField: "future" },
      { id: "empty", status: null },
      { id: "missing" },
      JSON.parse(
        '{"id":"prototype","__proto__":{"polluted":true},"0":"numeric"}',
      ),
    ];
    const rows = [...events, ...unusual];
    const result = roundTrip(rows, unusual);
    expect(result.events).toEqual(JSON.parse(JSON.stringify(rows)));
    expect(result.visits).toEqual(unusual);
    expect(result.data.coverage).toMatchObject({
      eventsComplete: true,
      visitsComplete: true,
    });
    expect(result.data.eventBlocks[0]).toHaveLength(SNAPSHOT_BLOCK_ROWS);
    expect(Object.prototype).not.toHaveProperty("polluted");
  });

  it("distinguishes missing values and explicit nulls, including deltas on own prototype keys", () => {
    const rows = [
      { id: "a", optional: undefined, other: "x" },
      { id: "b", optional: null, other: "x" },
      { id: "c", optional: undefined, other: "y" },
      { id: "d", other: "z" },
      { other: "z", id: "e" },
    ];
    expect(roundTrip(rows).events).toEqual(JSON.parse(JSON.stringify(rows)));
    const special = [
      JSON.parse('{"id":"a","__proto__":{"a":1},"constructor":"x"}'),
      JSON.parse('{"id":"b","__proto__":{"a":2},"constructor":"y"}'),
    ];
    const decoded = roundTrip(special).events!;
    expect(decoded).toEqual(special);
    expect(Object.getPrototypeOf(decoded[1])).toBe(Object.prototype);
    expect(Object.prototype).not.toHaveProperty("a");
  });

  it("retains exact row limits and the newest UTF-8 prefix when byte budget is exceeded", () => {
    const events = Array.from(
      { length: WS_SNAPSHOT_EVENT_LIMIT + 1 },
      (_, i) => ({ id: String(i), title: "示例", status: null }),
    );
    const visits = Array.from(
      { length: WS_SNAPSHOT_VISIT_LIMIT + 1 },
      (_, i) => ({ id: String(i) }),
    );
    const full = roundTrip(events, visits);
    expect(full.events).toEqual(events.slice(0, WS_SNAPSHOT_EVENT_LIMIT));
    expect(full.visits).toEqual(visits.slice(0, WS_SNAPSHOT_VISIT_LIMIT));
    expect(full.data.coverage).toMatchObject({
      eventsComplete: false,
      visitsComplete: false,
    });
    const wide = events
      .slice(0, 300)
      .map((e) => ({ ...e, title: e.id + "界".repeat(100) }));
    const limited = roundTrip(wide, [], 4096);
    expect(
      new TextEncoder().encode(limited.payload).byteLength,
    ).toBeLessThanOrEqual(4096);
    expect(limited.events!.length).toBeGreaterThan(0);
    expect(limited.events!.length).toBeLessThan(wide.length);
    expect(limited.events).toEqual(wide.slice(0, limited.events!.length));
    expect(limited.data.coverage.eventsComplete).toBe(false);
    const oversized = roundTrip([{ title: "界".repeat(4096) }], [], 4096);
    expect(oversized.events).toEqual([]);
    expect(oversized.data.coverage.eventsComplete).toBe(false);
  });

  it("rejects malformed blocks atomically, including out-of-range and repeated delta indices", () => {
    for (const value of [
      null,
      {},
      [[]],
      [[null]],
      [[{ id: "x" }, [1, "x"]]],
      [[{ id: "x" }, [-1, "x"]]],
      [[{ id: "x" }, [0]]],
      [[{ id: "x" }, [0, "a", 0, "b"]]],
      [[{ id: "x" }, [0.5, "x"]]],
      [[{ id: "x" }, [0, "a"]], [{ id: "y" }]],
    ]) {
      expect(decodeSnapshotBlocks(value, 2)).toBeNull();
    }
    expect(decodeSnapshotBlocks([[{ id: "x" }, []]], 2)).toEqual([
      { id: "x" },
      { id: "x" },
    ]);
    expect(decodeSnapshotBlocks([], 0)).toEqual([]);
  });
  it("preserves the optional dirty-history completeness marker", () => {
    const payload = JSON.parse(
      encodeCompactRealtimeSnapshot([], [], 0, 1, 2, undefined, true),
    );
    expect(payload.data.coverage.pendingOlderVisitsComplete).toBe(true);
  });
});
