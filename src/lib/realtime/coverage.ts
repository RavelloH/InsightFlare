import { addZonedInterval, isValidTimeZone } from "@/lib/analytics/time-zone";
import type {
  RealtimeChannelState,
  RealtimeEvent,
  RealtimeIdentityTrendBucket,
  RealtimeLowCardinalityBaseline,
  RealtimeViewsBaseline,
  RealtimeViewsTrendBucket,
} from "@/lib/realtime/types";
import {
  openPackedRealtimeDistinct,
  openRealtimeBloomDistinct,
  REALTIME_ACTIVE_TREND_MAX_BYTES,
  REALTIME_BASELINE_TAIL_MAX_MS,
  REALTIME_BOUNCE_TREND_MAX_BYTES,
  REALTIME_DISTINCT_MAX_ID_BYTES,
  REALTIME_DISTINCT_MAX_IDS,
  REALTIME_IDENTITY_TREND_MAX_REFERENCES,
  REALTIME_LOW_CARDINALITY_FIELDS,
  REALTIME_LOW_CARDINALITY_MAX_BYTES,
  REALTIME_LOW_CARDINALITY_MAX_KEYS,
} from "@/lib/realtime/types";

import {
  createFixedDimensionDeltas,
  type FixedDimensionDeltas,
} from "./dimension-deltas";
import {
  createDurationProjection,
  decodeDurationFinalization,
  type DurationFinalization,
  MAX_DURATION_TRACKED_VISITS,
} from "./duration-projection";

type ObservedPageview = Pick<
  RealtimeEvent,
  "siteId" | "eventKind" | "eventType" | "visitId" | "startedAt" | "eventAt"
> &
  Partial<
    Pick<
      RealtimeEvent,
      | "visitorId"
      | "sessionId"
      | "pathname"
      | "referrerHost"
      | "country"
      | "deviceType"
      | "queryString"
      | "title"
      | "hostname"
      | "referrerUrl"
      | "utmSource"
      | "utmMedium"
      | "utmCampaign"
      | "browser"
      | "os"
      | "osVersion"
      | "language"
      | "screenWidth"
      | "screenHeight"
      | "region"
      | "regionCode"
      | "city"
      | "continent"
      | "timezone"
      | "organization"
      | "latitude"
      | "longitude"
      | "status"
      | "durationMs"
    >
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
  observeDimensions?: boolean;
  observeDuration?: boolean;
}

