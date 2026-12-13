import type { AnalyticsSessionState } from "@/lib/edge/ingest/session-state";
import type { NormalizedPageview } from "@/lib/edge/types";

import type { FrozenVisit } from "./lines";
import type { VisitorCandidate } from "./visitor-index";

export interface ColdVisitReference {
  segmentId: number;
  dseq: number;
  deadline: number;
  pvSeq: number;
  candidate: VisitorCandidate;
}

export interface VisitState {
  pageview: Pick<
    NormalizedPageview,
    | "siteId"
    | "visitId"
    | "visitorId"
    | "sessionId"
    | "startedAt"
    | "hostname"
    | "pathname"
    | "queryString"
    | "hashFragment"
  > & { country?: string };
  pvSeq: number;
  lastSeq: number;
  status: "open" | "hidden_pending" | "complete" | "timeout";
  lastActivityAt: number;
  visibilityAt: number | null;
  hiddenAt: number | null;
  endedAt: number | null;
  finalizedAt: number | null;
  durationMs: number | null;
  durationSource: string;
  exitReason: string;
  userId: string;
  userName: string;
  perfTtfbMs: number | null;
  perfFcpMs: number | null;
  perfLcpMs: number | null;
  perfCls: number | null;
  perfInpMs: number | null;
}

export interface EventState {
  eventId: string;
  visitId: string;
  occurredAt: number;
  receivedAt: number;
  seq: number;
  waitingForVisit: boolean;
  /** V1 snapshot ordering gives this custom event the special-event rank. */
  presenceLeave?: boolean;
  importedClean?: true;
  /** Trusted system fact (Revenue): no realtime or AE side effects. */
  system?: true;
}

export interface DependencyState {
  kind: "event" | "identify" | "performance";
  visitId: string;
  seq: number;
  firstAt: number;
  attempts: number;
  nextDueAt: number;
}

export interface ReducerState {
  seq: number;
  visits: Map<string, VisitState>;
  coldDirectory: Map<string, ColdVisitReference>;
  openByVisitor: Map<string, number>;
  sessions: Map<string, AnalyticsSessionState>;
  events: Map<string, EventState>;
  dependencies: Map<string, DependencyState>;
  dirtyWatermark: Map<string, number>;
  detachedVisitorCandidates: Map<string, VisitorCandidate>;
  pendingEventsByVisit: Map<string, string[]>;
  pendingIdentitiesByVisit: Map<
    string,
    { userId: string; userName: string; seq: number }
  >;
  pendingPerformanceByVisit: Map<
    string,
    {
      performance: {
        ttfb?: number;
        fcp?: number;
        lcp?: number;
        cls?: number;
        inp?: number;
      };
      seq: number;
    }
  >;
  cursor: number;
  epoch: number;
  quarantined: Map<number, string>;
  frozen: Map<string, FrozenVisit>;
}

export function createReducerState(): ReducerState {
  return {
    seq: 0,
    visits: new Map(),
    coldDirectory: new Map(),
    openByVisitor: new Map(),
    sessions: new Map(),
    events: new Map(),
    dependencies: new Map(),
    dirtyWatermark: new Map(),
    detachedVisitorCandidates: new Map(),
    pendingEventsByVisit: new Map(),
    pendingIdentitiesByVisit: new Map(),
    pendingPerformanceByVisit: new Map(),
    cursor: 0,
    epoch: 0,
    quarantined: new Map(),
    frozen: new Map(),
  };
}

export interface SerializedReducerState {
  seq: number;
  visits: Array<[string, VisitState]>;
  coldDirectory: Array<[string, ColdVisitReference]>;
  sessions: Array<[string, AnalyticsSessionState]>;
  events: Array<[string, EventState]>;
  dependencies: Array<[string, DependencyState]>;
  dirtyWatermark: Array<[string, number]>;
  detachedVisitorCandidates: Array<[string, VisitorCandidate]>;
  pendingEventsByVisit: Array<[string, string[]]>;
  pendingIdentitiesByVisit: Array<
    [string, { userId: string; userName: string; seq: number }]
  >;
  pendingPerformanceByVisit: Array<
    [
      string,
      {
        performance: {
          ttfb?: number;
          fcp?: number;
          lcp?: number;
          cls?: number;
          inp?: number;
        };
        seq: number;
      },
    ]
  >;
  cursor: number;
  epoch: number;
  quarantined: Array<[number, string]>;
  frozen: Array<[string, FrozenVisit]>;
}

export function serializeReducerState(
  state: ReducerState,
): SerializedReducerState {
  return {
    seq: state.seq,
    visits: [...state.visits],
    coldDirectory: [...state.coldDirectory],
    sessions: [...state.sessions],
    events: [...state.events],
    dependencies: [...state.dependencies],
    dirtyWatermark: [...state.dirtyWatermark],
    detachedVisitorCandidates: [...state.detachedVisitorCandidates],
    pendingEventsByVisit: [...state.pendingEventsByVisit],
    pendingIdentitiesByVisit: [...state.pendingIdentitiesByVisit],
    pendingPerformanceByVisit: [...state.pendingPerformanceByVisit],
    cursor: state.cursor,
    epoch: state.epoch,
    quarantined: [...state.quarantined],
    frozen: [...state.frozen],
  };
}

export function restoreReducerState(
  data: SerializedReducerState,
): ReducerState {
  const openByVisitor = new Map<string, number>();
  const countOpen = (siteId: string, visitorId: string) => {
    const key = `${siteId}\u0000${visitorId}`;
    openByVisitor.set(key, (openByVisitor.get(key) ?? 0) + 1);
  };
  for (const [, visit] of data.visits) {
    if (visit.status === "open")
      countOpen(visit.pageview.siteId, visit.pageview.visitorId);
  }
  for (const [, reference] of data.coldDirectory ?? []) {
    if (reference.candidate.status === "open")
      countOpen(reference.candidate.siteId, reference.candidate.visitorId);
  }
  return {
    seq: data.seq,
    visits: new Map(data.visits),
    coldDirectory: new Map(data.coldDirectory ?? []),
    openByVisitor,
    sessions: new Map(data.sessions),
    events: new Map(data.events),
    dependencies: new Map(data.dependencies ?? []),
    dirtyWatermark: new Map(data.dirtyWatermark ?? []),
    detachedVisitorCandidates: new Map(data.detachedVisitorCandidates ?? []),
    pendingEventsByVisit: new Map(data.pendingEventsByVisit),
    pendingIdentitiesByVisit: new Map(data.pendingIdentitiesByVisit),
    pendingPerformanceByVisit: new Map(data.pendingPerformanceByVisit),
    cursor: data.cursor,
    epoch: data.epoch,
    quarantined: new Map(data.quarantined),
    frozen: new Map(data.frozen),
  };
}
