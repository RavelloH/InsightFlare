import type { RealtimeChannelState } from "@/lib/realtime/types";

/** The visit compatibility collection is not a source of complete event statistics. */
export function selectRealtimeCoverage(state: RealtimeChannelState) {
  const coverage = state.snapshotCoverage;
  const initialized = state.snapshotActiveNow !== null;
  const recentComplete =
    !coverage ||
    coverage.eventsComplete ||
    coverage.recentWindowComplete === true;
  const presenceComplete = coverage?.presenceWindowComplete ?? recentComplete;
  return {
    presenceReady: initialized && presenceComplete,
    snapshotReady: initialized && recentComplete,
    coverageLimited: !recentComplete,
    presenceLimited: Boolean(coverage && recentComplete && !presenceComplete),
  };
}
