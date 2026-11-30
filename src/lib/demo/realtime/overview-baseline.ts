import type { OverviewData } from "@/lib/dashboard-api/contract/types/overview";
import type { DurationSeed } from "@/lib/realtime/duration-projection";
import {
  buildRealtimeBloomDistinct,
  buildRealtimeRecentBloomDistinct,
  REALTIME_ACTIVE_TREND_MAX_BYTES,
  REALTIME_BOUNCE_TREND_MAX_BYTES,
  type RealtimeEvent,
  type RealtimeViewsBaseline,
} from "@/lib/realtime/types";

type Summary = Pick<OverviewData, "data" | "detail">;
type OptionalProjections = Pick<
  RealtimeViewsBaseline,
  "bloomDistinct" | "activeIdentityTrend" | "bounceTrend" | "durationBaseline"
>;
const safe = (n: number) => Number.isSafeInteger(n) && n >= 0;

/** Reconcile independent rounding in the weighted demo's historical buckets.
 * Preserve existing bucket counts where possible, and never exceed capacity. */
function balance(
  values: readonly number[],
  total: number,
  caps?: readonly number[],
): number[] | undefined {
  if (!safe(total) || !values.every(safe)) return undefined;
  const result = values.map((n, i) => Math.min(n, caps?.[i] ?? total));
  let diff = total - result.reduce((a, b) => a + b, 0);
  for (let i = result.length - 1; i >= 0 && diff; i--) {
    const change =
      diff > 0
        ? Math.min(diff, (caps?.[i] ?? total) - result[i])
        : Math.max(diff, -result[i]);
    result[i] += change;
    diff -= change;
  }
  return diff === 0 ? result : undefined;
}

/** Demo history is deliberately weighted, not an exact historical identity
 * population. Retain its scalar metrics and use only real mock snapshot IDs
 * as recent membership. Never fabricate hundreds of thousands of identities.
 * The existing production reducer consumes the same bounded wire protocol. */
