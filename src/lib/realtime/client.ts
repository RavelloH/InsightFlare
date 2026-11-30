import type { OverviewData } from "@/lib/dashboard-api/contract/types/overview";
import { buildDemoOverviewProjections } from "@/lib/demo/realtime/overview-baseline";
import type { RealtimeSocketLike } from "@/lib/demo/realtime/socket";
import {
  broadcastRealtimeMessage,
  getRealtimeBroadcastCallbackCount,
} from "@/lib/realtime/broadcast-store";
import {
  createObservedOverviewViews,
  type ObservedViewsResult,
  type ObservedViewsScope,
} from "@/lib/realtime/coverage";
import {
  COMPACT_SNAPSHOT_PROTOCOL,
  decodeSnapshotBlocks,
  WS_SNAPSHOT_EVENT_LIMIT,
  WS_SNAPSHOT_VISIT_LIMIT,
} from "@/lib/realtime/snapshot-codec";
import type {
  RealtimeChannelState,
  RealtimeConnectionState,
  RealtimeEvent,
  RealtimeEventCollection,
  RealtimeEventKind,
  RealtimeSnapshot,
  RealtimeSnapshotCoverage,
  RealtimeViewsBaseline,
  RealtimeViewsTrendBucket,
  RealtimeVisit,
  RealtimeVisitorPoint,
} from "@/lib/realtime/types";
import {
  REALTIME_AUTHORIZATION_REVOKED,
  REALTIME_AUTHORIZATION_REVOKED_CLOSE_CODE,
  REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS,
  REALTIME_BASELINE_SNAPSHOT_OVERLAP_MS,
  REALTIME_BASELINE_TAIL_MAX_MS,
  REALTIME_REFRESH_SNAPSHOT,
  REALTIME_REFRESH_SNAPSHOT_INTERVAL_MS,
  resolveRealtimeEventKind,
} from "@/lib/realtime/types";

import {
  decodeDurationFinalization,
  type DurationFinalization,
  REALTIME_DURATION_FINALIZED,
} from "./duration-projection";
import {
  createPostCutProjection,
  hasPostCutCoverage,
  type PostCutProjector,
} from "./post-cut-projection";
const RECORD_WINDOW_MS = 30 * 60 * 1000;
// A per-channel retained-record guard, not an estimate of total JS heap.
export const MAX_RETAINED_REALTIME_EVENTS = 30_000;
const ACTIVE_WINDOW_MS = 5 * 60 * 1000;
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY_MS = 2_000;
const CONNECT_WATCHDOG_MS = 4_000;
const RECORD_RECOMPUTE_INTERVAL_MS = 5_000;
const REALTIME_HEARTBEAT_INTERVAL_MS = 30_000;
const REALTIME_HEARTBEAT_MESSAGE = "ping";
const EVENT_BATCH_INTERVAL_MS = 80;
const SNAPSHOT_REFRESH_TIMEOUT_MS = 8_000;
const CHANNEL_IDLE_GRACE_MS = 30_000;
const MAX_RENDERABLE_POINTS = 800;
const SOCKET_STATE = {
  CONNECTING: 0,
  OPEN: 1,
} as const;
const USE_REALTIME_MOCK = import.meta.env.VITE_DEMO_MODE === "1";
const USE_MOCK_OBSERVATION = USE_REALTIME_MOCK && import.meta.env.DEV;
export type RealtimeActivityUpdate =
  { type: "events"; events: readonly RealtimeEvent[] } | { type: "gap" };

type ActivityListener = (update: RealtimeActivityUpdate) => void;
const durationListeners = new Map<string, Set<(fact: unknown) => void>>();

interface ChannelContext {
  siteId: string;
  refCount: number;
  socket: RealtimeSocketLike | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  cleanupTimer: ReturnType<typeof setInterval> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  connectWatchdog: ReturnType<typeof setTimeout> | null;
  reconnectFailures: number;
  state: Omit<RealtimeChannelState, "events" | "visits">;
  snapshot: RealtimeChannelState;
  subscribers: Set<() => void>;
  pendingEvents: RealtimeEvent[];
  durationHandoff: DurationFinalization[] | null;
  activeEventTimes: number[];
  records: RecentEventStore;
  visitProjection: VisitProjectionLease;
  eventFlushTimer: ReturnType<typeof setTimeout> | null;
  releaseTimer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  lastSnapshotRefreshAttemptMs: number | null;
  pendingSnapshotRefresh: {
    promise: Promise<boolean>;
    resolve: (ok: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
    previousTo: number;
  } | null;
}
const channels = new Map<string, ChannelContext>();
const activityListeners = new Map<string, Map<ActivityListener, number>>();
/** UI-only report health, independent of the site's native WS connection. */
const liveReports = new Map<string, Set<object>>();
const reportListeners = new Set<() => void>();
export function retainLiveOverview(siteId: string): () => void {
  const owner = {};
  const owners = liveReports.get(siteId) ?? new Set<object>();
  owners.add(owner);
  liveReports.set(siteId, owners);
  if (owners.size === 1) reportListeners.forEach((listener) => listener());
  return () => {
    if (!owners.delete(owner) || owners.size) return;
    liveReports.delete(siteId);
    reportListeners.forEach((listener) => listener());
  };
}
export function subscribeLiveOverview(listener: () => void): () => void {
  reportListeners.add(listener);
  return () => {
    reportListeners.delete(listener);
  };
}
export function isLiveOverview(siteId?: string): boolean {
  return Boolean(siteId && liveReports.has(siteId));
}
export function isRealtimeMockEnabled(): boolean {
  return USE_REALTIME_MOCK;
}
export function createIdleRealtimeChannelState(
  status: RealtimeConnectionState = "disconnected",
): RealtimeChannelState {
  return {
    status,
    hasConnected: false,
    activeNow: 0,
    visitorsLast30m: 0,
    viewsLast30m: 0,
    snapshotActiveNow: null,
    events: [],
    points: [],
    visits: [],
  };
}
const EMPTY_REALTIME_CHANNEL_STATE = createIdleRealtimeChannelState();
export function getRealtimeChannelState(siteId?: string): RealtimeChannelState {
  if (!siteId) return createIdleRealtimeChannelState();
  const channel = channels.get(siteId);
  if (!channel) return createIdleRealtimeChannelState();
  return cloneState(channel.snapshot, true);
}
export function getRealtimeChannelSnapshot(
  siteId?: string,
): RealtimeChannelState {
  if (!siteId) return EMPTY_REALTIME_CHANNEL_STATE;
  return channels.get(siteId)?.snapshot ?? EMPTY_REALTIME_CHANNEL_STATE;
}
/** Retain the optional visit projection only while a detailed view is mounted. */
export function retainRealtimeVisitProjection(siteId: string): () => void {
  const lease = getOrCreateChannel(siteId).visitProjection;
  lease.consumers++;
  lease.projection ??= new RecentVisitProjection();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--lease.consumers === 0) {
      lease.projection = undefined;
      lease.blocks = undefined;
    }
  };
}

export function subscribeRealtimeChannel(
  siteId: string | undefined,
  listener: () => void,
): () => void {
  if (!siteId) return () => {};

  const channel = getOrCreateChannel(siteId);
  channel.subscribers.add(listener);
  return () => {
    channel.subscribers.delete(listener);
  };
}
/** Passive subscription: the existing site header owns the socket. */
export function subscribeRealtimeActivity(
  siteId: string,
  listener: ActivityListener,
  options?: { includePending?: boolean },
): () => void {
  const listeners =
    activityListeners.get(siteId) ?? new Map<ActivityListener, number>();
  activityListeners.set(siteId, listeners);
  const channel = channels.get(siteId);
  listeners.set(
    listener,
    options?.includePending ? 0 : (channel?.pendingEvents.length ?? 0),
  );
  if (channel?.state.hasConnected && channel.state.status !== "connected") {
    listener({ type: "gap" });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) activityListeners.delete(siteId);
  };
}

/** Share the existing site socket; synchronously subscribe before replaying
 * the retained snapshot so no event can fall into a handoff gap. */
export function beginObservedPostCut<T>(
  siteId: string,
  cut: number,
  projector: PostCutProjector<T>,
  onInvalid: () => void,
) {
  const projection = createPostCutProjection(siteId, cut, projector);
  const snapshot = getRealtimeChannelSnapshot(siteId);
  const channel = channels.get(siteId);
  let unsubscribe = () => {};
  let closed = false;
  const invalidate = () => {
    if (closed) return;
    closed = true;
    projection.invalidate();
    unsubscribe();
    onInvalid();
  };
  const observe = (event: RealtimeEvent, now: number) => {
    projection.observe(event, now);
    if (!projection.isValid()) invalidate();
  };
  if (
    (USE_REALTIME_MOCK && !USE_MOCK_OBSERVATION) ||
    !channel ||
    !hasPostCutCoverage(snapshot, cut) ||
    cut <= channel.records.latestExpiredAt
  ) {
    invalidate();
  } else {
    unsubscribe = subscribeRealtimeActivity(
      siteId,
      (update) => {
        if (update.type === "gap") {
          invalidate();
          return;
        }
        const now = Date.now();
        for (const event of update.events) {
          if (closed) break;
          observe(event, now);
        }
      },
      { includePending: true },
    );
    const now = Date.now();
    const seed = (event: RealtimeEvent) => {
      if (!closed) observe(event, now);
    };
    if (snapshot.eventCollection) snapshot.eventCollection.forEach(seed);
    else snapshot.events.forEach(seed);
    if (closed) unsubscribe();
  }
  return {
    read: projection.read,
    advance(now: number) {
      projection.advance(now);
      if (!projection.isValid()) invalidate();
    },
    dispose() {
      closed = true;
      unsubscribe();
      projection.invalidate();
    },
  };
}
/**
 * Internal P2 handoff. Starts observing before the caller requests its
 * baseline. Reuses the existing socket and consumes only the retained
 * snapshot plus subsequent batches, including already queued events.
 * It deliberately exposes an observed union, never a live guarantee.
 */
