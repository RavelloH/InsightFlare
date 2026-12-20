import type {
  NormalizedIdentify,
  NormalizedLeave,
  NormalizedPageview,
  NormalizedVisibility,
} from "@/lib/edge/types";

import type { VisitorCandidate } from "./visitor-index";

export interface FrozenVisit {
  visitId: string;
  status: "complete" | "timeout";
  lastActivityAt: number;
  endedAt: number;
  finalizedAt: number;
  durationMs: number | null;
  durationSource: "server" | "hidden" | "timeout";
  exitReason: string;
  userId: string;
  userName: string;
  perfTtfbMs: number | null;
  perfFcpMs: number | null;
  perfLcpMs: number | null;
  perfCls: number | null;
  perfInpMs: number | null;
}

/** Pre-M3 WAL event (no `v`). Always browser, always Visit-linked; its userId
 * is an event-time snapshot that M3 does not persist for linked events. */
export interface LegacyEventRecord {
  traceId?: string;
  /** V1 already delivered or may have delivered this retained event. */
  suppressDependencyEffects?: true;
  siteId: string;
  visitId: string;
  eventId: string;
  eventName: string;
  eventDataJson: string;
  occurredAt: number;
  receivedAt: number;
  sequence: number;
  userId: string;
  source: "browser";
  sessionId: null;
  visitorId: null;
}

/**
 * M3 WAL event (`v: 4`): a validated, canonical Event independent of any
 * parent Visit. Built only by the LogDO from the browser collector or the
 * authorized server ingestion API; `systemId` is set only by the latter.
 */
export interface EventRecordV4 {
  v: 4;
  traceId?: string;
  /** This new standalone fact has not emitted Analytics Engine at append. */
  deferStandaloneAnalytics?: true;
  siteId: string;
  eventId: string;
  eventName: string;
  /** Opaque approved-input proof, never a raw property snapshot. */
  ordinaryReplayProof?: string;
  /** Canonical properties JSON object text. */
  eventDataJson: string;
  nodeCount: number;
  payloadBytes: number;
  occurredAt: number;
  receivedAt: number;
  sequence: number | null;
  source: "browser" | "server";
  systemId: number | null;
  visitId: string | null;
  sessionId: string | null;
  visitorId: string | null;
  userId: string | null;
}

export type EventRecord = LegacyEventRecord | EventRecordV4;

export function isEventRecordV4(record: EventRecord): record is EventRecordV4 {
  return (record as Partial<EventRecordV4>).v === 4;
}

interface BaseLine {
  s: number;
  t: number;
  fz?: FrozenVisit[];
  /** New terminal records clamp a legacy hidden timestamp to Visit start.
   * Missing on existing WAL: replay its original frozen facts exactly. */
  clampHiddenAt?: true;
}

export type CoreLine = BaseLine &
  (
    | {
        k: "pv";
        r: NormalizedPageview;
        w: number;
        importedUpdatedAt?: number;
        submitParent?: true;
      }
    | { k: "vis"; r: NormalizedVisibility; submitPending?: true }
    | { k: "leave"; r: NormalizedLeave; submitPending?: true }
    | { k: "id"; r: NormalizedIdentify }
    | { k: "ev"; r: EventRecord; duplicate?: true; importedClean?: true }
    | { k: "fin"; ids: string[]; cold: string[]; sess: string[] }
  );

export type ControlLine =
  | {
      s: number;
      t: number;
      k: "ack";
      from: number;
      upto: number;
      deps: string[];
      dd: string[];
      ew: { name: string; version: number };
    }
  | {
      s: number;
      t: number;
      k: "dep";
      outcomes: Array<{
        key: string;
        seq: number;
        action: "resolved" | "retry" | "orphan";
        /** Confirmed D1-only parent projection, applied during WAL recovery. */
        candidate?: VisitorCandidate;
      }>;
    }
  | {
      s: number;
      t: number;
      k: "prune";
      visits: string[];
      events: string[];
      candidates: string[];
      submitPending?: string[];
    }
  | { s: number; t: number; k: "epoch"; e: number }
  | {
      s: number;
      t: number;
      k: "demote";
      b: Record<string, [segmentId: number, dseq: number]>;
    }
  | { s: number; t: number; k: "q"; qs: number; err: string; eventId?: string }
  | { s: number; t: number; k: "mig"; data: unknown };

export type LogLine = CoreLine | ControlLine;
