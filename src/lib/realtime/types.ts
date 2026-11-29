import type { ZonedInterval } from "@/lib/analytics/time-zone";
import type {
  RealtimeEvent as RealtimeEntityEvent,
  RealtimeEventKind as RealtimeEntityEventKind,
  RealtimeSnapshotData as RealtimeEntitySnapshotData,
  RealtimeVisit as RealtimeEntityVisit,
} from "@/schemas/realtime";

export type RealtimeConnectionState =
  "connecting" | "connected" | "disconnected" | "failed";

export const REALTIME_REFRESH_SNAPSHOT = "refresh-snapshot-v1";
export const REALTIME_REFRESH_SNAPSHOT_INTERVAL_MS = 30_000;
export const REALTIME_AUTHORIZATION_REVOKED = "authorization-revoked";
export const REALTIME_AUTHORIZATION_REVOKED_CLOSE_CODE = 4003;

// Optional distinct membership shares the existing total baseline byte budget.
export const REALTIME_DISTINCT_MAX_IDS = 10_000;
export const REALTIME_DISTINCT_MAX_ID_BYTES = 1024 * 1024;
export const REALTIME_IDENTITY_TREND_MAX_REFERENCES = 10_000;
/** Dictionary indices into distinct.visitorIds and distinct.sessionIds. */
export interface RealtimeIdentityTrendBaseline {
  readonly visitorIndicesByBucket: readonly (readonly number[])[];
  readonly firstBucketBySession: readonly number[];
}
export type RealtimeIdentityTrendBucket = readonly [
  startMs: number,
  endExclusiveMs: number,
  visitors: number,
  sessions: number,
];
export interface RealtimeDistinctBaseline {
  readonly visitorIds: readonly string[];
  readonly sessionIds: readonly string[];
  /** Sorted indices of sessions with exactly one pageview. Omitted if unavailable. */
  readonly singlePageSessionIndices?: readonly number[];
}

export const REALTIME_BASELINE_TAIL_MAX_MS = 32 * 60_000;
export const REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS = 30_000;
export const REALTIME_BASELINE_SNAPSHOT_OVERLAP_MS = 60_000;

export type RealtimeEventKind = RealtimeEntityEventKind;
export type RealtimeEvent = RealtimeEntityEvent;
export type RealtimeVisit = RealtimeEntityVisit;
/** Explicit wire kinds take precedence over arbitrary custom event names.
 * Legacy snapshots without a kind keep the original name convention. */
export function resolveRealtimeEventKind(
  event: Pick<RealtimeEvent, "eventKind" | "eventType">,
): RealtimeEventKind {
  if (event.eventKind !== undefined) return event.eventKind;
  if (event.eventType === "visit" || event.eventType === "pageview")
    return "pageview";
  if (event.eventType === "__presence_leave") return "leave";
  if (event.eventType === "visibility") return "visibility";
  if (event.eventType === "identify") return "identify";
  return "custom_event";
}

/**
 * Internal P2 candidate, derived from the same D1 suffix rows as the
 * ordinary rollup overview. This is not a commit watermark or a proof
 * that all subsequent writes are observable by WebSocket.
 */
export type RealtimeViewsTrendBucket = readonly [
  startMs: number,
  endExclusiveMs: number,
  views: number,
];

export const REALTIME_LOW_CARDINALITY_FIELDS = [
  "country",
  "deviceType",
] as const;
export const REALTIME_LOW_CARDINALITY_MAX_KEYS = 512;
export const REALTIME_LOW_CARDINALITY_MAX_BYTES = 128 * 1024;
export type RealtimeLowCardinalityBaseline = Readonly<
  Record<
    (typeof REALTIME_LOW_CARDINALITY_FIELDS)[number],
    readonly (readonly [value: string, views: number])[]
  >
>;
export interface RealtimeViewsBaseline {
  readonly version: 1;
  readonly siteId: string;
  readonly fromMs: number;
  readonly tailFromMs: number;
  readonly endExclusiveMs: number;
  readonly capturedAtMs: number;
  readonly historicalViews: number;
  /** Optional same-query calendar buckets; counts are limited to the baseline window. */
  readonly trend?: readonly RealtimeViewsTrendBucket[];
  /** Optional calendar contract for local extension of the observed projection. */
  readonly trendCalendar?: {
    readonly interval: ZonedInterval;
    readonly timeZone: string;
  };
  /** Exact membership from the same overview accumulator, not a cardinality sketch. */
  readonly distinct?: RealtimeDistinctBaseline;
  readonly identityTrend?: RealtimeIdentityTrendBaseline;
  /** Complete distributions of the captured SQL views, only when all counted visits have raw dimensions. */
  readonly dimensions?: RealtimeLowCardinalityBaseline;
  readonly persistedTail: readonly (readonly [
    visitId: string,
    startedAt: number,
  ])[];
}

export interface RealtimeSnapshotCoverage {
  fromMs: number;
  toMs: number;
  eventsComplete: boolean;
  visitsComplete: boolean;
  /** Strictly newer timestamps are covered by the retained compact prefix. */
  eventPrefixAfterMs?: number;
  /** Client rolling-window readiness, not a durable-data watermark. */
  presenceWindowComplete?: boolean;
  recentWindowComplete?: boolean;
  /** True only when the DO had no unflushed visit older than the safe baseline tail boundary. */
  pendingOlderVisitsComplete?: boolean;
}

export type RealtimeSnapshot = Omit<RealtimeEntitySnapshotData, "activeNow"> & {
  activeNow: number | null;
  coverage?: RealtimeSnapshotCoverage;
  points: RealtimeVisitorPoint[];
};

export interface RealtimeVisitorPoint {
  visitorId: string;
  eventAt: number;
  latitude: number;
  longitude: number;
  country: string;
}

/** Immutable logical event sequence; arrays remain structurally compatible. */
export interface RealtimeEventCollection {
  readonly length: number;
  slice(start: number, end?: number): RealtimeEvent[];
  find(predicate: (event: RealtimeEvent) => boolean): RealtimeEvent | undefined;
  forEach(callback: (event: RealtimeEvent) => void): void;
  /** Optional stable blocks for bounded, lazy projections. */
  forEachBlock?(callback: (block: readonly RealtimeEvent[]) => void): void;
}

export interface RealtimeRetentionCoverage {
  /** Newest timestamp omitted by the local fact budget, not a server watermark. */
  afterMs: number;
  presenceWindowComplete: boolean;
  recentWindowComplete: boolean;
}

export interface RealtimeChannelState {
  status: RealtimeConnectionState;
  hasConnected: boolean;
  activeNow: number;
  visitorsLast30m: number;
  viewsLast30m: number;
  snapshotActiveNow: number | null;
  snapshotCoverage?: RealtimeSnapshotCoverage;
  retentionCoverage?: RealtimeRetentionCoverage;
  events: RealtimeEvent[];
  eventCollection?: RealtimeEventCollection;
  points: RealtimeVisitorPoint[];
  visits: RealtimeVisit[];
}

export interface RealtimeBroadcastMessage {
  siteId: string;
  state: RealtimeChannelState;
}
