import {
  ACTIVE_NOW_WINDOW_MS,
  HIDDEN_LEAVE_GRACE_MS,
  VISIT_TIMEOUT_MS,
} from "@/lib/edge/ingest/constants";

import type { CoreLine } from "./lines";
import { RealtimeIndex } from "./realtime-index";
import { applyCoreLine, type ReducerResult } from "./reducer";
import type { ReducerState, VisitState } from "./state";
import {
  findVisitorCandidate,
  VISITOR_CANDIDATE_RETENTION_MS,
  type VisitorCandidate,
  type VisitorMatch,
  type VisitorQuery,
} from "./visitor-index";

interface Deadline {
  at: number;
  id: string;
  version: number;
}

const COLD_IDLE_MS = 30 * 60_000;
const HOT_OVERFLOW_IDLE_MS = 5 * 60_000;
const HOT_MAX_VISITS = 20_000;

class DeadlineHeap {
  private readonly items: Deadline[] = [];

  get size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items.length = 0;
  }

  peek(): Deadline | null {
    return this.items[0] ?? null;
  }

  push(item: Deadline): void {
    const items = this.items;
    let i = items.length;
    items.push(item);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (items[parent]!.at <= item.at) break;
      items[i] = items[parent]!;
      i = parent;
    }
    items[i] = item;
  }

  pop(): Deadline | null {
    const items = this.items;
    const first = items[0];
    if (!first) return null;
    const tail = items.pop()!;
    if (items.length > 0) {
      let i = 0;
      while (i * 2 + 1 < items.length) {
        let child = i * 2 + 1;
        if (
          child + 1 < items.length &&
          items[child + 1]!.at < items[child]!.at
        ) {
          child += 1;
        }
        if (items[child]!.at >= tail.at) break;
        items[i] = items[child]!;
        i = child;
      }
      items[i] = tail;
    }
    return first;
  }
}

function visitDeadline(visit: VisitState): number | null {
  if (visit.status === "hidden_pending" && visit.hiddenAt !== null) {
    return visit.hiddenAt + HIDDEN_LEAVE_GRACE_MS;
  }
  if (visit.status === "open" || visit.status === "hidden_pending") {
    return visit.lastActivityAt + VISIT_TIMEOUT_MS;
  }
  return null;
}

/** Rebuildable views; only the reducer state and migrated candidates need checkpoints. */
export class MemoryIndexes {
  readonly realtime: RealtimeIndex;
  private readonly visitHeap = new DeadlineHeap();
  private readonly sessionHeap = new DeadlineHeap();
  private readonly idleHeap = new DeadlineHeap();
  private readonly overflowIdleHeap = new DeadlineHeap();
  private readonly detachedHeap = new DeadlineHeap();
  // Generations are unique even when an expired ID is reused. This lets
  // us delete version entries instead of retaining every ID forever.
  private generation = 0;
  private readonly visitVersions = new Map<string, number>();
  private readonly sessionVersions = new Map<string, number>();
  private readonly detachedVersions = new Map<string, number>();
  private readonly activeMinuteByVisit = new Map<string, number>();
  private readonly activeBuckets = new Map<number, Set<string>>();
  // Most anonymous visitors have a single candidate. Allocate an inner
  // Map only for groups that actually contain multiple Visit IDs.
  private readonly visitors = new Map<
    string,
    VisitorCandidate | Map<string, VisitorCandidate>
  >();
  private readonly visitorKeyByVisit = new Map<string, string>();

  constructor(
    private readonly state: ReducerState,
    migratedCandidates: Iterable<VisitorCandidate> = [],
  ) {
    this.realtime = new RealtimeIndex(state);
    for (const candidate of state.detachedVisitorCandidates.values())
      this.putDetachedCandidate(candidate);
    for (const candidate of migratedCandidates)
      this.putDetachedCandidate(candidate);
    for (const visitId of state.visits.keys()) this.syncVisit(visitId);
    for (const visitId of state.coldDirectory.keys()) this.syncVisit(visitId);
    for (const sessionId of state.sessions.keys()) this.syncSession(sessionId);
  }

  private setCandidate(candidate: VisitorCandidate): void {
    const key = `${candidate.siteId}\u0000${candidate.visitorId}`;
    const group = this.visitors.get(key);
    if (group instanceof Map) group.set(candidate.visitId, candidate);
    else if (!group || group.visitId === candidate.visitId)
      this.visitors.set(key, candidate);
    else
      this.visitors.set(
        key,
        new Map([
          [group.visitId, group],
          [candidate.visitId, candidate],
        ]),
      );
    this.visitorKeyByVisit.set(candidate.visitId, key);
  }