export type ObservedViewsResult =
  | { phase: "collecting" }
  | {
      phase: "observed";
      views: number;
      additionalViews: number;
      totalDurationMs?: number;
      distinct?: {
        visitors: number;
        sessions: number;
        bounces?: number;
        bounceRate?: number | null;
        viewsPerSession: number | null;
        approximate?: true;
      };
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
  // Keep this projection optional: invalid membership must not disable views.
  let identity: {
    visitors: Set<string>[];
    firstBucket: Map<string, number>;
    sessions: number[];
    references: number;
  } | null = null;
  let activeIdentity: {
    visitors: number[];
    sessions: number[];
    cold: Map<
      number,
      NonNullable<ReturnType<typeof openRealtimeBloomDistinct>>
    >;
    hot: Map<number, Set<string>>;
    firstBucket: Map<string, number>;
    references: number;
  } | null = null;
  const installActiveIdentity = (
    source: RealtimeViewsBaseline,
    expectedSessions: number,
  ) => {
    const candidate = source.activeIdentityTrend;
    if (
      identity ||
      !candidate ||
      !Array.isArray(candidate.counts) ||
      candidate.counts.length !== rows.length ||
      !Array.isArray(candidate.active) ||
      candidate.active.length > rows.length
    )
      return;
    const visitors: number[] = [],
      sessions: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = candidate.counts[i];
      if (
        !Array.isArray(row) ||
        row.length !== 2 ||
        !row.every((n) => Number.isSafeInteger(n) && n >= 0)
      )
        return;
      visitors.push(row[0]);
      sessions.push(row[1]);
    }
    if (sessions.reduce((sum, count) => sum + count, 0) !== expectedSessions)
      return;
    const cold = new Map<
      number,
      NonNullable<ReturnType<typeof openRealtimeBloomDistinct>>
    >();
    let encodedBytes = 0;
    for (const entry of candidate.active) {
      if (!Array.isArray(entry) || entry.length !== 2) return;
      const [i, membership] = entry;
      if (
        !Number.isSafeInteger(i) ||
        i < 0 ||
        i >= rows.length ||
        rows[i][1] <= source.tailFromMs ||
        cold.has(i) ||
        !membership ||
        (membership.totals
          ? membership.totals.visitors !== visitors[i] ||
            membership.totals.sessions !== 0 ||
            membership.totals.bounces !== 0 ||
            membership.totals.visitorFromMs <
              Math.max(rows[i][0], source.tailFromMs) ||
            membership.totals.visitorFromMs >= rows[i][1]
          : membership.visitors?.count !== visitors[i]) ||
        membership.singletonSessions?.count !== 0 ||
        membership.multiPageSessions?.count !== 0 ||
        typeof membership.visitors?.bits !== "string"
      )
        return;
      encodedBytes += membership.visitors.bits.length + 256;
      if (encodedBytes > REALTIME_ACTIVE_TREND_MAX_BYTES) return;
      const filter = openRealtimeBloomDistinct(membership, rows[i][2]);
      if (!filter) return;
      cold.set(i, filter);
    }
    for (let i = 0; i < rows.length; i++)
      if (rows[i][1] > source.tailFromMs && !cold.has(i)) return;
    while (visitors.length < bounds.length) {
      visitors.push(0);
      sessions.push(0);
    }
    activeIdentity = {
      visitors,
      sessions,
      cold,
      hot: new Map(),
      firstBucket: new Map(),
      references: 0,
    };
    identityChanged = true;
  };
  let durationCounts: number[] | null = null;
  let bounceCounts: number[] | null = null;
  let coldSingletonBuckets: Map<
    number,
    NonNullable<ReturnType<typeof openRealtimeBloomDistinct>>
  > | null = null;
  const installDuration = (source: RealtimeViewsBaseline) => {
    const durations = source.durationBaseline?.bucketDurations;
    if (
      !durations ||
      durations.length !== rows.length ||
      !durations.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      durations.reduce((sum, n) => sum + n, 0) !==
        source.durationBaseline?.totalDurationMs
    )
      return;
    durationCounts = [...durations];
    while (durationCounts.length < bounds.length) durationCounts.push(0);
    identityChanged = true;
  };
  const dropDuration = () => {
    durationCounts = null;
    identityChanged = true;
  };
  const addDuration = (at: number, delta: number) => {
    if (!durationCounts || !delta) return;
    const i = find(at);
    if (
      i < 0 ||
      !Number.isSafeInteger(durationCounts[i] + delta) ||
      durationCounts[i] + delta < 0
    ) {
      dropDuration();
      return;
    }
    durationCounts[i] += delta;
    identityChanged = true;
  };
  const dropBounce = () => {
    bounceCounts = null;
    coldSingletonBuckets = null;
    identityChanged = true;
  };
  const installBounce = (
    source: RealtimeViewsBaseline,
    expectedBounces: number | null,
  ) => {
    const candidate = source.bounceTrend,
      state = identity ?? activeIdentity;
    if (
      !state ||
      expectedBounces === null ||
      !candidate ||
      !Array.isArray(candidate.counts) ||
      candidate.counts.length !== rows.length
    )
      return;
    if (
      !candidate.counts.every(
        (count, i) =>
          Number.isSafeInteger(count) &&
          count >= 0 &&
          count <= state.sessions[i],
      ) ||
      candidate.counts.reduce((sum, count) => sum + count, 0) !==
        expectedBounces
    )
      return;
    if (identity) {
      const indices = source.distinct?.singlePageSessionIndices;
      if (!indices || !source.identityTrend) return;
      const actual = new Array(rows.length).fill(0);
      for (const index of indices)
        actual[source.identityTrend.firstBucketBySession[index]]++;
      if (!actual.every((count, i) => count === candidate.counts[i])) return;
    } else {
      const filters = candidate.recentSingletons;
      if (!Array.isArray(filters) || filters.length > rows.length) return;
      const cold = new Map<
        number,
        NonNullable<ReturnType<typeof openRealtimeBloomDistinct>>
      >();
      let bytes = 0;
      for (const entry of filters) {
        if (!Array.isArray(entry) || entry.length !== 2) return;
        const [i, membership] = entry;
        if (
          !Number.isSafeInteger(i) ||
          i < 0 ||
          i >= rows.length ||
          cold.has(i) ||
          !membership ||
          membership.totals ||
          membership.singletonSessions?.count !== 0 ||
          membership.multiPageSessions?.count !== 0 ||
          !membership.visitors ||
          membership.visitors.count <= 0 ||
          membership.visitors.count > candidate.counts[i] ||
          typeof membership.visitors.bits !== "string"
        )
          return;
        bytes += membership.visitors.bits.length + 256;
        if (bytes > REALTIME_BOUNCE_TREND_MAX_BYTES) return;
        const filter = openRealtimeBloomDistinct(membership, rows[i][2]);
        if (!filter) return;
        cold.set(i, filter);
      }
      coldSingletonBuckets = cold;
    }
    bounceCounts = [...candidate.counts];
    while (bounceCounts.length < bounds.length) bounceCounts.push(0);
    identityChanged = true;
  };
  const applyBounce = (
    at: number,
    sessionId: string,
    newSession: boolean,
    delta: number | null,
  ) => {
    if (!bounceCounts) return;
    if (delta === null || Math.abs(delta) > 1) {
      dropBounce();
      return;
    }
    if (delta === 0) return;
    const state = identity ?? activeIdentity;
    let index = state?.firstBucket.get(sessionId);
    if (delta === 1) {
      if (!sessionId) {
        dropBounce();
        return;
      }
      if (newSession) {
        if (index !== undefined) {
          dropBounce();
          return;
        }
        index = find(at);
      } else if (index === undefined) {
        dropBounce();
        return;
      }
    } else if (index === undefined && coldSingletonBuckets) {
      // Only a proven global singleton-to-multi transition reaches here.
      // If the bucket cannot be identified uniquely, abandon this projection.
      for (const [bucket, filter] of coldSingletonBuckets) {
        if (!filter.hasVisitor(sessionId)) continue;
        if (index !== undefined) {
          dropBounce();
          return;
        }
        index = bucket;
      }
    }
    if (
      index === undefined ||
      index < 0 ||
      index >= bounceCounts.length ||
      bounceCounts[index] + delta < 0
    ) {
      dropBounce();
      return;
    }
    bounceCounts[index] += delta;
    identityChanged = true;
  };
  let identityPublished: readonly RealtimeIdentityTrendBucket[] | undefined;
  let identityChanged = true;
  const dropIdentity = () => {
    identity = null;
    activeIdentity = null;
    dropBounce();
    identityPublished = undefined;
  };
  const installIdentity = (source: RealtimeViewsBaseline) => {
    const membership = source.distinct,
      candidate = source.identityTrend;
    if (
      !membership ||
      !candidate ||
      !Array.isArray(candidate.visitorIndicesByBucket) ||
      !Array.isArray(candidate.firstBucketBySession) ||
      candidate.visitorIndicesByBucket.length !== rows.length ||
      candidate.firstBucketBySession.length !== membership.sessionIds.length
    )
      return;
    const visitors: Set<string>[] = [],
      firstBucket = new Map<string, number>(),
      sessions = new Array(bounds.length).fill(0);
    const seen = new Set<number>();
    let references = membership.sessionIds.length;
    for (let i = 0; i < rows.length; i++) {
      const indices = candidate.visitorIndicesByBucket[i];
      if (
        !Array.isArray(indices) ||
        indices.length > rows[i][2] ||
        references + indices.length > REALTIME_IDENTITY_TREND_MAX_REFERENCES
      )
        return;
      references += indices.length;
      const set = new Set<string>();
      for (const index of indices) {
        if (
          !Number.isSafeInteger(index) ||
          index < 0 ||
          index >= membership.visitorIds.length
        )
          return;
        const id = membership.visitorIds[index];
        if (set.has(id)) return;
        set.add(id);
        seen.add(index);
      }
      visitors.push(set);
    }
    if (seen.size !== membership.visitorIds.length) return;
    for (let i = 0; i < membership.sessionIds.length; i++) {
      const bucket = candidate.firstBucketBySession[i];
      if (
        !Number.isSafeInteger(bucket) ||
        bucket < 0 ||
        bucket >= rows.length ||
        ++sessions[bucket] > rows[bucket][2]
      )
        return;
      firstBucket.set(membership.sessionIds[i], bucket);
    }
    while (visitors.length < bounds.length) visitors.push(new Set());
    identity = { visitors, firstBucket, sessions, references };
    identityChanged = true;
  };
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
          if (durationCounts) {
            durationCounts.push(0);
            identityChanged = true;
          }
          if (bounceCounts) {
            bounceCounts.push(0);
            identityChanged = true;
          }
          if (identity) {
            identity.visitors.push(new Set());
            identity.sessions.push(0);
            identityChanged = true;
          }
          if (activeIdentity) {
            activeIdentity.visitors.push(0);
            activeIdentity.sessions.push(0);
            identityChanged = true;
          }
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
    installIdentity,
    installActiveIdentity,
    installBounce,
    installDuration,
    dropDuration,
    addDuration,
    dropIdentity,
    addIdentity(
      at: number,
      pair: readonly [string, string],
      newSession = false,
      bounceDelta: number | null = null,
    ) {
      applyBounce(at, pair[1], newSession, bounceDelta);
      if (activeIdentity) {
        const current = activeIdentity,
          index = find(at);
        if (index < 0 || (index < rows.length && !current.cold.has(index))) {
          dropIdentity();
          return;
        }
        const [visitorId, sessionId] = pair;
        if (visitorId && !current.cold.get(index)?.hasVisitor(visitorId)) {
          let hot = current.hot.get(index);
          if (!hot) {
            hot = new Set();
            current.hot.set(index, hot);
          }
          if (!hot.has(visitorId)) {
            if (current.references >= REALTIME_IDENTITY_TREND_MAX_REFERENCES) {
              dropIdentity();
              return;
            }
            hot.add(visitorId);
            current.references++;
            current.visitors[index]++;
            identityChanged = true;
          }
        }
        if (sessionId) {
          const prior = current.firstBucket.get(sessionId);
          if (prior !== undefined && index < prior) {
            current.firstBucket.set(sessionId, index);
            current.sessions[prior]--;
            current.sessions[index]++;
            identityChanged = true;
          } else if (prior === undefined && newSession) {
            if (current.references >= REALTIME_IDENTITY_TREND_MAX_REFERENCES) {
              dropIdentity();
              return;
            }
            current.firstBucket.set(sessionId, index);
            current.references++;
            current.sessions[index]++;
            identityChanged = true;
          }
        }
        return;
      }
      if (!identity) return;
      const index = find(at);
      if (index < 0) {
        dropIdentity();
        return;
      }
      const [visitorId, sessionId] = pair;
      if (visitorId && !identity.visitors[index].has(visitorId)) {
        if (identity.references >= REALTIME_IDENTITY_TREND_MAX_REFERENCES) {
          dropIdentity();
          return;
        }
        identity.visitors[index].add(visitorId);
        identity.references++;
        identityChanged = true;
      }
      if (sessionId) {
        const previous = identity.firstBucket.get(sessionId);
        if (previous === undefined) {
          if (identity.references >= REALTIME_IDENTITY_TREND_MAX_REFERENCES) {
            dropIdentity();
            return;
          }
          identity.firstBucket.set(sessionId, index);
          identity.sessions[index]++;
          identity.references++;
          identityChanged = true;
        } else if (index < previous) {
          identity.firstBucket.set(sessionId, index);
          identity.sessions[previous]--;
          identity.sessions[index]++;
          identityChanged = true;
        }
      }
    },
    readIdentities() {
      if (!identity && !activeIdentity) return null;
      if (!identityPublished || identityChanged) {
        const current = identity,
          active = activeIdentity,
          previous = identityPublished;
        if (
          bounceCounts &&
          bounceCounts.some(
            (count, i) => count > (current ?? active)!.sessions[i],
          )
        )
          dropBounce();
        identityPublished = bounds.map(([start, end], i) => {
          const visitors = current
              ? current.visitors[i].size
              : active!.visitors[i],
            sessions = current ? current.sessions[i] : active!.sessions[i],
            old = previous?.[i];
          return old &&
            old[2] === visitors &&
            old[3] === sessions &&
            old[4] === bounceCounts?.[i] &&
            old[5] === durationCounts?.[i]
            ? old
            : durationCounts
              ? ([
                  start,
                  end,
                  visitors,
                  sessions,
                  bounceCounts?.[i],
                  durationCounts[i],
                ] as const)
              : bounceCounts
                ? ([start, end, visitors, sessions, bounceCounts[i]] as const)
                : ([start, end, visitors, sessions] as const);
        });
        identityChanged = false;
      }
      return identityPublished;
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
  private readonly heap: Array<readonly [number, string]> = [];

  add(at: number, id: string) {
    const heap = this.heap;
    const entry = [at, id] as const;
    let i = heap.length;
    heap.push(entry);
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (heap[parent][0] <= at) break;
      heap[i] = heap[parent];
      i = parent;
    }
    heap[i] = entry;
  }

  drainBefore(end: number, consume: (at: number, id: string) => void) {
    const heap = this.heap;
    while (heap.length && heap[0][0] < end) {
      const [at, id] = heap[0];
      const last = heap.pop()!;
      if (heap.length) {
        let i = 0;
        while (2 * i + 1 < heap.length) {
          const left = 2 * i + 1;
          const right = left + 1;
          const child =
            right < heap.length && heap[right][0] < heap[left][0]
              ? right
              : left;
          if (heap[child][0] >= last[0]) break;
          heap[i] = heap[child];
          i = child;
        }
        heap[i] = last;
      }
      consume(at, id);
    }
  }

  clear() {
    this.heap.length = 0;
  }
}

