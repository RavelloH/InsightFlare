import { describe, expect, it, vi } from "vitest";

import {
  encodeInitialRealtimeSnapshot,
  pushInitialRealtimeSnapshot,
  WS_SNAPSHOT_BYTES_LIMIT,
  WS_SNAPSHOT_EVENT_LIMIT,
  WS_SNAPSHOT_VISIT_LIMIT,
} from "@/lib/edge/ingest/realtime";
import {
  readWebSocketLease,
  WEBSOCKET_ATTACHMENT_VERSION,
} from "@/lib/edge/ingest/websocket-support";
import { decodeSnapshotBlocks } from "@/lib/realtime/snapshot-codec";

describe("bounded WebSocket snapshot", () => {
  const now = 1800000;
  const from = 0;
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: String(i) }));
  it("keeps exact boundary counts and reports independent overflow flags", () => {
    const events = rows(WS_SNAPSHOT_EVENT_LIMIT);
    const visits = rows(WS_SNAPSHOT_VISIT_LIMIT);
    const complete = JSON.parse(
      encodeInitialRealtimeSnapshot(events, visits, 100, from, now),
    ).data;
    expect(complete.events).toEqual(events);
    expect(complete.visits).toEqual(visits);
    expect(complete.coverage).toEqual({
      fromMs: from,
      toMs: now,
      eventsComplete: true,
      visitsComplete: true,
    });
    const overflow = JSON.parse(
      encodeInitialRealtimeSnapshot(
        [...events, { id: "extra" }],
        [...visits, { id: "extra" }],
        100,
        from,
        now,
      ),
    ).data;
    expect(overflow.events).toEqual(events);
    expect(overflow.visits).toEqual(visits);
    expect(overflow.coverage).toMatchObject({
      eventsComplete: false,
      visitsComplete: false,
    });
  });
  it("limits actual UTF-8 bytes, preserves the newest prefix and handles an oversized first record", () => {
    const events = Array.from({ length: 20 }, (_, i) => ({
      id: String(i),
      text: "访问".repeat(100),
    }));
    const payload = encodeInitialRealtimeSnapshot(
      events,
      [],
      0,
      from,
      now,
      4096,
    );
    expect(new TextEncoder().encode(payload).byteLength).toBeLessThanOrEqual(
      4096,
    );
    const result = JSON.parse(payload).data;
    expect(result.events.length).toBeGreaterThan(0);
    expect(result.events.length).toBeLessThan(events.length);
    expect(result.events).toEqual(events.slice(0, result.events.length));
    expect(result.coverage).toMatchObject({
      eventsComplete: false,
      visitsComplete: true,
    });
    const oversized = JSON.parse(
      encodeInitialRealtimeSnapshot(
        [{ id: "big", text: "界".repeat(WS_SNAPSHOT_BYTES_LIMIT) }],
        [],
        0,
        from,
        now,
      ),
    ).data;
    expect(oversized.events).toEqual([]);
    expect(oversized.coverage.eventsComplete).toBe(false);
  });
  it("restores the lease from a hibernated attachment and rejects missing or expired leases", async () => {
    const now = Date.now(),
      sqlAll = vi.fn().mockReturnValue([]),
      send = vi.fn(),
      close = vi.fn();
    for (const attachment of [
      null,
      { version: WEBSOCKET_ATTACHMENT_VERSION, connectedAtMs: now },
      { version: WEBSOCKET_ATTACHMENT_VERSION, leaseUntilMs: now - 1 },
    ]) {
      const deserializeAttachment = vi.fn(() => attachment);
      const socket = {
        send,
        close,
        deserializeAttachment,
      } as unknown as WebSocket;
      expect(readWebSocketLease(socket)).toBeLessThanOrEqual(now);
      await expect(
        pushInitialRealtimeSnapshot({ sqlAll }, socket, "compact-v1"),
      ).resolves.toBe(false);
      expect(deserializeAttachment).toHaveBeenCalledTimes(1);
    }
    expect(send).not.toHaveBeenCalled();
    expect(sqlAll).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(3);
  });
  it("does not send a snapshot if the lease expires during its construction", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      const socket = {
        send: vi.fn(),
        close: vi.fn(),
        deserializeAttachment: () => ({
          version: WEBSOCKET_ATTACHMENT_VERSION,
          leaseUntilMs: 1001,
          userId: "user-1",
        }),
      } as unknown as WebSocket;
      const sqlAll = vi.fn(() => {
        clock.mockReturnValue(1001);
        return [];
      });
      await expect(
        pushInitialRealtimeSnapshot({ sqlAll }, socket, "compact-v1"),
      ).resolves.toBe(false);
      expect(socket.send).not.toHaveBeenCalled();
      expect(socket.close).toHaveBeenCalledWith(1008, "Authorization expired");
    } finally {
      clock.mockRestore();
    }
  });
  it("limits SQL results only for negotiated clients and sends a single snapshot", async () => {
    const sqlAll = vi.fn().mockReturnValue([]);
    const send = vi.fn();
    const socket = {
      send,
      deserializeAttachment: () => ({
        version: WEBSOCKET_ATTACHMENT_VERSION,
        leaseUntilMs: Date.now() + 60_000,
        userId: "user-1",
      }),
    } as unknown as WebSocket;
    expect(
      await pushInitialRealtimeSnapshot({ sqlAll }, socket, "bounded-v1"),
    ).toBe(true);
    expect(sqlAll).toHaveBeenCalledTimes(2);
    expect(sqlAll.mock.calls[0].at(-1)).toBe(WS_SNAPSHOT_EVENT_LIMIT + 1);
    expect(sqlAll.mock.calls[1].at(-1)).toBe(WS_SNAPSHOT_VISIT_LIMIT + 1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][0]).data.coverage).toMatchObject({
      eventsComplete: true,
      visitsComplete: true,
    });
    sqlAll.mockClear();
    send.mockClear();
    expect(
      await pushInitialRealtimeSnapshot({ sqlAll }, socket, "compact-v1"),
    ).toBe(true);
    expect(sqlAll).toHaveBeenCalledTimes(2);
    expect(sqlAll.mock.calls[0].at(-1)).toBe(WS_SNAPSHOT_EVENT_LIMIT + 1);
    expect(sqlAll.mock.calls[1].at(-1)).toBe(WS_SNAPSHOT_VISIT_LIMIT + 1);
    const compact = JSON.parse(send.mock.calls[0][0]).data;
    expect(compact.encoding).toBe("compact-v1");
    expect(
      decodeSnapshotBlocks(compact.eventBlocks, WS_SNAPSHOT_EVENT_LIMIT),
    ).toEqual([]);
    expect(compact.coverage.pendingOlderVisitsComplete).toBe(false);
    expect(sqlAll.mock.calls[1][0]).toContain(
      "INDEXED BY idx_buffered_visits_dirty_flush_due",
    );
    sqlAll.mockImplementation((sql: string) =>
      sql.includes("pending_older")
        ? [{ pendingOlderVisitsComplete: 1, visitId: null }]
        : [],
    );
    send.mockClear();
    expect(
      await pushInitialRealtimeSnapshot({ sqlAll }, socket, "compact-v1"),
    ).toBe(true);
    expect(JSON.parse(send.mock.calls[0][0]).data.coverage).toMatchObject({
      pendingOlderVisitsComplete: true,
    });
    sqlAll.mockClear();
    send.mockClear();
    expect(await pushInitialRealtimeSnapshot({ sqlAll }, socket)).toBe(true);
    expect(sqlAll.mock.calls[0]).toHaveLength(7);
    expect(sqlAll.mock.calls[1]).toHaveLength(2);
    expect(JSON.parse(send.mock.calls[0][0]).data).not.toHaveProperty(
      "coverage",
    );
  });
});
