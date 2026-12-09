import { ORPHAN_VISIT_PATCH_TIMEOUT_MS } from "@/lib/edge/ingest/constants";
import type { DependencyState, ReducerState } from "@/lib/edge/ingest/v2/state";

import type { ControlLine } from "./lines";
import {
  appendWalLineInTransaction,
  readWalMeta,
  type WalStorage,
  walTransaction,
} from "./wal";

const INITIAL_RETRY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;

export function dependencyKey(
  kind: DependencyState["kind"],
  id: string,
): string {
  return `${kind}\u0000${id}`;
}

export function enqueueDependency(
  state: ReducerState,
  kind: DependencyState["kind"],
  id: string,
  visitId: string,
  seq: number,
  now: number,
): void {
  state.dependencies.set(dependencyKey(kind, id), {
    kind,
    visitId,
    seq,
    firstAt: now,
    attempts: 0,
    nextDueAt: now + INITIAL_RETRY_MS,
  });
}

export function wakeVisitDependencies(
  state: ReducerState,
  visitId: string,
  eventIds: readonly string[],
  now: number,
): void {
  const keys = [
    dependencyKey("identify", visitId),
    dependencyKey("performance", visitId),
    ...eventIds.map((id) => dependencyKey("event", id)),
  ];
  for (const key of keys) {
    const dependency = state.dependencies.get(key);
    if (dependency?.visitId === visitId)
      dependency.nextDueAt = Math.min(dependency.nextDueAt, now);
  }
}

export function markDependencyFailure(
  state: ReducerState,
  key: string,
  now: number,
): void {
  const dependency = state.dependencies.get(key);
  if (!dependency) throw new Error(`Unknown LogDO dependency ${key}`);
  dependency.attempts += 1;
  dependency.nextDueAt =
    now +
    Math.min(
      MAX_RETRY_MS,
      INITIAL_RETRY_MS * 2 ** Math.min(dependency.attempts - 1, 10),
    );
}

export function dueDependencies(
  state: ReducerState,
  now: number,
  limit: number,
  maxSeq = Infinity,
  skip?: ReadonlySet<string>,
): Array<[string, DependencyState]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 400)
    throw new Error("Invalid LogDO dependency budget");
  return [...state.dependencies]
    .filter(
      ([key, dependency]) =>
        !skip?.has(key) &&
        dependency.nextDueAt <= now &&
        dependency.seq <= maxSeq,
    )
    .sort((a, b) => a[1].nextDueAt - b[1].nextDueAt || a[1].seq - b[1].seq)
    .slice(0, limit);
}

export type DependencyOutcome = Extract<
  ControlLine,
  { k: "dep" }
>["outcomes"][number];

/** A Visit patch may be discarded only after its parent can no longer appear. */
export function isExpiredVisitPatch(
  dependency: DependencyState,
  now: number,
): boolean {
  return (
    dependency.kind !== "event" &&
    dependency.firstAt <= now - ORPHAN_VISIT_PATCH_TIMEOUT_MS
  );
}

/** Apply only the exact revision captured before the asynchronous D1 work. */
export function applyDependencyLine(
  state: ReducerState,
  line: Extract<ControlLine, { k: "dep" }>,
): void {
  if (line.s !== state.seq + 1)
    throw new Error("Noncontiguous LogDO dependency outcome");
  for (const outcome of line.outcomes) {
    const current = state.dependencies.get(outcome.key);
    if (!current || current.seq !== outcome.seq) continue;
    if (outcome.action === "retry") {
      markDependencyFailure(state, outcome.key, line.t);
      continue;
    }
    if (
      outcome.action === "orphan" &&
      current.kind !== "event" &&
      !isExpiredVisitPatch(current, line.t)
    )
      throw new Error("Cannot discard a LogDO Visit patch as an orphan");
    if (outcome.candidate) {
      if (
        current.kind !== "event" ||
        outcome.action !== "resolved" ||
        outcome.candidate.visitId !== current.visitId ||
        outcome.candidate.source !== "persisted" ||
        !Number.isSafeInteger(outcome.candidate.lastActivityAt)
      )
        throw new Error("Invalid LogDO dependency candidate projection");
      state.detachedVisitorCandidates.set(
        outcome.candidate.visitId,
        outcome.candidate,
      );
    }
    state.dependencies.delete(outcome.key);
    if (current.kind === "event") {
      const eventId = outcome.key.slice("event\u0000".length);
      const event = state.events.get(eventId);
      if (event?.seq === current.seq) {
        if (outcome.action === "orphan") state.events.delete(eventId);
        else event.waitingForVisit = false;
      }
      const pending = state.pendingEventsByVisit.get(current.visitId);
      if (pending) {
        const remaining = pending.filter((id) => id !== eventId);
        if (remaining.length)
          state.pendingEventsByVisit.set(current.visitId, remaining);
        else state.pendingEventsByVisit.delete(current.visitId);
      }
    } else if (current.kind === "identify") {
      if (
        state.pendingIdentitiesByVisit.get(current.visitId)?.seq === current.seq
      )
        state.pendingIdentitiesByVisit.delete(current.visitId);
    } else if (
      state.pendingPerformanceByVisit.get(current.visitId)?.seq === current.seq
    ) {
      state.pendingPerformanceByVisit.delete(current.visitId);
    }
  }
  state.seq = line.s;
}

/** Outcome and retry schedule survive hibernation without extra tables. */
export function persistDependencyOutcomes(
  storage: WalStorage,
  state: ReducerState,
  outcomes: readonly DependencyOutcome[],
  now: number,
): void {
  const current = outcomes.filter(
    (outcome) => state.dependencies.get(outcome.key)?.seq === outcome.seq,
  );
  if (!current.length) return;
  const line: Extract<ControlLine, { k: "dep" }> = {
    s: state.seq + 1,
    t: now,
    k: "dep",
    outcomes: current.map((outcome) => ({ ...outcome })),
  };
  walTransaction(storage, () => {
    const meta = readWalMeta(storage);
    if (!meta || meta.seq !== state.seq || meta.epoch !== state.epoch)
      throw new Error("LogDO dependency outcome has stale WAL head");
    appendWalLineInTransaction(storage, line);
  });
  applyDependencyLine(state, line);
}
