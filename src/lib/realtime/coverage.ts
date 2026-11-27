import { addZonedInterval, isValidTimeZone } from "@/lib/analytics/time-zone";
import type {
  RealtimeChannelState,
  RealtimeEvent,
  RealtimeViewsBaseline,
  RealtimeViewsTrendBucket,
} from "@/lib/realtime/types";
import { REALTIME_BASELINE_TAIL_MAX_MS } from "@/lib/realtime/types";

type ObservedPageview = Pick<
  RealtimeEvent,
  "siteId" | "eventKind" | "eventType" | "visitId" | "startedAt" | "eventAt"
>;

/**
 * An exact union of the supplied observed identities, not a complete live
 * report. The caller must still establish source continuity, authorization
 * generation and absence of unobserved writes before displaying live totals.
 * This deliberately rejects late facts outside the captured raw tail and
 * conflicting immutable timestamps, rather than guessing membership.
 */
export function mergeObservedOverviewViews(
  baseline: RealtimeViewsBaseline,
  scope: { siteId: string; fromMs: number; endExclusiveMs: number },
  facts: Iterable<ObservedPageview>,
): { views: number; additionalViews: number } | null {
  if (
    baseline.version !== 1 ||
    !baseline.siteId ||
    baseline.siteId !== scope.siteId ||
    baseline.fromMs !== scope.fromMs ||
    ![
      baseline.fromMs,
      baseline.tailFromMs,
      baseline.endExclusiveMs,
      baseline.capturedAtMs,
      scope.endExclusiveMs,
    ].every(Number.isSafeInteger) ||
    baseline.tailFromMs < baseline.fromMs ||
    baseline.tailFromMs >= baseline.endExclusiveMs ||
    baseline.endExclusiveMs - baseline.tailFromMs >
      REALTIME_BASELINE_TAIL_MAX_MS ||
    scope.endExclusiveMs < baseline.endExclusiveMs ||
    !Number.isSafeInteger(baseline.historicalViews) ||
    baseline.historicalViews < 0 ||
    baseline.persistedTail.length > 5000
  )
    return null;
  const seen = new Map<string, number>();
  for (const [id, at] of baseline.persistedTail) {
    if (
      typeof id !== "string" ||
      !id ||
      !Number.isSafeInteger(at) ||
      at < baseline.tailFromMs ||
      at >= baseline.endExclusiveMs ||
      seen.has(id)
    )
      return null;
    seen.set(id, at);
  }
  let additionalViews = 0;
  let observed = 0;
  for (const fact of facts) {
    if (++observed > 30_000) return null;
    // Custom events may be named "visit"; never infer a pageview from its name.
    if (fact.eventKind !== "pageview") continue;
    if (
      fact.siteId !== scope.siteId ||
      !fact.visitId ||
      typeof fact.startedAt !== "number" ||
      !Number.isSafeInteger(fact.startedAt) ||
      fact.eventAt !== fact.startedAt
    )
      return null;
    const at = fact.startedAt;
    if (at < scope.fromMs || at >= scope.endExclusiveMs) continue;
    if (at < baseline.tailFromMs) return null;
    const previous = seen.get(fact.visitId);
    if (previous !== undefined) {
      if (previous !== at) return null;
      continue;
    }
    seen.set(fact.visitId, at);
    additionalViews++;
  }
  const views = baseline.historicalViews + seen.size;
  return Number.isSafeInteger(views) ? { views, additionalViews } : null;
}

export interface ObservedViewsScope {
  siteId: string;
  fromMs: number;
  tailFromMs: number;
  endExclusiveMs: number;
}

export type ObservedViewsResult =
  | { phase: "collecting" }
  | {
      phase: "observed";
      views: number;
      additionalViews: number;
      endExclusiveMs: number;
    }
  | {
      phase: "invalid";
      reason: "scope" | "baseline" | "fact" | "budget" | "gap" | "disposed";
    };

const MAX_TREND_BUCKETS = 2000;
// Bound synchronous calendar work after suspension or a large clock jump.
const MAX_TREND_EXTENSION_BUCKETS = 64;

