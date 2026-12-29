import { businessFingerprint } from "@insightflare/sdk-core/registry";

import {
  HIDDEN_LEAVE_GRACE_MS,
  VISIT_TIMEOUT_MS,
  WS_PRESENCE_LEAVE_EVENT,
} from "@/lib/edge/ingest/constants";
import type { AnalyticsSessionState } from "@/lib/edge/ingest/session-state";
import type {
  NormalizedVisibility,
  TrackerPerformancePayload,
} from "@/lib/edge/types";

import { enqueueDependency, wakeVisitDependencies } from "./deps";
import {
  type CoreLine,
  type EventRecord,
  type FrozenVisit,
  isEventRecordV4,
} from "./lines";
import type { PendingLifecycleLine, ReducerState, VisitState } from "./state";

export type ReducerEffect = (
  | { kind: "pageview"; visitId: string; sessionPageIndex: number }
  | { kind: "visit_finalized"; visit: FrozenVisit; receivedAt: number }
  | {
      kind: "duration_finalized";
      visitId: string;
      startedAt: number;
      durationMs: number;
    }
  | { kind: "presence_leave"; visitId: string; eventAt: number }
  | {
      kind: "visibility";
      visitId: string;
      eventAt: number;
      state: "hidden" | "visible";
    }
  | { kind: "identify"; visitId: string; known: boolean }
  | {
      kind: "event";
      eventId: string;
      seq: number;
      /** Null for a standalone (server or Visit-less) M3 event. */
      visitId: string | null;
      record?: EventRecord;
    }
  | {
      kind: "session_ended";
      session: AnalyticsSessionState;
      receivedAt: number;
      endedAt: number;
    }
) & { source?: CoreLine };

export interface ReducerResult {
  changed: boolean;
  effects: ReducerEffect[];
  waitingForVisit: boolean;
  frozen: FrozenVisit[];
}

function performanceSnapshot(visit: VisitState) {
  return {
    perfTtfbMs: visit.perfTtfbMs,
    perfFcpMs: visit.perfFcpMs,
    perfLcpMs: visit.perfLcpMs,
    perfCls: visit.perfCls,
    perfInpMs: visit.perfInpMs,
  };
}

function frozenVisit(visit: VisitState): FrozenVisit {
  if (visit.status !== "complete" && visit.status !== "timeout") {
    throw new Error(`Cannot freeze active Visit ${visit.pageview.visitId}`);
  }
  if (visit.endedAt === null || visit.finalizedAt === null) {
    throw new Error(`Terminal Visit lacks end time ${visit.pageview.visitId}`);
  }
  return {
    visitId: visit.pageview.visitId,
    status: visit.status,
    lastActivityAt: visit.lastActivityAt,
    endedAt: visit.endedAt,
    finalizedAt: visit.finalizedAt,
    durationMs: visit.durationMs,
    durationSource: visit.durationSource as FrozenVisit["durationSource"],
    exitReason: visit.exitReason,
    userId: visit.userId,
    userName: visit.userName,
    ...performanceSnapshot(visit),
  };
}

function addPerformance(
  visit: VisitState,
  performance: TrackerPerformancePayload | null,
  seq: number,
): boolean {
  if (!performance) return false;
  let changed = false;
  const pairs = [
    ["ttfb", "perfTtfbMs"],
    ["fcp", "perfFcpMs"],
    ["lcp", "perfLcpMs"],
    ["cls", "perfCls"],
    ["inp", "perfInpMs"],
  ] as const;
  for (const [source, destination] of pairs) {
    const value = performance[source] ?? null;
    if (visit[destination] !== value) {
      visit[destination] = value;
      changed = true;
    }
  }
  if (changed) visit.lastSeq = seq;
  return changed;
}

/**
 * POST /submit revisions are monotonic per Visit and report kind. A report
 * with a missing revision (legacy /collect) is never rejected. Returns false
 * for a duplicate or older revision, which must not touch any state.
 */