export function buildDemoOverviewProjections(
  base: RealtimeViewsBaseline,
  summary: Summary,
  facts: ReadonlyMap<string, RealtimeEvent>,
): OptionalProjections {
  const metrics = summary.data;
  const { views, visitors, sessions, bounces, totalDurationMs } = metrics;
  if (
    ![views, visitors, sessions, bounces, totalDurationMs].every(safe) ||
    views !== base.historicalViews + base.persistedTail.length
  )
    return {};
  const members = new Set<string>(),
    sessionPages = new Map<string, number>(),
    firstAt = new Map<string, number>();
  const mutable: DurationSeed[] = [];
  let durationValid = true,
    durationSum = 0;
  for (const [id, at] of base.persistedTail) {
    const fact = facts.get(id);
    if (!fact || fact.startedAt !== at) return {};
    if (fact.visitorId) members.add(fact.visitorId);
    if (fact.sessionId) {
      sessionPages.set(
        fact.sessionId,
        (sessionPages.get(fact.sessionId) ?? 0) + 1,
      );
      firstAt.set(
        fact.sessionId,
        Math.min(at, firstAt.get(fact.sessionId) ?? at),
      );
    }
    // Weighted history already credits the seeded duration of every mock
    // sample, even if its simulated terminal envelope has not yet arrived.
    const value = fact.durationMs;
    if (typeof value !== "number" || !safe(value)) {
      durationValid = false;
      continue;
    }
    durationSum += value;
    mutable.push([id, at, 1, value]);
  }
  const bloomDistinct = buildRealtimeRecentBloomDistinct(
    members,
    sessionPages,
    views,
    {
      visitors,
      sessions,
      bounces,
      visitorFromMs: base.tailFromMs,
      sessionFromMs: base.tailFromMs,
    },
    96 * 1024,
  );
  const result: OptionalProjections = {};
  if (bloomDistinct) Object.assign(result, { bloomDistinct });
  const durationBaseline =
    durationValid &&
    durationSum <= totalDurationMs &&
    JSON.stringify(mutable).length <= 96 * 1024
      ? { totalDurationMs, mutable }
      : undefined;
  if (durationBaseline) Object.assign(result, { durationBaseline });
  const trend = base.trend,
    detail = summary.detail?.data;
  if (!bloomDistinct || !trend?.length || !detail?.length) return result;
  const byTime = new Map(detail.map((row) => [row.timestampMs, row]));
  const capacities = trend.map((row) => row[2]);
  const sessionCounts = balance(
    trend.map((row) => byTime.get(row[0])?.sessions ?? 0),
    sessions,
    capacities,
  );
  const bounceCounts =
    sessionCounts &&
    balance(
      trend.map((row) => byTime.get(row[0])?.bounces ?? 0),
      bounces,
      sessionCounts,
    );
  if (!sessionCounts || !bounceCounts) return result;
  const activeMembers = new Map<number, Set<string>>();
  const findBucket = (at: number) => {
    let lo = 0,
      hi = trend.length - 1;
    while (lo <= hi) {
      const i = (lo + hi) >>> 1;
      const [start, end] = trend[i];
      if (at < start) hi = i - 1;
      else if (at >= end) lo = i + 1;
      else return i;
    }
    return -1;
  };
  for (const [id, at] of base.persistedTail) {
    const i = findBucket(at),
      visitor = facts.get(id)?.visitorId;
    if (i < 0 || !visitor) continue;
    let set = activeMembers.get(i);
    if (!set) {
      set = new Set();
      activeMembers.set(i, set);
    }
    set.add(visitor);
  }
  const counts = trend.map(
    ([at, , views], i) =>
      [
        Math.min(
          views,
          Math.max(
            activeMembers.get(i)?.size ?? 0,
            byTime.get(at)?.visitors ?? 0,
          ),
        ),
        sessionCounts[i],
      ] as const,
  );
  const active: NonNullable<
    RealtimeViewsBaseline["activeIdentityTrend"]
  >["active"][number][] = [];
  let remaining = REALTIME_ACTIVE_TREND_MAX_BYTES;
  const empty = new Map<string, number>();
  for (let i = 0; i < trend.length; i++) {
    const [start, end, views] = trend[i];
    if (end <= base.tailFromMs) continue;
    const set = activeMembers.get(i) ?? new Set<string>();
    const filter = buildRealtimeRecentBloomDistinct(
      set,
      empty,
      views,
      {
        visitors: counts[i][0],
        sessions: 0,
        bounces: 0,
        visitorFromMs: Math.max(start, base.tailFromMs),
        sessionFromMs: Math.max(start, base.tailFromMs),
      },
      Math.max(0, Math.floor(((remaining - 256) * 3) / 4)),
    );
    if (!filter) return result;
    remaining -= filter.visitors.bits.length + 256;
    if (remaining < 0) return result;
    active.push([i, filter]);
  }
  Object.assign(result, { activeIdentityTrend: { counts, active } });
  const singletonBuckets = new Map<number, Set<string>>();
  for (const [id, pages] of sessionPages) {
    if (pages !== 1) continue;
    const i = findBucket(firstAt.get(id)!);
    if (i < 0) continue;
    let set = singletonBuckets.get(i);
    if (!set) {
      set = new Set();
      singletonBuckets.set(i, set);
    }
    set.add(id);
  }
  const recentSingletons: NonNullable<
    NonNullable<RealtimeViewsBaseline["bounceTrend"]>["recentSingletons"]
  >[number][] = [];
  remaining = REALTIME_BOUNCE_TREND_MAX_BYTES;
  let complete = true;
  for (const [i, set] of singletonBuckets) {
    if (set.size > bounceCounts[i]) {
      complete = false;
      break;
    }
    const filter = buildRealtimeBloomDistinct(
      set,
      empty,
      capacities[i],
      0,
      Math.max(0, Math.floor(((remaining - 256) * 3) / 4)),
    );
    if (!filter) {
      complete = false;
      break;
    }
    remaining -= filter.visitors.bits.length + 256;
    if (remaining < 0) {
      complete = false;
      break;
    }
    recentSingletons.push([i, filter]);
  }
  if (complete)
    Object.assign(result, {
      bounceTrend: { counts: bounceCounts, recentSingletons },
    });
  if (durationBaseline) {
    const bucketDurations = balance(
      trend.map((row) => byTime.get(row[0])?.totalDurationMs ?? 0),
      totalDurationMs,
    );
    if (bucketDurations)
      Object.assign(result, {
        durationBaseline: { ...durationBaseline, bucketDurations },
      });
  }
  return result;
}
