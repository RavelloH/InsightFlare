import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ClientModule from "@/lib/realtime/client";
import type { RealtimeChannelState } from "@/lib/realtime/types";

type MessageHandler = (event: { data: unknown }) => void;
type EmptyHandler = () => void;

const {
  broadcastRealtimeMessageMock,
  getRealtimeBroadcastCallbackCountMock,
  createMockRealtimeSocketMock,
  sockets,
} = vi.hoisted(() => ({
  broadcastRealtimeMessageMock: vi.fn(),
  getRealtimeBroadcastCallbackCountMock: vi.fn(),
  createMockRealtimeSocketMock: vi.fn(),
  sockets: [] as FakeSocket[],
}));

vi.mock("@/lib/realtime/broadcast-store", () => ({
  broadcastRealtimeMessage: broadcastRealtimeMessageMock,
  getRealtimeBroadcastCallbackCount: getRealtimeBroadcastCallbackCountMock,
}));

vi.mock("@/lib/demo/realtime/socket", () => ({
  createMockRealtimeSocket: createMockRealtimeSocketMock,
}));

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = FakeSocket.CONNECTING;
  onopen: EmptyHandler | null = null;
  onmessage: MessageHandler | null = null;
  onerror: EmptyHandler | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  readonly send = vi.fn((_message: string) => {});
  readonly close = vi.fn(() => {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  });

  constructor(readonly url = "mock://socket") {
    sockets.push(this);
  }

  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }

  message(data: unknown): void {
    this.onmessage?.({ data });
  }

  error(): void {
    this.onerror?.();
  }

  closeFromServer(code?: number): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.(code === undefined ? undefined : { code });
  }
}

function latestBroadcastState(): RealtimeChannelState {
  const call = broadcastRealtimeMessageMock.mock.calls.at(-1);
  if (!call) throw new Error("No realtime broadcast was recorded");
  return call[0].state as RealtimeChannelState;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
}

async function importClientWithEnv(
  env: Record<string, string | undefined> = {},
): Promise<typeof ClientModule> {
  vi.resetModules();
  vi.unstubAllEnvs();
  for (const [key, value] of Object.entries(env)) {
    if (key === "DEV") vi.stubEnv("DEV", value === "1");
    else vi.stubEnv(key, value);
  }
  return import("@/lib/realtime/client");
}

function realtimeMessage(type: "event" | "snapshot", data?: unknown): string {
  return JSON.stringify({ type, data });
}

function releaseAll(releases: Array<() => void>): void {
  while (releases.length > 0) {
    releases.pop()?.();
  }
}

