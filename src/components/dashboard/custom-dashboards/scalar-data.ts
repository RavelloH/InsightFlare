import { useMemo } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";

import { useRealtimeChannelSelector } from "@/hooks/use-realtime-channel";
import type {
  Binding,
  SlotType,
} from "@/lib/custom-dashboards/contract/config";
import {
  eventHasSeries,
  goalBasis,
  isEventDefinition,
  isGoalDefinition,
  mergeOverviews,
  performanceMetric,
  performanceStatistic,
  previousWindow,
  projectEvents,
  projectGoal,
  projectPerformance,
  projectTeamTraffic,
  teamTrafficSupported,
} from "@/lib/custom-dashboards/query/domains";
import {
  isTrafficDefinition,
  projectTraffic,
  type ScalarSeries,
} from "@/lib/custom-dashboards/query/traffic";
import {
  fetchEventsSummary,
  fetchEventsTrend,
  fetchGoalSummary,
  fetchGoalTimeseries,
  fetchPerformance,
} from "@/lib/dashboard/client/data";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { teamDashboardQueryOptions } from "@/lib/dashboard/team-dashboard-query";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";

import {
  scheduleCardRead,
  siteOverviewQueryOptions,
  useBindingContext,
} from "./card-data";
import type { CardStatus } from "./card-shell";

export interface ScalarResult {
  readonly status: CardStatus;
  readonly series: ScalarSeries | null;
}

const EMPTY_FILTERS = { version: FILTER_DOCUMENT_VERSION, root: null } as const;
const STALE = 60_000;

/**
 * One scalar (plus its series and previous-period reference) for a binding,
 * whatever the data family. Every family's query is declared but only the
 * matching one is enabled, so hook order never depends on the definition.
 */