function revisionIsCurrent(
  current: number | undefined,
  revision: number | undefined,
): boolean {
  return revision === undefined || current === undefined || revision > current;
}
function recordRevision(
  visit: VisitState,
  key: "vis" | "id" | "perf",
  revision: number | undefined,
): void {
  if (revision === undefined) return;
  (visit.revisions ??= {})[key] = revision;
}

function advancesVisibilityWatermark(
  visit: VisitState,
  r: NormalizedVisibility,
): boolean {
  return (
    r.revision !== undefined ||
    visit.visibilityAt === null ||
    r.eventAt > visit.visibilityAt
  );
}

function appliesHiddenActivity(
  visit: VisitState,
  r: NormalizedVisibility,
): boolean {
  return (
    visit.lastActivityAt < r.eventAt ||
    (visit.hiddenAt === null && visit.lastActivityAt === r.eventAt)
  );
}

/** Shared admission rule for visibility; cold active Visits still require promotion. */
export function canApplyVisibility(
  visit: VisitState | undefined,
  r: NormalizedVisibility,
): visit is VisitState {
  if (!visit || (visit.status !== "open" && visit.status !== "hidden_pending"))
    return false;
  if (!revisionIsCurrent(visit.revisions?.vis, r.revision)) return false;
  const revisionOrdered =
    visit.revisions?.vis !== undefined && r.revision !== undefined;
  if (
    !revisionOrdered &&
    visit.visibilityAt !== null &&
    r.eventAt < visit.visibilityAt
  )
    return false;
  if (r.visibilityState === "visible" && visit.status === "open")
    return advancesVisibilityWatermark(visit, r);
  if (r.visibilityState === "hidden")
    return (
      visit.status === "open" ||
      appliesHiddenActivity(visit, r) ||
      advancesVisibilityWatermark(visit, r)
    );
  return (
    visit.status === "hidden_pending" &&
    (visit.hiddenAt === null ||
      ((revisionOrdered || r.eventAt >= visit.hiddenAt) &&
        r.eventAt - visit.hiddenAt <= HIDDEN_LEAVE_GRACE_MS))
  );
}

function openKey(visit: VisitState): string {
  return `${visit.pageview.siteId}\u0000${visit.pageview.visitorId}`;
}

function adjustOpenCount(
  state: ReducerState,
  visit: VisitState,
  delta: -1 | 1,
): void {
  const key = openKey(visit);
  const next = (state.openByVisitor.get(key) ?? 0) + delta;
  if (next < 0) throw new Error(`Invalid LogDO open Visit count ${key}`);
  if (next === 0) state.openByVisitor.delete(key);
  else state.openByVisitor.set(key, next);
}

function finalize(
  state: ReducerState,
  visit: VisitState,
  input: {
    status: "complete" | "timeout";
    at: number;
    durationMs: number | null;
    source: FrozenVisit["durationSource"];
    reason: string;
    seq: number;
    receivedAt: number;
    presence: boolean;
    /** AE uses the pre-leave metrics as fallback; D1 uses the new group. */
    priorPerformance?: ReturnType<typeof performanceSnapshot>;
  },
  result: ReducerResult,
): void {
  if (visit.status === "open") adjustOpenCount(state, visit, -1);
  visit.status = input.status;
  visit.lastActivityAt = input.at;
  visit.hiddenAt = null;
  visit.endedAt = input.at;
  visit.finalizedAt = input.at;
  visit.durationMs = input.durationMs;
  visit.durationSource = input.source;
  visit.exitReason = input.reason;
  visit.lastSeq = input.seq;
  const frozen = frozenVisit(visit);
  state.frozen.set(frozen.visitId, frozen);
  result.frozen.push(frozen);
  result.effects.push({
    kind: "visit_finalized",
    visit: input.priorPerformance
      ? { ...frozen, ...input.priorPerformance }
      : frozen,
    receivedAt: input.receivedAt,
  });
  if (input.durationMs !== null && input.durationMs > 0) {
    result.effects.push({
      kind: "duration_finalized",
      visitId: frozen.visitId,
      startedAt: visit.pageview.startedAt,
      durationMs: input.durationMs,
    });
  }
  if (input.presence && !state.openByVisitor.has(openKey(visit))) {
    result.effects.push({
      kind: "presence_leave",
      visitId: frozen.visitId,
      eventAt: input.at,
    });
  }
  result.changed = true;
}

