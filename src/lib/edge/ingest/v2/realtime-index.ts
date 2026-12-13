import type { ReducerState } from "./state";

const MINUTE = 60_000;

interface Entry {
  id: string;
  at: number;
  seq: number;
  presenceLeave?: boolean;
}
class TimeIndex {
  private readonly buckets = new Map<number, Map<string, Entry>>();
  private readonly entries = new Map<string, Entry>();

  set(id: string, at: number | null, seq = 0, presenceLeave = false) {
    const old = this.entries.get(id);
    if (
      old &&
      old.at === at &&
      old.seq === seq &&
      old.presenceLeave === presenceLeave
    )
      return;
    if (old) {
      const minute = Math.floor(old.at / MINUTE);
      const bucket = this.buckets.get(minute)!;
      bucket.delete(id);
      if (!bucket.size) this.buckets.delete(minute);
      this.entries.delete(id);
    }
    if (at === null) return;
    const minute = Math.floor(at / MINUTE);
    const bucket = this.buckets.get(minute) ?? new Map<string, Entry>();
    const entry = { id, at, seq, presenceLeave };
    bucket.set(id, entry);
    this.buckets.set(minute, bucket);
    this.entries.set(id, entry);
  }

  *range(from: number, to: number): Iterable<Entry> {
    if (to < from) return;
    const first = Math.floor(from / MINUTE);
    const last = Math.floor(to / MINUTE);
    // Arbitrary legacy from=0 must not walk millions of empty minutes.
    const minutes =
      last - first + 1 <= this.buckets.size
        ? Array.from({ length: last - first + 1 }, (_, i) => first + i)
        : [...this.buckets.keys()].filter((m) => m >= first && m <= last);
    for (const minute of minutes)
      for (const entry of this.buckets.get(minute)?.values() ?? [])
        if (entry.at >= from && entry.at <= to) yield entry;
  }
}

/** Rebuildable time and session indexes, updated on live transitions and replay. */
export class RealtimeIndex {
  readonly starts = new TimeIndex();
  readonly ends = new TimeIndex();
  readonly events = new TimeIndex();
  readonly active = new TimeIndex();
  private readonly sessionByVisit = new Map<string, string>();
  private readonly sessions = new Map<string, Map<string, number>>();

  constructor(private readonly state: ReducerState) {
    for (const id of state.visits.keys()) this.syncVisit(id);
    for (const id of state.coldDirectory.keys()) this.syncVisit(id);
    for (const id of state.events.keys()) this.syncEvent(id);
  }

  syncVisit(id: string) {
    const hot = this.state.visits.get(id);
    const cold = this.state.coldDirectory.get(id);
    const pv = hot?.pageview ?? cold?.candidate;
    const status = hot?.status ?? cold?.candidate.status;
    const activity = hot?.lastActivityAt ?? cold?.candidate.lastActivityAt;
    const seq = hot?.pvSeq ?? cold?.pvSeq ?? 0;
    const end = hot
      ? hot.endedAt
      : status === "complete" || status === "timeout"
        ? (activity ?? null)
        : null;
    this.starts.set(id, pv?.startedAt ?? null, seq);
    this.ends.set(id, end, seq);
    this.active.set(id, status === "open" ? (activity ?? null) : null, seq);

    const prior = this.sessionByVisit.get(id);
    const next = pv ? pv.siteId + "\u0000" + pv.sessionId : undefined;
    if (prior !== undefined && prior !== next) {
      const group = this.sessions.get(prior)!;
      group.delete(id);
      if (!group.size) this.sessions.delete(prior);
      this.sessionByVisit.delete(id);
    }
    if (next !== undefined && pv) {
      const group = this.sessions.get(next) ?? new Map<string, number>();
      group.set(id, pv.startedAt);
      this.sessions.set(next, group);
      this.sessionByVisit.set(id, next);
    }
  }

  syncEvent(id: string) {
    const candidate = this.state.events.get(id);
    const event =
      candidate &&
      !candidate.system &&
      !this.state.quarantined.has(candidate.seq)
        ? candidate
        : undefined;
    this.events.set(
      id,
      event?.occurredAt ?? null,
      event?.seq ?? 0,
      event?.presenceLeave ?? false,
    );
  }

  previous(
    id: string,
    startedAt: number,
  ): { previousVisitId: string; previousVisitStartedAt: number | null } {
    const key = this.sessionByVisit.get(id);
    let previousVisitId = "";
    let previousVisitStartedAt: number | null = null;
    for (const [candidate, at] of (key === undefined
      ? undefined
      : this.sessions.get(key)) ?? []) {
      if (at >= startedAt) continue;
      if (
        previousVisitStartedAt === null ||
        at > previousVisitStartedAt ||
        (at === previousVisitStartedAt && candidate > previousVisitId)
      ) {
        previousVisitId = candidate;
        previousVisitStartedAt = at;
      }
    }
    return { previousVisitId, previousVisitStartedAt };
  }
}
