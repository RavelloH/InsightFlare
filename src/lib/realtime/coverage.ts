import type {
  RealtimeChannelState,
  RealtimeEvent,
  RealtimeViewsBaseline,
} from "@/lib/realtime/types";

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
    baseline.endExclusiveMs - baseline.tailFromMs > 30 * 60_000 ||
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