function advanceSession(
  state: ReducerState,
  line: Extract<CoreLine, { k: "pv" }>,
): number {
  const record = line.r;
  const current = state.sessions.get(record.sessionId);
  if (!current) {
    state.sessions.set(record.sessionId, {
      siteId: record.siteId,
      sessionId: record.sessionId,
      visitorId: record.visitorId,
      startedAt: record.startedAt,
      lastActivityAt: record.startedAt,
      pageCount: 1,
      entryPath: record.pathname,
      lastPath: record.pathname,
      lastVisitId: record.visitId,
      nextDueAt: record.startedAt + line.w,
    });
    return 1;
  }
  const isNewest = record.startedAt >= current.lastActivityAt;
  if (isNewest) {
    current.lastPath = record.pathname;
    current.lastVisitId = record.visitId;
  }
  current.visitorId = record.visitorId;
  current.lastActivityAt = Math.max(current.lastActivityAt, record.startedAt);
  current.pageCount += 1;
  current.nextDueAt = current.lastActivityAt + line.w;
  return current.pageCount;
}

function createVisit(line: Extract<CoreLine, { k: "pv" }>): VisitState {
  const r = line.r;
  return {
    pageview: {
      siteId: r.siteId,
      visitId: r.visitId,
      visitorId: r.visitorId,
      sessionId: r.sessionId,
      startedAt: r.startedAt,
      hostname: r.hostname,
      pathname: r.pathname,
      queryString: r.queryString,
      hashFragment: r.hashFragment,
      country: r.country,
    },
    pvSeq: line.s,
    lastSeq: line.s,
    status: "open",
    lastActivityAt: r.startedAt,
    visibilityAt: null,
    hiddenAt: null,
    endedAt: null,
    finalizedAt: null,
    durationMs: null,
    durationSource: "",
    exitReason: "",
    userId: r.userId || "",
    userName: r.userName || "",
    perfTtfbMs: null,
    perfFcpMs: null,
    perfLcpMs: null,
    perfCls: null,
    perfInpMs: null,
  };
}

/** At most two normalized snapshots per orphan, no admission beyond the first capture deadline. */
const SUBMIT_PENDING_TTL_MS = 30 * 60_000;
const SUBMIT_PENDING_MAX_VISITS = 256;
const SUBMIT_PENDING_MAX_PATCH_BYTES = 2048;
type PendingLifecycleInput =
  | Omit<Extract<PendingLifecycleLine, { k: "vis" }>, "s" | "fz">
  | Omit<Extract<PendingLifecycleLine, { k: "leave" }>, "s" | "fz">;

function lifecycleAt(line: PendingLifecycleInput) {
  return line.k === "vis" ? line.r.eventAt : line.r.leaveAt;
}
export function canBufferSubmitLifecycle(
  state: ReducerState,
  line: PendingLifecycleInput,
): boolean {
  const rev = line.r.revision;
  if (
    rev === undefined ||
    !Number.isSafeInteger(rev) ||
    rev < 1 ||
    (line.k === "leave" && (line.r.performanceOnly || line.r.performance)) ||
    state.visits.has(line.r.visitId) ||
    state.coldDirectory.has(line.r.visitId) ||
    lifecycleAt(line) + SUBMIT_PENDING_TTL_MS <= line.t
  )
    return false;
  const old = state.pendingSubmitVisits.get(line.r.visitId);
  if (
    old
      ? old.expiresAt <= line.t
      : state.pendingSubmitVisits.size >= SUBMIT_PENDING_MAX_VISITS
  )
    return false;
  const latest = line.k === "vis" ? old?.visibility : old?.leave;
  return (
    (latest?.r.revision ?? 0) < rev &&
    new TextEncoder().encode(JSON.stringify(line.r)).byteLength <=
      SUBMIT_PENDING_MAX_PATCH_BYTES
  );
}

