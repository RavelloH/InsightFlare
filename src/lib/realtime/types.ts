import type {
  RealtimeEvent as RealtimeEntityEvent,
  RealtimeEventKind as RealtimeEntityEventKind,
  RealtimeSnapshotData as RealtimeEntitySnapshotData,
  RealtimeVisit as RealtimeEntityVisit,
} from "@/schemas/realtime";

export type RealtimeConnectionState =
  "connecting" | "connected" | "disconnected" | "failed";

export type RealtimeEventKind = RealtimeEntityEventKind;
export type RealtimeEvent = RealtimeEntityEvent;
export type RealtimeVisit = RealtimeEntityVisit;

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