export function beginObservedOverviewViews(
  scope: ObservedViewsScope,
  onChange?: (result: ObservedViewsResult) => void,
) {
  const observeDuration =
    getRealtimeChannelSnapshot(scope.siteId).snapshotCoverage
      ?.durationFinalizationsV1 === true &&
    channels.get(scope.siteId)?.durationHandoff != null;
  const reducer = createObservedOverviewViews({ ...scope, observeDuration });
  let unsubscribe = () => {};
  let unsubscribeDuration = () => {};
  let previousResult = reducer.read();
  const mockTail = new Map<string, number>();
  const mockFacts = new Map<string, RealtimeEvent>();
  const capturedAtMs = Date.now();
  const notify = () => {
    const next = reducer.read();
    if (next !== previousResult) {
      previousResult = next;
      onChange?.(next);
    }
    if (next.phase === "invalid") {
      unsubscribe();
      unsubscribeDuration();
    }
  };

  if (reducer.read().phase !== "invalid") {
    const channel = channels.get(scope.siteId);
    const snapshot = getRealtimeChannelSnapshot(scope.siteId);
    const coverage = snapshot.snapshotCoverage;
    const retention = snapshot.retentionCoverage;
    const now = Date.now();
    if (
      (USE_REALTIME_MOCK && !USE_MOCK_OBSERVATION) ||
      snapshot.status !== "connected" ||
      snapshot.snapshotActiveNow === null ||
      !coverage ||
      !Number.isSafeInteger(coverage.fromMs) ||
      !Number.isSafeInteger(coverage.toMs) ||
      coverage.toMs < coverage.fromMs ||
      !channel ||
      scope.tailFromMs < coverage.fromMs ||
      scope.tailFromMs <= channel.records.latestExpiredAt ||
      (scope.fromMs < scope.tailFromMs &&
        (now - coverage.toMs > REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS ||
          coverage.pendingOlderVisitsComplete !== true)) ||
      coverage.toMs > now + REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS ||
      scope.endExclusiveMs - scope.tailFromMs > REALTIME_BASELINE_TAIL_MAX_MS ||
      scope.tailFromMs !==
        (scope.fromMs >= coverage.fromMs
          ? scope.fromMs
          : coverage.fromMs + REALTIME_BASELINE_SNAPSHOT_OVERLAP_MS) ||
      (!coverage.eventsComplete &&
        (coverage.eventPrefixAfterMs === undefined ||
          scope.tailFromMs <= coverage.eventPrefixAfterMs)) ||
      (retention && scope.tailFromMs <= retention.afterMs)
    ) {
      reducer.invalidate("gap");
    } else {
      // The snapshot read and listener registration are synchronous; no
      // socket callback can run between them in this JS realm.
      unsubscribe = subscribeRealtimeActivity(
        scope.siteId,
        (update) => {
          if (update.type === "gap") reducer.invalidate("gap");
          else reducer.observeBatch(update.events);
          notify();
        },
        { includePending: true },
      );
      if (observeDuration) {
        const listeners =
          durationListeners.get(scope.siteId) ??
          new Set<(fact: unknown) => void>();
        durationListeners.set(scope.siteId, listeners);
        const listener = (fact: unknown) => {
          reducer.observeDuration(fact);
          notify();
        };
        listeners.add(listener);
        for (const fact of channel.durationHandoff ?? []) listener(fact);
        unsubscribeDuration = () => {
          listeners.delete(listener);
          if (!listeners.size) durationListeners.delete(scope.siteId);
        };
      }
      const observeSnapshotPageview = (event: RealtimeEvent) => {
        if (
          event.eventKind === "pageview" &&
          typeof event.startedAt === "number" &&
          event.startedAt >= scope.tailFromMs
        ) {
          if (
            USE_MOCK_OBSERVATION &&
            event.startedAt < scope.endExclusiveMs &&
            event.visitId &&
            event.startedAt === event.eventAt
          ) {
            mockTail.set(event.visitId, event.startedAt);
            mockFacts.set(event.visitId, event);
          }
          reducer.observeBatch([event]);
        }
      };
      if (snapshot.eventCollection) {
        snapshot.eventCollection.forEach(observeSnapshotPageview);
      } else {
        snapshot.events.forEach(observeSnapshotPageview);
      }
      notify();
    }
  }
  notify();
  return {
    read: reducer.read,
    readTrend: reducer.readTrend,
    readIdentityTrend: reducer.readIdentityTrend,
    readDimensions: reducer.readDimensions,
    /** Demo history is weighted, not a real persisted identity set. Construct
     * a synthetic tail from the same socket snapshot, with weighted historical
     * scalar totals and only observed recent member identities. */
    createMockBaseline(
      views: number,
      template?: Pick<
        RealtimeViewsBaseline,
        "trend" | "trendCalendar" | "dimensions"
      >,
      summary?: Pick<OverviewData, "data" | "detail">,
    ): RealtimeViewsBaseline | null {
      if (
        !USE_MOCK_OBSERVATION ||
        !Number.isSafeInteger(views) ||
        views < mockTail.size ||
        mockTail.size > 5000
      )
        return null;
      const trend = template?.trend;
      const calendar = template?.trendCalendar;
      // The weighted historical mock and socket are independently sampled.
      // Reconcile rounded bucket totals and include the exact mock tail
      // minimum in each bucket, without inventing historical identity sets.
      let mockTrend: RealtimeViewsTrendBucket[] | undefined;
      if (trend?.length && trend.length <= 2000 && calendar) {
        const minimum = trend.map(
          ([start, end]) =>
            [...mockTail.values()].filter((at) => at >= start && at < end)
              .length,
        );
        const weights = trend.map((row, i) => Math.max(0, row[2] - minimum[i]));
        const totalWeight = weights.reduce((a, b) => a + b, 0);
        const remaining = views - mockTail.size;
        let allocated = 0,
          weightSoFar = 0;
        mockTrend = trend.map(([start, end], i) => {
          weightSoFar += weights[i];
          const next =
            i === trend.length - 1
              ? remaining
              : totalWeight
                ? Math.round((remaining * weightSoFar) / totalWeight)
                : 0;
          const count = minimum[i] + next - allocated;
          allocated = next;
          return [start, end, count] as const;
        });
      }
      const base: RealtimeViewsBaseline = {
        version: 1,
        siteId: scope.siteId,
        fromMs: scope.fromMs,
        tailFromMs: scope.tailFromMs,
        endExclusiveMs: scope.endExclusiveMs,
        capturedAtMs,
        historicalViews: views - mockTail.size,
        persistedTail: [...mockTail],
        ...(mockTrend && calendar
          ? { trend: mockTrend, trendCalendar: calendar }
          : {}),
        ...(template?.dimensions ? { dimensions: template.dimensions } : {}),
      };
      const projections = summary
        ? buildDemoOverviewProjections(base, summary, mockFacts)
        : {};
      const result = { ...base, ...projections };
      return new TextEncoder().encode(JSON.stringify(result)).byteLength <=
        512 * 1024
        ? result
        : base;
    },
    installBaseline(baseline: RealtimeViewsBaseline) {
      const installed = reducer.installBaseline(baseline);
      mockTail.clear();
      mockFacts.clear();
      notify();
      return installed;
    },
    advanceEnd(next: number) {
      reducer.advanceEnd(next);
      notify();
    },
    invalidate(
      reason: "scope" | "baseline" | "fact" | "budget" | "gap" | "disposed",
    ) {
      reducer.invalidate(reason);
      notify();
    },
    dispose() {
      unsubscribe();
      unsubscribeDuration();
      mockTail.clear();
      mockFacts.clear();
      reducer.dispose();
      notify();
    },
  };
}

function notifyActivity(
  channel: ChannelContext,
  update: RealtimeActivityUpdate,
) {
  const listeners = activityListeners.get(channel.siteId);
  if (!listeners) return;
  for (const [listener, skip] of listeners) {
    listeners.set(listener, 0);
    if (update.type === "events" && skip >= update.events.length) continue;
    const value =
      update.type === "events" && skip > 0
        ? { type: "events" as const, events: update.events.slice(skip) }
        : update;
    try {
      listener(value);
    } catch {
      // One consumer must not interrupt the socket.
    }
  }
}
export function acquireRealtimeChannel(siteId: string): () => void {
  if (!siteId) {
    return () => {
      // no-op
    };
  }

  const channel = getOrCreateChannel(siteId);
  if (channel.releaseTimer) {
    clearTimeout(channel.releaseTimer);
    channel.releaseTimer = null;
  }
  const wasIdle = channel.refCount === 0;
  channel.refCount += 1;
  if (wasIdle && !channel.running) {
    startChannel(channel);
  } else if (getRealtimeBroadcastCallbackCount() > 0) {
    publishChannelState(channel);
  }

  return () => {
    releaseRealtimeChannel(siteId);
  };
}
function getOrCreateChannel(siteId: string): ChannelContext {
  const existing = channels.get(siteId);
  if (existing) return existing;

  const context: ChannelContext = {
    siteId,
    refCount: 0,
    socket: null,
    reconnectTimer: null,
    cleanupTimer: null,
    heartbeatTimer: null,
    connectWatchdog: null,
    reconnectFailures: 0,
    state: createIdleRealtimeChannelState(),
    snapshot: EMPTY_REALTIME_CHANNEL_STATE,
    subscribers: new Set(),
    pendingEvents: [],
    durationHandoff: null,
    activeEventTimes: [],
    records: new RecentEventStore(),
    visitProjection: { consumers: 0 },
    eventFlushTimer: null,
    releaseTimer: null,
    running: false,
    lastSnapshotRefreshAttemptMs: null,
    pendingSnapshotRefresh: null,
  };
  channels.set(siteId, context);
  return context;
}
function releaseRealtimeChannel(siteId: string): void {
  const channel = channels.get(siteId);
  if (!channel) return;

  channel.refCount = Math.max(0, channel.refCount - 1);
  if (channel.refCount > 0) return;

  if (channel.releaseTimer) return;
  channel.releaseTimer = setTimeout(() => {
    channel.releaseTimer = null;
    if (channel.refCount > 0) return;
    stopChannel(channel);
    channels.delete(siteId);
  }, CHANNEL_IDLE_GRACE_MS);
}
function startChannel(channel: ChannelContext): void {
  channel.running = true;
  channel.reconnectFailures = 0;
  channel.state = createIdleRealtimeChannelState("connecting");
  channel.activeEventTimes = [];
  channel.records = new RecentEventStore();
  if (channel.visitProjection.consumers > 0)
    channel.visitProjection.projection = new RecentVisitProjection();
  publishChannelState(channel);

  connect(channel);
  channel.cleanupTimer = setInterval(() => {
    if (channel.refCount === 0) return;
    pruneExpiredChannelState(channel);
  }, RECORD_RECOMPUTE_INTERVAL_MS);
}
function finishSnapshotRefresh(channel: ChannelContext, ok: boolean) {
  const pending = channel.pendingSnapshotRefresh;
  if (!pending) return;
  channel.pendingSnapshotRefresh = null;
  clearTimeout(pending.timer);
  pending.resolve(ok);
}

