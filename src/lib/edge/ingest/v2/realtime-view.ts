import {
  ACTIVE_NOW_WINDOW_MS,
  WS_PRESENCE_LEAVE_EVENT,
} from "@/lib/edge/ingest/constants";
import {
  type RealtimeSnapshotRecord,
  toRealtimePayload,
  toRealtimeVisitPayload,
} from "@/lib/edge/ingest/normalize";
import { aggregateRealtimeWidget } from "@/lib/edge/ingest/realtime-widget";
import type {
  NormalizedPageview,
  TrackerPerformancePayload,
} from "@/lib/edge/types";

import { ColdVisitReader } from "./cold-tier";
import type { CoreLine } from "./lines";
import type { RealtimeIndex } from "./realtime-index";
import type { ReducerState, VisitState } from "./state";
import { readWalRange, type WalStorage } from "./wal";

type ContextLine = Extract<CoreLine, { k: "pv" | "ev" }>;
const MAX_CONTEXT_BYTES = 2 * 1024 * 1024;
const MAX_CONTEXT_ENTRIES = 2048;
const encoder = new TextEncoder();

/** Bounded cache of immutable WAL records; never a second durable store. */
export class RealtimeContextCache {
  private readonly cache = new Map<
    number,
    { line: ContextLine; bytes: number }
  >();
  private bytes = 0;
  constructor(private readonly storage: WalStorage) {}

  remember(line: CoreLine) {
    if (line.k !== "pv" && line.k !== "ev") return;
    if (this.cache.has(line.s)) return;
    const bytes = encoder.encode(JSON.stringify(line)).byteLength;
    if (bytes > MAX_CONTEXT_BYTES) return;
    while (
      this.bytes + bytes > MAX_CONTEXT_BYTES ||
      this.cache.size >= MAX_CONTEXT_ENTRIES
    ) {
      const first = this.cache.keys().next().value!;
      this.bytes -= this.cache.get(first)!.bytes;
      this.cache.delete(first);
    }
    this.cache.set(line.s, { line: structuredClone(line), bytes });
    this.bytes += bytes;
  }

  get(seq: number): ContextLine {
    const cached = this.cache.get(seq);
    if (cached) {
      this.cache.delete(seq);
      this.cache.set(seq, cached);
      return cached.line;
    }
    const line = readWalRange(this.storage, seq, seq, 1).lines[0];
    if (line?.k !== "pv" && line?.k !== "ev")
      throw new Error("Invalid LogDO realtime WAL reference");
    this.remember(line);
    return line;
  }
}

function performance(visit: VisitState): TrackerPerformancePayload | null {
  const values = {
    ttfb: visit.perfTtfbMs,
    fcp: visit.perfFcpMs,
    lcp: visit.perfLcpMs,
    cls: visit.perfCls,
    inp: visit.perfInpMs,
  };
  // V1 SQL json_object includes null fields when any metric is present.
  return Object.values(values).every((v) => v === null)
    ? null
    : (values as TrackerPerformancePayload);
}

const blank = {
  visitId: "",
  sessionId: "",
  visitorId: "",
  pathname: "",
  hash: "",
  title: "",
  hostname: "",
  referrerUrl: "",
  referrerHost: "",
  country: "",
  region: "",
  regionCode: "",
  city: "",
  continent: "",
  timezone: "",
  organization: "",
  browser: "",
  os: "",
  osVersion: "",
  deviceType: "",
  language: "",
  latitude: null,
  longitude: null,
};

function snapshotContext(pv: NormalizedPageview, visit: VisitState) {
  return {
    ...pv,
    hash: pv.hashFragment,
    organization: pv.asOrganization,
    userId: visit.userId,
    userName: visit.userName,
    status: visit.status,
    hiddenAt: visit.hiddenAt,
    endedAt: visit.endedAt,
    finalizedAt: visit.finalizedAt,
    durationMs: visit.durationMs,
    durationSource: visit.durationSource,
    exitReason: visit.exitReason,
    leaveAt: visit.endedAt,
    performance: performance(visit),
    visibilityState:
      visit.status === "open"
        ? "visible"
        : visit.status === "hidden_pending"
          ? "hidden"
          : "",
    traceId: "",
    receivedAt: null,
  };
}