/**
 * A view-only projection of an already validated baseline. Bucket boundaries
 * are supplied by the same calendar aggregation, including DST boundaries.
 * No independent identity index or event history is maintained.
 */
function createObservedTrend(baseline: RealtimeViewsBaseline) {
  const rows = baseline.trend;
  if (
    !Array.isArray(rows) ||
    rows.length === 0 ||
    rows.length > MAX_TREND_BUCKETS
  )
    return null;
  const counts: number[] = [];
  let sum = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length !== 3) return null;
    const [start, end, views] = row;
    if (
      ![start, end, views].every(Number.isSafeInteger) ||
      start >= end ||
      views < 0 ||
      start >= baseline.endExclusiveMs ||
      (i === 0
        ? start > baseline.fromMs || end <= baseline.fromMs
        : start !== rows[i - 1][1])
    )
      return null;
    sum += views;
    if (!Number.isSafeInteger(sum)) return null;
    counts.push(views);
  }
  let limit = rows[rows.length - 1][1];
  if (
    limit < baseline.endExclusiveMs ||
    sum !== baseline.historicalViews + baseline.persistedTail.length
  )
    return null;
  const bounds = rows.map(([start, end]) => [start, end] as const);
  const calendar = baseline.trendCalendar;
  if (calendar !== undefined) {
    if (
      !calendar ||
      !["minute", "hour", "day", "week", "month"].includes(calendar.interval) ||
      typeof calendar.timeZone !== "string" ||
      !isValidTimeZone(calendar.timeZone)
    )
      return null;
    try {
      if (
        addZonedInterval(
          bounds[bounds.length - 1][0],
          calendar.interval,
          calendar.timeZone,
        ) !== limit
      )
        return null;
    } catch {
      return null;
    }
  }
  // Copy the metadata so the caller cannot mutate the installed calendar.
  const interval = calendar?.interval;
  const timeZone = calendar?.timeZone;
  const find = (at: number) => {
    let lo = 0,
      hi = bounds.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (bounds[mid][1] <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo < bounds.length && bounds[lo][0] <= at ? lo : -1;
  };
  // A consistent total alone is insufficient: each persisted tail identity
  // must fit into its own bucket's already-counted views.
  const persistedCounts = new Map<number, number>();
  for (const [, at] of baseline.persistedTail) {
    const index = find(at);
    if (index < 0) return null;
    const next = (persistedCounts.get(index) ?? 0) + 1;
    if (next > counts[index]) return null;
    persistedCounts.set(index, next);
  }
  let published: readonly RealtimeViewsTrendBucket[] | undefined;
  let changed = true;
  return {
    extendTo(nextEndExclusiveMs: number) {
      if (nextEndExclusiveMs <= limit) return true;
      if (!interval || !timeZone) return false;
      // The initial buckets are authoritative. New empty buckets represent
      // only the observed stream, never a claim of zero persisted traffic.
      let appended = 0;
      try {
        while (limit < nextEndExclusiveMs) {
          if (
            bounds.length >= MAX_TREND_BUCKETS ||
            appended >= MAX_TREND_EXTENSION_BUCKETS
          )
            return false;
          const next = addZonedInterval(limit, interval, timeZone);
          if (!Number.isSafeInteger(next) || next <= limit) return false;
          bounds.push([limit, next]);
          counts.push(0);
          limit = next;
          appended++;
          changed = true;
        }
        return true;
      } catch {
        return false;
      }
    },
    add(at: number) {
      const index = find(at);
      if (index < 0 || !Number.isSafeInteger(counts[index] + 1)) return false;
      counts[index]++;
      changed = true;
      return true;
    },
    read() {
      if (!published || changed) {
        const previous = published;
        published = bounds.map(([start, end], i) => {
          const old = previous?.[i];
          return old && old[2] === counts[i]
            ? old
            : ([start, end, counts[i]] as const);
        });
        changed = false;
      }
      return published;
    },
  };
}

/** Each accepted identity contributes exactly one pending timestamp. */
class FutureVisitTimes {
  private readonly heap: number[] = [];