/** Explicit action only. No channel acquisition, reconnect or network retry.
 * The existing snapshot replacement path invalidates old observation scopes. */
export function requestRealtimeSnapshotRefresh(
  siteId: string,
): Promise<boolean> {
  const channel = channels.get(siteId);
  const socket = channel?.socket;
  if (
    (USE_REALTIME_MOCK && !USE_MOCK_OBSERVATION) ||
    !channel ||
    channel.refCount <= 0 ||
    !channel.running ||
    channel.state.status !== "connected" ||
    !socket ||
    socket.readyState !== SOCKET_STATE.OPEN ||
    typeof socket.send !== "function"
  )
    return Promise.resolve(false);
  if (channel.pendingSnapshotRefresh)
    return channel.pendingSnapshotRefresh.promise;
  const now = Date.now(),
    previousTo = channel.state.snapshotCoverage?.toMs;
  if (
    typeof previousTo !== "number" ||
    !Number.isSafeInteger(previousTo) ||
    channel.state.snapshotActiveNow === null
  )
    return Promise.resolve(false);
  if (
    now >= previousTo &&
    now - previousTo < REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS
  )
    return Promise.resolve(true);
  if (
    now < previousTo ||
    (channel.lastSnapshotRefreshAttemptMs !== null &&
      now - channel.lastSnapshotRefreshAttemptMs <
        REALTIME_REFRESH_SNAPSHOT_INTERVAL_MS)
  )
    return Promise.resolve(false);
  channel.lastSnapshotRefreshAttemptMs = now;
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  const timer = setTimeout(
    () => finishSnapshotRefresh(channel, false),
    SNAPSHOT_REFRESH_TIMEOUT_MS,
  );
  channel.pendingSnapshotRefresh = { promise, resolve, timer, previousTo };
  try {
    socket.send(REALTIME_REFRESH_SNAPSHOT);
  } catch {
    finishSnapshotRefresh(channel, false);
  }
  return promise;
}
function stopChannel(channel: ChannelContext): void {
  finishSnapshotRefresh(channel, false);
  channel.visitProjection.projection = undefined;
  channel.visitProjection.blocks = undefined;
  if (activityListeners.has(channel.siteId))
    notifyActivity(channel, { type: "gap" });
  channel.running = false;
  if (channel.releaseTimer) {
    clearTimeout(channel.releaseTimer);
    channel.releaseTimer = null;
  }
  if (channel.reconnectTimer) {
    clearTimeout(channel.reconnectTimer);
    channel.reconnectTimer = null;
  }
  if (channel.cleanupTimer) {
    clearInterval(channel.cleanupTimer);
    channel.cleanupTimer = null;
  }
  stopHeartbeat(channel);
  if (channel.connectWatchdog) {
    clearTimeout(channel.connectWatchdog);
    channel.connectWatchdog = null;
  }
  if (channel.eventFlushTimer) {
    clearTimeout(channel.eventFlushTimer);
    channel.eventFlushTimer = null;
  }
  channel.pendingEvents = [];
  channel.durationHandoff = null;
  channel.activeEventTimes = [];
  if (
    channel.socket &&
    (channel.socket.readyState === SOCKET_STATE.OPEN ||
      channel.socket.readyState === SOCKET_STATE.CONNECTING)
  ) {
    channel.socket.close();
  }
  channel.socket = null;
}
function revokeChannelAuthorization(channel: ChannelContext): void {
  const socket = channel.socket;
  if (socket) {
    // No callbacks from this generation may publish again or schedule repair.
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    channel.socket = null;
  }
  stopChannel(channel);
  channel.state = createIdleRealtimeChannelState("failed");
  channel.activeEventTimes = [];
  channel.records = new RecentEventStore();
  publishChannelState(channel);
  if (socket) {
    try {
      socket.close(
        REALTIME_AUTHORIZATION_REVOKED_CLOSE_CODE,
        "Authorization changed",
      );
    } catch {
      /* Transport already closed. */
    }
  }
  if (channel.refCount === 0 && channels.get(channel.siteId) === channel)
    channels.delete(channel.siteId);
}
function connect(channel: ChannelContext): void {
  if (channel.refCount <= 0) return;

  channel.state.snapshotActiveNow = null;
  setChannelStatus(channel, "connecting");

  if (USE_REALTIME_MOCK) {
    import("@/lib/demo/realtime/socket").then(
      ({ createMockRealtimeSocket }) => {
        if (channel.refCount <= 0) return;
        channel.socket = createMockRealtimeSocket({
          siteId: channel.siteId,
          activeWindowMs: ACTIVE_WINDOW_MS,
          ...(USE_MOCK_OBSERVATION ? { observation: true } : {}),
        });
        attachSocketHandlers(channel);
      },
    );
  } else {
    channel.socket = new WebSocket(toRealtimeWsUrl(channel.siteId));
    attachSocketHandlers(channel);
  }
}
function attachSocketHandlers(channel: ChannelContext): void {
  if (!channel.socket) return;

  let hasOpened = false;

  channel.connectWatchdog = setTimeout(() => {
    if (channel.refCount <= 0) return;
    if (
      channel.socket &&
      channel.socket.readyState === SOCKET_STATE.CONNECTING
    ) {
      setChannelStatus(channel, "disconnected");
      channel.socket.close();
    }
  }, CONNECT_WATCHDOG_MS);

  channel.socket.onopen = () => {
    if (channel.connectWatchdog) {
      clearTimeout(channel.connectWatchdog);
      channel.connectWatchdog = null;
    }
    hasOpened = true;
    channel.reconnectFailures = 0;
    channel.state.hasConnected = true;
    setChannelStatus(channel, "connected");
    startHeartbeat(channel);
  };

  channel.socket.onmessage = (message) => {
    const payload = decodeRealtimeEnvelope(message.data);
    if (!payload) return;

    if (payload.type === REALTIME_AUTHORIZATION_REVOKED) {
      revokeChannelAuthorization(channel);
      return;
    }
    if (payload.type === "snapshot") {
      applySnapshot(channel, payload.data);
      publishChannelState(channel);
      const pending = channel.pendingSnapshotRefresh;
      if (pending) {
        const at = channel.state.snapshotCoverage?.toMs;
        finishSnapshotRefresh(
          channel,
          typeof at === "number" &&
            at > pending.previousTo &&
            channel.state.snapshotActiveNow !== null &&
            Date.now() - at < REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS &&
            at <= Date.now() + 1000,
        );
      }
      return;
    }

    if (payload.type === REALTIME_DURATION_FINALIZED) {
      // A finalization can arrive after snapshot delivery but before the
      // report subscribes. Bound that handoff; overflow disables only duration.
      const fact = decodeDurationFinalization(payload.data);
      if (channel.durationHandoff) {
        if (
          !fact ||
          channel.durationHandoff.length >= 5000 ||
          Date.now() - (channel.state.snapshotCoverage?.toMs ?? 0) >=
            REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS
        )
          channel.durationHandoff = null;
        else channel.durationHandoff.push(fact);
      }
      if (
        channel.state.status === "connected" &&
        channel.state.snapshotActiveNow !== null
      )
        for (const listener of durationListeners.get(channel.siteId) ?? [])
          try {
            listener(payload.data);
          } catch {
            /* isolated consumer */
          }
      return;
    }
    if (payload.type === "event") {
      applyEvent(channel, payload.data);
    }
  };

  channel.socket.onerror = () => {
    setChannelStatus(channel, "disconnected");
    channel.socket?.close();
  };

  channel.socket.onclose = (event) => {
    finishSnapshotRefresh(channel, false);
    if (event?.code === REALTIME_AUTHORIZATION_REVOKED_CLOSE_CODE) {
      revokeChannelAuthorization(channel);
      return;
    }
    if (channel.connectWatchdog) {
      clearTimeout(channel.connectWatchdog);
      channel.connectWatchdog = null;
    }
    stopHeartbeat(channel);
    channel.socket = null;
    if (channel.refCount <= 0) return;

    if (!hasOpened) {
      channel.reconnectFailures += 1;
    } else {
      channel.reconnectFailures = 0;
    }

    if (channel.reconnectFailures >= MAX_RECONNECT_ATTEMPTS) {
      setChannelStatus(channel, "failed");
      return;
    }

    setChannelStatus(channel, "disconnected");
    channel.reconnectTimer = setTimeout(() => {
      channel.reconnectTimer = null;
      connect(channel);
    }, RECONNECT_DELAY_MS);
  };
}
function startHeartbeat(channel: ChannelContext): void {
  stopHeartbeat(channel);
  channel.heartbeatTimer = setInterval(() => {
    const socket = channel.socket;
    if (
      channel.refCount <= 0 ||
      !socket ||
      socket.readyState !== SOCKET_STATE.OPEN ||
      typeof socket.send !== "function"
    ) {
      return;
    }
    try {
      socket.send(REALTIME_HEARTBEAT_MESSAGE);
    } catch {
      // The close/error handler owns reconnect state; a stale socket can race
      // this timer during teardown.
    }
  }, REALTIME_HEARTBEAT_INTERVAL_MS);
}
function stopHeartbeat(channel: ChannelContext): void {
  if (!channel.heartbeatTimer) return;
  clearInterval(channel.heartbeatTimer);
  channel.heartbeatTimer = null;
}
function applySnapshot(channel: ChannelContext, payload: unknown): void {
  const hadPending = channel.pendingEvents.length > 0;
  if (channel.eventFlushTimer) {
    clearTimeout(channel.eventFlushTimer);
    channel.eventFlushTimer = null;
  }
  channel.pendingEvents = [];
  channel.durationHandoff = null;
  channel.activeEventTimes = [];
  if (
    (hadPending || channel.state.snapshotActiveNow !== null) &&
    activityListeners.has(channel.siteId)
  ) {
    notifyActivity(channel, { type: "gap" });
  }
  const snapshot = normalizeRealtimeSnapshot(payload);
  channel.durationHandoff =
    snapshot.coverage?.durationFinalizationsV1 === true ? [] : null;
  const now = Date.now();
  const snapshotEvents = resolveSnapshotEvents(snapshot);

  let latestExpiredAt = -Infinity;
  const sorted = sortAndPruneEvents(snapshotEvents, now, (at) => {
    latestExpiredAt = Math.max(latestExpiredAt, at);
  });
  channel.state.retentionCoverage = undefined;
  const omittedAt = sorted[MAX_RETAINED_REALTIME_EVENTS]?.eventAt;
  channel.records = new RecentEventStore(
    sorted.length > MAX_RETAINED_REALTIME_EVENTS
      ? sorted.slice(0, MAX_RETAINED_REALTIME_EVENTS)
      : sorted,
    latestExpiredAt,
  );
  if (omittedAt !== undefined) noteRetentionBoundary(channel, omittedAt, now);
  if (channel.visitProjection.consumers > 0)
    channel.visitProjection.projection = new RecentVisitProjection();
  channel.state.snapshotActiveNow = snapshot.activeNow;
  channel.state.snapshotCoverage = snapshot.coverage;
  recomputeDerivedState(channel, now);
}
function applyEvent(channel: ChannelContext, payload: unknown): void {
  const event = normalizeRealtimeEvent(payload);
  if (!event) return;

  channel.pendingEvents.push(event);
  if (channel.eventFlushTimer) return;
  channel.eventFlushTimer = setTimeout(() => {
    channel.eventFlushTimer = null;
    flushPendingEvents(channel);
  }, EVENT_BATCH_INTERVAL_MS);
}
function flushPendingEvents(channel: ChannelContext): void {
  if (channel.pendingEvents.length === 0) return;
  const pendingEvents = channel.pendingEvents;
  channel.pendingEvents = [];
  const now = Date.now();
  channel.records.merge(pendingEvents, now);
  const omittedAt = channel.records.retainNewest(MAX_RETAINED_REALTIME_EVENTS);
  if (omittedAt !== undefined) noteRetentionBoundary(channel, omittedAt, now);
  recomputeDerivedState(channel, now);
  if (activityListeners.has(channel.siteId)) {
    if (
      channel.state.status === "connected" &&
      channel.state.snapshotActiveNow !== null
    ) {
      notifyActivity(channel, { type: "events", events: pendingEvents });
    } else {
      notifyActivity(channel, { type: "gap" });
    }
  }
  publishChannelState(channel);
}
function pruneExpiredChannelState(channel: ChannelContext): void {
  const now = Date.now();
  if (channel.records.prune(now)) {
    recomputeDerivedState(channel, now);
    publishChannelState(channel);
    return;
  }
  const times = channel.activeEventTimes;
  const activeCount = retainedPrefixLength(
    times,
    now - ACTIVE_WINDOW_MS,
    (time) => time,
  );
  if (activeCount === times.length) {
    if (updateRollingCoverage(channel, now)) publishChannelState(channel);
    return;
  }
  channel.activeEventTimes = times.slice(0, activeCount);
  channel.state.activeNow = activeCount;
  const points = channel.state.points;
  const pointCount = retainedPrefixLength(
    points,
    now - ACTIVE_WINDOW_MS,
    (point) => point.eventAt,
  );
  if (pointCount !== points.length)
    channel.state.points = points.slice(0, pointCount);
  updateRollingCoverage(channel, now);
  publishChannelState(channel);
}