  private removeCandidate(visitId: string): void {
    const key = this.visitorKeyByVisit.get(visitId);
    if (!key) return;
    const group = this.visitors.get(key);
    if (group instanceof Map) {
      group.delete(visitId);
      if (group.size === 0) this.visitors.delete(key);
      else if (group.size === 1)
        this.visitors.set(key, group.values().next().value!);
    } else if (group?.visitId === visitId) this.visitors.delete(key);
    this.visitorKeyByVisit.delete(visitId);
  }

  private putDetachedCandidate(candidate: VisitorCandidate): void {
    this.state.detachedVisitorCandidates.set(candidate.visitId, candidate);
    this.setCandidate(candidate);
    const version = ++this.generation;
    this.detachedVersions.set(candidate.visitId, version);
    this.detachedHeap.push({
      at: candidate.lastActivityAt + VISITOR_CANDIDATE_RETENTION_MS,
      id: candidate.visitId,
      version,
    });
  }

  private clearDetachedCandidate(visitId: string): void {
    this.state.detachedVisitorCandidates.delete(visitId);
    this.detachedVersions.delete(visitId);
    if (!this.detachedVersions.size) this.detachedHeap.clear();
  }

  removeDetachedCandidate(id: string): void {
    if (!this.state.detachedVisitorCandidates.has(id)) return;
    this.clearDetachedCandidate(id);
    this.removeCandidate(id);
  }

  /** Apply a WAL-confirmed D1 projection to the detached visitor lookup. */
  syncDetachedCandidate(visitId: string): void {
    const candidate = this.state.detachedVisitorCandidates.get(visitId);
    if (!candidate) return;
    this.setCandidate(candidate);
    const version = ++this.generation;
    this.detachedVersions.set(visitId, version);
    // Match migration's candidate horizon, including the accepted client lag.
    this.detachedHeap.push({
      at: candidate.lastActivityAt + VISITOR_CANDIDATE_RETENTION_MS,
      id: visitId,
      version,
    });
  }

  private pruneDetachedCandidates(now: number): void {
    while ((this.detachedHeap.peek()?.at ?? Infinity) < now) {
      const item = this.detachedHeap.pop()!;
      if (this.detachedVersions.get(item.id) !== item.version) continue;
      this.clearDetachedCandidate(item.id);
      this.removeCandidate(item.id);
    }
  }

  private rebuildDetachedHeap(): void {
    while (this.detachedHeap.pop()) {
      /* discard stale entries */
    }
    for (const [id, candidate] of this.state.detachedVisitorCandidates) {
      this.detachedHeap.push({
        at: candidate.lastActivityAt + VISITOR_CANDIDATE_RETENTION_MS,
        id,
        version: this.detachedVersions.get(id)!,
      });
    }
  }

  syncVisit(visitId: string): void {
    this.realtime.syncVisit(visitId);
    const priorMinute = this.activeMinuteByVisit.get(visitId);
    if (priorMinute !== undefined) {
      const bucket = this.activeBuckets.get(priorMinute);
      bucket?.delete(visitId);
      if (bucket?.size === 0) this.activeBuckets.delete(priorMinute);
      this.activeMinuteByVisit.delete(visitId);
    }
    const visit = this.state.visits.get(visitId);
    const cold = this.state.coldDirectory.get(visitId);
    const version = ++this.generation;
    if (visit || cold) this.visitVersions.set(visitId, version);
    else this.visitVersions.delete(visitId);
    // Retention deletes outside apply(), so the usual lazy rebuild may
    // never run again once the site becomes idle. Empty authoritative
    // groups cannot have any valid entries in their derived heaps.
    if (!this.state.visits.size) {
      this.idleHeap.clear();
      this.overflowIdleHeap.clear();
    }
    if (!this.visitVersions.size) this.visitHeap.clear();
    if (!visit) {
      if (cold) {
        this.clearDetachedCandidate(visitId);
        this.setCandidate(cold.candidate);
        if (cold.candidate.status === "open") {
          this.visitHeap.push({
            at: cold.candidate.lastActivityAt + VISIT_TIMEOUT_MS,
            id: visitId,
            version,
          });
        }
        return;
      }
      const key = this.visitorKeyByVisit.get(visitId);
      const group = key ? this.visitors.get(key) : undefined;
      const candidate =
        group instanceof Map
          ? group.get(visitId)
          : group?.visitId === visitId
            ? group
            : undefined;
      if (candidate) {
        const detached = { ...candidate, source: "persisted" as const };
        if (!this.state.detachedVisitorCandidates.has(visitId))
          this.putDetachedCandidate(detached);
      }
      return;
    }
    this.clearDetachedCandidate(visitId);
    const deadline = visitDeadline(visit);
    if (deadline !== null)
      this.visitHeap.push({ at: deadline, id: visitId, version });
    if (
      visit.status === "open" ||
      (visit.status === "complete" && visit.durationSource === "hidden")
    ) {
      this.idleHeap.push({
        at: visit.lastActivityAt + COLD_IDLE_MS,
        id: visitId,
        version,
      });
      this.overflowIdleHeap.push({
        at: visit.lastActivityAt + HOT_OVERFLOW_IDLE_MS,
        id: visitId,
        version,
      });
    }
    if (visit.status === "open") {
      const minute = Math.floor(visit.lastActivityAt / 60_000);
      const bucket = this.activeBuckets.get(minute) ?? new Set<string>();
      bucket.add(visitId);
      this.activeBuckets.set(minute, bucket);
      this.activeMinuteByVisit.set(visitId, minute);
    }
    const r = visit.pageview;
    this.setCandidate({
      siteId: r.siteId,
      visitorId: r.visitorId,
      visitId,
      sessionId: r.sessionId,
      status: visit.status,
      lastActivityAt: visit.lastActivityAt,
      startedAt: r.startedAt,
      hostname: r.hostname,
      pathname: r.pathname,
      queryString: r.queryString,
      hashFragment: r.hashFragment,
      source: "local",
    });
  }