  add(at: number) {
    const heap = this.heap;
    let i = heap.length;
    heap.push(at);
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (heap[parent] <= at) break;
      heap[i] = heap[parent];
      i = parent;
    }
    heap[i] = at;
  }

  drainBefore(end: number, consume: (at: number) => void) {
    const heap = this.heap;
    while (heap.length && heap[0] < end) {
      const at = heap[0];
      const last = heap.pop()!;
      if (heap.length) {
        let i = 0;
        while (2 * i + 1 < heap.length) {
          const left = 2 * i + 1;
          const right = left + 1;
          const child =
            right < heap.length && heap[right] < heap[left] ? right : left;
          if (heap[child] >= last) break;
          heap[i] = heap[child];
          i = child;
        }
        heap[i] = last;
      }
      consume(at);
    }
  }

  clear() {
    this.heap.length = 0;
  }
}

const MAX_OBSERVED_IDENTITIES = 30_000;
// Conservative logical UTF-16 identity budget, not JS heap measurement.
const MAX_OBSERVED_ID_BYTES = 2 * 1024 * 1024;

/**
 * One generation of an observed identity union. No source-completeness
 * assertion: even an uninterrupted connection cannot prove every D1 write
 * was observed. The caller must dispose this generation on scope/auth changes.
 * Ordinary batches use keyed insertions and scalar counters; deferred facts
 * are released in timestamp order without scanning the pending population.
 */