function retainedPrefixLength<T>(
  values: readonly T[],
  cutoff: number,
  timestamp: (value: T) => number,
): number {
  if (values.length === 0 || timestamp(values[values.length - 1]) >= cutoff)
    return values.length;
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (timestamp(values[middle]) >= cutoff) low = middle + 1;
    else high = middle;
  }
  return low;
}

function noteRetentionBoundary(
  channel: ChannelContext,
  omittedAt: number,
  now: number,
): void {
  const previous = channel.state.retentionCoverage;
  const afterMs = Math.max(previous?.afterMs ?? -Infinity, omittedAt);
  if (!previous || previous.recentWindowComplete) {
    // A detailed view must not keep a stale full visit index when coverage falls.
    channel.visitProjection.projection = undefined;
    channel.visitProjection.blocks = undefined;
  }
  channel.state.retentionCoverage = {
    afterMs,
    presenceWindowComplete: now - ACTIVE_WINDOW_MS > afterMs,
    recentWindowComplete: now - RECORD_WINDOW_MS > afterMs,
  };
}

function updateLocalRetentionCoverage(
  channel: ChannelContext,
  now: number,
): boolean {
  const retention = channel.state.retentionCoverage;
  if (
    !retention ||
    channel.state.status !== "connected" ||
    channel.state.snapshotActiveNow === null
  )
    return false;
  const presenceWindowComplete = now - ACTIVE_WINDOW_MS > retention.afterMs;
  const recentWindowComplete = now - RECORD_WINDOW_MS > retention.afterMs;
  if (
    retention.presenceWindowComplete === presenceWindowComplete &&
    retention.recentWindowComplete === recentWindowComplete
  )
    return false;
  channel.state.retentionCoverage = {
    ...retention,
    presenceWindowComplete,
    recentWindowComplete,
  };
  return true;
}

function updateRollingCoverage(channel: ChannelContext, now: number): boolean {
  const retentionChanged = updateLocalRetentionCoverage(channel, now);
  const coverage = channel.state.snapshotCoverage;
  if (
    !coverage ||
    coverage.eventPrefixAfterMs === undefined ||
    channel.state.status !== "connected" ||
    channel.state.snapshotActiveNow === null
  )
    return retentionChanged;
  const presenceWindowComplete =
    now - ACTIVE_WINDOW_MS > coverage.eventPrefixAfterMs;
  const recentWindowComplete =
    now - RECORD_WINDOW_MS > coverage.eventPrefixAfterMs;
  if (
    coverage.presenceWindowComplete === presenceWindowComplete &&
    coverage.recentWindowComplete === recentWindowComplete
  )
    return retentionChanged;
  channel.state.snapshotCoverage = {
    ...coverage,
    presenceWindowComplete,
    recentWindowComplete,
  };
  return true;
}

function recomputeDerivedState(channel: ChannelContext, now: number): void {
  updateRollingCoverage(channel, now);
  const derived = buildPresenceState(channel.records.snapshot(), now);
  channel.activeEventTimes = derived.activeEventTimes;
  channel.state.activeNow = derived.activeNow;
  channel.state.visitorsLast30m = channel.records.counters.visitorCount;
  channel.state.viewsLast30m = channel.records.counters.views;
  channel.state.points = derived.points;
}
function setChannelStatus(
  channel: ChannelContext,
  status: RealtimeConnectionState,
): void {
  if (
    channel.state.status === "connected" &&
    status !== "connected" &&
    activityListeners.has(channel.siteId)
  ) {
    notifyActivity(channel, { type: "gap" });
  }
  if (status !== "connected") finishSnapshotRefresh(channel, false);
  channel.state.status = status;
  publishChannelState(channel);
}
function publishChannelState(channel: ChannelContext): void {
  const blocks = channel.records.snapshot();
  const lease = channel.visitProjection;
  if (lease.consumers > 0) {
    lease.projection ??= new RecentVisitProjection();
    lease.blocks = blocks;
  }
  channel.snapshot = createPublishedSnapshot(channel.state, blocks, lease);
  for (const subscriber of channel.subscribers) {
    try {
      subscriber();
    } catch {
      // Keep one subscriber from interrupting the realtime channel.
    }
  }

  if (getRealtimeBroadcastCallbackCount() > 0) {
    void broadcastRealtimeMessage({
      siteId: channel.siteId,
      state: cloneState(channel.snapshot, true),
    });
  }
}
/**
 * Capture one immutable publication. Summary subscribers never read the
 * collection properties; full realtime consumers materialize each at most once.
 * The source arrays are replaced, never mutated, by subsequent channel updates.
 */
function createPublishedSnapshot(
  state: Omit<RealtimeChannelState, "events" | "visits">,
  sourceBlocks: EventBlocks,
  lease?: VisitProjectionLease,
): RealtimeChannelState {
  const sourcePoints = state.points;
  let events: RealtimeEvent[] | undefined;
  let points: RealtimeVisitorPoint[] | undefined;
  let visits: RealtimeVisit[] | undefined;
  return {
    status: state.status,
    hasConnected: state.hasConnected,
    activeNow: state.activeNow,
    visitorsLast30m: state.visitorsLast30m,
    viewsLast30m: state.viewsLast30m,
    snapshotActiveNow: state.snapshotActiveNow,
    ...(state.snapshotCoverage
      ? { snapshotCoverage: state.snapshotCoverage }
      : {}),
    ...(state.retentionCoverage
      ? { retentionCoverage: state.retentionCoverage }
      : {}),
    get events() {
      return (events ??= flattenEventBlocks(sourceBlocks));
    },
    get eventCollection() {
      return getEventCollection(sourceBlocks);
    },
    get points() {
      return (points ??= [...sourcePoints]);
    },
    get visits() {
      return (visits ??=
        lease?.blocks === sourceBlocks && lease.projection
          ? lease.projection.read(sourceBlocks)
          : materializeVisits(sourceBlocks));
    },
  };
}

