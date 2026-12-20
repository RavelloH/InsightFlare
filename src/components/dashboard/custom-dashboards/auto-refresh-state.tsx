import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";

import type { TimeWindow } from "@/lib/dashboard/query-state";

export const REFRESH_INTERVALS = [0, 30, 60, 300, 900, 1800] as const;
export type RefreshInterval = (typeof REFRESH_INTERVALS)[number];

export function parseRefreshInterval(value: string | null): RefreshInterval {
  const number = Number(value);
  return REFRESH_INTERVALS.find((interval) => interval === number) ?? 0;
}

/** Only analytics data, not catalog, dashboard configuration or live sockets. */
export function isDashboardRefreshQuery(query: {
  queryKey: QueryKey;
}): boolean {
  const [scope, family] = query.queryKey;
  return (
    (scope === "dashboard" && family === "team-dashboard") ||
    (scope === "custom-dashboard" && family === "canvas-card")
  );
}

export function activeDashboardRefreshQueries(client: QueryClient) {
  return client
    .getQueryCache()
    .findAll({ type: "active", predicate: isDashboardRefreshQuery });
}

export interface RefreshSnapshot {
  at: number;
  selection: string;
  previous: ReadonlyMap<string, Query>;
}

/** The old window belongs only to the current refresh round. */
export function refreshSelection(window: TimeWindow, search: string) {
  return JSON.stringify([
    window.preset,
    window.interval,
    window.timeZone,
    window.preset === "custom" ? [window.from, window.to] : null,
    search,
  ]);
}

/** For unchanged keys, explicitly read again; changed keys fetch naturally.
 * The active-query check excludes cards paused by the visibility provider. */
export function refetchUnchangedDashboardQueries(
  client: QueryClient,
  snapshot: RefreshSnapshot,
) {
  return client.refetchQueries(
    {
      type: "active",
      predicate: (query) =>
        isDashboardRefreshQuery(query) &&
        snapshot.previous.has(query.queryHash) &&
        query.state.dataUpdatedAt < snapshot.at &&
        query.state.fetchStatus === "idle",
    },
    { cancelRefetch: false },
  );
}
