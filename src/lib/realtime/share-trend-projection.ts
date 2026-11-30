import {
  addZonedInterval,
  startOfZonedInterval,
} from "@/lib/analytics/time-zone";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type {
  BrowserTrendData,
  BrowserTrendPoint,
  BrowserTrendSeries,
} from "@/lib/dashboard-api/contract/types/technology";
import type { PostCutProjector } from "@/lib/realtime/post-cut-projection";
import type { RealtimeEvent } from "@/lib/realtime/types";

const OTHER_KEY = "other";
const MAX_BUCKETS = 512;
const MAX_SERIES = 13;
const MAX_BYTES = 256 * 1024;

/** Same half-open calendar boundaries as the historical query. */
export interface ShareProjectionBucket {
  readonly index: number;
  readonly startMs: number;
  readonly endExclusiveMs: number;
}
/** A complete latest-visit membership for the historical portion of the
 * bucket, not a recent sample or a membership-only Bloom filter. */
export type ShareBucketIdentity = readonly [
  visitorId: string,
  startedAt: number,
  visitId: string,
  label: string,
];
export interface ShareBucketSeed {
  readonly point: BrowserTrendPoint;
  readonly identities: readonly ShareBucketIdentity[];
}
export interface ShareTrendProjectionDelta {
  /** Complete replacement points, not percentages or additive distinct counts. */
  readonly points: readonly BrowserTrendPoint[];
  /** The historical partial bucket has no verified complete identity seed. */
  readonly unavailableBucket?: number;
  readonly needsOther: boolean;
}
interface Member {
  at: number;
  visitId: string;
  key: string;
}
interface BucketState {
  bucket: ShareProjectionBucket;
  members: Map<string, Member>;
  counts: Map<string, number>;
}
interface ShareTrendProjectionInput {
  cut: number;
  buckets: readonly ShareProjectionBucket[];
  series: readonly BrowserTrendSeries[];
  partialSeed?: ShareBucketSeed;
  demoPartialSeed?: ShareBucketSeed;
  resolveLabel: (event: RealtimeEvent) => string;
  maxBytes?: number;
}
const safeId = (id: string) =>
  typeof id === "string" &&
  id.length > 0 &&
  id.length <= 128 &&
  !/[^!-~]/.test(id);
const memberBytes = (id: string, member: Member) =>
  96 + 2 * (id.length + member.visitId.length + member.key.length);

/**
 * The historical SQL groups each visitor by their latest label in each
 * calendar bucket, then sums those mutually exclusive counts. Freeze its
 * top-series candidates; unseen labels enter Other. A returning visitor
 * moves between series rather than incrementing the denominator twice.
 *
 * The partial cut bucket is eligible only with complete verified membership
 * (an empty historical point is a valid empty seed). Whole later buckets
 * need no history. Global range-level distinct totals remain historical.
 */