type Candidate = {
  id: string;
  at: number;
  seq: number;
  source: 0 | 1 | 2;
  presenceLeave?: boolean;
};

/** Read-only view over retained state, not a scan of the D1 backlog or WAL. */
export class LogDoRealtimeView {
  readonly context: RealtimeContextCache;
  constructor(
    private readonly storage: WalStorage,
    private readonly state: ReducerState,
    private readonly index: RealtimeIndex,
  ) {
    this.context = new RealtimeContextCache(storage);
  }

  private readVisit(id: string, cold: ColdVisitReader): VisitState | undefined {
    const hot = this.state.visits.get(id);
    const ref = this.state.coldDirectory.get(id);
    return hot ?? (ref ? cold.read(id, ref) : undefined);
  }

  visitContext(
    id: string,
  ): { visit: VisitState; pageview: NormalizedPageview } | undefined {
    const visit = this.readVisit(id, new ColdVisitReader(this.storage));
    return visit ? { visit, pageview: this.pageview(visit) } : undefined;
  }

  pageview(visit: VisitState): NormalizedPageview {
    const line = this.context.get(visit.pvSeq);
    if (line.k !== "pv" || line.r.visitId !== visit.pageview.visitId)
      throw new Error("Invalid LogDO realtime Visit reference");
    return line.r;
  }

  events(from: number, to: number, limit?: number): Record<string, unknown>[] {
    const entries: Candidate[] = [
      ...[...this.index.starts.range(from, to)].map((e) => ({
        ...e,
        source: 0 as const,
      })),
      ...[...this.index.events.range(from, to)].map((e) => ({
        ...e,
        source: 1 as const,
      })),
      ...[...this.index.ends.range(from, to)].map((e) => ({
        ...e,
        source: 2 as const,
      })),
    ];
    entries.sort(
      (a, b) =>
        b.at - a.at ||
        Number(a.presenceLeave === true || a.source === 2) -
          Number(b.presenceLeave === true || b.source === 2) ||
        a.source - b.source ||
        a.seq - b.seq,
    );
    const cold = new ColdVisitReader(this.storage);
    return entries.slice(0, limit).map((entry) => {
      if (entry.source === 1) {
        const event = this.state.events.get(entry.id);
        const line = this.context.get(entry.seq);
        if (!event || line.k !== "ev" || line.r.eventId !== entry.id)
          throw new Error("Invalid LogDO realtime event reference");
        const r = line.r;
        const visit = r.visitId ? this.readVisit(r.visitId, cold) : undefined;
        const ctx = visit
          ? snapshotContext(this.pageview(visit), visit)
          : blank;
        const previous =
          visit && r.visitId
            ? this.index.previous(r.visitId, visit.pageview.startedAt)
            : { previousVisitId: "", previousVisitStartedAt: null };
        return toRealtimePayload({
          ...ctx,
          ...previous,
          id: r.eventId,
          eventType: r.eventName,
          eventKind: "custom_event",
          eventAt: r.occurredAt,
          siteId: r.siteId,
          receivedAt: r.receivedAt,
          sequence: r.sequence ?? 0,
          eventName: r.eventName,
          eventDataJson: r.eventDataJson,
          userId: r.userId || ("userId" in ctx ? ctx.userId : ""),
        } as RealtimeSnapshotRecord);
      }
      const visit = this.readVisit(entry.id, cold);
      if (!visit) throw new Error("Missing LogDO realtime Visit");
      const ctx = snapshotContext(this.pageview(visit), visit);
      return toRealtimePayload({
        ...ctx,
        ...this.index.previous(entry.id, visit.pageview.startedAt),
        id: entry.source === 2 ? "leave:" + entry.id : entry.id,
        eventType: entry.source === 2 ? WS_PRESENCE_LEAVE_EVENT : "visit",
        eventKind: entry.source === 2 ? "leave" : "pageview",
        eventAt: entry.at,
        eventName: "",
        visibilityState: entry.source === 2 ? "" : ctx.visibilityState,
      });
    });
  }

