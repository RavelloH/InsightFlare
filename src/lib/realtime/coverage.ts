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
  REALTIME_BASELINE_TAIL_MAX_MS,
  REALTIME_DISTINCT_MAX_ID_BYTES,
  REALTIME_DISTINCT_MAX_IDS,
  REALTIME_IDENTITY_TREND_MAX_REFERENCES,
  REALTIME_LOW_CARDINALITY_FIELDS,
  REALTIME_LOW_CARDINALITY_MAX_BYTES,
  REALTIME_LOW_CARDINALITY_MAX_KEYS,
} from "@/lib/realtime/types";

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
}

export type ObservedViewsResult =
  | { phase: "collecting" }
  | {
      phase: "observed";
      views: number;
      additionalViews: number;
      distinct?: {
        visitors: number;
        sessions: number;
        bounces?: number;
        bounceRate?: number | null;
        viewsPerSession: number | null;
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
  let identityPublished: readonly RealtimeIdentityTrendBucket[] | undefined;
  let identityChanged = true;
  const dropIdentity = () => {
    identity = null;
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
          if (identity) {
            identity.visitors.push(new Set());
            identity.sessions.push(0);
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
    dropIdentity,
    addIdentity(at: number, pair: readonly [string, string]) {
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
      if (!identity) return null;
      if (!identityPublished || identityChanged) {
        const current = identity,
          previous = identityPublished;
        identityPublished = bounds.map(([start, end], i) => {
          const visitors = current.visitors[i].size,
            sessions = current.sessions[i],
            old = previous?.[i];
          return old && old[2] === visitors && old[3] === sessions
            ? old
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
          return top(result);
        });
        cached = {
          pathname: top(counts[0]),
          referrerHost: top(counts[1]),
          country: top(counts[2]),
          deviceType: top(counts[3]),
          ...(merged
            ? { totals: { country: merged[0], deviceType: merged[1] } }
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
  // Retain only optional observed identity metadata under a separate budget.
  // Keep bounded metadata to detect conflicting identity claims on duplicate visits.
  let pendingDistinct: ReturnType<
    typeof createDistinctIdentityDictionary
  > | null = createDistinctIdentityDictionary();
  let distinct: {
    visitors: Set<string>;
    sessions: Map<string, boolean>;
    bounces: number | null;
  } | null = null;
  const disableDistinct = () => {
    pendingDistinct = null;
    distinct = null;
    trend?.dropIdentity();
  };
  const addDistinctId = (
    kind: "visitors" | "sessions",
    id: string,
    single = false,
  ) => {
    const set = distinct?.[kind];
    if (!distinct || !set || !id) return;
    if (set.has(id)) {
      if (
        kind === "sessions" &&
        distinct.bounces !== null &&
        distinct.sessions.get(id)
      ) {
        distinct.sessions.set(id, false);
        distinct.bounces--;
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
      distinct.sessions.set(canonical, single);
      if (single && distinct.bounces !== null) distinct.bounces++;
    }
  };
  const countDistinct = (id: string, at: number) => {
    if (!distinct || !pendingDistinct) return;
    const pair = pendingDistinct.read(id);
    if (!pair) {
      disableDistinct();
      return;
    }
    addDistinctId("visitors", pair[0]);
    if (distinct) addDistinctId("sessions", pair[1], true);
    if (distinct) trend?.addIdentity(at, pair);
  };
  const countActive = (at: number, id: string) => {
    count++;
    if (trend && !trend.add(at)) trend = null;
    if (distinct) countDistinct(id, at);
    if (result.phase === "observed") dimensions?.activate(id);
  };

  const invalidate = (
    reason: Extract<ObservedViewsResult, { phase: "invalid" }>["reason"],
  ) => {
    if (result.phase === "invalid") return;
    identities.clear();
    future.clear();
    trend = null;
    dimensions?.dispose();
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
  const distinctCounts = (views: number) =>
    distinct
      ? {
          visitors: distinct.visitors.size,
          sessions: distinct.sessions.size,
          viewsPerSession: distinct.sessions.size
            ? views / distinct.sessions.size
            : null,
          ...(distinct.bounces !== null
            ? {
                bounces: distinct.bounces,
                bounceRate: distinct.sessions.size
                  ? distinct.bounces / distinct.sessions.size
                  : null,
              }
            : {}),
        }
      : undefined;
  const publish = () => {
    if (result.phase !== "observed") return;
    const views = historicalViews + count;
    if (!Number.isSafeInteger(views) || count < persistedCount) {
      invalidate("fact");
      return;
    }
    const counts = distinctCounts(views);
    if (
      result.views !== views ||
      result.endExclusiveMs !== endExclusiveMs ||
      result.distinct?.visitors !== counts?.visitors ||
      result.distinct?.sessions !== counts?.sessions ||
      result.distinct?.bounces !== counts?.bounces
    ) {
      result = {
        phase: "observed",
        views,
        additionalViews: count - persistedCount,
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
    dimensions?.capture(fact, identities.has(fact.visitId));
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
    readDimensions: () =>
      result.phase === "observed" ? (dimensions?.read() ?? null) : null,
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
          REALTIME_DISTINCT_MAX_IDS &&
        membership.visitorIds.length <= historicalViews + persistedCount &&
        membership.sessionIds.length <= historicalViews + persistedCount
      ) {
        const indices = membership.singlePageSessionIndices;
        let validIndices =
          Array.isArray(indices) &&
          indices.length <= membership.sessionIds.length;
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
          if (
            2 * membership.sessionIds.length - indices.length >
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
            const single =
              kind === "sessions" &&
              validIndices &&
              indices?.[singletonCursor] === i;
            if (single) singletonCursor++;
            addDistinctId(kind, id, single);
          }
        }
        if (distinct && pendingDistinct) {
          trend?.installIdentity(baseline);
          const persistedIds = new Set(
            baseline.persistedTail.map(([id]) => id),
          );
          for (const [id, at] of identities) {
            if (!distinct) break;
            if (at < endExclusiveMs && !persistedIds.has(id))
              countDistinct(id, at);
          }
        }
      } else disableDistinct();
      const counts = distinctCounts(historicalViews + count);
      result = {
        phase: "observed",
        views: historicalViews + count,
        ...(counts ? { distinct: counts } : {}),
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