export function createShareTrendPostCutProjector(
  input: ShareTrendProjectionInput,
): PostCutProjector<ShareTrendProjectionDelta> {
  const { cut, buckets, series, partialSeed, resolveLabel } = input;
  const demoSeed =
    import.meta.env.DEV && import.meta.env.VITE_DEMO_MODE === "1"
      ? input.demoPartialSeed
      : undefined;
  const limit = Math.min(MAX_BYTES, Math.max(0, input.maxBytes ?? MAX_BYTES));
  const labelKeys = new Map<string, string>();
  const seriesKeys = new Set<string>([OTHER_KEY]);
  const states = new Map<number, BucketState>();
  let valid =
    Number.isSafeInteger(cut) &&
    cut >= 0 &&
    buckets.length <= MAX_BUCKETS &&
    series.length <= MAX_SERIES;
  let bytes = 0,
    dirty = true;
  let cached: ShareTrendProjectionDelta = { points: [], needsOther: false };
  let unavailableBucket: number | undefined;
  let partialIndex = -1;
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i];
    if (
      !Number.isSafeInteger(b.index) ||
      !Number.isSafeInteger(b.startMs) ||
      !Number.isSafeInteger(b.endExclusiveMs) ||
      b.endExclusiveMs <= b.startMs ||
      (i > 0 &&
        (b.index !== buckets[i - 1].index + 1 ||
          b.startMs !== buckets[i - 1].endExclusiveMs))
    )
      valid = false;
    if (b.startMs < cut && cut < b.endExclusiveMs) partialIndex = i;
  }
  for (const row of series) {
    if (row.isOther) {
      if (row.key !== OTHER_KEY) valid = false;
      continue;
    }
    if (
      !row.key ||
      row.key.length > 128 ||
      seriesKeys.has(row.key) ||
      labelKeys.has(row.label.trim())
    ) {
      valid = false;
      continue;
    }
    seriesKeys.add(row.key);
    labelKeys.set(row.label.trim(), row.key);
  }
  const keyFor = (label: string) => labelKeys.get(label.trim()) ?? OTHER_KEY;
  const empty = (bucket: ShareProjectionBucket): BucketState => ({
    bucket,
    members: new Map(),
    counts: new Map(),
  });
  const shift = (state: BucketState, key: string, delta: number) => {
    const n = (state.counts.get(key) ?? 0) + delta;
    if (n === 0) state.counts.delete(key);
    else state.counts.set(key, n);
  };
  function seedPartial(): boolean {
    const b = buckets[partialIndex];
    const seed = partialSeed ?? demoSeed;
    const weightedDemo = !partialSeed && Boolean(demoSeed);
    if (
      !b ||
      !seed ||
      seed.point.bucket !== b.index ||
      seed.point.timestampMs !== b.startMs ||
      (!weightedDemo && seed.point.totalVisitors !== seed.identities.length) ||
      seed.identities.length > Math.floor(limit / 96)
    )
      return false;
    const state = empty(b);
    let cost = 0;
    for (const [id, at, visitId, label] of seed.identities) {
      if (
        !safeId(id) ||
        !safeId(visitId) ||
        !Number.isSafeInteger(at) ||
        at < b.startMs ||
        at >= cut ||
        state.members.has(id) ||
        typeof label !== "string"
      )
        return false;
      const member = { at, visitId, key: keyFor(label) };
      cost += memberBytes(id, member);
      if (cost > limit) return false;
      state.members.set(id, member);
      shift(state, member.key, 1);
    }
    let total = 0;
    for (const [key, count] of Object.entries(seed.point.visitorsBySeries)) {
      if (
        !seriesKeys.has(key) ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        (weightedDemo
          ? count < (state.counts.get(key) ?? 0)
          : count !== (state.counts.get(key) ?? 0))
      )
        return false;
      total += count;
    }
    for (const [key, count] of state.counts)
      if ((seed.point.visitorsBySeries[key] ?? -1) < count) return false;
    if (total !== seed.point.totalVisitors) return false;
    if (weightedDemo) {
      for (const [key, count] of Object.entries(seed.point.visitorsBySeries))
        state.counts.set(key, count);
    }
    states.set(partialIndex, state);
    bytes += cost;
    return true;
  }
  if (partialIndex >= 0 && !seedPartial())
    unavailableBucket = buckets[partialIndex].index;
  function bucketIndex(at: number) {
    let lo = 0,
      hi = buckets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1,
        b = buckets[mid];
      if (at < b.startMs) hi = mid - 1;
      else if (at >= b.endExclusiveMs) lo = mid + 1;
      else return mid;
    }
    return -1;
  }
  const changed = new Set<number>();
  return {
    accept(event, at) {
      if (!valid) return false;
      if (at < cut) return true;
      const idx = bucketIndex(at);
      if (idx < 0) return false;
      if (idx === partialIndex && unavailableBucket !== undefined) return true;
      const id = event.visitorId;
      // SQL excludes empty visitor IDs.
      if (!id) return true;
      if (!safeId(id) || !safeId(event.visitId)) return false;
      let state = states.get(idx);
      if (!state) {
        state = empty(buckets[idx]);
        states.set(idx, state);
      }
      const previous = state.members.get(id);
      if (
        previous &&
        (at < previous.at ||
          (at === previous.at && event.visitId <= previous.visitId))
      )
        return true;
      const member = {
        at,
        visitId: event.visitId,
        key: keyFor(resolveLabel(event)),
      };
      const cost =
        memberBytes(id, member) - (previous ? memberBytes(id, previous) : 0);
      if (bytes + cost > limit) return false;
      bytes += cost;
      state.members.set(id, member);
      if (previous?.key === member.key) return true;
      if (previous) shift(state, previous.key, -1);
      shift(state, member.key, 1);
      changed.add(idx);
      dirty = true;
      return true;
    },
    read() {
      if (dirty) {
        const points = [...changed]
          .sort((a, b) => a - b)
          .flatMap((idx) => {
            const state = states.get(idx);
            if (!state) return [];
            return [
              {
                bucket: state.bucket.index,
                timestampMs: state.bucket.startMs,
                totalVisitors: [...state.counts.values()].reduce(
                  (sum, count) => sum + count,
                  0,
                ),
                visitorsBySeries: Object.fromEntries(
                  [...seriesKeys].map((key) => [
                    key,
                    state.counts.get(key) ?? 0,
                  ]),
                ),
              },
            ];
          });
        cached = {
          points,
          ...(unavailableBucket === undefined ? {} : { unavailableBucket }),
          needsOther: points.some((p) => p.visitorsBySeries[OTHER_KEY] > 0),
        };
        dirty = false;
      }
      return cached;
    },
    dispose() {
      states.clear();
      changed.clear();
      bytes = 0;
      valid = false;
      dirty = false;
      cached = { points: [], needsOther: false };
    },
  };
}