describe("realtime client", () => {
  let releases: Array<() => void>;

  beforeEach(() => {
    releases = [];
    sockets.length = 0;
    broadcastRealtimeMessageMock.mockReset();
    getRealtimeBroadcastCallbackCountMock.mockReturnValue(1);
    broadcastRealtimeMessageMock.mockResolvedValue(undefined);
    createMockRealtimeSocketMock.mockReset();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T12:00:00.000Z"));
  });

  afterEach(() => {
    releaseAll(releases);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("reports mock mode from the demo environment", async () => {
    await expect(
      importClientWithEnv().then((client) => client.isRealtimeMockEnabled()),
    ).resolves.toBe(false);

    await expect(
      importClientWithEnv({
        VITE_DEMO_MODE: "1",
        NODE_ENV: "production",
      }).then((client) => client.isRealtimeMockEnabled()),
    ).resolves.toBe(true);

    await expect(
      importClientWithEnv({ NODE_ENV: "production" }).then((client) =>
        client.isRealtimeMockEnabled(),
      ),
    ).resolves.toBe(false);
  });

  it("provides stable snapshots and notifies channel subscribers", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);

    const listener = vi.fn();
    const noopUnsubscribe = client.subscribeRealtimeChannel(
      undefined,
      listener,
    );
    noopUnsubscribe();

    const idleSnapshot = client.getRealtimeChannelSnapshot();
    expect(client.getRealtimeChannelSnapshot()).toBe(idleSnapshot);

    const unsubscribe = client.subscribeRealtimeChannel(
      "site-subscriber",
      listener,
    );
    expect(client.getRealtimeChannelSnapshot("site-subscriber")).toBe(
      client.getRealtimeChannelSnapshot("site-subscriber"),
    );

    releases.push(client.acquireRealtimeChannel("site-subscriber"));
    expect(listener).toHaveBeenCalled();

    unsubscribe();
  });

  it("returns cloned idle state for empty and missing site ids", async () => {
    const client = await importClientWithEnv();

    expect(client.createIdleRealtimeChannelState()).toEqual({
      status: "disconnected",
      hasConnected: false,
      activeNow: 0,
      visitorsLast30m: 0,
      viewsLast30m: 0,
      snapshotActiveNow: null,
      events: [],
      points: [],
      visits: [],
    });
    expect(client.createIdleRealtimeChannelState("failed").status).toBe(
      "failed",
    );

    const noSiteState = client.getRealtimeChannelState();
    noSiteState.events.push({
      id: "mutated",
      eventType: "visit",
      eventAt: Date.now(),
      visitId: "",
      sessionId: "",
      pathname: "/",
      hash: "",
      title: "",
      hostname: "",
      referrerUrl: "",
      referrerHost: "",
      visitorId: "visitor",
      country: "",
      region: "",
      regionCode: "",
      city: "",
      continent: "",
      timezone: "",
      organization: "",
      browser: "",
      osVersion: "",
      deviceType: "",
      language: "",
      screenSize: "",
      latitude: null,
      longitude: null,
    });

    expect(client.getRealtimeChannelState()).toEqual(
      client.createIdleRealtimeChannelState(),
    );
    expect(client.getRealtimeChannelState("missing")).toEqual(
      client.createIdleRealtimeChannelState(),
    );
  });

  it("does nothing for empty site ids", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);

    const release = client.acquireRealtimeChannel("");

    expect(release).toEqual(expect.any(Function));
    expect(sockets).toHaveLength(0);
    expect(broadcastRealtimeMessageMock).not.toHaveBeenCalled();
    expect(() => release()).not.toThrow();
  });

  it("builds a same-origin websocket URL", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    window.history.pushState(null, "", "http://localhost:3000/dashboard");

    releases.push(client.acquireRealtimeChannel("site url"));

    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toBe(
      "ws://localhost:3000/api/private/realtime/ws?siteId=site+url&snapshot=compact-v1",
    );
    expect(latestBroadcastState().status).toBe("connecting");
  });

  it("builds a websocket URL from window.location when no edge URL is configured", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    window.history.pushState(null, "", "http://localhost:3000/dashboard");

    releases.push(client.acquireRealtimeChannel("site-local"));

    expect(sockets[0]?.url).toBe(
      "ws://localhost:3000/api/private/realtime/ws?siteId=site-local&snapshot=compact-v1",
    );
  });

  it("surfaces real websocket constructor failures when websocket is unavailable", async () => {
    const client = await importClientWithEnv();
    const WebSocketMock = vi.fn(() => {
      throw new Error("WebSocket unsupported");
    });
    vi.stubGlobal("WebSocket", WebSocketMock);

    expect(() => client.acquireRealtimeChannel("site-no-websocket")).toThrow(
      "WebSocket unsupported",
    );
    expect(WebSocketMock).toHaveBeenCalledTimes(1);
    expect(client.getRealtimeChannelState("site-no-websocket").status).toBe(
      "connecting",
    );
  });

  it("opens one socket for multiple acquires and removes the channel only after the final release", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);

    const releaseA = client.acquireRealtimeChannel("site-ref");
    releases.push(releaseA);
    const socket = sockets[0]!;
    socket.open();
    broadcastRealtimeMessageMock.mockClear();

    const releaseB = client.acquireRealtimeChannel("site-ref");
    releases.push(releaseB);

    expect(sockets).toHaveLength(1);
    expect(latestBroadcastState().status).toBe("connected");

    releaseB();
    releases.pop();
    expect(socket.close).not.toHaveBeenCalled();
    expect(client.getRealtimeChannelState("site-ref").status).toBe("connected");

    releaseA();
    releases.pop();
    vi.advanceTimersByTime(30_000);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(client.getRealtimeChannelState("site-ref").status).toBe(
      "disconnected",
    );
    expect(() => releaseA()).not.toThrow();
    expect(socket.close).toHaveBeenCalledTimes(1);
  });

  it("cleans up released channels without closing sockets that are already closing", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const release = client.acquireRealtimeChannel("site-closing-release");
    releases.push(release);
    const socket = sockets[0]!;

    socket.readyState = FakeSocket.CLOSING;
    release();
    releases.pop();
    vi.advanceTimersByTime(30_000);

    expect(socket.close).not.toHaveBeenCalled();
    expect(client.getRealtimeChannelState("site-closing-release").status).toBe(
      "disconnected",
    );
  });

  it("does not clone and broadcast state when acquiring an existing channel without broadcast consumers", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    getRealtimeBroadcastCallbackCountMock.mockReturnValue(0);
    releases.push(client.acquireRealtimeChannel("site-no-broadcast"));
    sockets[0]!.open();
    const before = client.getRealtimeChannelSnapshot("site-no-broadcast");
    const listener = vi.fn();
    const unsubscribe = client.subscribeRealtimeChannel(
      "site-no-broadcast",
      listener,
    );
    releases.push(client.acquireRealtimeChannel("site-no-broadcast"));
    expect(sockets).toHaveLength(1);
    expect(client.getRealtimeChannelSnapshot("site-no-broadcast")).toBe(before);
    expect(listener).not.toHaveBeenCalled();
    expect(broadcastRealtimeMessageMock).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("decodes compact snapshots identically to the bounded object protocol and rejects malformed collections", async () => {
    const client = await importClientWithEnv();
    const { encodeCompactRealtimeSnapshot } =
      await import("@/lib/realtime/snapshot-codec");
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(
      client.acquireRealtimeChannel("site-compact"),
      client.acquireRealtimeChannel("site-bounded"),
    );
    const [compact, bounded] = sockets;
    compact!.open();
    bounded!.open();
    const now = Date.now(),
      events = [
        {
          id: "a",
          eventType: "visit",
          eventAt: now,
          visitorId: "v1",
          visitId: "a",
          title: "中文",
          eventData: { nested: { x: 1 } },
        },
        {
          id: "b",
          eventType: "visit",
          eventAt: now - 1,
          visitorId: "v2",
          visitId: "b",
          title: "中文",
          eventData: { nested: { x: 2 } },
        },
      ];
    const coverage = {
      fromMs: now - 1860000,
      toMs: now,
      eventsComplete: true,
      visitsComplete: true,
    };
    const encoded = JSON.parse(
      encodeCompactRealtimeSnapshot(
        events,
        [],
        2,
        coverage.fromMs,
        coverage.toMs,
      ),
    ).data;
    compact!.message(realtimeMessage("snapshot", encoded));
    bounded!.message(
      realtimeMessage("snapshot", {
        activeNow: 2,
        events,
        visits: [],
        coverage,
      }),
    );
    expect(client.getRealtimeChannelState("site-compact")).toEqual(
      client.getRealtimeChannelState("site-bounded"),
    );
    compact!.message(
      realtimeMessage("snapshot", {
        ...encoded,
        eventBlocks: [[events[0], [999, "invalid"]]],
      }),
    );
    expect(client.getRealtimeChannelSnapshot("site-compact")).toMatchObject({
      snapshotCoverage: { eventsComplete: false, visitsComplete: true },
      events: [],
    });
  });

  it("fails closed when a snapshot declares an unsupported encoding", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("unknown-encoding"));
    sockets[0]!.open();
    sockets[0]!.message(
      realtimeMessage("snapshot", {
        encoding: "future-v9",
        activeNow: 4,
        events: [],
        visits: [],
      }),
    );
    expect(client.getRealtimeChannelSnapshot("unknown-encoding")).toMatchObject(
      {
        snapshotCoverage: { eventsComplete: false, visitsComplete: false },
        events: [],
      },
    );
  });

  it("bounds retained live facts, preserves old snapshots and independently restores window coverage", async () => {
    const client = await importClientWithEnv();
    const { selectRealtimeCoverage } = await import("@/lib/realtime/coverage");
    vi.stubGlobal("WebSocket", FakeSocket);
    getRealtimeBroadcastCallbackCountMock.mockReturnValue(0);
    releases.push(client.acquireRealtimeChannel("local-retention"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now(),
      limit = client.MAX_RETAINED_REALTIME_EVENTS;
    const at = now - 5 * 60_000 + 1000;
    const fact = (id: string, eventAt: number) => ({
      id,
      eventType: "visit",
      eventAt,
      visitorId: id,
      visitId: id,
    });
    const events = Array.from({ length: limit }, (_, i) => fact("e" + i, at));
    socket.message(realtimeMessage("snapshot", { activeNow: limit, events }));
    const before = client.getRealtimeChannelSnapshot("local-retention");
    expect(before.eventCollection?.length).toBe(limit);
    expect(selectRealtimeCoverage(before)).toMatchObject({
      snapshotReady: true,
      presenceReady: true,
      retentionLimited: false,
    });
    socket.message(realtimeMessage("event", fact("new", now)));
    socket.message(realtimeMessage("event", fact("new", now)));
    socket.message(realtimeMessage("event", fact("newer", now + 1)));
    vi.advanceTimersByTime(80);
    const read = () => client.getRealtimeChannelSnapshot("local-retention");
    const limited = read();
    expect(limited.eventCollection?.length).toBe(limit);
    expect(limited.viewsLast30m).toBe(limit);
    expect(limited.visitorsLast30m).toBe(limit);
    expect(limited.eventCollection?.slice(0, 2).map((e) => e.id)).toEqual([
      "newer",
      "new",
    ]);
    expect(limited.retentionCoverage).toEqual({
      afterMs: at,
      presenceWindowComplete: false,
      recentWindowComplete: false,
    });
    expect(selectRealtimeCoverage(limited)).toMatchObject({
      snapshotReady: false,
      presenceReady: false,
      retentionLimited: true,
    });
    expect(before.eventCollection?.length).toBe(limit);
    expect(before.eventCollection?.find((e) => e.id === "new")).toBeUndefined();
    expect(before.retentionCoverage).toBeUndefined();
    socket.message(realtimeMessage("event", fact("older", at - 1000)));
    vi.advanceTimersByTime(80);
    expect(read().eventCollection?.length).toBe(limit);
    expect(
      read().eventCollection?.find((e) => e.id === "older"),
    ).toBeUndefined();
    expect(read().retentionCoverage?.afterMs).toBe(at);
    vi.advanceTimersByTime(5000);
    expect(selectRealtimeCoverage(read())).toMatchObject({
      snapshotReady: false,
      presenceReady: true,
      retentionLimited: true,
    });
    expect(read().activeNow).toBe(2);
    vi.advanceTimersByTime(25 * 60_000);
    expect(selectRealtimeCoverage(read())).toMatchObject({
      snapshotReady: true,
      presenceReady: true,
      retentionLimited: false,
    });
    expect(read().eventCollection?.length).toBe(2);
    expect(limited.retentionCoverage?.recentWindowComplete).toBe(false);
    expect(sockets).toHaveLength(1);
    socket.message(realtimeMessage("snapshot", { activeNow: 0, events: [] }));
    expect(read().retentionCoverage).toBeUndefined();
  });

  it("bounds oversized legacy snapshots before building the retained fact index", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    getRealtimeBroadcastCallbackCountMock.mockReturnValue(0);
    releases.push(client.acquireRealtimeChannel("large-legacy"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now(),
      limit = client.MAX_RETAINED_REALTIME_EVENTS;
    const events = Array.from({ length: limit + 2 }, (_, i) => ({
      id: "legacy" + i,
      eventAt: now - i,
      eventType: "visit",
      visitorId: "v" + i,
    }));
    socket.message(
      realtimeMessage("snapshot", { activeNow: limit + 2, events }),
    );
    const state = client.getRealtimeChannelSnapshot("large-legacy");
    expect(state.eventCollection?.length).toBe(limit);
    expect(state.retentionCoverage?.afterMs).toBe(now - limit);
    expect(state.viewsLast30m).toBe(limit);
  });

  it("recovers independent rolling windows from a strict compact prefix without requesting another snapshot", async () => {
    const client = await importClientWithEnv();
    const { encodeCompactRealtimeSnapshot } =
      await import("@/lib/realtime/snapshot-codec");
    const { selectRealtimeCoverage } = await import("@/lib/realtime/coverage");
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("prefix-coverage"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();
    const boundary = now - 5 * 60_000;
    const events = [
      {
        id: "new",
        eventType: "visit",
        eventAt: now,
        visitorId: "new",
        visitId: "new",
      },
      {
        id: "boundary",
        eventType: "visit",
        eventAt: boundary,
        visitorId: "old",
        visitId: "old",
      },
    ];
    const encoded = JSON.parse(
      encodeCompactRealtimeSnapshot(events, [], 2, now - 1800000, now),
    ).data;
    encoded.coverage.eventsComplete = false;
    socket.message(realtimeMessage("snapshot", encoded));
    const read = () => client.getRealtimeChannelSnapshot("prefix-coverage");
    expect(read().snapshotCoverage).toMatchObject({
      eventPrefixAfterMs: boundary,
      presenceWindowComplete: false,
      recentWindowComplete: false,
    });
    expect(selectRealtimeCoverage(read())).toMatchObject({
      presenceReady: false,
      snapshotReady: false,
    });
    vi.advanceTimersByTime(5000);
    expect(selectRealtimeCoverage(read())).toMatchObject({
      presenceReady: true,
      snapshotReady: false,
    });
    expect(read().activeNow).toBe(1);
    const partial = read();
    vi.advanceTimersByTime(25 * 60_000);
    expect(selectRealtimeCoverage(read())).toMatchObject({
      presenceReady: true,
      snapshotReady: true,
      coverageLimited: false,
    });
    expect(read().snapshotCoverage?.eventsComplete).toBe(false);
    expect(partial.snapshotCoverage?.recentWindowComplete).toBe(false);
    expect(sockets).toHaveLength(1);
    socket.closeFromServer();
    vi.advanceTimersByTime(2000);
    sockets[1]!.open();
    expect(selectRealtimeCoverage(read())).toMatchObject({
      presenceReady: false,
      snapshotReady: false,
    });
  });

  it("does not infer coverage from unordered, missing, or invalid raw compact timestamps", async () => {
    const client = await importClientWithEnv();
    const { encodeCompactRealtimeSnapshot } =
      await import("@/lib/realtime/snapshot-codec");
    const { selectRealtimeCoverage } = await import("@/lib/realtime/coverage");
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("bad-prefix"));
    sockets[0]!.open();
    const now = Date.now();
    for (const events of [
      [
        { id: "a", eventAt: now - 600000 },
        { id: "b", eventAt: now },
      ],
      [{ id: "a", eventAt: now }, { id: "b" }],
      [
        { id: "a", eventAt: now },
        { id: "b", eventAt: now - 1900000 },
      ],
    ]) {
      const encoded = JSON.parse(
        encodeCompactRealtimeSnapshot(events, [], 1, now - 1800000, now),
      ).data;
      encoded.coverage.eventsComplete = false;
      sockets[0]!.message(realtimeMessage("snapshot", encoded));
      const state = client.getRealtimeChannelSnapshot("bad-prefix");
      expect(state.snapshotCoverage?.eventPrefixAfterMs).toBeUndefined();
      expect(selectRealtimeCoverage(state)).toMatchObject({
        presenceReady: false,
        snapshotReady: false,
      });
    }
  });

  it("uses the explicit empty event collection rather than fabricating pageviews from compatibility visits", async () => {
    const client = await importClientWithEnv();
    const { selectRealtimeCoverage } = await import("@/lib/realtime/coverage");
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("empty-covered"));
    sockets[0]!.open();
    const now = Date.now();
    sockets[0]!.message(
      realtimeMessage("snapshot", {
        activeNow: 1,
        events: [],
        visits: [
          {
            visitId: "v1",
            visitorId: "visitor",
            startedAt: now - 3600000,
            lastActivityAt: now,
          },
        ],
        coverage: {
          fromMs: now - 1800000,
          toMs: now,
          eventsComplete: true,
          visitsComplete: false,
        },
      }),
    );
    const state = client.getRealtimeChannelSnapshot("empty-covered");
    expect(state.viewsLast30m).toBe(0);
    expect(state.events).toEqual([]);
    expect(selectRealtimeCoverage(state)).toMatchObject({
      presenceReady: false,
      snapshotReady: true,
      presenceLimited: true,
    });
  });

  it("coalesces explicit stale snapshot refreshes on the shared socket, then invalidates old observation", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    expect(await client.requestRealtimeSnapshotRefresh("absent")).toBe(false);
    releases.push(client.acquireRealtimeChannel("refresh-site"));
    const socket = sockets[0]!;
    socket.open();
    const snapshot = (at: number) =>
      socket.message(
        realtimeMessage("snapshot", {
          activeNow: 0,
          coverage: {
            fromMs: at - 1800000,
            toMs: at,
            eventsComplete: true,
            visitsComplete: true,
          },
          events: [],
          visits: [],
        }),
      );
    snapshot(Date.now());
    const activity = vi.fn();
    const stop = client.subscribeRealtimeActivity("refresh-site", activity);
    expect(await client.requestRealtimeSnapshotRefresh("refresh-site")).toBe(
      true,
    );
    expect(socket.send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    const first = client.requestRealtimeSnapshotRefresh("refresh-site");
    expect(client.requestRealtimeSnapshotRefresh("refresh-site")).toBe(first);
    expect(
      socket.send.mock.calls.filter(
        ([value]) => value === "refresh-snapshot-v1",
      ),
    ).toHaveLength(1);
    snapshot(Date.now());
    expect(await first).toBe(true);
    expect(activity).toHaveBeenCalledWith({ type: "gap" });
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    const failed = client.requestRealtimeSnapshotRefresh("refresh-site");
    vi.advanceTimersByTime(8000);
    expect(await failed).toBe(false);
    expect(await client.requestRealtimeSnapshotRefresh("refresh-site")).toBe(
      false,
    );
    expect(
      socket.send.mock.calls.filter(
        ([value]) => value === "refresh-snapshot-v1",
      ),
    ).toHaveLength(2);
    vi.advanceTimersByTime(22000);
    const closing = client.requestRealtimeSnapshotRefresh("refresh-site");
    socket.closeFromServer(4003);
    expect(await closing).toBe(false);
    expect(await client.requestRealtimeSnapshotRefresh("refresh-site")).toBe(
      false,
    );
    expect(sockets).toHaveLength(1);
    stop();
  });
  it("retains explicit incomplete snapshot coverage and does not synthesize omitted events", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-limited"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();
    const coverage = {
      fromMs: now - 1800000,
      toMs: now,
      eventsComplete: false,
      visitsComplete: true,
    };
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 1,
        coverage,
        events: [],
        visits: [
          {
            visitId: "v1",
            visitorId: "visitor",
            startedAt: now,
            lastActivityAt: now,
          },
        ],
      }),
    );
    const limited = client.getRealtimeChannelSnapshot("site-limited");
    expect(limited.snapshotCoverage).toEqual(coverage);
    expect(limited.events).toEqual([]);
    socket.message(
      realtimeMessage("event", {
        id: "new",
        eventType: "visit",
        eventAt: now,
        visitorId: "visitor",
      }),
    );
    vi.advanceTimersByTime(80);
    expect(client.getRealtimeChannelSnapshot("site-limited")).toMatchObject({
      snapshotCoverage: coverage,
      viewsLast30m: 1,
    });
    socket.closeFromServer();
    vi.advanceTimersByTime(2000);
    sockets[1]!.open();
    expect(
      client.getRealtimeChannelSnapshot("site-limited").snapshotCoverage,
    ).toEqual(coverage);
    const complete = { ...coverage, eventsComplete: true };
    sockets[1]!.message(
      realtimeMessage("snapshot", {
        activeNow: 0,
        coverage: complete,
        events: [],
        visits: [],
      }),
    );
    expect(
      client.getRealtimeChannelSnapshot("site-limited").snapshotCoverage,
    ).toEqual(complete);
    expect(limited.snapshotCoverage).toEqual(coverage);
  });

  it("does not trust malformed explicit snapshot coverage or null active counts", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-malformed-coverage"));
    sockets[0]!.open();
    sockets[0]!.message(
      realtimeMessage("snapshot", {
        activeNow: null,
        coverage: {
          fromMs: 100,
          toMs: 200,
          eventsComplete: true,
          visitsComplete: true,
        },
      }),
    );
    expect(
      client.getRealtimeChannelSnapshot("site-malformed-coverage"),
    ).toMatchObject({
      snapshotActiveNow: null,
      snapshotCoverage: { eventsComplete: false, visitsComplete: false },
    });
  });

  it("resets snapshot readiness while reconnecting", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-snapshot-ready"));
    sockets[0]!.open();
    expect(
      client.getRealtimeChannelSnapshot("site-snapshot-ready")
        .snapshotActiveNow,
    ).toBeNull();
    sockets[0]!.message(
      realtimeMessage("snapshot", { activeNow: 0, events: [], visits: [] }),
    );
    expect(
      client.getRealtimeChannelSnapshot("site-snapshot-ready")
        .snapshotActiveNow,
    ).toBe(0);
    sockets[0]!.closeFromServer();
    vi.advanceTimersByTime(2000);
    sockets[1]!.open();
    expect(
      client.getRealtimeChannelSnapshot("site-snapshot-ready")
        .snapshotActiveNow,
    ).toBeNull();
  });

  it("passively delivers only new activity batches, never snapshot replay or pre-subscription events", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const first = vi.fn();
    const unsubscribe = client.subscribeRealtimeActivity(
      "site-activity",
      first,
    );
    expect(sockets).toHaveLength(0);
    releases.push(client.acquireRealtimeChannel("site-activity"));
    const socket = sockets[0]!;
    socket.open();
    const event = (id: string) => ({
      id,
      eventType: "pageview",
      eventAt: Date.now(),
      visitorId: "v",
      sessionId: "s",
    });
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 1,
        events: [event("snapshot")],
      }),
    );
    expect(first).not.toHaveBeenCalled();
    socket.message(realtimeMessage("event", event("before")));
    const late = vi.fn();
    const unsubscribeLate = client.subscribeRealtimeActivity(
      "site-activity",
      late,
    );
    socket.message(realtimeMessage("event", event("after")));
    vi.advanceTimersByTime(80);
    expect(first).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "events",
        events: [
          expect.objectContaining({ id: "before" }),
          expect.objectContaining({ id: "after" }),
        ],
      }),
    );
    expect(late).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "events",
        events: [expect.objectContaining({ id: "after" })],
      }),
    );
    expect(sockets).toHaveLength(1);
    unsubscribeLate();
    socket.closeFromServer();
    expect(first).toHaveBeenLastCalledWith({ type: "gap" });
    expect(late).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("hands off retained and queued facts to an observed overview before baseline completion without another socket", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const siteId = "observed-site",
      now = Date.now(),
      tailFromMs = now - 1740000;
    const scope = {
      siteId,
      fromMs: now - 86400000,
      tailFromMs,
      endExclusiveMs: now + 1,
    };
    const fact = (visitId: string, at: number) => ({
      id: visitId,
      visitId,
      eventType: "visit",
      eventKind: "pageview",
      siteId,
      eventAt: at,
      startedAt: at,
      visitorId: "v",
    });
    const baseline = {
      version: 1 as const,
      ...scope,
      capturedAtMs: now,
      historicalViews: 10,
      persistedTail: [
        ["old", now - 1000],
        ["persisted", now - 900],
      ] as const,
    };
    expect(client.beginObservedOverviewViews(scope).read()).toEqual({
      phase: "invalid",
      reason: "gap",
    });
    expect(sockets).toHaveLength(0);
    releases.push(client.acquireRealtimeChannel(siteId));
    const socket = sockets[0]!;
    socket.open();
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 1,
        events: [fact("old", now - 1000), fact("overlap", now - 1750000)],
        visits: [],
        coverage: {
          fromMs: now - 1800000,
          toMs: now,
          eventsComplete: true,
          visitsComplete: true,
          pendingOlderVisitsComplete: true,
        },
      }),
    );
    socket.message(realtimeMessage("event", fact("queued", now - 800)));
    const observer = client.beginObservedOverviewViews(scope);
    releases.push(observer.dispose);
    expect(observer.read()).toEqual({ phase: "collecting" });
    socket.message(realtimeMessage("event", fact("during", now - 700)));
    vi.advanceTimersByTime(80);
    expect(observer.installBaseline(baseline)).toBe(true);
    expect(observer.read()).toEqual({
      phase: "observed",
      views: 14,
      additionalViews: 2,
      endExclusiveMs: now + 1,
    });
    socket.message(realtimeMessage("event", fact("queued", now - 800)));
    socket.message(realtimeMessage("event", fact("future", now + 100)));
    vi.advanceTimersByTime(80);
    expect(observer.read()).toMatchObject({ views: 14 });
    observer.advanceEnd(now + 101);
    expect(observer.read()).toMatchObject({ views: 15, additionalViews: 3 });
    expect(sockets).toHaveLength(1);
    socket.closeFromServer();
    expect(observer.read()).toEqual({ phase: "invalid", reason: "gap" });
    expect(observer.installBaseline(baseline)).toBe(false);
  });

  it("hands off the disjoint report suffix without another socket and fails closed on a gap", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const siteId = "post-cut-site",
      now = Date.now(),
      cut = now - 1000;
    const fact = (id: string, at: number) => ({
      id,
      visitId: id,
      eventKind: "pageview",
      eventType: "visit",
      siteId,
      eventAt: at,
      startedAt: at,
      visitorId: "v",
    });
    const makeProjector = () => {
      let count = 0;
      return {
        accept: vi.fn(() => {
          count++;
          return true;
        }),
        read: () => count,
        dispose: vi.fn(),
      };
    };
    const absent = makeProjector(),
      missing = vi.fn();
    expect(
      client.beginObservedPostCut(siteId, cut, absent, missing).read(),
    ).toBeNull();
    expect(missing).toHaveBeenCalledTimes(1);
    expect(absent.dispose).toHaveBeenCalledTimes(1);
    releases.push(client.acquireRealtimeChannel(siteId));
    const socket = sockets[0]!;
    socket.open();
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 1,
        events: [fact("old", cut - 1), fact("retained", cut)],
        visits: [],
        coverage: {
          fromMs: now - 1800000,
          toMs: now,
          eventsComplete: true,
          visitsComplete: true,
        },
      }),
    );
    const reject = vi.fn();
    expect(
      client
        .beginObservedPostCut(siteId, now - 1800001, makeProjector(), reject)
        .read(),
    ).toBeNull();
    expect(reject).toHaveBeenCalledTimes(1);
    socket.message(realtimeMessage("event", fact("pending", now - 500)));
    const projector = makeProjector(),
      invalid = vi.fn();
    const report = client.beginObservedPostCut(siteId, cut, projector, invalid);
    releases.push(report.dispose);
    socket.message(realtimeMessage("event", fact("live", now - 200)));
    socket.message(realtimeMessage("event", fact("pending", now - 500)));
    socket.message(realtimeMessage("event", fact("future", now + 500)));
    vi.advanceTimersByTime(80);
    expect(report.read()).toEqual({ revision: 3, value: 3 });
    report.advance(now + 500);
    expect(report.read()).toEqual({ revision: 4, value: 4 });
    expect(sockets).toHaveLength(1);
    socket.closeFromServer();
    expect(report.read()).toBeNull();
    expect(invalid).toHaveBeenCalledTimes(1);
    report.advance(now + 1000);
    report.dispose();
    expect(projector.dispose).toHaveBeenCalledTimes(1);
  });
  it("releases an invalid suffix immediately on an inconsistent retained fact", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const now = Date.now(),
      siteId = "post-cut-invalid";
    releases.push(client.acquireRealtimeChannel(siteId));
    const socket = sockets[0]!;
    socket.open();
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 1,
        events: [
          {
            id: "a",
            visitId: "a",
            eventKind: "pageview",
            eventType: "visit",
            siteId,
            eventAt: now,
            startedAt: now - 1,
            visitorId: "v",
          },
        ],
        visits: [],
        coverage: {
          fromMs: now - 1800000,
          toMs: now,
          eventsComplete: true,
          visitsComplete: true,
        },
      }),
    );
    const invalid = vi.fn(),
      projector = {
        accept: vi.fn(() => true),
        read: () => 0,
        dispose: vi.fn(),
      };
    const report = client.beginObservedPostCut(
      siteId,
      now - 1000,
      projector,
      invalid,
    );
    expect(report.read()).toBeNull();
    expect(invalid).toHaveBeenCalledTimes(1);
    expect(projector.accept).not.toHaveBeenCalled();
    report.dispose();
    expect(projector.dispose).toHaveBeenCalledTimes(1);
  });
  it("captures duration between snapshot and observer subscription without modifying presence", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const siteId = "duration-site",
      now = Date.now(),
      tailFromMs = now - 1740000;
    const scope = {
      siteId,
      fromMs: now - 86400000,
      tailFromMs,
      endExclusiveMs: now + 1,
    };
    releases.push(client.acquireRealtimeChannel(siteId));
    const socket = sockets[0]!;
    socket.open();
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 0,
        events: [],
        visits: [],
        coverage: {
          fromMs: now - 1800000,
          toMs: now,
          eventsComplete: true,
          visitsComplete: true,
          pendingOlderVisitsComplete: true,
          durationFinalizationsV1: true,
        },
      }),
    );
    const send = (value: number) =>
      socket.message(
        JSON.stringify({
          type: "duration-finalized-v1",
          data: ["old", now - 3600000, value],
        }),
      );
    send(300);
    const observer = client.beginObservedOverviewViews(scope);
    releases.push(observer.dispose);
    expect(
      observer.installBaseline({
        version: 1,
        ...scope,
        capturedAtMs: now,
        historicalViews: 1,
        persistedTail: [],
        durationBaseline: {
          totalDurationMs: 0,
          mutable: [["old", now - 3600000, 0, null]],
        },
      }),
    ).toBe(true);
    expect(observer.read()).toMatchObject({ views: 1, totalDurationMs: 300 });
    send(300);
    expect(observer.read()).toMatchObject({ views: 1, totalDurationMs: 300 });
    expect(client.getRealtimeChannelSnapshot(siteId).events).toHaveLength(0);
    expect(client.getRealtimeChannelSnapshot(siteId).activeNow).toBe(0);
    socket.closeFromServer();
    expect(observer.read()).toEqual({ phase: "invalid", reason: "gap" });
  });

  it("requires a clean older DO buffer only when the report has a historical prefix", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const siteId = "historical-coverage",
      now = Date.now();
    releases.push(client.acquireRealtimeChannel(siteId));
    const socket = sockets[0]!;
    socket.open();
    const coverage = {
      fromMs: now - 1800000,
      toMs: now,
      eventsComplete: true,
      visitsComplete: true,
    };
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 0,
        events: [],
        visits: [],
        coverage,
      }),
    );
    const longScope = {
      siteId,
      fromMs: now - 86400000,
      tailFromMs: now - 1740000,
      endExclusiveMs: now + 1,
    };
    expect(client.beginObservedOverviewViews(longScope).read()).toEqual({
      phase: "invalid",
      reason: "gap",
    });
    const shortScope = {
      siteId,
      fromMs: now - 10000,
      tailFromMs: now - 10000,
      endExclusiveMs: now + 1,
    };
    const short = client.beginObservedOverviewViews(shortScope);
    releases.push(short.dispose);
    expect(short.read()).toEqual({ phase: "collecting" });
    const baseline = {
      version: 1 as const,
      ...shortScope,
      capturedAtMs: now,
      historicalViews: 0,
      persistedTail: [],
    };
    expect(short.installBaseline(baseline)).toBe(true);
    expect(short.read()).toMatchObject({ phase: "observed", views: 0 });
  });

  it("requires a fresh snapshot generation and rejects late facts before its exact tail", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const siteId = "site-expired-baseline",
      initialNow = Date.now();
    releases.push(client.acquireRealtimeChannel(siteId));
    const socket = sockets[0]!;
    socket.open();
    const snapshotCoverage = (now: number) => ({
      fromMs: now - 1800000,
      toMs: now,
      eventsComplete: true,
      visitsComplete: true,
      pendingOlderVisitsComplete: true,
    });
    const scopeFor = (now: number) => ({
      siteId,
      fromMs: initialNow - 86400000,
      tailFromMs: now - 1740000,
      endExclusiveMs: now + 1,
    });
    const fact = (at: number) => ({
      id: "late",
      visitId: "late",
      eventType: "visit",
      eventKind: "pageview",
      siteId,
      eventAt: at,
      startedAt: at,
      visitorId: "v",
    });
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 0,
        events: [fact(initialNow - 1740000)],
        visits: [],
        coverage: snapshotCoverage(initialNow),
      }),
    );
    const initialScope = scopeFor(initialNow);
    const initial = client.beginObservedOverviewViews(initialScope);
    releases.push(initial.dispose);
    expect(initial.read()).toEqual({ phase: "collecting" });
    expect(
      client
        .beginObservedOverviewViews({
          ...initialScope,
          tailFromMs: initialScope.tailFromMs + 1,
        })
        .read(),
    ).toEqual({ phase: "invalid", reason: "gap" });
    vi.advanceTimersByTime(31_000);
    expect(client.beginObservedOverviewViews(initialScope).read()).toEqual({
      phase: "invalid",
      reason: "gap",
    });
    const freshNow = Date.now();
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 0,
        events: [],
        visits: [],
        coverage: snapshotCoverage(freshNow),
      }),
    );
    const freshScope = scopeFor(freshNow);
    const fresh = client.beginObservedOverviewViews(freshScope);
    releases.push(fresh.dispose);
    expect(fresh.read()).toEqual({ phase: "collecting" });
    socket.message(realtimeMessage("event", fact(freshScope.tailFromMs - 1)));
    vi.advanceTimersByTime(80);
    expect(fresh.read()).toEqual({ phase: "invalid", reason: "fact" });
  });

  it("invalidates the baseline handoff on replacement snapshots and rejects uncovered tails", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const siteId = "replacement-site",
      now = Date.now(),
      tailFromMs = now - 1740000;
    const scope = {
      siteId,
      fromMs: now - 86400000,
      tailFromMs,
      endExclusiveMs: now + 1,
    };
    releases.push(client.acquireRealtimeChannel(siteId));
    const socket = sockets[0]!;
    socket.open();
    const complete = {
      fromMs: now - 1800000,
      toMs: now,
      eventsComplete: true,
      visitsComplete: true,
      pendingOlderVisitsComplete: true,
    };
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 0,
        events: [],
        visits: [],
        coverage: { ...complete, eventsComplete: false },
      }),
    );
    expect(client.beginObservedOverviewViews(scope).read()).toEqual({
      phase: "invalid",
      reason: "gap",
    });
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 0,
        events: [],
        visits: [],
        coverage: complete,
      }),
    );
    const previous = client.beginObservedOverviewViews(scope);
    releases.push(previous.dispose);
    expect(previous.read()).toEqual({ phase: "collecting" });
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 0,
        events: [],
        visits: [],
        coverage: complete,
      }),
    );
    const baseline = {
      version: 1 as const,
      ...scope,
      capturedAtMs: now,
      historicalViews: 0,
      persistedTail: [],
    };
    expect(previous.read()).toEqual({ phase: "invalid", reason: "gap" });
    expect(previous.installBaseline(baseline)).toBe(false);
    const onChange = vi.fn();
    const invalidated = client.beginObservedOverviewViews(scope, onChange);
    releases.push(invalidated.dispose);
    expect(invalidated.installBaseline(baseline)).toBe(true);
    invalidated.invalidate("scope");
    expect(invalidated.read()).toEqual({ phase: "invalid", reason: "scope" });
    expect(onChange).toHaveBeenLastCalledWith({
      phase: "invalid",
      reason: "scope",
    });
    const calls = onChange.mock.calls.length;
    expect(invalidated.installBaseline(baseline)).toBe(false);
    invalidated.advanceEnd(now + 100);
    expect(onChange).toHaveBeenCalledTimes(calls);
    const current = client.beginObservedOverviewViews(scope);
    releases.push(current.dispose);
    expect(current.installBaseline(baseline)).toBe(true);
    expect(current.read()).toMatchObject({ phase: "observed", views: 0 });
    current.dispose();
    expect(current.read()).toEqual({ phase: "invalid", reason: "disposed" });
    expect(current.installBaseline(baseline)).toBe(false);
    expect(sockets).toHaveLength(1);
  });

  it("marks activity uncertain when a snapshot replaces pending live messages", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const listener = vi.fn();
    const unsubscribe = client.subscribeRealtimeActivity("site-gap", listener);
    releases.push(client.acquireRealtimeChannel("site-gap"));
    sockets[0]!.open();
    sockets[0]!.message(
      realtimeMessage("event", {
        id: "pending",
        eventType: "pageview",
        eventAt: Date.now(),
        visitorId: "v",
      }),
    );
    sockets[0]!.message(
      realtimeMessage("snapshot", { activeNow: 1, events: [] }),
    );
    vi.advanceTimersByTime(80);
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: "gap" });
    unsubscribe();
  });

  it("publishes lazy collections while preserving the previous snapshot across later events", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    getRealtimeBroadcastCallbackCountMock.mockReturnValue(0);
    releases.push(client.acquireRealtimeChannel("site-lazy"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 1,
        events: [
          {
            id: "initial",
            eventType: "visit",
            eventAt: now,
            visitorId: "v1",
            visitId: "visit1",
            latitude: 1,
            longitude: 2,
          },
        ],
      }),
    );
    const previous = client.getRealtimeChannelSnapshot("site-lazy");
    expect(previous.activeNow).toBe(1);
    expect(previous.viewsLast30m).toBe(1);
    for (const key of ["events", "visits", "points"]) {
      expect(typeof Object.getOwnPropertyDescriptor(previous, key)?.get).toBe(
        "function",
      );
    }
    expect(broadcastRealtimeMessageMock).not.toHaveBeenCalled();
    socket.message(
      realtimeMessage("event", {
        id: "next",
        eventType: "visit",
        eventAt: now + 1,
        visitorId: "v2",
        visitId: "visit2",
        latitude: 3,
        longitude: 4,
      }),
    );
    vi.advanceTimersByTime(80);
    const current = client.getRealtimeChannelSnapshot("site-lazy");
    expect(current.activeNow).toBe(2);
    expect(current.viewsLast30m).toBe(2);
    expect(previous.events.map((e) => e.id)).toEqual(["initial"]);
    expect(previous.visits.map((v) => v.visitId)).toEqual(["visit1"]);
    expect(previous.points.map((p) => p.visitorId)).toEqual(["v1"]);
    expect(current.events.map((e) => e.id)).toEqual(["next", "initial"]);
    expect(current.visits.map((v) => v.visitId)).toEqual(["visit2", "visit1"]);
    expect(current.points.map((p) => p.visitorId)).toEqual(["v2", "v1"]);
    expect(current.events).toBe(current.events);
    expect(current.visits).toBe(current.visits);
    expect(current.points).toBe(current.points);
    const copy = client.getRealtimeChannelState("site-lazy");
    copy.events.length = 0;
    copy.visits.length = 0;
    copy.points.length = 0;
    expect(current.events).toHaveLength(2);
    expect(current.visits).toHaveLength(2);
    expect(current.points).toHaveLength(2);
  });
  it("keeps returned states and broadcasts cloned from internal state", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-clone"));
    const socket = sockets[0]!;
    socket.open();
    const eventNow = Date.now();
    socket.message(
      realtimeMessage("event", {
        id: "clone-event",
        eventType: "visit",
        eventAt: eventNow,
        visitorId: "visitor-clone",
        visitId: "visit-clone",
        latitude: 10,
        longitude: 20,
      }),
    );
    vi.advanceTimersByTime(80);

    const state = client.getRealtimeChannelState("site-clone");
    const broadcastState = latestBroadcastState();
    state.events.length = 0;
    broadcastState.events.length = 0;

    expect(client.getRealtimeChannelState("site-clone").events).toHaveLength(1);
    expect(latestBroadcastState().events).toHaveLength(0);
  });

  it("applies event envelopes, normalizes snake_case fields, merges visits, and ignores malformed messages", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-events"));
    const socket = sockets[0]!;
    socket.open();

    socket.message("not-json");
    socket.message(JSON.stringify({ type: "ignored", data: {} }));
    expect(client.getRealtimeChannelState("site-events").events).toHaveLength(
      0,
    );

    const eventNow = Date.now();
    socket.message(
      realtimeMessage("event", {
        id: "evt-old",
        event_type: "visit",
        event_at: eventNow - 1_000,
        visit_id: "visit-1",
        session_id: "session-1",
        pathname: "/first",
        visitor_id: "visitor-1",
        country: "US",
        latitude: "40.7",
        longitude: "-74",
      }),
    );
    socket.message(
      realtimeMessage("event", {
        id: "evt-new",
        eventType: "pageview",
        eventAt: eventNow,
        visitId: "visit-1",
        sessionId: "session-1",
        pathname: "/second",
        hash_fragment: "#details",
        title: "Second",
        hostname: "example.test",
        referrer_url: "https://ref.example",
        referrer_host: "ref.example",
        visitorId: "visitor-1",
        region: "New York",
        region_code: "NY",
        city: "New York",
        continent: "NA",
        timezone: "America/New_York",
        as_organization: "Example ISP",
        browser: "Chrome",
        os_version: "macOS 15",
        device_type: "desktop",
        language: "en-US",
        screen_size: "1440x900",
        latitude: 41,
        longitude: -73,
      }),
    );
    vi.advanceTimersByTime(80);

    const state = client.getRealtimeChannelState("site-events");
    expect(state.status).toBe("connected");
    expect(state.hasConnected).toBe(true);
    expect(state.events.map((event) => event.id)).toEqual([
      "evt-new",
      "evt-old",
    ]);
    expect(state.activeNow).toBe(1);
    expect(state.visitorsLast30m).toBe(1);
    expect(state.viewsLast30m).toBe(2);
    expect(state.points).toEqual([
      {
        visitorId: "visitor-1",
        eventAt: eventNow,
        latitude: 41,
        longitude: -73,
        country: "",
      },
    ]);
    expect(state.visits).toMatchObject([
      {
        visitId: "visit-1",
        visitorId: "visitor-1",
        sessionId: "session-1",
        startedAt: eventNow - 1_000,
        lastActivityAt: eventNow,
        pathname: "/second",
        hash: "#details",
        title: "Second",
        hostname: "example.test",
        referrerUrl: "https://ref.example",
        referrerHost: "ref.example",
        country: "US",
        region: "New York",
        regionCode: "NY",
        city: "New York",
        continent: "NA",
        timezone: "America/New_York",
        organization: "Example ISP",
        browser: "Chrome",
        osVersion: "macOS 15",
        deviceType: "desktop",
        language: "en-US",
        screenSize: "1440x900",
        latitude: 41,
        longitude: -73,
      },
    ]);
  });

  it("keeps explicit custom event names separate from pageviews and presence leaves", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const siteId = "site-explicit-event-kinds";
    releases.push(client.acquireRealtimeChannel(siteId));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();
    const event = (
      id: string,
      eventType: string,
      eventKind: string | undefined,
      visitorId: string,
      at = now,
    ) => ({
      id,
      eventType,
      eventKind,
      visitorId,
      visitId: "visit-" + visitorId,
      eventAt: at,
      latitude: 1,
      longitude: 2,
    });
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 2,
        events: [
          event("legacy", "visit", undefined, "v1", now - 1000),
          event("real", "pageview", "pageview", "v2", now - 1000),
          event("custom-view", "pageview", "custom_event", "v1"),
          event("custom-leave", "__presence_leave", "custom_event", "v2"),
        ],
      }),
    );
    expect(client.getRealtimeChannelState(siteId)).toMatchObject({
      viewsLast30m: 2,
      activeNow: 2,
    });
    socket.message(
      realtimeMessage(
        "event",
        event("real-leave", "__presence_leave", "leave", "v2", now + 1),
      ),
    );
    socket.message(
      realtimeMessage(
        "event",
        event("custom-visit", "visit", "custom_event", "v1", now + 1),
      ),
    );
    vi.advanceTimersByTime(80);
    expect(client.getRealtimeChannelState(siteId)).toMatchObject({
      viewsLast30m: 2,
      activeNow: 1,
    });
    vi.advanceTimersByTime(31 * 60_000);
    expect(client.getRealtimeChannelState(siteId).viewsLast30m).toBe(0);
  });
  it("patches existing visits from identify events without creating traffic observations", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-identify"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();

    socket.message(
      realtimeMessage("event", {
        id: "identify-before-pageview",
        eventType: "identify",
        eventAt: now + 100,
        eventKind: "identify",
        visitId: "visit-identify",
        sessionId: "session-identify",
        visitorId: "visitor-identify",
        userId: "user-ada",
        userName: "Ada",
      }),
    );
    socket.message(
      realtimeMessage("event", {
        id: "pageview-after-identify",
        eventType: "pageview",
        eventAt: now,
        eventKind: "pageview",
        visitId: "visit-identify",
        sessionId: "session-identify",
        visitorId: "visitor-identify",
        pathname: "/account",
      }),
    );
    socket.message(
      realtimeMessage("event", {
        id: "identify-unknown-visit",
        eventType: "identify",
        eventAt: now + 200,
        eventKind: "identify",
        visitId: "unknown-visit",
        sessionId: "unknown-session",
        visitorId: "unknown-visitor",
        userId: "user-unknown",
        userName: "Unknown",
      }),
    );
    vi.advanceTimersByTime(80);

    const state = client.getRealtimeChannelState("site-identify");
    expect(state.events.map((event) => event.id)).toEqual([
      "identify-unknown-visit",
      "identify-before-pageview",
      "pageview-after-identify",
    ]);
    expect(state.activeNow).toBe(1);
    expect(state.visitorsLast30m).toBe(1);
    expect(state.viewsLast30m).toBe(1);
    expect(state.points).toEqual([]);
    expect(state.visits).toMatchObject([
      {
        visitId: "visit-identify",
        visitorId: "visitor-identify",
        userId: "user-ada",
        userName: "Ada",
      },
    ]);
    expect(state.visits).toHaveLength(1);
  });

  it("normalizes default event fields from non-string envelopes and prunes zero-time activity on recompute", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-default-event"));
    const socket = sockets[0]!;
    socket.open();

    socket.message({
      toString: () => realtimeMessage("event", {}),
    });
    const eventNow = Date.now();
    vi.advanceTimersByTime(80);

    expect(client.getRealtimeChannelState("site-default-event")).toMatchObject({
      activeNow: 0,
      visitorsLast30m: 0,
      viewsLast30m: 0,
      events: [
        {
          id: `${eventNow}-`,
          eventType: "",
          eventAt: eventNow,
          visitorId: "",
          pathname: "/",
        },
      ],
    });

    socket.message(
      realtimeMessage("event", {
        id: "zero-time",
        eventType: "visit",
        eventAt: 0,
        visitorId: "zero-visitor",
      }),
    );

    expect(
      client
        .getRealtimeChannelState("site-default-event")
        .events.map((event) => event.id),
    ).not.toContain("zero-time");
  });

  it("dedupes events, sorts presence leaves behind same-time activity, and removes expired records", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-dedupe"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();

    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 4.8,
        events: [
          {
            id: "old",
            eventType: "visit",
            eventAt: now - 30 * 60 * 1000 - 1,
            visitorId: "old-visitor",
          },
          {
            id: "same-time-visit",
            eventType: "visit",
            eventAt: now,
            visitorId: "active",
            latitude: 1,
            longitude: 2,
          },
          {
            id: "same-time-leave",
            eventType: "__presence_leave",
            eventAt: now,
            visitorId: "active",
            latitude: 1,
            longitude: 2,
          },
          {
            id: "dupe",
            eventType: "visit",
            eventAt: now - 100,
            visitorId: "dupe-old",
          },
          {
            id: "dupe",
            eventType: "pageview",
            eventAt: now - 50,
            visitorId: "dupe-new",
          },
        ],
      }),
    );

    const state = client.getRealtimeChannelState("site-dedupe");
    expect(state.snapshotActiveNow).toBe(4);
    expect(state.events.map((event) => event.id)).toEqual([
      "same-time-visit",
      "same-time-leave",
      "dupe",
    ]);
    expect(state.activeNow).toBe(2);
    expect(state.viewsLast30m).toBe(2);
    expect(state.visitorsLast30m).toBe(2);
  });

  it("ignores empty event ids, keeps newer duplicates, and treats latest presence leaves as inactive", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-presence"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();

    socket.message(
      realtimeMessage("snapshot", {
        events: [
          {
            id: "",
            eventType: "visit",
            eventAt: now,
            visitorId: "empty-id",
          },
          {
            id: "no-visitor",
            eventType: "visit",
            eventAt: now - 25,
          },
          {
            id: "dupe-stays",
            eventType: "pageview",
            eventAt: now - 50,
            visitorId: "dupe-visitor",
            latitude: 10,
            longitude: 20,
          },
          {
            id: "departed-leave",
            eventType: "__presence_leave",
            eventAt: now - 100,
            visitorId: "departed",
            latitude: 30,
            longitude: 40,
          },
          {
            id: "departed-visit",
            eventType: "visit",
            eventAt: now - 200,
            visitorId: "departed",
            latitude: 30,
            longitude: 40,
          },
          {
            id: "dupe-stays",
            eventType: "visit",
            eventAt: now - 500,
            visitorId: "dupe-old",
          },
        ],
      }),
    );

    const state = client.getRealtimeChannelState("site-presence");
    expect(state.events.map((event) => event.id)).toEqual([
      "no-visitor",
      "dupe-stays",
      "departed-leave",
      "departed-visit",
    ]);
    expect(state.activeNow).toBe(1);
    expect(state.visitorsLast30m).toBe(2);
    expect(state.viewsLast30m).toBe(3);
    expect(state.points).toEqual([
      {
        visitorId: "dupe-visitor",
        eventAt: now - 50,
        latitude: 10,
        longitude: 20,
        country: "",
      },
    ]);
  });

  it("derives events from snapshot visits when event arrays are absent", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-visits"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();

    socket.message(
      realtimeMessage("snapshot", {
        visits: [
          {
            visitId: "visit-b",
            visitorId: "visitor-b",
            sessionId: "session-b",
            startedAt: now - 20_000,
            lastActivityAt: now - 500,
            pathname: "/visit-b",
            country: "US",
            latitude: 41,
            longitude: -74,
          },
          {
            visit_id: "visit-a",
            visitor_id: "visitor-a",
            session_id: "session-a",
            started_at: now - 10_000,
            last_activity_at: now - 1_000,
            pathname: "/visit-a",
            country: "CA",
            latitude: "45",
            longitude: "-75",
          },
          {
            visitId: "missing-visitor",
          },
        ],
      }),
    );

    const state = client.getRealtimeChannelState("site-visits");
    expect(state.events).toHaveLength(2);
    expect(state.events[0]).toMatchObject({
      id: `snapshot:visit-b:${now - 500}`,
      eventType: "visit",
      eventAt: now - 500,
      visitId: "visit-b",
      visitorId: "visitor-b",
      country: "US",
      latitude: 41,
      longitude: -74,
    });
    expect(state.events[1]).toMatchObject({
      id: `snapshot:visit-a:${now - 1_000}`,
      eventType: "visit",
      eventAt: now - 1_000,
      visitId: "visit-a",
      visitorId: "visitor-a",
      country: "CA",
      latitude: 45,
      longitude: -75,
    });
    expect(state.visits).toMatchObject([
      {
        visitId: "visit-b",
        startedAt: now - 500,
        lastActivityAt: now - 500,
        pathname: "/visit-b",
      },
      {
        visitId: "visit-a",
        startedAt: now - 1_000,
        lastActivityAt: now - 1_000,
        pathname: "/visit-a",
      },
    ]);
    expect(state.points).toEqual([
      {
        visitorId: "visitor-b",
        eventAt: now - 500,
        latitude: 41,
        longitude: -74,
        country: "US",
      },
      {
        visitorId: "visitor-a",
        eventAt: now - 1_000,
        latitude: 45,
        longitude: -75,
        country: "CA",
      },
    ]);
  });

  it("falls back for invalid snapshot point and visit timestamps and default visit fields", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-snapshot-fallbacks"));
    const socket = sockets[0]!;
    socket.open();

    socket.message(
      realtimeMessage("snapshot", {
        points: [
          {
            visitorId: "point-invalid-time",
            eventAt: "not-a-number",
            latitude: 12,
            longitude: 34,
            country: "NL",
          },
        ],
      }),
    );

    expect(client.getRealtimeChannelState("site-snapshot-fallbacks")).toEqual(
      expect.objectContaining({
        events: [
          expect.objectContaining({
            id: `snapshot-point:point-invalid-time:${Date.now()}`,
            eventAt: Date.now(),
            visitorId: "point-invalid-time",
          }),
        ],
        points: [
          {
            visitorId: "point-invalid-time",
            eventAt: Date.now(),
            latitude: 12,
            longitude: 34,
            country: "NL",
          },
        ],
      }),
    );

    socket.message(
      realtimeMessage("snapshot", {
        visits: [
          {
            visitId: "visit-fallback",
            visitorId: "visitor-fallback",
            startedAt: "bad-start",
            lastActivityAt: "bad-last",
            hash: "#from-hash",
            asOrganization: "Fallback ISP",
          },
        ],
      }),
    );

    const state = client.getRealtimeChannelState("site-snapshot-fallbacks");
    expect(state.events).toHaveLength(1);
    expect(state.events[0]).toMatchObject({
      id: `snapshot:visit-fallback:${Date.now()}`,
      eventAt: Date.now(),
      visitId: "visit-fallback",
      visitorId: "visitor-fallback",
      pathname: "/",
      hash: "#from-hash",
      organization: "Fallback ISP",
      latitude: null,
      longitude: null,
    });
    expect(state.visits).toMatchObject([
      {
        visitId: "visit-fallback",
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
        pathname: "/",
        hash: "#from-hash",
        organization: "Fallback ISP",
      },
    ]);
    expect(state.points).toEqual([]);
  });

  it("derives events from snapshot points and rejects invalid point coordinates", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-points"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();

    socket.message(
      realtimeMessage("snapshot", {
        activeNow: -1,
        points: [
          {
            visitor_id: "visitor-point",
            event_at: now - 2_000,
            latitude: "10.5",
            longitude: "20.25",
            country: "GB",
          },
          {
            visitorId: "bad-latitude",
            eventAt: now,
            latitude: 100,
            longitude: 20,
          },
          {
            visitorId: "",
            eventAt: now,
            latitude: 10,
            longitude: 20,
          },
        ],
      }),
    );

    const state = client.getRealtimeChannelState("site-points");
    expect(state.snapshotActiveNow).toBeNull();
    expect(state.events).toHaveLength(1);
    expect(state.events[0]).toMatchObject({
      id: `snapshot-point:visitor-point:${now - 2_000}`,
      eventType: "visit",
      pathname: "/",
      visitorId: "visitor-point",
      latitude: 10.5,
      longitude: 20.25,
    });
    expect(state.activeNow).toBe(1);
    expect(state.points).toEqual([
      {
        visitorId: "visitor-point",
        eventAt: now - 2_000,
        latitude: 10.5,
        longitude: 20.25,
        country: "GB",
      },
    ]);
  });

  it("handles invalid snapshot payloads and publishes unchanged state for invalid event payloads", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-invalid"));
    const socket = sockets[0]!;
    socket.open();

    socket.message(realtimeMessage("snapshot", null));
    expect(client.getRealtimeChannelState("site-invalid")).toMatchObject({
      activeNow: 0,
      visitorsLast30m: 0,
      viewsLast30m: 0,
      snapshotActiveNow: null,
      events: [],
      points: [],
      visits: [],
    });

    broadcastRealtimeMessageMock.mockClear();
    socket.message(realtimeMessage("event", null));
    expect(broadcastRealtimeMessageMock).not.toHaveBeenCalled();
  });

  it("falls back to Date.now for invalid event timestamps and coordinates", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-invalid-event"));
    const socket = sockets[0]!;
    socket.open();

    const eventNow = Date.now();
    socket.message(
      realtimeMessage("event", {
        eventAt: "not-a-date",
        eventType: "custom",
        visitorId: "visitor-invalid",
        latitude: 91,
        longitude: -181,
      }),
    );
    vi.advanceTimersByTime(80);

    const state = client.getRealtimeChannelState("site-invalid-event");
    expect(state.events).toMatchObject([
      {
        id: "NaN-visitor-invalid",
        eventAt: eventNow,
        eventType: "custom",
        visitorId: "visitor-invalid",
        latitude: null,
        longitude: null,
      },
    ]);
    expect(state.activeNow).toBe(1);
    expect(state.points).toEqual([]);
    expect(state.viewsLast30m).toBe(0);
  });

  it("expires presence independently while preserving the 30-minute history", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-active-expiry"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 2,
        events: [
          {
            id: "recent",
            eventType: "visit",
            eventAt: now,
            visitorId: "recent",
            visitId: "r",
            latitude: 1,
            longitude: 2,
          },
          {
            id: "older",
            eventType: "visit",
            eventAt: now - 4 * 60_000,
            visitorId: "older",
            visitId: "o",
            latitude: 3,
            longitude: 4,
          },
        ],
      }),
    );
    expect(client.getRealtimeChannelState("site-active-expiry").activeNow).toBe(
      2,
    );
    vi.advanceTimersByTime(65_000);
    let state = client.getRealtimeChannelState("site-active-expiry");
    expect(state.activeNow).toBe(1);
    expect(state.points.map((point) => point.visitorId)).toEqual(["recent"]);
    expect(state.events).toHaveLength(2);
    expect(state.visits).toHaveLength(2);
    expect(state.viewsLast30m).toBe(2);
    expect(state.visitorsLast30m).toBe(2);
    vi.advanceTimersByTime(240_000);
    state = client.getRealtimeChannelState("site-active-expiry");
    expect(state.activeNow).toBe(0);
    expect(state.points).toEqual([]);
    expect(state.events).toHaveLength(2);
    expect(latestBroadcastState().activeNow).toBe(0);
  });

  it("maintains exact recent counts across expiry, identity replacements and snapshot resets", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    getRealtimeBroadcastCallbackCountMock.mockReturnValue(0);
    releases.push(client.acquireRealtimeChannel("site-count-delta"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 2,
        events: [
          {
            id: "expiring",
            eventType: "visit",
            eventAt: now - 30 * 60_000 + 1000,
            visitorId: "v1",
          },
          {
            id: "other",
            eventType: "visit",
            eventAt: now - 100,
            visitorId: "v1",
          },
          {
            id: "replace",
            eventType: "visit",
            eventAt: now - 100,
            visitorId: "v2",
          },
          {
            id: "identity",
            eventType: "identify",
            eventAt: now,
            visitorId: "ignored",
          },
        ],
      }),
    );
    const summary = () => client.getRealtimeChannelSnapshot("site-count-delta");
    expect(summary()).toMatchObject({ viewsLast30m: 3, visitorsLast30m: 2 });
    vi.advanceTimersByTime(5000);
    expect(summary()).toMatchObject({ viewsLast30m: 2, visitorsLast30m: 2 });
    socket.message(
      realtimeMessage("event", {
        id: "replace",
        eventType: "identify",
        eventAt: Date.now(),
        visitorId: "ignored",
      }),
    );
    vi.advanceTimersByTime(80);
    expect(summary()).toMatchObject({ viewsLast30m: 1, visitorsLast30m: 1 });
    socket.message(
      realtimeMessage("event", {
        id: "other",
        eventType: "custom",
        eventAt: Date.now(),
        visitorId: "v3",
      }),
    );
    vi.advanceTimersByTime(80);
    expect(summary()).toMatchObject({ viewsLast30m: 0, visitorsLast30m: 1 });
    socket.message(
      realtimeMessage("event", {
        id: "other",
        eventType: "visit",
        eventAt: now,
        visitorId: "stale",
      }),
    );
    vi.advanceTimersByTime(80);
    expect(summary()).toMatchObject({ viewsLast30m: 0, visitorsLast30m: 1 });
    socket.message(realtimeMessage("snapshot", { activeNow: 0, events: [] }));
    expect(summary()).toMatchObject({
      viewsLast30m: 0,
      visitorsLast30m: 0,
      activeNow: 0,
    });
  });
  it("exposes an immutable block-backed event collection compatible with array reads", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    getRealtimeBroadcastCallbackCountMock.mockReturnValue(0);
    releases.push(client.acquireRealtimeChannel("site-event-view"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();
    const events = Array.from({ length: 100 }, (_, i) => ({
      id: "e" + i,
      eventType: "visit",
      eventAt: now - i * 3000,
      visitorId: "v" + i,
      visitId: "visit" + i,
    }));
    socket.message(realtimeMessage("snapshot", { activeNow: 100, events }));
    const previous = client.getRealtimeChannelSnapshot("site-event-view");
    const view = previous.eventCollection!;
    expect(view.length).toBe(100);
    expect(view).toBe(previous.eventCollection);
    expect(view.slice(0, 24)).toEqual(previous.events.slice(0, 24));
    expect(view.slice(13, 61)).toEqual(previous.events.slice(13, 61));
    expect(view.slice(-5)).toEqual(previous.events.slice(-5));
    expect(view.slice(95, 200)).toEqual(previous.events.slice(95, 200));
    expect(view.slice(12, 5)).toEqual([]);
    expect(view.find((e) => e.id === "e75")).toBe(previous.events[75]);
    expect(view.find((e) => e.id === "missing")).toBeUndefined();
    const collected: string[] = [];
    view.forEach((e) => collected.push(e.id));
    expect(collected).toEqual(previous.events.map((e) => e.id));
    const previousBlocks: Array<readonly (typeof previous.events)[number][]> =
      [];
    view.forEachBlock!((block) => previousBlocks.push(block));
    expect(previousBlocks.flat()).toEqual(previous.events);
    expect(previousBlocks.length).toBeGreaterThan(1);
    socket.message(
      realtimeMessage("event", {
        id: "next",
        eventType: "visit",
        eventAt: now + 1,
        visitorId: "next",
      }),
    );
    vi.advanceTimersByTime(80);
    const current = client.getRealtimeChannelSnapshot("site-event-view");
    expect(current.eventCollection?.length).toBe(101);
    expect(current.eventCollection?.slice(0, 1)[0].id).toBe("next");
    const currentBlocks: typeof previousBlocks = [];
    current.eventCollection!.forEachBlock!((block) =>
      currentBlocks.push(block),
    );
    expect(currentBlocks.flat()).toEqual(current.events);
    expect(currentBlocks.at(-1)).toBe(previousBlocks.at(-1));
    expect(view.length).toBe(100);
    expect(view.slice(0, 1)[0].id).toBe("e0");
    socket.closeFromServer();
    expect(
      client.getRealtimeChannelSnapshot("site-event-view").eventCollection,
    ).toBe(current.eventCollection);
  });

  it("moves event identities between time blocks without mutating previously published snapshots", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    getRealtimeBroadcastCallbackCountMock.mockReturnValue(0);
    releases.push(client.acquireRealtimeChannel("site-blocks"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();
    const event = (
      id: string,
      eventAt: number,
      visitorId = id,
      eventType = "visit",
    ) => ({ id, eventAt, visitorId, eventType, visitId: id });
    const nearExpiry = now - 30 * 60_000 + 1_000;
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 3,
        events: [
          event("new", now),
          event("same-time", now),
          event("moving", now - 20_000),
          event("old", nearExpiry),
        ],
      }),
    );
    const before = client.getRealtimeChannelSnapshot("site-blocks");
    expect(before.viewsLast30m).toBe(4);
    socket.message(realtimeMessage("event", event("moving", now, "changed")));
    socket.message(
      realtimeMessage("event", event("new", now - 60_000, "stale")),
    );
    socket.message(
      realtimeMessage(
        "event",
        event("same-time", now, "same-time", "__presence_leave"),
      ),
    );
    vi.advanceTimersByTime(80);
    const after = client.getRealtimeChannelSnapshot("site-blocks");
    expect(after.events.map((e) => [e.id, e.visitorId])).toEqual([
      ["moving", "changed"],
      ["new", "new"],
      ["same-time", "same-time"],
      ["old", "old"],
    ]);
    expect(after.viewsLast30m).toBe(4);
    expect(after.visitorsLast30m).toBe(4);
    expect(before.events.map((e) => [e.id, e.visitorId])).toEqual([
      ["new", "new"],
      ["same-time", "same-time"],
      ["moving", "moving"],
      ["old", "old"],
    ]);
    vi.advanceTimersByTime(5000);
    const pruned = client.getRealtimeChannelSnapshot("site-blocks");
    expect(pruned.events.map((e) => e.id)).toEqual([
      "moving",
      "new",
      "same-time",
    ]);
    expect(pruned.viewsLast30m).toBe(3);
    expect(pruned.visitorsLast30m).toBe(3);
    expect(after.events).toHaveLength(4);
    expect(before.visits).toHaveLength(4);
    socket.message(realtimeMessage("event", event("old", nearExpiry)));
    vi.advanceTimersByTime(80);
    expect(
      client.getRealtimeChannelSnapshot("site-blocks").events,
    ).toHaveLength(3);
    socket.message(realtimeMessage("event", event("old", Date.now())));
    vi.advanceTimersByTime(80);
    expect(client.getRealtimeChannelSnapshot("site-blocks")).toMatchObject({
      viewsLast30m: 4,
      visitorsLast30m: 4,
    });
  });
  it("shares unchanged visit objects only while detailed consumers retain the projection", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    getRealtimeBroadcastCallbackCountMock.mockReturnValue(0);
    releases.push(client.acquireRealtimeChannel("projection"));
    const release = client.retainRealtimeVisitProjection("projection");
    const releaseSecond = client.retainRealtimeVisitProjection("projection");
    releases.push(release, releaseSecond);
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();
    const fact = (
      id: string,
      visitId: string,
      eventAt: number,
      eventType = "visit",
      userName = "",
    ) => ({ id, visitId, eventAt, eventType, visitorId: visitId, userName });
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 2,
        events: [
          fact("a", "a", now - 20_000),
          fact("b", "b", now - 10_000),
          fact("c", "c", now - 30 * 60_000 + 1000),
        ],
      }),
    );
    const before = client.getRealtimeChannelSnapshot("projection");
    const unchanged = before.visits.find((v) => v.visitId === "a");
    const oldB = before.visits.find((v) => v.visitId === "b");
    socket.message(
      realtimeMessage("event", fact("identity", "b", now, "identify", "New")),
    );
    vi.advanceTimersByTime(80);
    const after = client.getRealtimeChannelSnapshot("projection");
    expect(after.visits.find((v) => v.visitId === "a")).toBe(unchanged);
    expect(after.visits.find((v) => v.visitId === "b")).not.toBe(oldB);
    expect(after.visits.find((v) => v.visitId === "b")?.userName).toBe("New");
    expect(oldB?.userName).not.toBe("New");
    release();
    vi.advanceTimersByTime(5000);
    const expired = client.getRealtimeChannelSnapshot("projection");
    expect(expired.visits.map((v) => v.visitId)).toEqual(["b", "a"]);
    expect(expired.visits.find((v) => v.visitId === "a")).toBe(unchanged);
    expect(before.visits).toHaveLength(3);
    releaseSecond();
    socket.message(realtimeMessage("event", fact("d", "d", Date.now())));
    vi.advanceTimersByTime(80);
    expect(
      client
        .getRealtimeChannelSnapshot("projection")
        .visits.find((v) => v.visitId === "a"),
    ).not.toBe(unchanged);
  });

  it("matches the full visit reducer through mixed revisions, skipped reads, snapshot resets and expiry", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    getRealtimeBroadcastCallbackCountMock.mockReturnValue(0);
    releases.push(
      client.acquireRealtimeChannel("cached"),
      client.acquireRealtimeChannel("reference"),
    );
    releases.push(client.retainRealtimeVisitProjection("cached"));
    const [cached, reference] = sockets;
    cached!.open();
    reference!.open();
    const start = Date.now();
    const send = (type: "snapshot" | "event", payload: unknown) => {
      const message = realtimeMessage(type, payload);
      cached!.message(message);
      reference!.message(message);
    };
    let seed = 9103;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 4294967296) * limit);
    };
    const generate = () =>
      Array.from({ length: 30 }, () => {
        const id = String(random(150));
        const kind = [
          "visit",
          "visit",
          "custom",
          "identify",
          "visibility",
          "__presence_leave",
        ][random(6)];
        return {
          id,
          visitId: "visit" + random(25),
          visitorId: "visitor" + random(15),
          eventType: kind,
          eventAt: start - random(190) * 10_000,
          pathname: random(2) ? "/path" : "",
          userName: random(2) ? "name" + random(3) : "",
          visibilityState: random(2) ? "hidden" : "visible",
        };
      });
    send("snapshot", { activeNow: 0, events: generate() });
    let old: ReturnType<typeof client.getRealtimeChannelSnapshot> | undefined;
    let expectedOld: typeof old;
    for (let batch = 0; batch < 60; batch++) {
      for (const event of generate()) send("event", event);
      vi.advanceTimersByTime(80);
      if (batch % 9 === 0) {
        old = client.getRealtimeChannelSnapshot("cached");
        expectedOld = client.getRealtimeChannelSnapshot("reference");
      }
      if (batch % 3 === 0) {
        expect(client.getRealtimeChannelSnapshot("cached").visits).toEqual(
          client.getRealtimeChannelSnapshot("reference").visits,
        );
      }
      if (batch === 30) send("snapshot", { activeNow: 0, events: generate() });
      if (batch % 9 === 5) expect(old?.visits).toEqual(expectedOld?.visits);
    }
    vi.advanceTimersByTime(35 * 60_000);
    expect(client.getRealtimeChannelSnapshot("cached").visits).toEqual(
      client.getRealtimeChannelSnapshot("reference").visits,
    );
    expect(client.getRealtimeChannelSnapshot("cached").visits).toEqual([]);
  });

  it("matches stable full-sort semantics across overlapping, out-of-order batches", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-merge-oracle"));
    const socket = sockets[0]!;
    socket.open();
    const start = Date.now();
    type Fact = {
      id: string;
      eventType: string;
      eventAt: number;
      visitorId: string;
      visitId: string;
    };
    const compare = (a: Fact, b: Fact) =>
      b.eventAt - a.eventAt ||
      Number(b.eventType !== "__presence_leave") -
        Number(a.eventType !== "__presence_leave");
    let expected: Fact[] = [];
    let random = 123;
    const next = () => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      return random;
    };
    for (let batch = 0; batch < 50; batch++) {
      const facts: Fact[] = Array.from({ length: 20 }, () => {
        const id = String(next() % 100);
        return {
          id,
          eventType: next() % 3 === 0 ? "__presence_leave" : "visit",
          eventAt: start - (next() % 12) * 10_000,
          visitorId: "v" + (next() % 25),
          visitId: "visit" + id,
        };
      });
      const map = new Map<string, Fact>();
      for (const fact of [...facts, ...expected]) {
        const old = map.get(fact.id);
        if (!old || compare(fact, old) < 0) map.set(fact.id, fact);
      }
      expected = [...map.values()].sort(compare);
      for (const fact of facts) socket.message(realtimeMessage("event", fact));
      vi.advanceTimersByTime(80);
      const state = client.getRealtimeChannelState("site-merge-oracle");
      expect(
        state.events.map(({ id, eventType, eventAt, visitorId, visitId }) => ({
          id,
          eventType,
          eventAt,
          visitorId,
          visitId,
        })),
      ).toEqual(expected);
      expect(state.viewsLast30m).toBe(
        expected.filter((e) => e.eventType === "visit").length,
      );
      expect(state.visitorsLast30m).toBe(
        new Set(expected.map((e) => e.visitorId)).size,
      );
    }
  });

  it("caps the newest valid geographic points without capping online visitors", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-map-cap"));
    const socket = sockets[0]!;
    socket.open();
    const now = Date.now();
    const events = Array.from({ length: 1000 }, (_, index) => ({
      id: String(index),
      eventType: "visit",
      eventAt: now - index,
      visitorId: "v" + index,
      visitId: "visit" + index,
      latitude: index % 10 === 0 ? null : 0,
      longitude: 2,
    })).reverse();
    socket.message(realtimeMessage("snapshot", { activeNow: 1000, events }));
    const state = client.getRealtimeChannelState("site-map-cap");
    expect(state.activeNow).toBe(1000);
    expect(state.points.map((point) => point.visitorId)).toEqual(
      Array.from({ length: 1000 }, (_, index) => index)
        .filter((index) => index % 10 !== 0)
        .slice(0, 800)
        .map((index) => "v" + index),
    );
    expect(state.visits.map((visit) => visit.visitId)).toEqual(
      Array.from({ length: 1000 }, (_, index) => "visit" + index),
    );
  });
  it("periodically prunes stale activity and publishes the recomputed state", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-recompute"));
    const socket = sockets[0]!;
    socket.open();
    socket.message(
      realtimeMessage("event", {
        id: "soon-stale",
        eventType: "visit",
        eventAt: Date.now(),
        visitorId: "visitor-recompute",
      }),
    );
    vi.advanceTimersByTime(80);
    expect(client.getRealtimeChannelState("site-recompute").activeNow).toBe(1);

    vi.advanceTimersByTime(30 * 60 * 1000 + 5_000);

    const state = client.getRealtimeChannelState("site-recompute");
    expect(state.events).toEqual([]);
    expect(state.activeNow).toBe(0);
    expect(state.visitorsLast30m).toBe(0);
    expect(latestBroadcastState().events).toEqual([]);
  });

  it("closes connecting sockets when the connect watchdog expires and reconnects", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-watchdog"));
    const firstSocket = sockets[0]!;

    vi.advanceTimersByTime(4_000);

    expect(firstSocket.close).toHaveBeenCalledTimes(1);
    expect(client.getRealtimeChannelState("site-watchdog").status).toBe(
      "disconnected",
    );

    vi.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(2);
    expect(client.getRealtimeChannelState("site-watchdog").status).toBe(
      "connecting",
    );
  });

  it("marks a channel failed after repeated pre-open closes", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-failures"));

    for (let attempt = 0; attempt < 5; attempt += 1) {
      sockets.at(-1)?.closeFromServer();
      if (attempt < 4) {
        vi.advanceTimersByTime(2_000);
      }
    }

    expect(client.getRealtimeChannelState("site-failures").status).toBe(
      "failed",
    );
    expect(sockets).toHaveLength(5);
  });

  it("resets reconnect failures after a successful open and reconnects on later closes", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-reconnect"));

    for (let attempt = 0; attempt < 4; attempt += 1) {
      sockets.at(-1)?.closeFromServer();
      vi.advanceTimersByTime(2_000);
    }

    const openedSocket = sockets.at(-1)!;
    openedSocket.open();
    openedSocket.closeFromServer();

    expect(client.getRealtimeChannelState("site-reconnect").status).toBe(
      "disconnected",
    );
    vi.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(6);
    expect(client.getRealtimeChannelState("site-reconnect").status).toBe(
      "connecting",
    );
  });

  it.each(["message", "close"] as const)(
    "purges the authorized channel on revocation via %s",
    async (trigger) => {
      const client = await importClientWithEnv();
      vi.stubGlobal("WebSocket", FakeSocket);
      const activity = vi.fn();
      const stop = client.subscribeRealtimeActivity("revoked-site", activity);
      releases.push(client.acquireRealtimeChannel("revoked-site"));
      const socket = sockets[0]!;
      socket.open();
      const event = (id: string) => ({
        id,
        eventType: "visit",
        eventAt: Date.now(),
        visitorId: "v",
        sessionId: "s",
      });
      socket.message(
        realtimeMessage("snapshot", { activeNow: 1, events: [event("old")] }),
      );
      expect(
        client.getRealtimeChannelState("revoked-site").events,
      ).toHaveLength(1);
      socket.message(realtimeMessage("event", event("pending")));
      if (trigger === "message")
        socket.message(JSON.stringify({ type: "authorization-revoked" }));
      else socket.closeFromServer(4003);
      expect(client.getRealtimeChannelState("revoked-site")).toMatchObject({
        status: "failed",
        snapshotActiveNow: null,
        activeNow: 0,
        viewsLast30m: 0,
        events: [],
        visits: [],
      });
      expect(activity).toHaveBeenCalledWith({ type: "gap" });
      socket.message(realtimeMessage("event", event("late")));
      vi.advanceTimersByTime(60000);
      expect(sockets).toHaveLength(1);
      expect(client.getRealtimeChannelState("revoked-site").events).toEqual([]);
      expect(latestBroadcastState().events).toEqual([]);
      stop();
    },
  );
  it("sets disconnected on socket errors and lets close schedule a reconnect", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    releases.push(client.acquireRealtimeChannel("site-error"));
    const socket = sockets[0]!;
    socket.open();

    socket.error();

    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(client.getRealtimeChannelState("site-error").status).toBe(
      "disconnected",
    );
    vi.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(2);
  });

  it("clears reconnect timers on release before they create another socket", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const release = client.acquireRealtimeChannel("site-release-timer");
    releases.push(release);
    sockets[0]?.closeFromServer();

    release();
    releases.pop();
    vi.advanceTimersByTime(2_000);

    expect(sockets).toHaveLength(1);
    expect(client.getRealtimeChannelState("site-release-timer").status).toBe(
      "disconnected",
    );
  });

  it("uses the mock realtime socket when mock mode is enabled", async () => {
    createMockRealtimeSocketMock.mockImplementation(
      ({ siteId }: { siteId: string }) => new FakeSocket(`mock://${siteId}`),
    );
    const client = await importClientWithEnv({
      VITE_DEMO_MODE: "1",
      DEV: "0",
    });

    releases.push(client.acquireRealtimeChannel("site-mock"));
    expect(createMockRealtimeSocketMock).not.toHaveBeenCalled();

    await flushMicrotasks();

    expect(createMockRealtimeSocketMock).toHaveBeenCalledWith({
      siteId: "site-mock",
      activeWindowMs: 5 * 60 * 1000,
      observation: true,
    });
    expect(sockets[0]?.url).toBe("mock://site-mock");
    sockets[0]?.open();
    expect(client.getRealtimeChannelState("site-mock").status).toBe(
      "connected",
    );
  });

  it("supports a count-only mock observation in production Demo mode", async () => {
    createMockRealtimeSocketMock.mockImplementation(
      ({ siteId }: { siteId: string }) => new FakeSocket(`mock://${siteId}`),
    );
    const client = await importClientWithEnv({
      VITE_DEMO_MODE: "1",
      DEV: "0",
    });
    const siteId = "site-mock-observation";
    const now = Date.now();
    releases.push(client.acquireRealtimeChannel(siteId));
    await flushMicrotasks();
    expect(createMockRealtimeSocketMock).toHaveBeenCalledWith({
      siteId,
      activeWindowMs: 300000,
      observation: true,
    });
    const socket = sockets[0]!;
    socket.open();
    const fact = (visitId: string, at: number) => ({
      id: visitId,
      visitId,
      eventType: "visit",
      eventKind: "pageview",
      siteId,
      eventAt: at,
      startedAt: at,
      visitorId: "v",
    });
    const coverage = {
      fromMs: now - 1800000,
      toMs: now,
      eventsComplete: true,
      visitsComplete: true,
      pendingOlderVisitsComplete: true,
    };
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 1,
        events: [fact("old", now - 1000)],
        visits: [],
        coverage,
      }),
    );
    const observer = client.beginObservedOverviewViews({
      siteId,
      fromMs: now - 86400000,
      tailFromMs: now - 1740000,
      endExclusiveMs: now + 1000,
    });
    releases.push(observer.dispose);
    const baseline = observer.createMockBaseline(100);
    expect(baseline).toMatchObject({
      historicalViews: 99,
      persistedTail: [["old", now - 1000]],
    });
    expect(baseline?.distinct).toBeUndefined();
    expect(observer.createMockBaseline(0)).toBeNull();
    const trendTemplate = {
      trend: [
        [now - 86400000, now - 1800000, 40],
        [now - 1800000, now + 1000, 60],
      ] as const,
      trendCalendar: { interval: "hour", timeZone: "UTC" } as const,
    };
    const weighted = observer.createMockBaseline(100, trendTemplate);
    expect(weighted?.trend?.reduce((sum, row) => sum + row[2], 0)).toBe(100);
    expect(weighted?.trend?.[1]?.[2]).toBeGreaterThanOrEqual(1);
    const emptyWeights = observer.createMockBaseline(100, {
      ...trendTemplate,
      trend: [
        [now - 86400000, now - 1800000, 0],
        [now - 1800000, now + 1000, 0],
      ],
    });
    expect(emptyWeights?.trend?.map((row) => row[2])).toEqual([0, 100]);
    expect(observer.installBaseline(baseline!)).toBe(true);
    expect(observer.read()).toMatchObject({
      phase: "observed",
      views: 100,
      additionalViews: 0,
    });
    socket.message(realtimeMessage("event", fact("old", now - 1000)));
    socket.message(realtimeMessage("event", fact("new", now)));
    vi.advanceTimersByTime(80);
    expect(observer.read()).toMatchObject({ views: 101, additionalViews: 1 });
    socket.closeFromServer();
    expect(observer.read()).toEqual({ phase: "invalid", reason: "gap" });
  });

  it("abandons async mock socket creation if the channel is released first", async () => {
    createMockRealtimeSocketMock.mockImplementation(
      ({ siteId }: { siteId: string }) => new FakeSocket(`mock://${siteId}`),
    );
    const client = await importClientWithEnv({
      VITE_DEMO_MODE: "1",
    });

    const release = client.acquireRealtimeChannel("site-release-before-mock");
    release();
    await flushMicrotasks();
    vi.advanceTimersByTime(30_000);

    expect(createMockRealtimeSocketMock).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
    expect(
      client.getRealtimeChannelState("site-release-before-mock").status,
    ).toBe("disconnected");
  });

  it("shares live badge ownership across reports without creating sockets", async () => {
    const client = await importClientWithEnv();
    const listener = vi.fn();
    const unsubscribe = client.subscribeLiveOverview(listener);
    expect(client.isLiveOverview()).toBe(false);
    const first = client.retainLiveOverview("site-a");
    const second = client.retainLiveOverview("site-a");
    const other = client.retainLiveOverview("site-b");
    expect(listener).toHaveBeenCalledTimes(2);
    expect(client.isLiveOverview("site-a")).toBe(true);
    first();
    first();
    expect(client.isLiveOverview("site-a")).toBe(true);
    second();
    expect(client.isLiveOverview("site-a")).toBe(false);
    expect(client.isLiveOverview("site-b")).toBe(true);
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    other();
    expect(listener).toHaveBeenCalledTimes(3);
    expect(sockets).toHaveLength(0);
  });
  it("tracks live activity list owners independently and prioritizes live over search", async () => {
    const client = await importClientWithEnv();
    const listener = vi.fn();
    const unsubscribe = client.subscribeLiveOverview(listener);
    expect(client.getLiveListStatus()).toBeNull();
    expect(client.getLiveListStatus("site-a")).toBeNull();

    const search = client.retainLiveList("site-a", "search");
    expect(client.getLiveListStatus("site-a")).toBe("search");
    const live = client.retainLiveList("site-a", "live");
    const secondLive = client.retainLiveList("site-a", "live");
    const other = client.retainLiveList("site-b", "search");
    expect(client.getLiveListStatus("site-a")).toBe("live");
    expect(client.getLiveListStatus("site-b")).toBe("search");
    expect(listener).toHaveBeenCalledTimes(4);

    live();
    live();
    expect(client.getLiveListStatus("site-a")).toBe("live");
    expect(listener).toHaveBeenCalledTimes(5);
    secondLive();
    expect(client.getLiveListStatus("site-a")).toBe("search");
    search();
    expect(client.getLiveListStatus("site-a")).toBeNull();
    expect(client.getLiveListStatus("site-b")).toBe("search");
    expect(listener).toHaveBeenCalledTimes(7);

    unsubscribe();
    other();
    expect(client.getLiveListStatus("site-b")).toBeNull();
    expect(listener).toHaveBeenCalledTimes(7);
    expect(sockets).toHaveLength(0);
  });
  it("normalizes legacy screen dimensions and EU flags without inventing invalid values", async () => {
    const client = await importClientWithEnv();
    vi.stubGlobal("WebSocket", FakeSocket);
    const siteId = "legacy-metadata";
    const now = Date.now();
    releases.push(client.acquireRealtimeChannel(siteId));
    const socket = sockets[0]!;
    socket.open();
    const variants = [
      { is_eu: "true", screen_width: "1920.4", screen_height: 1079.6 },
      { is_eu: "0", screen_width: 400, screen_height: "800" },
      { is_eu: "unknown", screen_width: "invalid", screen_height: 800 },
    ];
    socket.message(
      realtimeMessage("snapshot", {
        activeNow: 3,
        events: variants.map((fields, i) => ({
          id: `event-${i}`,
          visit_id: `visit-${i}`,
          visitor_id: `visitor-${i}`,
          site_id: siteId,
          event_type: "visit",
          event_at: now,
          started_at: now,
          ...fields,
        })),
      }),
    );
    const events = client.getRealtimeChannelSnapshot(siteId).events;
    expect(events.find((e) => e.id === "event-0")).toMatchObject({
      isEU: true,
      screenSize: "1920x1080",
    });
    expect(events.find((e) => e.id === "event-1")).toMatchObject({
      isEU: false,
      screenSize: "400x800",
    });
    expect(events.find((e) => e.id === "event-2")).toMatchObject({
      isEU: undefined,
      screenSize: "",
      screenWidth: null,
    });
  });
});