function cloneState(
  state: RealtimeChannelState,
  copyCollections = false,
): RealtimeChannelState {
  return {
    status: state.status,
    hasConnected: state.hasConnected,
    activeNow: state.activeNow,
    visitorsLast30m: state.visitorsLast30m,
    viewsLast30m: state.viewsLast30m,
    snapshotActiveNow: state.snapshotActiveNow,
    ...(state.snapshotCoverage
      ? { snapshotCoverage: state.snapshotCoverage }
      : {}),
    ...(state.retentionCoverage
      ? { retentionCoverage: state.retentionCoverage }
      : {}),
    events: copyCollections ? [...state.events] : state.events,
    points: copyCollections ? [...state.points] : state.points,
    visits: copyCollections ? [...state.visits] : state.visits,
  };
}
function resolveSnapshotEvents(snapshot: RealtimeSnapshot): RealtimeEvent[] {
  if (snapshot.events.length > 0) {
    return snapshot.events;
  }

  // An explicit event collection is authoritative, even when empty. Only
  // legacy snapshots without coverage may use synthetic compatibility visits.
  if (snapshot.coverage) return [];

  if (snapshot.visits.length > 0) {
    return snapshot.visits.map((visit) => ({
      id: `snapshot:${visit.visitId}:${visit.lastActivityAt}`,
      eventType: "visit",
      eventKind: "pageview",
      eventAt: visit.lastActivityAt,
      visitId: visit.visitId,
      sessionId: visit.sessionId,
      pathname: visit.pathname,
      hash: visit.hash,
      title: visit.title,
      hostname: visit.hostname,
      referrerUrl: visit.referrerUrl,
      referrerHost: visit.referrerHost,
      visitorId: visit.visitorId,
      country: visit.country,
      region: visit.region,
      regionCode: visit.regionCode,
      city: visit.city,
      continent: visit.continent,
      timezone: visit.timezone,
      organization: visit.organization,
      siteId: visit.siteId,
      queryString: visit.queryString,
      utmSource: visit.utmSource,
      utmMedium: visit.utmMedium,
      utmCampaign: visit.utmCampaign,
      utmTerm: visit.utmTerm,
      utmContent: visit.utmContent,
      userId: visit.userId,
      userName: visit.userName,
      isEU: visit.isEU,
      postalCode: visit.postalCode,
      metroCode: visit.metroCode,
      browserVersion: visit.browserVersion,
      os: visit.os,
      browser: visit.browser,
      osVersion: visit.osVersion,
      deviceType: visit.deviceType,
      language: visit.language,
      screenSize: visit.screenSize,
      screenWidth: visit.screenWidth,
      screenHeight: visit.screenHeight,
      latitude: visit.latitude,
      longitude: visit.longitude,
    }));
  }

  return snapshot.points.map((point) => ({
    id: `snapshot-point:${point.visitorId}:${point.eventAt}`,
    eventType: "visit",
    eventKind: "pageview",
    eventAt: point.eventAt,
    visitId: "",
    sessionId: "",
    pathname: "/",
    hash: "",
    title: "",
    hostname: "",
    referrerUrl: "",
    referrerHost: "",
    visitorId: point.visitorId,
    country: point.country,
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
    latitude: point.latitude,
    longitude: point.longitude,
  }));
}
/** Exact counts over the deduplicated 30-minute record window. */
class RecentActivityCounters {
  private readonly visitors = new Map<string, number>();
  views = 0;

  get visitorCount(): number {
    return this.visitors.size;
  }

  add(event: RealtimeEvent): void {
    this.apply(event, 1);
  }

  remove(event: RealtimeEvent): void {
    this.apply(event, -1);
  }

  private apply(event: RealtimeEvent, delta: 1 | -1): void {
    const kind =
      event.eventKind ?? normalizeRealtimeEventKind(undefined, event.eventType);
    if (kind === "visibility" || kind === "identify") return;
    if (kind === "pageview") this.views += delta;
    if (!event.visitorId) return;
    const count = (this.visitors.get(event.visitorId) ?? 0) + delta;
    if (count === 0) this.visitors.delete(event.visitorId);
    else this.visitors.set(event.visitorId, count);
  }
}

function buildPresenceState(
  blocks: EventBlocks,
  now: number,
): Pick<RealtimeChannelState, "activeNow" | "points"> & {
  activeEventTimes: number[];
} {
  const activeCutoff = now - ACTIVE_WINDOW_MS;
  const seenVisitors = new Set<string>();
  const latestVisitVisibility = new Map<string, "hidden" | "visible">();
  const points: RealtimeVisitorPoint[] = [];
  const activeEventTimes: number[] = [];

  // Sorted blocks guarantee that the first eligible record is the latest
  // for this visitor. A leave consumes the visitor without making it active.
  // Older visibility records cannot affect a newer eligible activity.
  presence: for (const block of blocks) {
    for (const event of block) {
      if (event.eventAt < activeCutoff) break presence;
      const eventKind =
        event.eventKind ??
        normalizeRealtimeEventKind(undefined, event.eventType);
      if (eventKind === "visibility") {
        if (event.visitId && !latestVisitVisibility.has(event.visitId)) {
          latestVisitVisibility.set(
            event.visitId,
            event.visibilityState === "visible" ? "visible" : "hidden",
          );
        }
        continue;
      }
      if (eventKind === "identify") continue;
      if (
        !event.visitorId ||
        event.status === "hidden_pending" ||
        latestVisitVisibility.get(event.visitId) === "hidden" ||
        seenVisitors.has(event.visitorId)
      ) {
        continue;
      }
      seenVisitors.add(event.visitorId);
      if (eventKind === "leave") continue;
      activeEventTimes.push(event.eventAt);
      if (
        points.length >= MAX_RENDERABLE_POINTS ||
        !isValidCoordinate(event.latitude, event.longitude)
      )
        continue;
      points.push({
        visitorId: event.visitorId,
        eventAt: event.eventAt,
        latitude: Number(event.latitude),
        longitude: Number(event.longitude),
        country: event.country,
      });
    }
  }

  return {
    activeNow: activeEventTimes.length,
    activeEventTimes,
    points,
  };
}
function materializeVisits(blocks: EventBlocks): RealtimeVisit[] {
  const visitsById = new Map<string, RealtimeVisit>();
  const identityPatches = new Map<
    string,
    Pick<RealtimeEvent, "userId" | "userName">
  >();
  for (const block of blocks) {
    for (const event of block) {
      const eventKind =
        event.eventKind ??
        normalizeRealtimeEventKind(undefined, event.eventType);
      if (eventKind === "visibility") continue;
      if (eventKind === "identify") {
        if (event.visitId && !identityPatches.has(event.visitId)) {
          identityPatches.set(event.visitId, {
            userId: event.userId,
            userName: event.userName,
          });
        }
        continue;
      }
      upsertRecentVisit(visitsById, event);
    }
  }
  for (const [visitId, identity] of identityPatches) {
    const visit = visitsById.get(visitId);
    if (!visit) continue;
    visit.userId = identity.userId;
    visit.userName = identity.userName;
  }
  return Array.from(visitsById.values());
}

interface VisitProjectionLease {
  consumers: number;
  projection?: RecentVisitProjection;
  blocks?: EventBlocks;
}
interface VisitProjectionEntry {
  events: RealtimeEvent | RealtimeEvent[];
  head?: RealtimeEvent;
  visit?: RealtimeVisit;
}

function eventBlockKey(event: RealtimeEvent): number {
  return Math.floor(event.eventAt / EVENT_BLOCK_MS);
}

function visitProjectionKind(event: RealtimeEvent): RealtimeEventKind {
  return (
    event.eventKind ?? normalizeRealtimeEventKind(undefined, event.eventType)
  );
}

/** The optional detailed-view index never mutates a published visit.
 * A changed block contributes only affected visit identities, and identical
 * event sequences reuse the previous object. Output ordering follows the
 * first non-identify record in the canonical event stream, including ties.
 */
class RecentVisitProjection {
  private blocks = new Map<number, readonly RealtimeEvent[]>();
  private entries = new Map<string, VisitProjectionEntry>();
  private rowsByBlock = new Map<number, RealtimeVisit[]>();
  private previous: EventBlocks | undefined;
  private result: RealtimeVisit[] = [];

  private initialize(blocks: EventBlocks): RealtimeVisit[] {
    const visits = new Map<string, RealtimeVisit>();
    const identities = new Map<string, RealtimeEvent>();
    for (const block of blocks) {
      if (block.length === 0) continue;
      const key = eventBlockKey(block[0]);
      this.blocks.set(key, block);
      const rows: RealtimeVisit[] = [];
      for (const event of block) {
        const kind = visitProjectionKind(event);
        const id = event.visitId;
        if (!id || kind === "visibility") continue;
        let entry = this.entries.get(id);
        if (!entry) {
          entry = { events: event };
          this.entries.set(id, entry);
        } else if (Array.isArray(entry.events)) {
          entry.events.push(event);
        } else {
          entry.events = [entry.events, event];
        }
        if (kind === "identify") {
          if (!identities.has(id)) identities.set(id, event);
          continue;
        }
        upsertRecentVisit(visits, event);
        if (!entry.head) {
          entry.head = event;
          entry.visit = visits.get(id)!;
          rows.push(entry.visit);
        }
      }
      this.rowsByBlock.set(key, rows);
    }
    for (const [id, identity] of identities) {
      const visit = visits.get(id);
      if (visit) {
        visit.userId = identity.userId;
        visit.userName = identity.userName;
      }
    }
    this.previous = blocks;
    return (this.result = Array.from(visits.values()));
  }

  read(blocks: EventBlocks): RealtimeVisit[] {
    if (this.previous === blocks) return this.result;
    if (!this.previous) return this.initialize(blocks);
    const next = new Map<number, readonly RealtimeEvent[]>();
    for (const block of blocks) {
      if (block.length) next.set(eventBlockKey(block[0]), block);
    }
    const changed = new Set<number>();
    for (const [key, block] of this.blocks)
      if (next.get(key) !== block) changed.add(key);
    for (const [key, block] of next)
      if (this.blocks.get(key) !== block) changed.add(key);
    const dirty = new Map<string, RealtimeEvent[]>();
    for (const key of changed) {
      for (const event of this.blocks.get(key) ?? []) {
        if (
          event.visitId &&
          visitProjectionKind(event) !== "visibility" &&
          !dirty.has(event.visitId)
        )
          dirty.set(event.visitId, []);
      }
      for (const event of next.get(key) ?? []) {
        if (!event.visitId || visitProjectionKind(event) === "visibility")
          continue;
        let events = dirty.get(event.visitId);
        if (!events) {
          events = [];
          dirty.set(event.visitId, events);
        }
        events.push(event);
      }
    }
    const invalidated = new Set(changed);
    // Reuse the temporary map for each single-visit reduction.
    const scratch = new Map<string, RealtimeVisit>();
    for (const [id, incoming] of dirty) {
      const old = this.entries.get(id);
      const previous = old?.events;
      // Most visits have one record. Keep that record directly instead of
      // allocating and retaining a per-visit array.
      if (
        previous &&
        !Array.isArray(previous) &&
        incoming.length === 1 &&
        incoming[0] === previous
      )
        continue;
      const events = Array.isArray(previous)
        ? previous
            .filter((event) => !changed.has(eventBlockKey(event)))
            .concat(incoming)
        : previous && !changed.has(eventBlockKey(previous))
          ? [previous, ...incoming]
          : incoming;
      if (events.length > 1) events.sort(compareRealtimeEventsDesc);
      if (
        Array.isArray(previous) &&
        previous.length === events.length &&
        previous.every((event, index) => event === events[index])
      )
        continue;
      if (old?.head) invalidated.add(eventBlockKey(old.head));
      if (events.length === 0) {
        this.entries.delete(id);
        continue;
      }
      let head: RealtimeEvent | undefined;
      let identity: RealtimeEvent | undefined;
      for (const event of events) {
        if (visitProjectionKind(event) === "identify") {
          identity ??= event;
          continue;
        }
        head ??= event;
        upsertRecentVisit(scratch, event);
      }
      const visit = scratch.get(id);
      scratch.delete(id);
      if (visit && identity) {
        visit.userId = identity.userId;
        visit.userName = identity.userName;
      }
      if (head) invalidated.add(eventBlockKey(head));
      this.entries.set(id, {
        events: events.length === 1 ? events[0] : events,
        head,
        visit,
      });
    }

    for (const key of invalidated) {
      const block = next.get(key);
      if (!block) {
        this.rowsByBlock.delete(key);
        continue;
      }
      const rows: RealtimeVisit[] = [];
      for (const event of block) {
        const entry = this.entries.get(event.visitId);
        if (entry?.head === event && entry.visit) rows.push(entry.visit);
      }
      this.rowsByBlock.set(key, rows);
    }
    this.blocks = next;
    this.previous = blocks;
    let length = 0;
    for (const key of next.keys())
      length += this.rowsByBlock.get(key)?.length ?? 0;
    const result = new Array<RealtimeVisit>(length);
    let cursor = 0;
    for (const key of next.keys()) {
      for (const visit of this.rowsByBlock.get(key) ?? [])
        result[cursor++] = visit;
    }
    return (this.result = result);
  }
}