  activeVisits(cutoff: number, limit?: number): Record<string, unknown>[] {
    const cold = new ColdVisitReader(this.storage);
    return [...this.index.active.range(cutoff, Number.MAX_SAFE_INTEGER)]
      .sort(
        (a, b) =>
          b.at - a.at ||
          (this.state.visits.get(b.id)?.pageview.startedAt ??
            this.state.coldDirectory.get(b.id)?.candidate.startedAt ??
            0) -
            (this.state.visits.get(a.id)?.pageview.startedAt ??
              this.state.coldDirectory.get(a.id)?.candidate.startedAt ??
              0) ||
          a.seq - b.seq,
      )
      .slice(0, limit)
      .map((entry) => {
        const visit = this.readVisit(entry.id, cold);
        if (!visit) throw new Error("Missing LogDO active Visit");
        const pv = this.pageview(visit);
        return toRealtimeVisitPayload({
          ...pv,
          ...visit,
          userId: visit.userId,
          userName: visit.userName,
        });
      });
  }

  activeWithCoverage(cutoff: number, pendingBefore: number, limit?: number) {
    let complete = this.state.dirtyWatermark.size <= 1000;
    if (complete)
      for (const id of this.state.dirtyWatermark.keys()) {
        const started =
          this.state.visits.get(id)?.pageview.startedAt ??
          this.state.coldDirectory.get(id)?.candidate.startedAt;
        if (started === undefined || started < pendingBefore) {
          complete = false;
          break;
        }
      }
    return {
      visits: this.activeVisits(cutoff, limit),
      pendingOlderVisitsComplete: complete,
    };
  }

  activeNow(now: number): number {
    const ids = new Set<string>();
    for (const entry of this.index.active.range(
      now - ACTIVE_NOW_WINDOW_MS,
      Number.MAX_SAFE_INTEGER,
    )) {
      const pv =
        this.state.visits.get(entry.id)?.pageview ??
        this.state.coldDirectory.get(entry.id)?.candidate;
      if (pv) ids.add(pv.visitorId);
    }
    return ids.size;
  }

  widget(now: number) {
    const rows = [];
    for (const entry of this.index.active.range(
      now - ACTIVE_NOW_WINDOW_MS,
      Number.MAX_SAFE_INTEGER,
    )) {
      const pv =
        this.state.visits.get(entry.id)?.pageview ??
        this.state.coldDirectory.get(entry.id)?.candidate;
      if (pv)
        rows.push({
          visitorId: pv.visitorId,
          pathname: pv.pathname,
          country: pv.country ?? "",
        });
    }
    const buckets = new Map<number, { ids: Set<string>; views: number }>();
    for (const entry of this.index.starts.range(
      (Math.floor(now / 60_000) - 29) * 60_000,
      now,
    )) {
      const pv =
        this.state.visits.get(entry.id)?.pageview ??
        this.state.coldDirectory.get(entry.id)?.candidate;
      if (!pv) continue;
      const minute = Math.floor(entry.at / 60_000);
      const bucket = buckets.get(minute) ?? {
        ids: new Set<string>(),
        views: 0,
      };
      bucket.ids.add(pv.visitorId);
      bucket.views++;
      buckets.set(minute, bucket);
    }
    return aggregateRealtimeWidget(
      rows,
      [...buckets].map(([minute, b]) => ({
        minute,
        visitors: b.ids.size,
        views: b.views,
      })),
      now,
    );
  }
}
