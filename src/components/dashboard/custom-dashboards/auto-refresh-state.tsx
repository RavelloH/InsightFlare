import { createContext, useContext } from "react";
import {
  type DefaultError,
  type Query,
  type QueryClient,
  type QueryKey,
  useQuery,
  type UseQueryOptions,
} from "@tanstack/react-query";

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
    (scope === "custom-dashboard" &&
      typeof family === "string" &&
      [
        "canvas-card",
        "site-overview",
        "site-category",
        "events-summary",
        "events-trend",
        "goal-summary",
        "goal-timeseries",
        "performance",
        "funnel",
        "retention",
        "geo-points",
      ].includes(family))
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

export const DashboardRefreshContext = createContext<RefreshSnapshot | null>(
  null,
);
export function useDashboardRefreshSnapshot() {
  return useContext(DashboardRefreshContext);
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

// Only the window positions are omitted. Source IDs, resource IDs, dimensions,
// filter expressions, time zone, interval and comparison mode remain identity.
function refreshWindowIndex(key: QueryKey) {
  const family = key[1];
  if (family === "canvas-card") return -1;
  return family === "site-category"
    ? 5
    : family === "funnel" ||
        family === "retention" ||
        family === "goal-summary" ||
        family === "goal-timeseries"
      ? 4
      : 3;
}

export function refreshQueryIdentity(key: QueryKey): string | null {
  if (!isDashboardRefreshQuery({ queryKey: key })) return null;
  const start = refreshWindowIndex(key);
  if (
    start < 0 ||
    typeof key[start] !== "number" ||
    typeof key[start + 1] !== "number"
  )
    return null;
  const identity = [...key];
  identity[start] = identity[start + 1] = null;
  const reference = identity.indexOf("reference", start + 2);
  if (
    reference >= 0 &&
    typeof identity[reference + 1] === "number" &&
    typeof identity[reference + 2] === "number"
  ) {
    identity[reference + 1] = identity[reference + 2] = null;
  }
  return JSON.stringify(identity);
}

/** Never seed the new cache key with old data. This is display-only and scoped
 * to the current refresh selection. Ambiguous multi-range bindings get no
 * fallback rather than displaying another card's data. */
export function withRefreshPlaceholder<T extends { queryKey: QueryKey }>(
  options: T,
  snapshot: RefreshSnapshot | null,
): T {
  if (!snapshot) return options;
  const identity = refreshQueryIdentity(options.queryKey);
  if (!identity) return options;
  const candidates = [...snapshot.previous.values()].filter(
    (query) =>
      query.state.data !== undefined &&
      refreshQueryIdentity(query.queryKey) === identity,
  );
  if (!candidates.length) return options;
  return {
    ...options,
    placeholderData: (previousData: unknown, previousQuery?: Query) => {
      if (
        previousQuery &&
        snapshot.previous.has(previousQuery.queryHash) &&
        refreshQueryIdentity(previousQuery.queryKey) === identity
      )
        return previousData;
      // useQueries has no previous observer. Only fall back to an unambiguous
      // nearby window with the same anchored start or rolling duration.
      const start = refreshWindowIndex(options.queryKey);
      const from = Number(options.queryKey[start]);
      const to = Number(options.queryKey[start + 1]);
      const compatible = candidates.filter((query) => {
        const beforeFrom = Number(query.queryKey[start]);
        const beforeTo = Number(query.queryKey[start + 1]);
        const elapsed = Math.max(
          60_000,
          snapshot.at - query.state.dataUpdatedAt + 60_000,
        );
        return (
          Math.abs(to - beforeTo) <= elapsed &&
          (from === beforeFrom || to - from === beforeTo - beforeFrom)
        );
      });
      return compatible.length === 1 ? compatible[0]?.state.data : undefined;
    },
  };
}

export function useDashboardCardQuery<
  TQueryFnData = unknown,
  TError = DefaultError,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(options: UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>) {
  return useQuery(
    withRefreshPlaceholder(options, useDashboardRefreshSnapshot()),
  );
}