  syncSession(sessionId: string): void {
    const session = this.state.sessions.get(sessionId);
    if (session) {
      const version = ++this.generation;
      this.sessionVersions.set(sessionId, version);
      this.sessionHeap.push({ at: session.nextDueAt, id: sessionId, version });
    } else {
      this.sessionVersions.delete(sessionId);
      if (!this.sessionVersions.size) this.sessionHeap.clear();
    }
  }

  apply(line: CoreLine): ReducerResult {
    const result = applyCoreLine(this.state, line);
    switch (line.k) {
      case "pv":
        this.syncVisit(line.r.visitId);
        if (line.r.previousVisitId) this.syncVisit(line.r.previousVisitId);
        this.syncSession(line.r.sessionId);
        break;
      case "vis":
      case "id":
        this.syncVisit(line.r.visitId);
        break;
      case "ev":
        if (line.r.visitId) this.syncVisit(line.r.visitId);
        this.realtime.syncEvent(line.r.eventId);
        break;
      case "leave":
        this.syncVisit(line.r.visitId);
        if (line.r.performanceVisitId !== line.r.visitId) {
          this.syncVisit(line.r.performanceVisitId);
        }
        break;
      case "fin":
        for (const visitId of [...line.ids, ...line.cold])
          this.syncVisit(visitId);
        for (const sessionId of line.sess) this.syncSession(sessionId);
        break;
    }
    // Rebuild lazily when stale heap entries dominate; no storage reads.
    if (
      this.visitHeap.size >
      (this.state.visits.size + this.state.coldDirectory.size) * 3 + 32
    ) {
      this.rebuildVisitHeap();
    }
    if (
      this.idleHeap.size > this.state.visits.size * 3 + 32 ||
      this.overflowIdleHeap.size > this.state.visits.size * 3 + 32
    )
      this.rebuildIdleHeaps();
    if (this.sessionHeap.size > this.state.sessions.size * 3 + 32) {
      this.rebuildSessionHeap();
    }
    this.pruneDetachedCandidates(line.t);
    if (
      this.detachedHeap.size >
      this.state.detachedVisitorCandidates.size * 3 + 32
    )
      this.rebuildDetachedHeap();
    return result;
  }

  private rebuildVisitHeap(): void {
    while (this.visitHeap.pop()) {
      /* drain stale versions */
    }
    for (const [id, visit] of this.state.visits) {
      const at = visitDeadline(visit);
      if (at !== null)
        this.visitHeap.push({ at, id, version: this.visitVersions.get(id)! });
    }
    for (const [id, reference] of this.state.coldDirectory) {
      if (reference.candidate.status === "open") {
        this.visitHeap.push({
          at: reference.candidate.lastActivityAt + VISIT_TIMEOUT_MS,
          id,
          version: this.visitVersions.get(id)!,
        });
      }
    }
  }