/** This response is fetched directly into the active chart, never Query Cache. */
export interface ShareTrendCapture extends BrowserTrendData {
  liveCutMs?: number;
  partialSeed?: ShareBucketSeed;
}
export interface PreparedShareTrendCapture {
  cut: number;
  trend: BrowserTrendData;
  buckets: ShareProjectionBucket[];
  partialSeed?: ShareBucketSeed;
}

function samePoint(a: BrowserTrendPoint, b: BrowserTrendPoint): boolean {
  return (
    a.bucket === b.bucket &&
    a.timestampMs === b.timestampMs &&
    a.totalVisitors === b.totalVisitors &&
    Object.keys(a.visitorsBySeries).length ===
      Object.keys(b.visitorsBySeries).length &&
    Object.entries(a.visitorsBySeries).every(
      ([key, value]) => b.visitorsBySeries[key] === value,
    )
  );
}

/** Validate the response against the exact requested calendar and historical
 * point, then extend the plan by two buckets. Missing membership only disables
 * the partial bucket; complete later buckets can still be observed. */
export function prepareShareTrendCapture(
  response: ShareTrendCapture,
  window: TimeWindow,
): PreparedShareTrendCapture | null {
  const cut = response.liveCutMs;
  if (
    !response.ok ||
    response.interval !== window.interval ||
    typeof cut !== "number" ||
    !Number.isSafeInteger(cut) ||
    cut <= window.from ||
    cut > window.to ||
    window.to - cut > 60_000 ||
    !Array.isArray(response.series) ||
    !Array.isArray(response.data) ||
    response.series.length > MAX_SERIES
  )
    return null;
  const buckets: ShareProjectionBucket[] = [];
  let cursor = startOfZonedInterval(
    window.from,
    window.interval,
    window.timeZone,
  );
  if (!Number.isSafeInteger(cursor) || cursor > window.from) return null;
  while (cursor < cut && buckets.length < MAX_BUCKETS) {
    const next = addZonedInterval(cursor, window.interval, window.timeZone);
    if (!Number.isSafeInteger(next) || next <= cursor) return null;
    buckets.push({
      index: buckets.length,
      startMs: cursor,
      endExclusiveMs: next,
    });
    cursor = next;
  }
  if (cursor < cut || !buckets.length) return null;
  const keys = new Set(response.series.map((row) => row.key));
  if (
    keys.size !== response.series.length ||
    response.series.some(
      (row) =>
        !row.key ||
        typeof row.label !== "string" ||
        (row.key === OTHER_KEY) !== Boolean(row.isOther),
    )
  )
    return null;
  if (response.data.length !== (keys.size ? buckets.length : 0)) return null;
  for (let index = 0; index < response.data.length; index++) {
    const point = response.data[index];
    if (
      point.bucket !== index ||
      point.timestampMs !== buckets[index].startMs ||
      !Number.isSafeInteger(point.totalVisitors) ||
      point.totalVisitors < 0 ||
      !point.visitorsBySeries ||
      Object.keys(point.visitorsBySeries).length !== keys.size
    )
      return null;
    let total = 0;
    for (const [key, count] of Object.entries(point.visitorsBySeries)) {
      if (!keys.has(key) || !Number.isSafeInteger(count) || count < 0)
        return null;
      total += count;
    }
    if (total !== point.totalVisitors) return null;
  }
  const last = buckets.at(-1)!;
  const point = response.data.at(-1) ?? {
    bucket: last.index,
    timestampMs: last.startMs,
    totalVisitors: 0,
    visitorsBySeries: {},
  };
  const candidate = response.partialSeed;
  const partialSeed =
    last.startMs < cut &&
    cut < last.endExclusiveMs &&
    candidate &&
    candidate.point &&
    candidate.point.visitorsBySeries &&
    Array.isArray(candidate.identities) &&
    candidate.identities.length <= 512 &&
    candidate.identities.every(
      (row) => Array.isArray(row) && row.length === 4,
    ) &&
    samePoint(point, candidate.point)
      ? candidate
      : undefined;
  for (let i = 0; i < 2 && buckets.length < MAX_BUCKETS; i++) {
    const next = addZonedInterval(cursor, window.interval, window.timeZone);
    if (!Number.isSafeInteger(next) || next <= cursor) return null;
    buckets.push({
      index: buckets.length,
      startMs: cursor,
      endExclusiveMs: next,
    });
    cursor = next;
  }
  if (cursor <= cut) return null;
  return {
    cut,
    buckets,
    partialSeed,
    trend: {
      ok: true,
      interval: response.interval,
      series: response.series,
      data: response.data,
    },
  };
}

