import { queryOptions, useQuery } from "@tanstack/react-query";

import { useDashboardQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import {
  type Binding,
  bindingRangeSchema,
} from "@/lib/custom-dashboards/contract/config";
import type { CategoryDimension } from "@/lib/custom-dashboards/query/category";
import {
  effectiveBindingFilters,
  type EffectiveFilters,
} from "@/lib/custom-dashboards/query/effective-filters";
import { bindingWindow } from "@/lib/custom-dashboards/query/initial-window";
import {
  fetchSiteCategory,
  fetchSiteOverview,
} from "@/lib/custom-dashboards/query/site-reads";
import { fetchGoals } from "@/lib/dashboard/client/data";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";

import { useDashboardRefreshSnapshot } from "./auto-refresh-state";
import { useCardReadState } from "./read-transport";

export { CATEGORY_LIMIT } from "@/lib/custom-dashboards/query/site-reads";

/** Shared browser-only budget for card queries. TanStack Query deduplicates
 * before a query enters this queue. Aborted queued reads never start. */
export const CARD_READ_CONCURRENCY = 4;

export function createCardReadScheduler(limit = CARD_READ_CONCURRENCY) {
  let running = 0;
  const queue: (() => void)[] = [];
  const drain = () => {
    while (running < limit && queue.length > 0) queue.shift()?.();
  };
  return <T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> => {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        const index = queue.indexOf(start);
        if (index >= 0) queue.splice(index, 1);
        reject(signal.reason);
      };
      const start = () => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        running++;
        void Promise.resolve()
          .then(() => {
            signal.throwIfAborted();
            return run();
          })
          .then(resolve, reject)
          .finally(() => {
            running--;
            drain();
          });
      };
      signal.addEventListener("abort", cancel, { once: true });
      queue.push(start);
      drain();
    });
  };
}
export const scheduleCardRead = createCardReadScheduler();

/**
 * Query identity never includes card, binding, layout or styling: every card
 * reading the same source, window and effective filter shares one request.
 * The SSR transport is not part of the identity; it only serves the first
 * read when the server already streamed it.
 */
export function siteOverviewQueryOptions(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  enabled: boolean,
  transport?: PrivateReadTransport,
) {
  return queryOptions({
    queryKey: [
      "custom-dashboard",
      "site-overview",
      siteId,
      window.from,
      window.to,
      window.interval,
      window.timeZone,
      filterQueryKey(filters),
    ],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchSiteOverview(siteId, window, filters, { signal, transport }),
      ),
    enabled,
    staleTime: 60_000,
  });
}

export function siteCategoryQueryOptions(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  dimension: CategoryDimension,
  measure: "views" | "visitors" | "sessions",
  enabled: boolean,
  transport?: PrivateReadTransport,
) {
  return queryOptions({
    queryKey: [
      "custom-dashboard",
      "site-category",
      siteId,
      dimension,
      measure,
      window.from,
      window.to,
      window.timeZone,
      filterQueryKey(filters),
    ],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchSiteCategory(siteId, window, filters, dimension, measure, {
          signal,
          transport,
        }),
      ),
    enabled,
    staleTime: 60_000,
  });
}

/** Goals of one site; shared by the card editor and goal card titles. */
export function siteGoalsQueryOptions(siteId: string, enabled: boolean) {
  return queryOptions({
    queryKey: ["custom-dashboard", "site-goals", siteId],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () => fetchGoals(siteId, { signal })),
    enabled: enabled && Boolean(siteId),
    staleTime: 60_000,
  });
}

/**
 * Name of the goal a goal binding reads, so two goal cards are told apart
 * without a custom title. Undefined for other data.
 */
export function useGoalName(
  binding: Binding | undefined,
  definitionId: string,
): string | undefined {
  const siteId = binding?.source.type === "site" ? binding.source.siteId : "";
  const goalId =
    typeof binding?.sourceParams.goalId === "string"
      ? binding.sourceParams.goalId
      : "";
  const { ready } = useCardReadState();
  const goals = useQuery(
    siteGoalsQueryOptions(
      siteId,
      ready && Boolean(goalId) && definitionId.startsWith("goal."),
    ),
  );
  return goals.data?.data.items.find((goal) => goal.id === goalId)?.name;
}

/** "Definition · goal" when the data belongs to a named goal. */
export function withGoalName(label: string, goalName: string | undefined) {
  return goalName ? `${label} · ${goalName}` : label;
}

export interface BindingQueryContext {
  readonly window: TimeWindow;
  readonly queryReady: boolean;
  readonly effective: EffectiveFilters;
  /** Only site sources have adapters today. */
  readonly siteId: string | undefined;
  /** SSR handoff for the first render; undefined after it retires. */
  readonly transport: PrivateReadTransport | undefined;
}

export function useBindingContext(binding: Binding | undefined) {
  const { window, filters, scopePreference, queryReady } = useDashboardQuery();
  const { ready, transport } = useCardReadState();
  const refresh = useDashboardRefreshSnapshot();
  const now = refresh?.at ?? Date.now();
  return (target: Binding | undefined = binding): BindingQueryContext => {
    const valid =
      !target?.context.range ||
      bindingRangeSchema.safeParse(target.context.range).success;
    return {
      window: valid
        ? bindingWindow(window, target?.context.range, now, !refresh)
        : window,
      queryReady: queryReady && ready && valid,
      effective: !valid
        ? { ok: false, reason: "invalid-range" }
        : target
          ? effectiveBindingFilters(filters, scopePreference, target.context)
          : { ok: false, reason: "invalid-filter" },
      siteId: target?.source.type === "site" ? target.source.siteId : undefined,
      transport,
    };
  };
}