  private rebuildSessionHeap(): void {
    while (this.sessionHeap.pop()) {
      /* drain stale versions */
    }
    for (const [id, session] of this.state.sessions) {
      this.sessionHeap.push({
        at: session.nextDueAt,
        id,
        version: this.sessionVersions.get(id)!,
      });
    }
  }

  private rebuildIdleHeaps(): void {
    while (this.idleHeap.pop()) {
      /* discard stale entries */
    }
    while (this.overflowIdleHeap.pop()) {
      /* discard stale entries */
    }
    for (const [id, visit] of this.state.visits) {
      if (
        visit.status !== "open" &&
        !(visit.status === "complete" && visit.durationSource === "hidden")
      )
        continue;
      const version = this.visitVersions.get(id)!;
      this.idleHeap.push({
        at: visit.lastActivityAt + COLD_IDLE_MS,
        id,
        version,
      });
      this.overflowIdleHeap.push({
        at: visit.lastActivityAt + HOT_OVERFLOW_IDLE_MS,
        id,
        version,
      });
    }
  }

  private due(
    heap: DeadlineHeap,
    versions: Map<string, number>,
    now: number,
    limit: number,
  ): string[] {
    const valid: Deadline[] = [];
    while (valid.length < limit && (heap.peek()?.at ?? Infinity) <= now) {
      const item = heap.pop()!;
      if (versions.get(item.id) === item.version) valid.push(item);
    }
    for (const item of valid) heap.push(item);
    return valid.map((item) => item.id);
  }

  dueVisits(now: number, limit: number): string[] {
    return this.due(this.visitHeap, this.visitVersions, now, limit);
  }

  dueSessions(now: number, limit: number): string[] {
    return this.due(this.sessionHeap, this.sessionVersions, now, limit);
  }

  idleThresholdMs(): number {
    return this.state.visits.size >= HOT_MAX_VISITS
      ? HOT_OVERFLOW_IDLE_MS
      : COLD_IDLE_MS;
  }

  dueIdleVisits(now: number, limit: number): string[] {
    const heap =
      this.state.visits.size >= HOT_MAX_VISITS
        ? this.overflowIdleHeap
        : this.idleHeap;
    return this.due(heap, this.visitVersions, now, limit);
  }

  nextIdleDeadline(): number | null {
    const heap =
      this.state.visits.size >= HOT_MAX_VISITS
        ? this.overflowIdleHeap
        : this.idleHeap;
    while (
      heap.peek() &&
      this.visitVersions.get(heap.peek()!.id) !== heap.peek()!.version
    )
      heap.pop();
    return heap.peek()?.at ?? null;
  }

  nextDeadline(): number | null {
    while (
      this.visitHeap.peek() &&
      this.visitVersions.get(this.visitHeap.peek()!.id) !==
        this.visitHeap.peek()!.version
    ) {
      this.visitHeap.pop();
    }
    while (
      this.sessionHeap.peek() &&
      this.sessionVersions.get(this.sessionHeap.peek()!.id) !==
        this.sessionHeap.peek()!.version
    ) {
      this.sessionHeap.pop();
    }
    const next = Math.min(
      this.visitHeap.peek()?.at ?? Infinity,
      this.sessionHeap.peek()?.at ?? Infinity,
    );
    return Number.isFinite(next) ? next : null;
  }

  diagnostics() {
    return {
      visitVersions: this.visitVersions.size,
      sessionVersions: this.sessionVersions.size,
      detachedVersions: this.detachedVersions.size,
      visitHeap: this.visitHeap.size,
      sessionHeap: this.sessionHeap.size,
      idleHeap: this.idleHeap.size,
      overflowIdleHeap: this.overflowIdleHeap.size,
      detachedHeap: this.detachedHeap.size,
      visitorGroups: this.visitors.size,
    };
  }

  activeNow(now: number): number {
    const visitors = new Set<string>();
    const cutoff = now - ACTIVE_NOW_WINDOW_MS;
    for (
      let minute = Math.floor(cutoff / 60_000);
      minute <= Math.floor(now / 60_000);
      minute += 1
    ) {
      for (const visitId of this.activeBuckets.get(minute) ?? []) {
        const visit = this.state.visits.get(visitId);
        if (visit?.status === "open" && visit.lastActivityAt >= cutoff) {
          visitors.add(visit.pageview.visitorId);
        }
      }
    }
    return visitors.size;
  }

  findVisitor(query: VisitorQuery): VisitorMatch | null {
    const key = `${query.siteId}\u0000${query.visitorId}`;
    const group = this.visitors.get(key);
    return findVisitorCandidate(
      group instanceof Map ? group.values() : group ? [group] : [],
      query,
    );
  }
}