/**
 * Online counts at minute boundaries use the same newest-first visibility,
 * identity and leave rules as the current presence projection. Each event
 * only contributes to the sample windows that can contain it, without
 * flattening a block-backed event collection or rescanning it per minute.
 */
export function buildRealtimeOnlineSeries(
  events: RealtimeEventCollection,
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
      Math.floor((event.eventAt + ACTIVE_WINDOW_MS - start) / minute),
    );
    const kind = resolveRealtimeEventKind(event);
    if (kind === "identify") return;
    for (let index = first; index <= last; index++) {
      const bucket = buckets[index]!;
      if (
        event.eventAt > bucket.at ||
        event.eventAt < bucket.at - ACTIVE_WINDOW_MS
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

function upsertRecentVisit(
  visitsById: Map<string, RealtimeVisit>,
  event: RealtimeEvent,
): void {
  if (!event.visitId) return;

  const previous = visitsById.get(event.visitId);
  if (!previous) {
    visitsById.set(event.visitId, {
      visitId: event.visitId,
      visitorId: event.visitorId,
      sessionId: event.sessionId,
      startedAt: event.startedAt ?? event.eventAt,
      lastActivityAt: event.eventAt,
      pathname: event.pathname,
      hash: event.hash,
      title: event.title,
      hostname: event.hostname,
      referrerUrl: event.referrerUrl,
      referrerHost: event.referrerHost,
      country: event.country,
      region: event.region,
      regionCode: event.regionCode,
      city: event.city,
      continent: event.continent,
      timezone: event.timezone,
      organization: event.organization,
      siteId: event.siteId,
      queryString: event.queryString,
      utmSource: event.utmSource,
      utmMedium: event.utmMedium,
      utmCampaign: event.utmCampaign,
      utmTerm: event.utmTerm,
      utmContent: event.utmContent,
      userId: event.userId,
      userName: event.userName,
      isEU: event.isEU,
      postalCode: event.postalCode,
      metroCode: event.metroCode,
      browserVersion: event.browserVersion,
      os: event.os,
      browser: event.browser,
      osVersion: event.osVersion,
      deviceType: event.deviceType,
      language: event.language,
      screenSize: event.screenSize,
      screenWidth: event.screenWidth,
      screenHeight: event.screenHeight,
      status: event.status,
      hiddenAt: event.hiddenAt,
      endedAt: event.endedAt,
      finalizedAt: event.finalizedAt,
      durationMs: event.durationMs,
      durationSource: event.durationSource,
      exitReason: event.exitReason,
      performance: event.performance,
      latitude: event.latitude,
      longitude: event.longitude,
    });
    return;
  }

  previous.startedAt = Math.min(previous.startedAt, event.eventAt);
  previous.lastActivityAt = Math.max(previous.lastActivityAt, event.eventAt);
  previous.visitorId ||= event.visitorId;
  previous.sessionId ||= event.sessionId;
  previous.pathname ||= event.pathname;
  previous.hash ||= event.hash;
  previous.title ||= event.title;
  previous.hostname ||= event.hostname;
  previous.referrerUrl ||= event.referrerUrl;
  previous.referrerHost ||= event.referrerHost;
  previous.country ||= event.country;
  previous.region ||= event.region;
  previous.regionCode ||= event.regionCode;
  previous.city ||= event.city;
  previous.continent ||= event.continent;
  previous.timezone ||= event.timezone;
  previous.organization ||= event.organization;
  previous.siteId ||= event.siteId;
  previous.queryString ||= event.queryString;
  previous.utmSource ||= event.utmSource;
  previous.utmMedium ||= event.utmMedium;
  previous.utmCampaign ||= event.utmCampaign;
  previous.utmTerm ||= event.utmTerm;
  previous.utmContent ||= event.utmContent;
  previous.userId ||= event.userId;
  previous.userName ||= event.userName;
  previous.postalCode ||= event.postalCode;
  previous.metroCode ||= event.metroCode;
  previous.browserVersion ||= event.browserVersion;
  previous.os ||= event.os;
  previous.browser ||= event.browser;
  previous.osVersion ||= event.osVersion;
  previous.deviceType ||= event.deviceType;
  previous.language ||= event.language;
  previous.screenSize ||= event.screenSize;
  previous.screenWidth ??= event.screenWidth;
  previous.screenHeight ??= event.screenHeight;
  previous.latitude ??= event.latitude;
  previous.longitude ??= event.longitude;
}
function sortAndPruneEvents(
  events: RealtimeEvent[],
  now = Date.now(),
  onExpired?: (at: number) => void,
): RealtimeEvent[] {
  const cutoff = now - RECORD_WINDOW_MS;
  const deduped = new Map<string, RealtimeEvent>();
  let changed = false;

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event.id) {
      changed = true;
      continue;
    }
    if (!Number.isFinite(event.eventAt) || event.eventAt < cutoff) {
      if (Number.isFinite(event.eventAt)) onExpired?.(event.eventAt);
      changed = true;
      continue;
    }
    if (index > 0 && compareRealtimeEventsDesc(events[index - 1], event) > 0) {
      changed = true;
    }

    const existing = deduped.get(event.id);
    if (!existing) {
      deduped.set(event.id, event);
      continue;
    }

    changed = true;
    if (compareRealtimeEventsDesc(event, existing) < 0) {
      deduped.set(event.id, event);
    }
  }

  if (!changed && deduped.size === events.length) return events;

  return Array.from(deduped.values()).sort(compareRealtimeEventsDesc);
}
const EVENT_BLOCK_MS = 10_000;
type EventBlocks = readonly (readonly RealtimeEvent[])[];

const eventCollections = new WeakMap<EventBlocks, RealtimeEventCollection>();
function getEventCollection(blocks: EventBlocks): RealtimeEventCollection {
  let collection = eventCollections.get(blocks);
  if (!collection) {
    collection = createEventCollection(blocks);
    eventCollections.set(blocks, collection);
  }
  return collection;
}

/** Read a stable generation without copying its full event array. */
function createEventCollection(blocks: EventBlocks): RealtimeEventCollection {
  let length = 0;
  for (const block of blocks) length += block.length;
  const normalizeIndex = (index: number) => {
    const integer = Math.trunc(index) || 0;
    return integer < 0
      ? Math.max(0, length + integer)
      : Math.min(length, integer);
  };
  return {
    length,
    slice(start, end = length) {
      const from = normalizeIndex(start);
      const to = normalizeIndex(end);
      if (to <= from) return [];
      const result: RealtimeEvent[] = [];
      let offset = 0;
      for (const block of blocks) {
        const blockEnd = offset + block.length;
        if (blockEnd > from) {
          const first = Math.max(0, from - offset);
          const last = Math.min(block.length, to - offset);
          for (let i = first; i < last; i++) result.push(block[i]);
        }
        if (blockEnd >= to) break;
        offset = blockEnd;
      }
      return result;
    },
    find(predicate) {
      for (const block of blocks) {
        for (const event of block) if (predicate(event)) return event;
      }
      return undefined;
    },
    forEach(callback) {
      for (const block of blocks) {
        for (const event of block) callback(event);
      }
    },
    forEachBlock(callback) {
      for (const block of blocks) callback(block);
    },
  };
}

function flattenEventBlocks(blocks: EventBlocks): RealtimeEvent[] {
  let length = 0;
  for (const block of blocks) length += block.length;
  const events = new Array<RealtimeEvent>(length);
  let index = 0;
  for (const block of blocks) {
    for (const event of block) events[index++] = event;
  }
  return events;
}

interface EventBlockUpdate {
  remove: Set<string>;
  insert: RealtimeEvent[];
}

/**
 * ID lookup plus immutable time blocks. Only modified blocks are copied.
 * Published snapshots keep the block references from their own generation.
 * Within equal timestamps, incoming identities precede untouched ones, as in
 * the original stable sort of [next, ...previous].
 */
class RecentEventStore {
  readonly counters = new RecentActivityCounters();
  private readonly byId = new Map<string, RealtimeEvent>();
  private readonly blocks = new Map<number, RealtimeEvent[]>();
  private publishedBlocks: EventBlocks | undefined;

  // Record actual omissions, not merely the moving time cutoff. An observer
  // must not claim a historical tail after these facts have been discarded.
  private expiredAt: number;
  get latestExpiredAt(): number {
    return this.expiredAt;
  }
  constructor(
    sortedEvents: readonly RealtimeEvent[] = [],
    latestExpiredAt = -Infinity,
  ) {
    this.expiredAt = latestExpiredAt;
    for (const event of sortedEvents) {
      const key = this.blockKey(event);
      let block = this.blocks.get(key);
      if (!block) {
        block = [];
        this.blocks.set(key, block);
      }
      block.push(event);
      this.byId.set(event.id, event);
      this.counters.add(event);
    }
  }

  private blockKey(event: RealtimeEvent): number {
    return Math.floor(event.eventAt / EVENT_BLOCK_MS);
  }

  snapshot(): EventBlocks {
    return (this.publishedBlocks ??= Array.from(this.blocks.keys())
      .sort((left, right) => right - left)
      .map((key) => this.blocks.get(key)!));
  }

