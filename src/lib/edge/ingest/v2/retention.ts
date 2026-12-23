import {
  FLUSHED_BUFFER_RETENTION_MS,
  VISIT_TIMEOUT_MS,
} from "@/lib/edge/ingest/constants";

import { dependencyKey } from "./deps";
import type { MemoryIndexes } from "./indexes";
import type { ControlLine } from "./lines";
import type { ReducerState } from "./state";
import { VISITOR_CANDIDATE_RETENTION_MS } from "./visitor-index";

type PruneLine = Extract<ControlLine, { k: "prune" }>;

function visitPruneAt(state: ReducerState, id: string): number | null {
  // A late identify/performance may have been absorbed into the local Visit
  // before its dependency acknowledgement. Keep that authoritative state
  // until the dependency consumer has confirmed the absorbed revision.
  if (
    state.dirtyWatermark.has(id) ||
    state.dependencies.has(dependencyKey("identify", id)) ||
    state.dependencies.has(dependencyKey("performance", id))
  )
    return null;
  const hot = state.visits.get(id);
  if (hot) {
    if (hot.status === "timeout") return 0;
    if (hot.status !== "complete") return null;
    const hidden =
      hot.durationSource === "hidden" || hot.exitReason === "hidden_timeout";
    return (
      (hot.finalizedAt ?? hot.endedAt ?? hot.pageview.startedAt) +
      (hidden ? VISIT_TIMEOUT_MS : FLUSHED_BUFFER_RETENTION_MS) +
      1
    );
  }
  const cold = state.coldDirectory.get(id);
  return cold?.candidate.status === "complete" ? cold.deadline + 1 : null;
}

function eventPruneAt(state: ReducerState, id: string): number | null {
  const event = state.events.get(id);
  if (
    !event ||
    (!event.importedClean && event.seq > state.cursor) ||
    event.waitingForVisit ||
    state.dependencies.has(dependencyKey("event", id))
  )
    return null;
  return event.occurredAt + FLUSHED_BUFFER_RETENTION_MS + 1;
}

export function candidatePruneAt(
  state: ReducerState,
  id: string,
): number | null {
  const candidate = state.detachedVisitorCandidates.get(id);
  return candidate
    ? candidate.lastActivityAt + VISITOR_CANDIDATE_RETENTION_MS + 1
    : null;
}

/** Only maintenance/recovery uses this scan, never the ingest hot path. */
export function planRetention(
  state: ReducerState,
  now: number,
  limit = 128,
): {
  nextAt: number | null;
  /** Earliest remaining deadline after applying this exact deletion set. */
  nextRemainingAt: number | null;
  visits: string[];
  events: string[];
  candidates: string[];
  submitPending?: string[];
} {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 400)
    throw new Error("Invalid LogDO retention budget");
  const visits: string[] = [];
  const events: string[] = [];
  const candidates: string[] = [];
  const submitPending: string[] = [];
  let nextAt = Infinity;
  let nextRemainingAt = Infinity;
  let remaining = limit;
  const consider = (id: string, at: number | null, target: string[]) => {
    if (at === null) return;
    nextAt = Math.min(nextAt, at);
    if (at <= now && remaining > 0) {
      target.push(id);
      remaining--;
    } else nextRemainingAt = Math.min(nextRemainingAt, at);
  };
  for (const id of state.visits.keys())
    consider(id, visitPruneAt(state, id), visits);
  for (const id of state.coldDirectory.keys())
    consider(id, visitPruneAt(state, id), visits);
  for (const id of state.events.keys())
    consider(id, eventPruneAt(state, id), events);
  for (const id of state.detachedVisitorCandidates.keys())
    consider(id, candidatePruneAt(state, id), candidates);
  for (const [id, pending] of state.pendingSubmitVisits)
    consider(id, pending.expiresAt, submitPending);
  return {
    ...(submitPending.length ? { submitPending } : {}),
    nextAt: Number.isFinite(nextAt) ? nextAt : null,
    nextRemainingAt: Number.isFinite(nextRemainingAt) ? nextRemainingAt : null,
    visits,
    events,
    candidates,
  };
}

/** The exact deletion set is durable; replay never uses the current clock. */
export function applyRetentionLine(
  state: ReducerState,
  indexes: MemoryIndexes,
  line: PruneLine,
): void {
  if (line.s !== state.seq + 1)
    throw new Error("Noncontiguous LogDO retention");
  const eligible = (at: number | null) => at !== null && at <= line.t;
  for (const id of line.visits)
    if (!eligible(visitPruneAt(state, id)))
      throw new Error("Unsafe LogDO Visit retention");
  for (const id of line.events)
    if (!eligible(eventPruneAt(state, id)))
      throw new Error("Unsafe LogDO Event retention");
  for (const id of line.candidates)
    if (!eligible(candidatePruneAt(state, id)))
      throw new Error("Unsafe LogDO candidate retention");
  for (const id of line.submitPending ?? [])
    if (!eligible(state.pendingSubmitVisits.get(id)?.expiresAt ?? null))
      throw new Error("Unsafe SDK pending retention");
  for (const id of line.submitPending ?? [])
    state.pendingSubmitVisits.delete(id);
  for (const id of line.visits) {
    state.visits.delete(id);
    state.coldDirectory.delete(id);
    state.frozen.delete(id);
    indexes.syncVisit(id);
  }
  for (const id of line.events) {
    state.events.delete(id);
    indexes.realtime.syncEvent(id);
  }
  for (const id of line.candidates) indexes.removeDetachedCandidate(id);
  state.seq = line.s;
}