export function createObservedOverviewViews(scope: ObservedViewsScope) {
  const fixed = { ...scope };
  let endExclusiveMs = fixed.endExclusiveMs;
  let result: ObservedViewsResult = { phase: "collecting" };
  const identities = new Map<string, number>();
  const future = new FutureVisitTimes();
  let idBytes = 0;
  let count = 0;
  let historicalViews = 0;
  let persistedCount = 0;
  let trend: ReturnType<typeof createObservedTrend> = null;
  const countActive = (at: number) => {
    count++;
    if (trend && !trend.add(at)) trend = null;
  };

  const invalidate = (
    reason: Extract<ObservedViewsResult, { phase: "invalid" }>["reason"],
  ) => {
    if (result.phase === "invalid") return;
    identities.clear();
    future.clear();
    trend = null;
    idBytes = count = historicalViews = persistedCount = 0;
    result = { phase: "invalid", reason };
  };
  if (
    !fixed.siteId ||
    ![fixed.fromMs, fixed.tailFromMs, endExclusiveMs].every(
      Number.isSafeInteger,
    ) ||
    fixed.fromMs < 0 ||
    fixed.tailFromMs < fixed.fromMs ||
    endExclusiveMs <= fixed.tailFromMs ||
    endExclusiveMs - fixed.tailFromMs > REALTIME_BASELINE_TAIL_MAX_MS
  )
    invalidate("scope");

  const isInvalid = () => result.phase === "invalid";
  const remember = (id: string, at: number) => {
    const previous = identities.get(id);
    if (previous !== undefined) {
      if (previous !== at) invalidate("fact");
      return;
    }
    const bytes = id.length * 2;
    if (
      identities.size >= MAX_OBSERVED_IDENTITIES ||
      idBytes + bytes > MAX_OBSERVED_ID_BYTES
    ) {
      invalidate("budget");
      return;
    }
    identities.set(id, at);
    idBytes += bytes;
    if (at < endExclusiveMs) countActive(at);
    else future.add(at);
  };
  const publish = () => {
    if (result.phase !== "observed") return;
    const views = historicalViews + count;
    if (!Number.isSafeInteger(views) || count < persistedCount) {
      invalidate("fact");
      return;
    }
    if (result.views !== views || result.endExclusiveMs !== endExclusiveMs) {
      result = {
        phase: "observed",
        views,
        additionalViews: count - persistedCount,
        endExclusiveMs,
      };
    }
  };
  const advanceEnd = (next: number) => {
    if (result.phase === "invalid") return;
    if (!Number.isSafeInteger(next) || next < endExclusiveMs) {
      invalidate("scope");
      return;
    }
    if (next === endExclusiveMs) return;
    endExclusiveMs = next;
    if (trend && !trend.extendTo(next)) trend = null;
    future.drainBefore(next, countActive);
  };
  const observe = (fact: ObservedPageview) => {
    if (result.phase === "invalid" || fact.eventKind !== "pageview") return;
    if (
      fact.siteId !== fixed.siteId ||
      typeof fact.visitId !== "string" ||
      !fact.visitId ||
      typeof fact.startedAt !== "number" ||
      !Number.isSafeInteger(fact.startedAt) ||
      fact.startedAt !== fact.eventAt
    ) {
      invalidate("fact");
      return;
    }
    if (fact.startedAt < fixed.fromMs) return;
    if (fact.startedAt < fixed.tailFromMs) {
      invalidate("fact");
      return;
    }
    remember(fact.visitId, fact.startedAt);
  };

  return {
    read: () => result,
    readTrend: () =>
      result.phase === "observed" ? (trend?.read() ?? null) : null,
    observeBatch(
      facts: Iterable<ObservedPageview>,
      nextEndExclusiveMs = endExclusiveMs,
    ) {
      if (isInvalid()) return;
      advanceEnd(nextEndExclusiveMs);
      let processed = 0;
      for (const fact of facts) {
        if (isInvalid()) break;
        if (++processed > MAX_OBSERVED_IDENTITIES) {
          invalidate("budget");
          break;
        }
        observe(fact);
      }
      publish();
    },
    advanceEnd(next: number) {
      advanceEnd(next);
      publish();
    },
    installBaseline(baseline: RealtimeViewsBaseline) {
      // One response only per generation; a delayed response after invalidation
      // or a second response must never revive/replace the old generation.
      if (result.phase !== "collecting") return false;
      if (
        baseline.tailFromMs !== fixed.tailFromMs ||
        baseline.endExclusiveMs < fixed.endExclusiveMs ||
        !mergeObservedOverviewViews(
          baseline,
          {
            siteId: fixed.siteId,
            fromMs: fixed.fromMs,
            endExclusiveMs: Math.max(endExclusiveMs, baseline.endExclusiveMs),
          },
          [],
        )
      ) {
        invalidate("baseline");
        return false;
      }
      advanceEnd(Math.max(endExclusiveMs, baseline.endExclusiveMs));
      for (const [id, at] of baseline.persistedTail) {
        if (result.phase !== "collecting") return false;
        remember(id, at);
      }
      if (result.phase !== "collecting") return false;
      historicalViews = baseline.historicalViews;
      persistedCount = baseline.persistedTail.length;
      if (
        !Number.isSafeInteger(historicalViews + count) ||
        count < persistedCount
      ) {
        invalidate("baseline");
        return false;
      }
      trend = createObservedTrend(baseline);
      if (trend && !trend.extendTo(endExclusiveMs)) trend = null;
      if (trend) {
        const persistedIds = new Set(baseline.persistedTail.map(([id]) => id));
        for (const [id, at] of identities) {
          if (at < endExclusiveMs && !persistedIds.has(id) && !trend.add(at)) {
            trend = null;
            break;
          }
        }
      }
      result = {
        phase: "observed",
        views: historicalViews + count,
        additionalViews: count - persistedCount,
        endExclusiveMs,
      };
      return true;
    },
    invalidate,
    dispose: () => invalidate("disposed"),
  };
}

/** The visit compatibility collection is not a source of complete event statistics. */
export function selectRealtimeCoverage(state: RealtimeChannelState) {
  const coverage = state.snapshotCoverage;
  const initialized = state.snapshotActiveNow !== null;
  const sourceRecentComplete =
    !coverage ||
    coverage.eventsComplete ||
    coverage.recentWindowComplete === true;
  const retention = state.retentionCoverage;
  const retentionLimited = Boolean(
    retention && !retention.recentWindowComplete,
  );
  const recentComplete = sourceRecentComplete && !retentionLimited;
  const presenceComplete =
    (coverage?.presenceWindowComplete ?? sourceRecentComplete) &&
    (!retention || retention.presenceWindowComplete);
  return {
    presenceReady: initialized && presenceComplete,
    snapshotReady: initialized && recentComplete,
    coverageLimited: !recentComplete,
    retentionLimited,
    presenceLimited: Boolean(recentComplete && !presenceComplete),
  };
}