  prune(now: number): boolean {
    const cutoff = now - RECORD_WINDOW_MS;
    const cutoffBlock = Math.floor(cutoff / EVENT_BLOCK_MS);
    let changed = false;
    for (const [key, block] of this.blocks) {
      if (key > cutoffBlock) continue;
      const retained =
        key < cutoffBlock
          ? 0
          : retainedPrefixLength(block, cutoff, (event) => event.eventAt);
      if (retained === block.length) continue;
      this.expiredAt = Math.max(this.expiredAt, block[retained].eventAt);
      for (let index = retained; index < block.length; index++) {
        const event = block[index];
        this.byId.delete(event.id);
        this.counters.remove(event);
      }
      if (retained === 0) this.blocks.delete(key);
      else this.blocks.set(key, block.slice(0, retained));
      changed = true;
    }
    if (changed) this.publishedBlocks = undefined;
    return changed;
  }

  /** Drop the oldest facts after deduplication, without mutating old snapshots. */
  retainNewest(limit: number): number | undefined {
    let excess = this.byId.size - limit;
    if (excess <= 0) return undefined;
    let newestOmitted: number | undefined;
    const blocks = this.snapshot();
    for (let i = blocks.length - 1; i >= 0 && excess > 0; i--) {
      const block = blocks[i];
      const retained = Math.max(0, block.length - excess);
      for (let j = retained; j < block.length; j++) {
        const event = block[j];
        this.byId.delete(event.id);
        this.counters.remove(event);
      }
      newestOmitted = block[retained].eventAt;
      const key = this.blockKey(block[0]);
      if (retained === 0) this.blocks.delete(key);
      else this.blocks.set(key, block.slice(0, retained));
      excess -= block.length - retained;
    }
    this.publishedBlocks = undefined;
    return newestOmitted;
  }