function applyVisibility(
  state: ReducerState,
  line: Extract<CoreLine, { k: "vis" }>,
  result: ReducerResult,
) {
  const r = line.r;
  const visit = state.visits.get(r.visitId);
  if (!canApplyVisibility(visit, r)) return;
  recordRevision(visit, "vis", r.revision);
  const watermarkOnly =
    (r.visibilityState === "visible" && visit.status === "open") ||
    (r.visibilityState === "hidden" &&
      visit.status === "hidden_pending" &&
      !appliesHiddenActivity(visit, r));
  if (watermarkOnly) {
    visit.visibilityAt =
      visit.visibilityAt === null
        ? r.eventAt
        : Math.max(visit.visibilityAt, r.eventAt);
    result.changed = true;
    return;
  }
  if (r.visibilityState === "hidden") {
    if (visit.status === "open") {
      adjustOpenCount(state, visit, -1);
      visit.status = "hidden_pending";
      visit.hiddenAt = r.eventAt;
    } else {
      visit.hiddenAt ??= r.eventAt;
    }
  } else {
    visit.status = "open";
    adjustOpenCount(state, visit, 1);
    visit.hiddenAt = null;
  }
  visit.lastActivityAt = Math.max(visit.lastActivityAt, r.eventAt);
  visit.visibilityAt =
    visit.visibilityAt === null
      ? r.eventAt
      : Math.max(visit.visibilityAt, r.eventAt);
  visit.lastSeq = line.s;
  result.effects.push({
    kind: "visibility",
    visitId: r.visitId,
    eventAt: r.eventAt,
    state: r.visibilityState,
  });
  result.changed = true;
}

function applyTerminalLeave(
  state: ReducerState,
  line: Extract<CoreLine, { k: "leave" }>,
  result: ReducerResult,
  priorPerformance?: ReturnType<typeof performanceSnapshot>,
) {
  const r = line.r;
  const visit = state.visits.get(r.visitId);
  if (!visit || (visit.status !== "open" && visit.status !== "hidden_pending"))
    return;
  const reported = Math.max(r.leaveAt, visit.pageview.startedAt);
  const hiddenAt =
    visit.hiddenAt !== null && line.clampHiddenAt
      ? Math.max(visit.hiddenAt, visit.pageview.startedAt)
      : visit.hiddenAt;
  const hiddenTimeout =
    hiddenAt !== null && reported - hiddenAt > HIDDEN_LEAVE_GRACE_MS;
  const at = hiddenTimeout ? hiddenAt : reported;
  finalize(
    state,
    visit,
    {
      status: "complete",
      at,
      durationMs: Math.max(0, at - visit.pageview.startedAt),
      source: hiddenTimeout ? "hidden" : "server",
      reason: hiddenTimeout ? "hidden_timeout" : r.exitReason || "pagehide",
      seq: line.s,
      receivedAt: r.receivedAt,
      presence: true,
      priorPerformance,
    },
    result,
  );
}

function applyPendingLifecycle(
  state: ReducerState,
  parent: Extract<CoreLine, { k: "pv" }>,
  result: ReducerResult,
) {
  const pending = state.pendingSubmitVisits.get(parent.r.visitId);
  if (!pending) return;
  state.pendingSubmitVisits.delete(parent.r.visitId);
  if (!parent.submitParent || pending.expiresAt <= parent.t) return;
  const patches = [pending.visibility, pending.leave]
    .filter((line): line is PendingLifecycleLine => line !== undefined)
    .sort((a, b) => lifecycleAt(a) - lifecycleAt(b) || a.s - b.s);
  for (const patch of patches) {
    if (
      patch.r.siteId !== parent.r.siteId ||
      lifecycleAt(patch) < parent.r.startedAt
    )
      continue;
    const before = result.effects.length;
    // Replay uses the parent's durable sequence, while effects retain the original context.
    if (patch.k === "vis")
      applyVisibility(state, { ...patch, s: parent.s }, result);
    else applyTerminalLeave(state, { ...patch, s: parent.s }, result);
    for (const effect of result.effects.slice(before)) effect.source = patch;
  }
}