export function useScalarSeries(
  binding: Binding | undefined,
  type: SlotType | null | undefined,
  options: { readonly withSeries: boolean; readonly withReference: boolean },
): ScalarResult {
  const definitionId = type?.definitionId ?? "";
  const context = useBindingContext(binding)();
  const { window, queryReady } = context;
  const filters = context.effective.ok
    ? context.effective.filters
    : EMPTY_FILTERS;
  const filterKey = filterQueryKey(filters);
  const siteId = context.siteId;
  const teamId =
    binding?.source.type === "team" ? binding.source.teamId : undefined;
  const ready = queryReady && context.effective.ok;
  const siteIds =
    binding?.source.type === "sites" ? binding.source.siteIds : undefined;
  const reference = previousWindow(window);

  const family = !binding
    ? "none"
    : definitionId === "realtime.active-visitors" && siteId
      ? "realtime"
      : teamId && teamTrafficSupported(definitionId)
        ? "team"
        : siteIds && isTrafficDefinition(definitionId)
          ? "sites"
          : !siteId
            ? "none"
            : isTrafficDefinition(definitionId)
              ? "traffic"
              : isEventDefinition(definitionId)
                ? "event"
                : isGoalDefinition(definitionId)
                  ? "goal"
                  : performanceMetric(definitionId)
                    ? "performance"
                    : "none";
  const goalId =
    typeof binding?.sourceParams.goalId === "string"
      ? binding.sourceParams.goalId
      : "";
  const basis = goalBasis(type?.semanticParams.basis);
  const statistic = performanceStatistic(type?.semanticParams.statistic);
  const key = (name: string, ...parts: unknown[]) => [
    "custom-dashboard",
    name,
    siteId,
    ...parts,
    window.from,
    window.to,
    window.interval,
    window.timeZone,
    filterKey,
  ];

  const traffic = useQuery(
    siteOverviewQueryOptions(
      siteId ?? "",
      window,
      filters,
      ready && family === "traffic",
      context.transport,
    ),
  );
  // Explicit site sets query each site (filters apply) and sum the results.
  const sites = useQueries({
    queries: (siteIds ?? []).map((id) =>
      siteOverviewQueryOptions(
        id,
        window,
        filters,
        ready && family === "sites",
        context.transport,
      ),
    ),
  });
  const team = useQuery(
    teamDashboardQueryOptions({
      teamId: teamId ?? "",
      window,
      enabled: ready && family === "team",
      filters,
      schedule: scheduleCardRead,
    }),
  );
  const eventSummary = useQuery({
    queryKey: key("events-summary"),
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchEventsSummary(siteId ?? "", window, filters, { signal }),
      ),
    enabled: ready && family === "event",
    staleTime: STALE,
  });
  const eventReference = useQuery({
    queryKey: [...key("events-summary"), "reference"],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchEventsSummary(siteId ?? "", reference, filters, { signal }),
      ),
    enabled: ready && family === "event" && options.withReference,
    staleTime: STALE,
  });
  const eventTrend = useQuery({
    queryKey: key("events-trend"),
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchEventsTrend(siteId ?? "", window, filters, { signal, limit: 1 }),
      ),
    enabled:
      ready &&
      family === "event" &&
      options.withSeries &&
      eventHasSeries(definitionId),
    staleTime: STALE,
  });
  const goalSummary = useQuery({
    queryKey: key("goal-summary", goalId),
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchGoalSummary(siteId ?? "", goalId, window, filters, { signal }),
      ),
    enabled: ready && family === "goal" && Boolean(goalId),
    staleTime: STALE,
  });
  const goalReference = useQuery({
    queryKey: [...key("goal-summary", goalId), "reference"],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchGoalSummary(siteId ?? "", goalId, reference, filters, { signal }),
      ),
    enabled:
      ready && family === "goal" && Boolean(goalId) && options.withReference,
    staleTime: STALE,
  });
  const goalSeries = useQuery({
    queryKey: key("goal-timeseries", goalId),
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchGoalTimeseries(siteId ?? "", goalId, window, filters, { signal }),
      ),
    enabled:
      ready && family === "goal" && Boolean(goalId) && options.withSeries,
    staleTime: STALE,
  });
  const performance = useQuery({
    queryKey: key("performance"),
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchPerformance(siteId ?? "", window, filters, { signal }),
      ),
    enabled: ready && family === "performance",
    staleTime: STALE,
  });
  const performanceReference = useQuery({
    queryKey: [...key("performance"), "reference"],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchPerformance(siteId ?? "", reference, filters, { signal }),
      ),
    enabled: ready && family === "performance" && options.withReference,
    staleTime: STALE,
  });
  // Realtime ignores the dashboard window and filters by design.
  const activeNow = useRealtimeChannelSelector(
    siteId,
    (state) => (state.status === "connected" ? state.activeNow : null),
    Object.is,
    { enabled: ready && family === "realtime" && filters.root === null },
  );

  return useMemo<ScalarResult>(() => {
    if (family === "none") return { status: "unsupported", series: null };
    if (!context.effective.ok) return { status: "error", series: null };
    if (family === "realtime" && filters.root !== null)
      return { status: "filter-unsupported", series: null };
    const settle = (
      series: ScalarSeries | null,
      ...queries: { isPending: boolean; isError: boolean }[]
    ): ScalarResult => {
      if (queries.some((query) => query.isError))
        return { status: "error", series: null };
      if (queries[0]?.isPending) return { status: "loading", series: null };
      return series === null || series.value === null
        ? { status: "empty", series }
        : { status: "ready", series };
    };
    switch (family) {
      case "traffic":
        return settle(
          traffic.data ? projectTraffic(definitionId, traffic.data) : null,
          traffic,
        );
      case "sites": {
        const merged = mergeOverviews(sites.map((query) => query.data));
        return settle(merged ? projectTraffic(definitionId, merged) : null, {
          isPending: sites.some((query) => query.isPending),
          isError: sites.some((query) => query.isError),
        });
      }
      case "team":
        return settle(projectTeamTraffic(definitionId, team.data?.data), team);
      case "event":
        return settle(
          projectEvents(
            definitionId,
            eventSummary.data,
            eventReference.data,
            eventTrend.data,
          ),
          eventSummary,
        );
      case "goal":
        if (!goalId) return { status: "unsupported", series: null };
        return settle(
          projectGoal(
            definitionId,
            basis,
            goalSummary.data,
            goalReference.data,
            goalSeries.data,
          ),
          goalSummary,
        );
      case "performance":
        return settle(
          projectPerformance(
            definitionId,
            statistic,
            performance.data,
            performanceReference.data,
          ),
          performance,
        );
      case "realtime":
        return activeNow === null
          ? { status: "loading", series: null }
          : {
              status: "ready",
              series: { value: activeNow, reference: null, points: [] },
            };
      default:
        return { status: "unsupported", series: null };
    }
  }, [
    activeNow,
    basis,
    context.effective.ok,
    definitionId,
    eventReference.data,
    eventSummary,
    eventTrend.data,
    family,
    filters.root,
    goalId,
    goalReference.data,
    goalSeries.data,
    goalSummary,
    performance,
    performanceReference.data,
    statistic,
    sites,
    team,
    traffic,
  ]);
}
