import type { RealtimeChannelState } from "@/lib/realtime/types";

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