/** Pure state transition: no clock, storage, D1, AE or WebSocket access. */
export function applyCoreLine(
  state: ReducerState,
  line: CoreLine,
): ReducerResult {
  if (!Number.isSafeInteger(line.s) || line.s !== state.seq + 1) {
    throw new Error(`Noncontiguous LogDO seq ${line.s} after ${state.seq}`);
  }
  const result: ReducerResult = {
    changed: false,
    effects: [],
    waitingForVisit: false,
    frozen: [],
  };
  if ((line.k === "vis" || line.k === "leave") && line.submitPending) {
    if (line.fz?.length || !canBufferSubmitLifecycle(state, line))
      throw new Error("Invalid SDK pending WAL admission");
    const pending = state.pendingSubmitVisits.get(line.r.visitId) ?? {
      expiresAt: Math.min(line.t, lifecycleAt(line)) + SUBMIT_PENDING_TTL_MS,
    };
    if (line.k === "vis") pending.visibility = line;
    else pending.leave = line;
    state.pendingSubmitVisits.set(line.r.visitId, pending);
    state.submitPendingThrough = line.s;
    state.seq = line.s;
    result.changed = true;
    return result;
  }
  switch (line.k) {
    case "pv": {
      const r = line.r;
      if (state.visits.has(r.visitId) || state.coldDirectory.has(r.visitId))
        break;
      const previous = state.visits.get(r.previousVisitId);
      if (
        previous &&
        (previous.status === "open" || previous.status === "hidden_pending")
      ) {
        finalize(
          state,
          previous,
          {
            status: "complete",
            at: r.startedAt,
            durationMs: Math.max(0, r.startedAt - previous.pageview.startedAt),
            source: "server",
            reason: "route_change",
            seq: line.s,
            receivedAt: r.receivedAt,
            presence: false,
          },
          result,
        );
      }
      state.visits.set(r.visitId, createVisit(line));
      const createdVisit = state.visits.get(r.visitId)!;
      adjustOpenCount(state, createdVisit, 1);
      const pendingIdentity = state.pendingIdentitiesByVisit.get(r.visitId);
      if (pendingIdentity) {
        createdVisit.userId = pendingIdentity.userId;
        createdVisit.userName = pendingIdentity.userName;
        recordRevision(createdVisit, "id", pendingIdentity.revision);
        state.pendingIdentitiesByVisit.delete(r.visitId);
      }
      const pendingPerformance = state.pendingPerformanceByVisit.get(r.visitId);
      if (pendingPerformance) {
        addPerformance(createdVisit, pendingPerformance.performance, line.s);
        recordRevision(createdVisit, "perf", pendingPerformance.revision);
        state.pendingPerformanceByVisit.delete(r.visitId);
      }
      wakeVisitDependencies(
        state,
        r.visitId,
        state.pendingEventsByVisit.get(r.visitId) ?? [],
        line.t,
      );
      const sessionPageIndex = advanceSession(state, line);
      result.effects.push({
        kind: "pageview",
        visitId: r.visitId,
        sessionPageIndex,
      });
      for (const eventId of state.pendingEventsByVisit.get(r.visitId) ?? []) {
        const event = state.events.get(eventId);
        if (event?.waitingForVisit) {
          event.waitingForVisit = false;
          // The dependency consumer delivers this deferred event after
          // confirmed D1 insertion. Snapshot visibility follows the local
          // parent immediately, but AE/WS must not be emitted twice.
        }
      }
      state.pendingEventsByVisit.delete(r.visitId);
      applyPendingLifecycle(state, line, result);
      result.changed = true;
      break;
    }
    case "vis":
      applyVisibility(state, line, result);
      break;
    case "leave": {
      const r = line.r;
      const perfVisit = state.visits.get(r.performanceVisitId);
      const priorPerformance =
        perfVisit && r.performance && r.performanceVisitId === r.visitId
          ? performanceSnapshot(perfVisit)
          : undefined;
      const pendingPerf = state.pendingPerformanceByVisit.get(
        r.performanceVisitId,
      );
      if (
        r.performanceOnly &&
        !revisionIsCurrent(
          perfVisit ? perfVisit.revisions?.perf : pendingPerf?.revision,
          r.revision,
        )
      )
        break;
      if (perfVisit) {
        if (r.performanceOnly) recordRevision(perfVisit, "perf", r.revision);
        result.changed =
          addPerformance(perfVisit, r.performance, line.s) || result.changed;
      } else if (r.performance) {
        state.pendingPerformanceByVisit.set(r.performanceVisitId, {
          // V1 writes the complete metric group for every report. Omitted
          // fields therefore clear values from the prior report.
          performance: { ...r.performance },
          seq: line.s,
          ...(r.performanceOnly && r.revision !== undefined
            ? { revision: r.revision }
            : {}),
        });
        enqueueDependency(
          state,
          "performance",
          r.performanceVisitId,
          r.performanceVisitId,
          line.s,
          line.t,
        );
        result.changed = true;
      }
      if (r.performanceOnly) break;
      applyTerminalLeave(state, line, result, priorPerformance);
      break;
    }
    case "id": {
      const r = line.r;
      const visit = state.visits.get(r.visitId);
      if (
        !revisionIsCurrent(
          visit
            ? visit.revisions?.id
            : state.pendingIdentitiesByVisit.get(r.visitId)?.revision,
          r.revision,
        )
      )
        break;
      if (visit) recordRevision(visit, "id", r.revision);
      if (visit) {
        if (visit.userId !== r.userId || visit.userName !== r.userName) {
          visit.userId = r.userId;
          visit.userName = r.userName;
          visit.lastSeq = line.s;
          result.changed = true;
        }
      } else {
        state.pendingIdentitiesByVisit.set(r.visitId, {
          userId: r.userId,
          userName: r.userName,
          seq: line.s,
          ...(r.revision !== undefined ? { revision: r.revision } : {}),
        });
        enqueueDependency(
          state,
          "identify",
          r.visitId,
          r.visitId,
          line.s,
          line.t,
        );
        result.changed = true;
      }
      result.effects.push({
        kind: "identify",
        visitId: r.visitId,
        known: !!visit,
      });
      break;
    }
    case "ev": {
      const r = line.r;
      if (state.events.has(r.eventId)) {
        line.duplicate = true;
        break;
      }
      if (line.duplicate)
        throw new Error("LogDO duplicate event replay mismatch");
      if (isEventRecordV4(r)) {
        // M3 facts never wait for a parent Visit. Only an explicit browser
        // interaction extends a known open Visit; server and system facts
        // never create PV, session or online activity.
        const visit = r.visitId ? state.visits.get(r.visitId) : undefined;
        const business =
          r.systemId === null
            ? null
            : businessFingerprint(r.systemId, JSON.parse(r.eventDataJson));
        state.events.set(r.eventId, {
          eventId: r.eventId,
          visitId: r.visitId ?? "",
          occurredAt: r.occurredAt,
          receivedAt: r.receivedAt,
          seq: line.s,
          waitingForVisit: false,
          presenceLeave: r.eventName === WS_PRESENCE_LEAVE_EVENT,
          ...(r.systemId === null ? {} : { system: true as const }),
          ...(business === null ? {} : { business }),
        });
        if (
          visit &&
          r.source === "browser" &&
          visit.status === "open" &&
          r.occurredAt > visit.lastActivityAt
        ) {
          visit.lastActivityAt = r.occurredAt;
          visit.lastSeq = line.s;
        }
        if (r.systemId === null)
          result.effects.push({
            kind: "event",
            eventId: r.eventId,
            seq: line.s,
            visitId: r.visitId,
            record: r,
          });
        result.changed = true;
        break;
      }
      const visit = state.visits.get(r.visitId);
      state.events.set(r.eventId, {
        eventId: r.eventId,
        visitId: r.visitId,
        occurredAt: r.occurredAt,
        receivedAt: r.receivedAt,
        seq: line.s,
        waitingForVisit: !visit,
        presenceLeave: r.eventName === WS_PRESENCE_LEAVE_EVENT,
      });
      if (!visit) {
        const pending = state.pendingEventsByVisit.get(r.visitId) ?? [];
        pending.push(r.eventId);
        state.pendingEventsByVisit.set(r.visitId, pending);
        enqueueDependency(state, "event", r.eventId, r.visitId, line.s, line.t);
        result.waitingForVisit = true;
      } else {
        if (visit.status === "open" && r.occurredAt > visit.lastActivityAt) {
          visit.lastActivityAt = r.occurredAt;
          visit.lastSeq = line.s;
        }
        result.effects.push({
          kind: "event",
          eventId: r.eventId,
          seq: line.s,
          visitId: r.visitId,
          record: r,
        });
      }
      result.changed = true;
      break;
    }
    case "fin": {
      for (const visitId of [...line.ids, ...line.cold]) {
        const visit = state.visits.get(visitId);
        if (!visit) continue;
        if (
          visit.status === "hidden_pending" &&
          visit.hiddenAt !== null &&
          visit.hiddenAt + HIDDEN_LEAVE_GRACE_MS <= line.t
        ) {
          const at = line.clampHiddenAt
            ? Math.max(visit.hiddenAt, visit.pageview.startedAt)
            : visit.hiddenAt;
          finalize(
            state,
            visit,
            {
              status: "complete",
              at,
              durationMs: Math.max(0, at - visit.pageview.startedAt),
              source: "hidden",
              reason: "hidden_timeout",
              seq: line.s,
              receivedAt: line.t,
              presence: true,
            },
            result,
          );
        } else if (
          (visit.status === "open" ||
            (visit.status === "hidden_pending" && visit.hiddenAt === null)) &&
          visit.lastActivityAt + VISIT_TIMEOUT_MS <= line.t
        ) {
          finalize(
            state,
            visit,
            {
              status: "timeout",
              at: line.t,
              durationMs: null,
              source: "timeout",
              reason: "timeout",
              seq: line.s,
              receivedAt: line.t,
              presence: true,
            },
            result,
          );
        }
      }
      for (const sessionId of line.sess) {
        const session = state.sessions.get(sessionId);
        if (!session || session.nextDueAt > line.t) continue;
        result.effects.push({
          kind: "session_ended",
          session: { ...session },
          receivedAt: line.t,
          endedAt: Math.max(line.t, session.lastActivityAt),
        });
        state.sessions.delete(sessionId);
        result.changed = true;
      }
      break;
    }
  }
  if (
    line.fz !== undefined &&
    JSON.stringify(line.fz) !== JSON.stringify(result.frozen)
  ) {
    throw new Error(`Frozen Visit mismatch at seq ${line.s}`);
  }
  if (line.fz === undefined && result.frozen.length > 0)
    line.fz = result.frozen;
  const affectedVisits = (() => {
    switch (line.k) {
      case "pv":
        return [line.r.visitId, line.r.previousVisitId];
      case "vis":
      case "id":
        return [line.r.visitId];
      case "ev":
        return line.r.visitId ? [line.r.visitId] : [];
      case "leave":
        return [line.r.visitId, line.r.performanceVisitId];
      case "fin":
        return [...line.ids, ...line.cold];
    }
  })();
  for (const visitId of new Set(affectedVisits)) {
    if (state.visits.get(visitId)?.lastSeq === line.s)
      state.dirtyWatermark.set(visitId, line.s);
  }
  state.seq = line.s;
  return result;
}