/** Replace complete bucket counts instead of adding visitor deltas. The
 * range-wide series totals remain historical; new categories use Other. */
export function mergeShareTrendProjection(
  baseline: BrowserTrendData,
  delta: ShareTrendProjectionDelta,
): BrowserTrendData {
  if (!delta.points.length) return baseline;
  const hasOther = baseline.series.some((row) => row.isOther);
  const series =
    delta.needsOther && !hasOther
      ? [
          ...baseline.series,
          {
            key: OTHER_KEY,
            label: "Other",
            views: 0,
            visitors: 0,
            sessions: 0,
            isOther: true,
          },
        ]
      : baseline.series;
  const points = new Map(baseline.data.map((point) => [point.bucket, point]));
  for (const point of delta.points) points.set(point.bucket, point);
  return {
    ...baseline,
    series,
    data: [...points.values()].sort((a, b) => a.bucket - b.bucket),
  };
}

/** Demo history is an independently weighted sample. Retain the scalar
 * bucket counts and only identify real recent mock members that fit them.
 * This is a local preview approximation, never an identity wire protocol. */
export function buildDemoShareTrendSeed(
  baseline: PreparedShareTrendCapture,
  events: Iterable<RealtimeEvent>,
  resolveLabel: (event: RealtimeEvent) => string,
): ShareBucketSeed | undefined {
  if (!import.meta.env.DEV || import.meta.env.VITE_DEMO_MODE !== "1")
    return undefined;
  const bucket = baseline.buckets.find(
    (row) => row.startMs < baseline.cut && baseline.cut < row.endExclusiveMs,
  );
  if (!bucket) return undefined;
  const point = baseline.trend.data.find(
    (row) => row.bucket === bucket.index,
  ) ?? {
    bucket: bucket.index,
    timestampMs: bucket.startMs,
    totalVisitors: 0,
    visitorsBySeries: {},
  };
  const latest = new Map<string, ShareBucketIdentity>();
  for (const event of events) {
    const at = event.startedAt;
    if (
      event.eventKind !== "pageview" ||
      typeof at !== "number" ||
      !Number.isSafeInteger(at) ||
      at < bucket.startMs ||
      at >= baseline.cut ||
      !safeId(event.visitorId) ||
      !safeId(event.visitId)
    )
      continue;
    const prior = latest.get(event.visitorId);
    if (
      prior &&
      (prior[1] > at || (prior[1] === at && prior[2] >= event.visitId))
    )
      continue;
    latest.set(event.visitorId, [
      event.visitorId,
      at,
      event.visitId,
      resolveLabel(event),
    ]);
  }
  const remaining = new Map(Object.entries(point.visitorsBySeries));
  const keys = new Map(
    baseline.trend.series
      .filter((row) => !row.isOther)
      .map((row) => [row.label.trim(), row.key]),
  );
  const identities: ShareBucketIdentity[] = [];
  for (const row of [...latest.values()].sort(
    (a, b) => b[1] - a[1] || (a[2] < b[2] ? 1 : -1),
  )) {
    const key = keys.get(row[3].trim()) ?? OTHER_KEY;
    const count = remaining.get(key) ?? 0;
    if (count <= 0) continue;
    if (identities.length >= 512) break;
    identities.push(row);
    remaining.set(key, count - 1);
  }
  return { point, identities };
}
