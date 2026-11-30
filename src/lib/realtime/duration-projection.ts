/**
 * Internal duration projection. Not a transport guarantee: the caller must
 * establish a coherent baseline and complete mutation coverage before use.
 * No timers, no storage reads, no estimation of unfinished visits.
 */
export interface DurationContribution {
  readonly visitId: string;
  readonly startedAt: number;
  /** Source revision, comparable only within one visit. */
  readonly revision: number;
  readonly durationMs: number | null;
}
export interface DurationRevision extends DurationContribution {
  readonly previousDurationMs: number | null;
}
export const MAX_DURATION_TRACKED_VISITS = 5_000;
/** Current ingestion only changes open/hidden_pending visits into a terminal
 * state once. V1 encodes that immutable final contribution, not presence. */
export const REALTIME_DURATION_FINALIZED = "duration-finalized-v1";
export const MAX_DURATION_BASELINE_BYTES = 96 * 1024;
export type DurationFinalization = readonly [
  visitId: string,
  startedAt: number,
  durationMs: number | null,
];
export type DurationSeed = readonly [
  visitId: string,
  startedAt: number,
  terminal: 0 | 1,
  durationMs: number | null,
];
export interface RealtimeDurationBaseline {
  readonly totalDurationMs: number;
  readonly mutable: readonly DurationSeed[];
  readonly bucketDurations?: readonly number[];
}
export function decodeDurationFinalization(
  value: unknown,
): DurationFinalization | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const [visitId, startedAt, durationMs] = value;
  return typeof visitId === "string" &&
    visitId.length > 0 &&
    visitId.length <= 128 &&
    Number.isSafeInteger(startedAt) &&
    startedAt >= 0 &&
    validDuration(durationMs)
    ? [visitId, startedAt, durationMs]
    : null;
}
const validDuration = (value: number | null) =>
  value === null || (Number.isSafeInteger(value) && value >= 0);
const valueOf = (value: number | null) => value ?? 0;
function validFact(fact: DurationContribution) {
  return (
    typeof fact.visitId === "string" &&
    fact.visitId.length > 0 &&
    fact.visitId.length <= 128 &&
    Number.isSafeInteger(fact.startedAt) &&
    fact.startedAt >= 0 &&
    Number.isSafeInteger(fact.revision) &&
    fact.revision >= 0 &&
    validDuration(fact.durationMs)
  );
}
/**
 * The baseline sum includes all persisted report contributions. Only
 * potentially mutable contributions are indexed. A new visit must be
 * explicitly introduced by a validated new-pageview fact, never inferred
 * from a leave/presence event.
 */
export function createDurationProjection(baseline: {
  fromMs: number;
  endExclusiveMs: number;
  totalDurationMs: number;
  mutable: readonly DurationContribution[];
}) {
  const tracked = new Map<string, DurationContribution>();
  let end = baseline.endExclusiveMs;
  let sum = baseline.totalDurationMs;
  let valid =
    [baseline.fromMs, end, sum].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) &&
    end > baseline.fromMs &&
    baseline.mutable.length <= MAX_DURATION_TRACKED_VISITS;
  const inRange = (fact: DurationContribution) =>
    fact.startedAt >= baseline.fromMs && fact.startedAt < end;
  const fail = () => {
    valid = false;
    tracked.clear();
    return false;
  };
  let mutableSum = 0;
  if (valid)
    for (const fact of baseline.mutable) {
      if (!validFact(fact) || !inRange(fact) || tracked.has(fact.visitId)) {
        fail();
        break;
      }
      mutableSum += valueOf(fact.durationMs);
      tracked.set(fact.visitId, { ...fact });
    }
  if (!Number.isSafeInteger(mutableSum) || mutableSum > sum) fail();
  return {
    read: () => (valid ? sum : null),
    hasVisit: (id: string) => valid && tracked.has(id),
    advanceEnd(next: number) {
      if (!valid || !Number.isSafeInteger(next) || next < end) return fail();
      end = next;
      return true;
    },
    addVisit(fact: DurationContribution) {
      if (
        !valid ||
        !validFact(fact) ||
        !inRange(fact) ||
        fact.durationMs !== null
      )
        return fail();
      const previous = tracked.get(fact.visitId);
      if (previous) {
        // Replayed original creation after a revision cannot reset the contribution.
        if (
          fact.startedAt !== previous.startedAt ||
          fact.revision > previous.revision ||
          (fact.revision === previous.revision && previous.durationMs !== null)
        )
          return fail();
        return true;
      }
      if (tracked.size >= MAX_DURATION_TRACKED_VISITS) return fail();
      tracked.set(fact.visitId, { ...fact });
      return true;
    },
    revise(fact: DurationRevision) {
      if (
        !valid ||
        !validFact(fact) ||
        !validDuration(fact.previousDurationMs) ||
        !inRange(fact)
      )
        return fail();
      const previous = tracked.get(fact.visitId);
      // Unknown old visits cannot be treated as new zero-duration visits.
      if (!previous || previous.startedAt !== fact.startedAt) return fail();
      if (fact.revision < previous.revision) return true;
      if (fact.revision === previous.revision)
        return fact.durationMs === previous.durationMs || fail();
      if (fact.previousDurationMs !== previous.durationMs) return fail();
      const next =
        sum + valueOf(fact.durationMs) - valueOf(previous.durationMs);
      if (!Number.isSafeInteger(next) || next < 0) return fail();
      sum = next;
      tracked.set(fact.visitId, {
        visitId: fact.visitId,
        startedAt: fact.startedAt,
        revision: fact.revision,
        durationMs: fact.durationMs,
      });
      return true;
    },
    invalidate: fail,
  };
}