  merge(next: readonly RealtimeEvent[], now: number): void {
    this.prune(now);
    const cutoff = now - RECORD_WINDOW_MS;
    const touched = new Map<string, RealtimeEvent>();
    for (const event of next) {
      if (
        !event.id ||
        !Number.isFinite(event.eventAt) ||
        event.eventAt < cutoff
      ) {
        if (Number.isFinite(event.eventAt) && event.eventAt < cutoff)
          this.expiredAt = Math.max(this.expiredAt, event.eventAt);
        continue;
      }
      const existing = touched.get(event.id);
      if (!existing || compareRealtimeEventsDesc(event, existing) < 0)
        touched.set(event.id, event);
    }
    if (touched.size === 0) return;

    const updates = new Map<number, EventBlockUpdate>();
    const getUpdate = (key: number): EventBlockUpdate => {
      let update = updates.get(key);
      if (!update) {
        update = { remove: new Set(), insert: [] };
        updates.set(key, update);
      }
      return update;
    };
    for (const [id, incoming] of touched) {
      const old = this.byId.get(id);
      const winner =
        old && compareRealtimeEventsDesc(old, incoming) < 0 ? old : incoming;
      if (old) getUpdate(this.blockKey(old)).remove.add(id);
      if (old !== winner) {
        if (old) this.counters.remove(old);
        this.counters.add(winner);
        this.byId.set(id, winner);
      }
      getUpdate(this.blockKey(winner)).insert.push(winner);
    }

    for (const [key, update] of updates) {
      const old = this.blocks.get(key) ?? [];
      const incoming = update.insert.sort(compareRealtimeEventsDesc);
      const merged: RealtimeEvent[] = [];
      let cursor = 0;
      for (const event of old) {
        if (update.remove.has(event.id)) continue;
        while (
          cursor < incoming.length &&
          compareRealtimeEventsDesc(incoming[cursor], event) <= 0
        ) {
          merged.push(incoming[cursor++]);
        }
        merged.push(event);
      }
      while (cursor < incoming.length) merged.push(incoming[cursor++]);
      if (merged.length === 0) this.blocks.delete(key);
      else this.blocks.set(key, merged);
    }
    this.publishedBlocks = undefined;
  }
}
function compareRealtimeEventsDesc(
  left: Pick<RealtimeEvent, "eventAt" | "eventType" | "eventKind">,
  right: Pick<RealtimeEvent, "eventAt" | "eventType" | "eventKind">,
): number {
  if (right.eventAt !== left.eventAt) {
    return right.eventAt - left.eventAt;
  }
  return realtimeEventPriority(right) - realtimeEventPriority(left);
}
function realtimeEventPriority(
  event: Pick<RealtimeEvent, "eventType" | "eventKind">,
): number {
  return resolveRealtimeEventKind(event) === "leave" ? 0 : 1;
}
function normalizeRealtimeEvent(payload: unknown): RealtimeEvent | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const eventAt = Number(record.eventAt ?? record.event_at ?? Date.now());
  const visitorId = String(record.visitorId ?? record.visitor_id ?? "");
  const id = String(record.id ?? `${eventAt}-${visitorId}`);
  const latitude = normalizeCoordinate(record.latitude, -90, 90);
  const longitude = normalizeCoordinate(record.longitude, -180, 180);
  const eventType = String(record.eventType ?? record.event_type ?? "");
  const eventKind = normalizeRealtimeEventKind(record.eventKind, eventType);
  const screenSize = normalizeScreenSize(
    record.screenSize ?? record.screen_size,
    record.screenWidth ?? record.screen_width,
    record.screenHeight ?? record.screen_height,
  );

  return {
    id,
    eventType,
    eventKind,
    eventAt: Number.isFinite(eventAt) ? eventAt : Date.now(),
    siteId: String(record.siteId ?? record.site_id ?? ""),
    traceId: String(record.traceId ?? record.trace_id ?? ""),
    receivedAt: normalizeNullableNumber(
      record.receivedAt ?? record.received_at,
    ),
    sequence: normalizeNullableNumber(record.sequence),
    eventId: String(record.eventId ?? record.event_id ?? ""),
    eventName: String(
      record.eventName ??
        record.event_name ??
        (eventKind === "custom_event" ? eventType : ""),
    ),
    eventData: record.eventData ?? record.event_data ?? {},
    visitId: String(record.visitId ?? record.visit_id ?? ""),
    sessionId: String(record.sessionId ?? record.session_id ?? ""),
    startedAt: normalizeNullableNumber(record.startedAt ?? record.started_at),
    previousVisitId: String(
      record.previousVisitId ?? record.previous_visit_id ?? "",
    ),
    previousVisitStartedAt: normalizeNullableNumber(
      record.previousVisitStartedAt ?? record.previous_visit_started_at,
    ),
    pathname: String(record.pathname ?? "/"),
    queryString: String(record.queryString ?? record.query_string ?? ""),
    hash: String(record.hash ?? record.hash_fragment ?? ""),
    title: String(record.title ?? ""),
    hostname: String(record.hostname ?? ""),
    referrerUrl: String(record.referrerUrl ?? record.referrer_url ?? ""),
    referrerHost: String(record.referrerHost ?? record.referrer_host ?? ""),
    utmSource: String(record.utmSource ?? record.utm_source ?? ""),
    utmMedium: String(record.utmMedium ?? record.utm_medium ?? ""),
    utmCampaign: String(record.utmCampaign ?? record.utm_campaign ?? ""),
    utmTerm: String(record.utmTerm ?? record.utm_term ?? ""),
    utmContent: String(record.utmContent ?? record.utm_content ?? ""),
    visitorId,
    userId: String(record.userId ?? record.user_id ?? ""),
    userName: String(record.userName ?? record.user_name ?? ""),
    isEU: normalizeBoolean(record.isEU ?? record.is_eu),
    country: String(record.country ?? ""),
    region: String(record.region ?? ""),
    regionCode: String(record.regionCode ?? record.region_code ?? ""),
    city: String(record.city ?? ""),
    continent: String(record.continent ?? ""),
    postalCode: String(record.postalCode ?? record.postal_code ?? ""),
    metroCode: String(record.metroCode ?? record.metro_code ?? ""),
    timezone: String(record.timezone ?? ""),
    organization: String(
      record.organization ??
        record.asOrganization ??
        record.as_organization ??
        "",
    ),
    uaRaw: String(record.uaRaw ?? record.ua_raw ?? ""),
    browser: String(record.browser ?? ""),
    browserVersion: String(
      record.browserVersion ?? record.browser_version ?? "",
    ),
    os: String(record.os ?? ""),
    osVersion: String(record.osVersion ?? record.os_version ?? ""),
    deviceType: String(record.deviceType ?? record.device_type ?? ""),
    language: String(record.language ?? ""),
    screenSize,
    screenWidth: normalizeNullableNumber(
      record.screenWidth ?? record.screen_width,
    ),
    screenHeight: normalizeNullableNumber(
      record.screenHeight ?? record.screen_height,
    ),
    status: String(record.status ?? ""),
    hiddenAt: normalizeNullableNumber(record.hiddenAt ?? record.hidden_at),
    endedAt: normalizeNullableNumber(record.endedAt ?? record.ended_at),
    finalizedAt: normalizeNullableNumber(
      record.finalizedAt ?? record.finalized_at,
    ),
    durationMs: normalizeNullableNumber(
      record.durationMs ?? record.duration_ms,
    ),
    durationSource: String(
      record.durationSource ?? record.duration_source ?? "",
    ),
    exitReason: String(record.exitReason ?? record.exit_reason ?? ""),
    leaveAt: normalizeNullableNumber(record.leaveAt ?? record.leave_at),
    performanceVisitId: String(
      record.performanceVisitId ?? record.performance_visit_id ?? "",
    ),
    performance: record.performance ?? null,
    visibilityState: String(
      record.visibilityState ?? record.visibility_state ?? "",
    ),
    latitude,
    longitude,
  };
}
function normalizeRealtimeEventKind(
  value: unknown,
  eventType: string,
): RealtimeEventKind {
  if (
    value === "pageview" ||
    value === "custom_event" ||
    value === "leave" ||
    value === "visibility" ||
    value === "identify"
  ) {
    return value;
  }
  return resolveRealtimeEventKind({ eventType });
}
function normalizeNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}
function normalizeBoolean(value: unknown): boolean | undefined {
  if (value === null || value === undefined || value === "") {
    return undefined;
  }
  if (value === true || value === 1 || value === "1" || value === "true") {
    return true;
  }
  if (value === false || value === 0 || value === "0" || value === "false") {
    return false;
  }
  return undefined;
}
function normalizeScreenSize(
  value: unknown,
  width: unknown,
  height: unknown,
): string {
  const explicit = String(value ?? "").trim();
  if (explicit) return explicit;
  const normalizedWidth = normalizeNullableNumber(width);
  const normalizedHeight = normalizeNullableNumber(height);
  if (normalizedWidth === null || normalizedHeight === null) return "";
  return `${Math.round(normalizedWidth)}x${Math.round(normalizedHeight)}`;
}
function normalizeCoordinate(
  value: unknown,
  min: number,
  max: number,
): number | null {
  if (value == null || (typeof value === "string" && value.trim() === ""))
    return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  if (numeric < min || numeric > max) return null;
  return numeric;
}
function isValidCoordinate(
  latitude: number | null,
  longitude: number | null,
): boolean {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (lat < -90 || lat > 90) return false;
  if (lon < -180 || lon > 180) return false;
  return true;
}
function normalizeRealtimeSnapshot(payload: unknown): RealtimeSnapshot {
  if (!payload || typeof payload !== "object") {
    return { activeNow: null, events: [], points: [], visits: [] };
  }

  const record = payload as Record<string, unknown>;
  const compact = record.encoding === COMPACT_SNAPSHOT_PROTOCOL;
  const unknownEncoding = record.encoding !== undefined && !compact;
  const rawEvents = compact
    ? decodeSnapshotBlocks(record.eventBlocks, WS_SNAPSHOT_EVENT_LIMIT)
    : unknownEncoding
      ? null
      : record.events;
  const rawVisits = compact
    ? decodeSnapshotBlocks(record.visitBlocks, WS_SNAPSHOT_VISIT_LIMIT)
    : unknownEncoding
      ? null
      : record.visits;
  const eventsRaw = Array.isArray(rawEvents) ? rawEvents : [];
  const events = eventsRaw
    .map((item) => normalizeRealtimeEvent(item))
    .filter((item): item is RealtimeEvent => item !== null);
  const pointsRaw = Array.isArray(record.points) ? record.points : [];
  const points = pointsRaw
    .map((item) => normalizeRealtimePoint(item))
    .filter((item): item is RealtimeVisitorPoint => item !== null);
  const visitsRaw = Array.isArray(rawVisits) ? rawVisits : [];
  const visits = visitsRaw
    .map((item) => normalizeRealtimeVisit(item))
    .filter((item): item is RealtimeVisit => item !== null);

  const activeNowRaw =
    record.activeNow == null ? NaN : Number(record.activeNow);
  const activeNow =
    Number.isFinite(activeNowRaw) && activeNowRaw >= 0
      ? Math.floor(activeNowRaw)
      : null;

  let coverage: RealtimeSnapshotCoverage | undefined;
  if (record.coverage !== undefined || compact || unknownEncoding) {
    const raw = record.coverage as Partial<RealtimeSnapshotCoverage> | null;
    const fromMs =
      typeof raw?.fromMs === "number" && Number.isFinite(raw.fromMs)
        ? raw.fromMs
        : 0;
    const toMs =
      typeof raw?.toMs === "number" && Number.isFinite(raw.toMs) ? raw.toMs : 0;
    const valid = fromMs >= 0 && toMs >= fromMs && toMs > 0;
    coverage = {
      fromMs,
      toMs,
      eventsComplete:
        valid &&
        raw?.eventsComplete === true &&
        Array.isArray(rawEvents) &&
        events.length === eventsRaw.length,
      visitsComplete:
        valid &&
        raw?.visitsComplete === true &&
        Array.isArray(rawVisits) &&
        visits.length === visitsRaw.length,
      ...(raw?.durationFinalizationsV1 === true
        ? { durationFinalizationsV1: true }
        : {}),
      ...(typeof raw?.pendingOlderVisitsComplete === "boolean"
        ? { pendingOlderVisitsComplete: raw.pendingOlderVisitsComplete }
        : {}),
    };
    // Active visits can outlive the event window. Do not synthesize pageviews
    // or report a false zero from an empty event collection in that case.
    if (
      coverage.eventsComplete &&
      events.length === 0 &&
      ((activeNow ?? 0) > 0 || !coverage.visitsComplete)
    ) {
      coverage.presenceWindowComplete = false;
    }
    // The compact encoder retains a newest-first prefix. Only prove a
    // strict time bound if every retained raw timestamp is valid and ordered.
    // Do not infer a boundary from a normalized fallback timestamp.
    if (
      compact &&
      valid &&
      raw?.eventsComplete === false &&
      Array.isArray(rawEvents) &&
      events.length > 0 &&
      events.length === eventsRaw.length
    ) {
      let previous = toMs;
      let ordered = true;
      for (const item of eventsRaw) {
        const at = (item as Record<string, unknown>)?.eventAt;
        if (
          typeof at !== "number" ||
          !Number.isFinite(at) ||
          at < fromMs ||
          at > previous
        ) {
          ordered = false;
          break;
        }
        previous = at;
      }
      if (ordered) coverage.eventPrefixAfterMs = previous;
    }
  }
  return { activeNow, events, points, visits, coverage };
}
function normalizeRealtimePoint(payload: unknown): RealtimeVisitorPoint | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const visitorId = String(record.visitorId ?? record.visitor_id ?? "").trim();
  if (!visitorId) return null;

  const eventAt = Number(record.eventAt ?? record.event_at ?? Date.now());
  const latitude = normalizeCoordinate(record.latitude, -90, 90);
  const longitude = normalizeCoordinate(record.longitude, -180, 180);
  if (latitude === null || longitude === null) return null;

  return {
    visitorId,
    eventAt: Number.isFinite(eventAt) ? eventAt : Date.now(),
    latitude,
    longitude,
    country: String(record.country ?? ""),
  };
}
function normalizeRealtimeVisit(payload: unknown): RealtimeVisit | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const visitId = String(record.visitId ?? record.visit_id ?? "").trim();
  const visitorId = String(record.visitorId ?? record.visitor_id ?? "").trim();
  if (!visitId || !visitorId) return null;

  const startedAt = Number(record.startedAt ?? record.started_at ?? Date.now());
  const lastActivityAt = Number(
    record.lastActivityAt ??
      record.last_activity_at ??
      record.eventAt ??
      Date.now(),
  );
  const latitude = normalizeCoordinate(record.latitude, -90, 90);
  const longitude = normalizeCoordinate(record.longitude, -180, 180);
  const screenSize = normalizeScreenSize(
    record.screenSize ?? record.screen_size,
    record.screenWidth ?? record.screen_width,
    record.screenHeight ?? record.screen_height,
  );

  return {
    visitId,
    visitorId,
    sessionId: String(record.sessionId ?? record.session_id ?? ""),
    startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
    lastActivityAt: Number.isFinite(lastActivityAt)
      ? lastActivityAt
      : Date.now(),
    pathname: String(record.pathname ?? "/"),
    hash: String(record.hash ?? record.hash_fragment ?? ""),
    title: String(record.title ?? ""),
    hostname: String(record.hostname ?? ""),
    referrerUrl: String(record.referrerUrl ?? record.referrer_url ?? ""),
    referrerHost: String(record.referrerHost ?? record.referrer_host ?? ""),
    country: String(record.country ?? ""),
    region: String(record.region ?? ""),
    regionCode: String(record.regionCode ?? record.region_code ?? ""),
    city: String(record.city ?? ""),
    continent: String(record.continent ?? ""),
    timezone: String(record.timezone ?? ""),
    organization: String(
      record.organization ??
        record.asOrganization ??
        record.as_organization ??
        "",
    ),
    siteId: String(record.siteId ?? record.site_id ?? ""),
    queryString: String(record.queryString ?? record.query_string ?? ""),
    utmSource: String(record.utmSource ?? record.utm_source ?? ""),
    utmMedium: String(record.utmMedium ?? record.utm_medium ?? ""),
    utmCampaign: String(record.utmCampaign ?? record.utm_campaign ?? ""),
    utmTerm: String(record.utmTerm ?? record.utm_term ?? ""),
    utmContent: String(record.utmContent ?? record.utm_content ?? ""),
    userId: String(record.userId ?? record.user_id ?? ""),
    userName: String(record.userName ?? record.user_name ?? ""),
    isEU: normalizeBoolean(record.isEU ?? record.is_eu),
    postalCode: String(record.postalCode ?? record.postal_code ?? ""),
    metroCode: String(record.metroCode ?? record.metro_code ?? ""),
    uaRaw: String(record.uaRaw ?? record.ua_raw ?? ""),
    browser: String(record.browser ?? ""),
    browserVersion: String(
      record.browserVersion ?? record.browser_version ?? "",
    ),
    os: String(record.os ?? ""),
    osVersion: String(record.osVersion ?? record.os_version ?? ""),
    deviceType: String(record.deviceType ?? record.device_type ?? ""),
    language: String(record.language ?? ""),
    screenSize,
    screenWidth: normalizeNullableNumber(
      record.screenWidth ?? record.screen_width,
    ),
    screenHeight: normalizeNullableNumber(
      record.screenHeight ?? record.screen_height,
    ),
    status: String(record.status ?? ""),
    hiddenAt: normalizeNullableNumber(record.hiddenAt ?? record.hidden_at),
    endedAt: normalizeNullableNumber(record.endedAt ?? record.ended_at),
    finalizedAt: normalizeNullableNumber(
      record.finalizedAt ?? record.finalized_at,
    ),
    durationMs: normalizeNullableNumber(
      record.durationMs ?? record.duration_ms,
    ),
    durationSource: String(
      record.durationSource ?? record.duration_source ?? "",
    ),
    exitReason: String(record.exitReason ?? record.exit_reason ?? ""),
    performance: record.performance ?? null,
    latitude,
    longitude,
  };
}
function decodeRealtimeEnvelope(data: unknown): {
  type:
    | "snapshot"
    | "event"
    | typeof REALTIME_AUTHORIZATION_REVOKED
    | typeof REALTIME_DURATION_FINALIZED;
  data?: unknown;
} | null {
  try {
    const text = typeof data === "string" ? data : String(data);
    const payload = JSON.parse(text) as {
      type?: string;
      data?: unknown;
    };
    if (
      payload.type === "snapshot" ||
      payload.type === "event" ||
      payload.type === REALTIME_DURATION_FINALIZED ||
      payload.type === REALTIME_AUTHORIZATION_REVOKED
    ) {
      return {
        type: payload.type,
        data: payload.data,
      };
    }
    return null;
  } catch {
    return null;
  }
}
function toRealtimeWsUrl(siteId: string): string {
  const url = new URL("/api/private/realtime/ws", window.location.origin);
  url.searchParams.set("siteId", siteId);
  url.searchParams.set("snapshot", COMPACT_SNAPSHOT_PROTOCOL);

  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