// These rankings describe only accepted additional visits, not the whole
// historical report. Keep all candidate keys within a separate budget; never
// silently truncate the input population to a top-N sketch.
export const OBSERVED_DIMENSION_FIELDS = [
  "pathname",
  "referrerHost",
  "country",
  "deviceType",
] as const;
type ObservedDimensionField = (typeof OBSERVED_DIMENSION_FIELDS)[number];
export type ObservedDimensionRow = readonly [value: string, views: number];
export type ObservedDimensionDistribution = Readonly<
  Record<ObservedDimensionField, readonly ObservedDimensionRow[]> & {
    totals?: RealtimeLowCardinalityBaseline;
    /** Complete, bounded rows for product tables; never a truncated Top-N. */
    completeTotals?: RealtimeLowCardinalityBaseline;
    afterCut?: FixedDimensionDeltas;
  }
>;
const MAX_DIMENSION_FACTS = 5000;
const MAX_DIMENSION_KEYS = 1024;
const MAX_DIMENSION_BYTES = 512 * 1024;
function createObservedDimensions() {
  const facts = new Map<string, readonly string[]>();
  const counts = OBSERVED_DIMENSION_FIELDS.map(() => new Map<string, number>());
  let bytes = 0,
    keys = 0,
    valid = true;
  let cached: ObservedDimensionDistribution | null = null;
  let history: Map<string, number>[] | null = null;
  const top = (map: Map<string, number>) =>
    Array.from(map.entries())
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, 8);
  const disable = () => {
    valid = false;
    facts.clear();
    for (const map of counts) map.clear();
    cached = null;
    history = null;
    bytes = keys = 0;
  };
  return {
    installHistory(baseline: RealtimeViewsBaseline) {
      if (!valid || !baseline.dimensions) return;
      const total = baseline.historicalViews + baseline.persistedTail.length;
      const maps: Map<string, number>[] = [];
      let keys = 0,
        bytes = 0;
      for (const field of REALTIME_LOW_CARDINALITY_FIELDS) {
        const rows = baseline.dimensions[field];
        if (
          !Array.isArray(rows) ||
          rows.length > REALTIME_LOW_CARDINALITY_MAX_KEYS
        )
          return;
        const map = new Map<string, number>();
        let sum = 0;
        for (const row of rows) {
          if (!Array.isArray(row) || row.length !== 2) return;
          const [value, count] = row;
          if (
            typeof value !== "string" ||
            value.length > 512 ||
            value.trim() !== value ||
            map.has(value) ||
            !Number.isSafeInteger(count) ||
            count <= 0
          )
            return;
          keys++;
          bytes += value.length * 2;
          sum += count;
          if (
            keys > REALTIME_LOW_CARDINALITY_MAX_KEYS ||
            bytes > REALTIME_LOW_CARDINALITY_MAX_BYTES ||
            !Number.isSafeInteger(sum) ||
            sum > total
          )
            return;
          map.set(value, count);
        }
        if (sum !== total) return;
        maps.push(map);
      }
      history = maps;
      cached = null;
    },
    capture(fact: ObservedPageview, known: boolean) {
      if (!valid) return;
      const previous = facts.get(fact.visitId);
      // A known persisted visit has no effect on the increment.
      if (known && !previous) return;
      const values = OBSERVED_DIMENSION_FIELDS.map((field) => fact[field]);
      if (
        values.some((value) => typeof value !== "string" || value.length > 512)
      ) {
        disable();
        return;
      }
      const normalized = (values as string[]).map((value) => value.trim());
      if (previous) {
        if (previous.some((value, i) => value !== normalized[i])) disable();
        return;
      }
      const size =
        2 *
        (fact.visitId.length +
          normalized.reduce((sum, value) => sum + value.length, 0));
      if (
        facts.size >= MAX_DIMENSION_FACTS ||
        bytes + size > MAX_DIMENSION_BYTES
      ) {
        disable();
        return;
      }
      facts.set(fact.visitId, normalized);
      bytes += size;
    },
    exclude(id: string) {
      const values = facts.get(id);
      if (values) {
        facts.delete(id);
        bytes -=
          2 *
          (id.length + values.reduce((sum, value) => sum + value.length, 0));
      }
    },
    activate(id: string) {
      if (!valid) return;
      const values = facts.get(id);
      if (!values) {
        disable();
        return;
      }
      for (let i = 0; i < counts.length; i++) {
        const map = counts[i],
          value = values[i],
          previous = map.get(value);
        if (previous === undefined) {
          if (
            keys >= MAX_DIMENSION_KEYS ||
            bytes + value.length * 2 > MAX_DIMENSION_BYTES
          ) {
            disable();
            return;
          }
          keys++;
          bytes += value.length * 2;
        }
        map.set(value, (previous ?? 0) + 1);
      }
      cached = null;
    },
    read() {
      if (!valid) return null;
      if (!cached) {
        const merged = history?.map((map, i) => {
          const result = new Map(map);
          for (const [value, count] of counts[i + 2])
            result.set(value, (result.get(value) ?? 0) + count);
          return Array.from(result.entries());
        });
        cached = {
          pathname: top(counts[0]),
          referrerHost: top(counts[1]),
          country: top(counts[2]),
          deviceType: top(counts[3]),
          ...(merged
            ? {
                completeTotals: { country: merged[0], deviceType: merged[1] },
                totals: {
                  country: [...merged[0]]
                    .sort(
                      (a, b) =>
                        b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
                    )
                    .slice(0, 8),
                  deviceType: [...merged[1]]
                    .sort(
                      (a, b) =>
                        b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
                    )
                    .slice(0, 8),
                },
              }
            : {}),
        };
      }
      return cached;
    },
    dispose: disable,
  };
}
const MAX_OBSERVED_IDENTITIES = 30_000;
// Conservative logical UTF-16 identity budget, not JS heap measurement.
const MAX_OBSERVED_ID_BYTES = 2 * 1024 * 1024;
// Account for retained dictionary and visit references as well as unique
// UTF-16 text. These are logical budget charges, not measured V8 allocations.
const DISTINCT_DICTIONARY_ENTRY_BYTES = 16;
const DISTINCT_VISIT_REFERENCE_BYTES = 16;
const DISTINCT_PAIR_RADIX = REALTIME_DISTINCT_MAX_IDS + 1;
function createDistinctIdentityDictionary() {
  const visitors = { indices: new Map<string, number>(), values: [""] };
  const sessions = { indices: new Map<string, number>(), values: [""] };
  const pairs = new Map<string, number>();
  let bytes = 0;
  const intern = (kind: "visitors" | "sessions", id: string) => {
    if (!id) return 0;
    const dictionary = kind === "visitors" ? visitors : sessions;
    const existing = dictionary.indices.get(id);
    if (existing !== undefined) return existing;
    const charge = id.length * 2 + DISTINCT_DICTIONARY_ENTRY_BYTES;
    if (
      visitors.indices.size + sessions.indices.size >=
        REALTIME_DISTINCT_MAX_IDS ||
      bytes + charge > REALTIME_DISTINCT_MAX_ID_BYTES
    )
      return -1;
    const index = dictionary.values.length;
    dictionary.indices.set(id, index);
    dictionary.values.push(id);
    bytes += charge;
    return index;
  };
  return {
    intern,
    canonical(kind: "visitors" | "sessions", index: number) {
      return (kind === "visitors" ? visitors : sessions).values[index];
    },
    capture(visitId: string, visitorId: string, sessionId: string) {
      const existing = pairs.get(visitId);
      if (existing !== undefined) {
        return (
          visitors.values[Math.floor(existing / DISTINCT_PAIR_RADIX)] ===
            visitorId &&
          sessions.values[existing % DISTINCT_PAIR_RADIX] === sessionId
        );
      }
      if (
        pairs.size >= MAX_OBSERVED_IDENTITIES ||
        bytes + DISTINCT_VISIT_REFERENCE_BYTES > REALTIME_DISTINCT_MAX_ID_BYTES
      )
        return false;
      const v = intern("visitors", visitorId),
        s = intern("sessions", sessionId);
      if (
        v < 0 ||
        s < 0 ||
        bytes + DISTINCT_VISIT_REFERENCE_BYTES > REALTIME_DISTINCT_MAX_ID_BYTES
      )
        return false;
      pairs.set(visitId, v * DISTINCT_PAIR_RADIX + s);
      bytes += DISTINCT_VISIT_REFERENCE_BYTES;
      return true;
    },
    has(visitId: string) {
      return pairs.has(visitId);
    },
    read(visitId: string): readonly [string, string] | undefined {
      const pair = pairs.get(visitId);
      return pair === undefined
        ? undefined
        : [
            visitors.values[Math.floor(pair / DISTINCT_PAIR_RADIX)],
            sessions.values[pair % DISTINCT_PAIR_RADIX],
          ];
    },
  };
}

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
  const dimensions = fixed.observeDimensions
    ? createObservedDimensions()
    : null;
  const afterCut = fixed.observeDimensions
    ? createFixedDimensionDeltas(fixed.endExclusiveMs)
    : null;
  let lastDimensions: ObservedDimensionDistribution | null = null;
  let lastAfterCut: FixedDimensionDeltas | undefined;
  let dimensionPublication: ObservedDimensionDistribution | null = null;
  const readDimensions = () => {
    if (result.phase !== "observed") return null;
    const base = dimensions?.read() ?? null;
    const delta = afterCut?.read();
    if (base === lastDimensions && delta === lastAfterCut)
      return dimensionPublication;
    lastDimensions = base;
    lastAfterCut = delta;
    dimensionPublication = delta
      ? {
          ...(base ?? {
            pathname: [],
            referrerHost: [],
            country: [],
            deviceType: [],
          }),
          afterCut: delta,
        }
      : base;
    return dimensionPublication;
  }; // Retain only optional observed identity metadata under a separate budget.
  // Keep bounded metadata to detect conflicting identity claims on duplicate visits.
  let pendingDistinct: ReturnType<
    typeof createDistinctIdentityDictionary
  > | null = createDistinctIdentityDictionary();
  let distinct: {
    visitors: Set<string>;
    sessions: Map<string, 0 | 1 | 2>;
    bounces: number | null;
    cold?: NonNullable<ReturnType<typeof openPackedRealtimeDistinct>>;
    bloom?: NonNullable<ReturnType<typeof openRealtimeBloomDistinct>>;
    transitioned?: Set<string>;
    zeroTransitioned?: Map<string, 1 | 2>;
  } | null = null;
  let legacyNovelVisitors: Set<string> | undefined;
  const postCutNovelSessions = afterCut ? new Set<string>() : undefined;
  const disableDistinct = () => {
    pendingDistinct = null;
    legacyNovelVisitors = undefined;
    postCutNovelSessions?.clear();
    distinct = null;
    trend?.dropIdentity();
  };
  const addDistinctId = (
    kind: "visitors" | "sessions",
    id: string,
    sessionState: 0 | 1 | 2 = 2,
  ) => {
    if (distinct?.cold && id) {
      if (kind === "visitors" && distinct.cold.hasVisitor(id)) return;
      if (kind === "sessions") {
        const delta = distinct.cold.observeSessionDelta(id);
        if (delta !== null) {
          if (delta !== 0 && distinct.bounces !== null)
            distinct.bounces += delta;
          return;
        }
      }
    }
    if (distinct?.bloom && id) {
      if (kind === "visitors" && distinct.bloom.hasVisitor(id)) return;
      if (kind === "sessions") {
        const classification = distinct.bloom.classifySession(id);
        if (classification !== null) {
          const transitioned = distinct.transitioned!;
          const zeroTransitioned = distinct.zeroTransitioned!;
          if (
            classification === "single" &&
            !transitioned.has(id) &&
            transitioned.size < distinct.bloom.transitionLimit
          ) {
            transitioned.add(id);
            if (distinct.bounces !== null) distinct.bounces--;
          } else if (classification === "zero") {
            const state = zeroTransitioned.get(id);
            if (
              state === undefined &&
              zeroTransitioned.size < distinct.bloom.zeroTransitionLimit
            ) {
              zeroTransitioned.set(id, 1);
              if (distinct.bounces !== null) distinct.bounces++;
            } else if (state === 1) {
              zeroTransitioned.set(id, 2);
              if (distinct.bounces !== null) distinct.bounces--;
            }
          }
          return;
        }
      }
    }
    const set = distinct?.[kind];
    if (!distinct || !set || !id) return;
    if (set.has(id)) {
      if (kind === "sessions" && distinct.bounces !== null) {
        const prev = distinct.sessions.get(id);
        if (prev === 0) {
          distinct.sessions.set(id, 1);
          distinct.bounces++;
        } else if (prev === 1) {
          distinct.sessions.set(id, 2);
          distinct.bounces--;
        }
      }
      return;
    }
    const index = pendingDistinct?.intern(kind, id) ?? -1;
    if (index < 0 || !pendingDistinct) {
      disableDistinct();
      return;
    }
    const canonical = pendingDistinct.canonical(kind, index);
    if (kind === "visitors") distinct.visitors.add(canonical);
    else {
      distinct.sessions.set(canonical, sessionState);
      if (sessionState === 1 && distinct.bounces !== null) distinct.bounces++;
    }
  };
  const countDistinct = (id: string, at: number) => {
    if (!distinct || !pendingDistinct) return;
    const pair = pendingDistinct.read(id);
    if (!pair) {
      disableDistinct();
      return;
    }
    const priorVisitors = distinct.visitors.size;
    addDistinctId("visitors", pair[0]);
    if (distinct && distinct.visitors.size !== priorVisitors)
      legacyNovelVisitors?.add(pair[0]);
    const priorSessions = distinct?.sessions.size;
    const priorBounces = distinct?.bounces;
    if (distinct) addDistinctId("sessions", pair[1], 1);
    if (distinct && pair[1] && postCutNovelSessions) {
      if (
        at >= fixed.endExclusiveMs &&
        distinct.sessions.size !== priorSessions
      )
        postCutNovelSessions.add(pair[1]);
      else if (
        at < fixed.endExclusiveMs &&
        postCutNovelSessions.delete(pair[1]) &&
        result.phase === "observed"
      )
        afterCut?.invalidateSessionPaths();
    }
    if (distinct)
      trend?.addIdentity(
        at,
        pair,
        distinct.sessions.size !== priorSessions,
        priorBounces == null || distinct.bounces === null
          ? null
          : distinct.bounces - priorBounces,
      );
  };
  const activateAfterCut = (id: string, at: number) => {
    if (!afterCut || at < fixed.endExclusiveMs) return;
    const pair = pendingDistinct?.read(id);
    const visitor = pair?.[0];
    const novel =
      distinct && visitor
        ? distinct.cold || distinct.bloom
          ? distinct.visitors.has(visitor)
          : legacyNovelVisitors?.has(visitor)
        : undefined;
    afterCut.activate(
      id,
      at,
      novel,
      distinct && pair?.[1] ? postCutNovelSessions?.has(pair[1]) : undefined,
    );
  };
  // V1 finalizations are immutable. Buffer before the SQL capture and
  // until their pageview is activated, without retaining another event log.
  let duration: ReturnType<typeof createDurationProjection> | null = null;
  let pendingDuration: Map<string, DurationFinalization> | null =
    fixed.observeDuration ? new Map() : null;
  const disableDuration = () => {
    duration = null;
    pendingDuration = null;
    trend?.dropDuration();
  };
  const applyDuration = (fact: DurationFinalization) => {
    if (!duration || !pendingDuration) return;
    const [id, at, value] = fact;
    if (!duration.hasVisit(id)) return;
    const before = duration.read();
    if (
      before === null ||
      !duration.revise({
        visitId: id,
        startedAt: at,
        revision: 1,
        previousDurationMs: null,
        durationMs: value,
      })
    ) {
      disableDuration();
      return;
    }
    const after = duration.read();
    if (after === null) {
      disableDuration();
      return;
    }
    pendingDuration.delete(id);
    trend?.addDuration(at, after - before);
  };
  const captureDuration = (input: unknown) => {
    if (!pendingDuration) return;
    const fact = decodeDurationFinalization(input);
    if (!fact) {
      disableDuration();
      return;
    }
    const [id, at, value] = fact;
    if (at < fixed.fromMs) return;
    if (
      at < fixed.tailFromMs &&
      result.phase === "observed" &&
      !duration?.hasVisit(id)
    ) {
      disableDuration();
      return;
    }
    const old = pendingDuration.get(id);
    if (old && (old[1] !== at || old[2] !== value)) {
      disableDuration();
      return;
    }
    if (!old && pendingDuration.size >= MAX_DURATION_TRACKED_VISITS) {
      disableDuration();
      return;
    }
    pendingDuration.set(id, fact);
    applyDuration(fact);
  };
  const activateDuration = (id: string, at: number) => {
    if (!duration) return;
    if (
      !duration.hasVisit(id) &&
      !duration.addVisit({
        visitId: id,
        startedAt: at,
        revision: 0,
        durationMs: null,
      })
    ) {
      disableDuration();
      return;
    }
    const fact = pendingDuration?.get(id);
    if (fact) applyDuration(fact);
  };
  const installDuration = (baseline: RealtimeViewsBaseline) => {
    if (!pendingDuration) return;
    const seed = baseline.durationBaseline;
    if (
      !seed ||
      !Array.isArray(seed.mutable) ||
      seed.mutable.length > MAX_DURATION_TRACKED_VISITS
    ) {
      disableDuration();
      return;
    }
    const mutable = [];
    let estimated = 0;
    for (const row of seed.mutable) {
      if (
        !Array.isArray(row) ||
        row.length !== 4 ||
        (row[2] !== 0 && row[2] !== 1) ||
        (row[2] === 0 && row[3] !== null) ||
        typeof row[0] !== "string"
      ) {
        disableDuration();
        return;
      }
      estimated += row[0].length * 2 + 96;
      if (estimated > 512 * 1024 || row[1] >= baseline.endExclusiveMs) {
        disableDuration();
        return;
      }
      mutable.push({
        visitId: row[0],
        startedAt: row[1],
        revision: row[2],
        durationMs: row[3],
      });
    }
    duration = createDurationProjection({
      fromMs: baseline.fromMs,
      endExclusiveMs,
      totalDurationMs: seed.totalDurationMs,
      mutable,
    });
    if (duration.read() === null) {
      disableDuration();
      return;
    }
    const persistedIds = new Set(baseline.persistedTail.map(([id]) => id));
    for (const id of persistedIds)
      if (!duration.hasVisit(id)) {
        disableDuration();
        return;
      }
    trend?.installDuration(baseline);
    for (const [id, at] of identities) {
      if (!duration) break;
      if (at < endExclusiveMs && !persistedIds.has(id))
        activateDuration(id, at);
    }
    if (pendingDuration)
      for (const fact of pendingDuration.values()) {
        if (!duration) break;
        if (fact[1] < baseline.tailFromMs && !duration.hasVisit(fact[0])) {
          disableDuration();
          break;
        }
        applyDuration(fact);
      }
  };
  const countActive = (at: number, id: string) => {
    count++;
    if (trend && !trend.add(at)) trend = null;
    if (result.phase === "observed") activateDuration(id, at);
    if (distinct) countDistinct(id, at);
    if (result.phase === "observed") {
      activateAfterCut(id, at);
      dimensions?.activate(id);
    }
  };

  const invalidate = (
    reason: Extract<ObservedViewsResult, { phase: "invalid" }>["reason"],
  ) => {
    if (result.phase === "invalid") return;
    identities.clear();
    future.clear();
    trend = null;
    dimensions?.dispose();
    afterCut?.dispose();
    disableDuration();
    disableDistinct();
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
    if (at < endExclusiveMs) countActive(at, id);
    else future.add(at, id);
  };
  const distinctCounts = (views: number) => {
    if (!distinct) return undefined;
    const visitors =
      distinct.visitors.size +
      (distinct.cold?.visitorCount ?? distinct.bloom?.visitorCount ?? 0);
    const sessions =
      distinct.sessions.size +
      (distinct.cold?.sessionCount ?? distinct.bloom?.sessionCount ?? 0);
    return {
      visitors,
      sessions,
      viewsPerSession: sessions ? views / sessions : null,
      ...(distinct.bloom ? { approximate: true as const } : {}),
      ...(distinct.bounces !== null
        ? {
            bounces: distinct.bounces,
            bounceRate: sessions ? distinct.bounces / sessions : null,
          }
        : {}),
    };
  };
  const publish = () => {
    if (result.phase !== "observed") return;
    const views = historicalViews + count;
    if (!Number.isSafeInteger(views) || count < persistedCount) {
      invalidate("fact");
      return;
    }
    const counts = distinctCounts(views);
    const totalDurationMs = duration?.read() ?? undefined;
    if (
      result.views !== views ||
      result.endExclusiveMs !== endExclusiveMs ||
      result.distinct?.visitors !== counts?.visitors ||
      result.distinct?.sessions !== counts?.sessions ||
      result.distinct?.bounces !== counts?.bounces ||
      result.totalDurationMs !== totalDurationMs
    ) {
      result = {
        phase: "observed",
        views,
        additionalViews: count - persistedCount,
        ...(duration?.read() != null
          ? { totalDurationMs: duration.read()! }
          : {}),
        ...(counts ? { distinct: counts } : {}),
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
    if (duration && !duration.advanceEnd(next)) disableDuration();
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
    if (
      fact.status === "complete" &&
      typeof fact.durationMs === "number" &&
      fact.durationMs > 0
    )
      captureDuration([fact.visitId, fact.startedAt, fact.durationMs]);
    dimensions?.capture(fact, identities.has(fact.visitId));
    if (!identities.has(fact.visitId)) afterCut?.capture(fact, fact.startedAt);
    // A persisted-tail visit may already be known without observed metadata.
    // Ignore those duplicates as before, but retain exact conflict detection
    // for every visit we actually captured.
    if (
      pendingDistinct &&
      (!identities.has(fact.visitId) || pendingDistinct.has(fact.visitId))
    ) {
      if (
        typeof fact.visitorId !== "string" ||
        typeof fact.sessionId !== "string" ||
        !pendingDistinct.capture(
          fact.visitId,
          fact.visitorId.trim(),
          fact.sessionId.trim(),
        )
      )
        disableDistinct();
    }
    remember(fact.visitId, fact.startedAt);
  };

  return {
    read: () => result,
    readDimensions,
    observeDuration(fact: unknown) {
      if (!isInvalid()) {
        captureDuration(fact);
        publish();
      }
    },
    readTrend: () =>
      result.phase === "observed" ? (trend?.read() ?? null) : null,
    readIdentityTrend: () =>
      result.phase === "observed" ? (trend?.readIdentities() ?? null) : null,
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
      if (baseline.endExclusiveMs !== fixed.endExclusiveMs) afterCut?.dispose();
      else afterCut?.installSessionPaths(baseline.sessionPathSeed);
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
      if (dimensions) {
        dimensions.installHistory(baseline);
        const persistedIds = new Set(baseline.persistedTail.map(([id]) => id));
        for (const id of persistedIds) dimensions.exclude(id);
        for (const [id, at] of identities)
          if (at < endExclusiveMs && !persistedIds.has(id))
            dimensions.activate(id);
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
      // Install the exact baseline membership, then add only observed visits
      // not present in the persisted tail. Future facts remain pending.
      const membership = baseline.distinct;
      if (
        pendingDistinct &&
        membership &&
        Array.isArray(membership.visitorIds) &&
        Array.isArray(membership.sessionIds) &&
        membership.visitorIds.length + membership.sessionIds.length <=
          REALTIME_DISTINCT_MAX_IDS
      ) {
        const indices = membership.singlePageSessionIndices;
        const zeroIndices = membership.zeroVisitSessionIndices;
        let validIndices =
          Array.isArray(indices) &&
          indices.length <= membership.sessionIds.length &&
          (zeroIndices === undefined ||
            (Array.isArray(zeroIndices) &&
              zeroIndices.length <= membership.sessionIds.length));
        if (validIndices && indices) {
          let previous = -1;
          for (const index of indices) {
            if (
              !Number.isSafeInteger(index) ||
              index <= previous ||
              index >= membership.sessionIds.length
            ) {
              validIndices = false;
              break;
            }
            previous = index;
          }
          if (validIndices && zeroIndices) {
            let prevZero = -1;
            let singleCursor = 0;
            for (const index of zeroIndices) {
              if (
                !Number.isSafeInteger(index) ||
                index <= prevZero ||
                index >= membership.sessionIds.length
              ) {
                validIndices = false;
                break;
              }
              while (
                singleCursor < indices.length &&
                indices[singleCursor]! < index
              )
                singleCursor++;
              if (indices[singleCursor] === index) {
                validIndices = false;
                break;
              }
              prevZero = index;
            }
          }
          const zeroCount = zeroIndices?.length ?? 0;
          if (
            validIndices &&
            2 * (membership.sessionIds.length - zeroCount) - indices.length >
              historicalViews + persistedCount
          )
            validIndices = false;
        }
        distinct = {
          visitors: new Set(),
          sessions: new Map(),
          bounces: validIndices ? 0 : null,
        };
        let singletonCursor = 0;
        let zeroCursor = 0;
        for (const [ids, kind] of [
          [membership.visitorIds, "visitors"],
          [membership.sessionIds, "sessions"],
        ] as const) {
          for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            if (!distinct) break;
            if (
              typeof id !== "string" ||
              !id ||
              id.trim() !== id ||
              distinct[kind].has(id)
            ) {
              disableDistinct();
              break;
            }
            let sessionState: 0 | 1 | 2 = 2;
            if (kind === "sessions" && validIndices) {
              if (indices?.[singletonCursor] === i) {
                singletonCursor++;
                sessionState = 1;
              } else if (zeroIndices?.[zeroCursor] === i) {
                zeroCursor++;
                sessionState = 0;
              }
            }
            addDistinctId(kind, id, sessionState);
          }
        }
        if (distinct && pendingDistinct) {
          if (afterCut) legacyNovelVisitors = new Set();
          trend?.installIdentity(baseline);
          trend?.installActiveIdentity(baseline, distinct.sessions.size);
          trend?.installBounce(baseline, distinct.bounces);
          const persistedIds = new Set(
            baseline.persistedTail.map(([id]) => id),
          );
          for (const [id, at] of identities) {
            if (!distinct) break;
            if (at < endExclusiveMs && !persistedIds.has(id))
              countDistinct(id, at);
          }
        }
      } else if (pendingDistinct && !membership && baseline.packedDistinct) {
        const cold = openPackedRealtimeDistinct(
          baseline.packedDistinct,
          historicalViews + persistedCount,
        );
        if (cold) {
          distinct = {
            visitors: new Set(),
            sessions: new Map(),
            bounces: cold.bounces,
            cold,
          };
          trend?.installActiveIdentity(baseline, cold.sessionCount);
          trend?.installBounce(baseline, distinct.bounces);
          const persistedIds = new Set(
            baseline.persistedTail.map(([id]) => id),
          );
          for (const [id, at] of identities) {
            if (!distinct) break;
            if (at < endExclusiveMs && !persistedIds.has(id))
              countDistinct(id, at);
          }
        } else disableDistinct();
      } else if (
        pendingDistinct &&
        !membership &&
        !baseline.packedDistinct &&
        baseline.bloomDistinct
      ) {
        const bloom = openRealtimeBloomDistinct(
          baseline.bloomDistinct,
          historicalViews + persistedCount,
        );
        if (bloom) {
          distinct = {
            visitors: new Set(),
            sessions: new Map(),
            bounces: bloom.bounces,
            bloom,
            transitioned: new Set(),
            zeroTransitioned: new Map(),
          };
          trend?.installActiveIdentity(baseline, bloom.sessionCount);
          trend?.installBounce(baseline, distinct.bounces);
          const persistedIds = new Set(
            baseline.persistedTail.map(([id]) => id),
          );
          for (const [id, at] of identities) {
            if (!distinct) break;
            if (at < endExclusiveMs && !persistedIds.has(id))
              countDistinct(id, at);
          }
        } else disableDistinct();
      } else disableDistinct();
      if (afterCut)
        for (const [id, at] of identities)
          if (at >= fixed.endExclusiveMs && at < endExclusiveMs)
            activateAfterCut(id, at);
      installDuration(baseline);
      const counts = distinctCounts(historicalViews + count);
      result = {
        phase: "observed",
        views: historicalViews + count,
        ...(counts ? { distinct: counts } : {}),
        additionalViews: count - persistedCount,
        ...(duration?.read() != null
          ? { totalDurationMs: duration.read()! }
          : {}),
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
