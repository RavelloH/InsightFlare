import { useEffect, useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";

import { useDashboardComparisonQuery } from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { readRealtimeOnlineTrend } from "@/components/dashboard/realtime/realtime-trend-data";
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
import { selectRealtimeCoverage } from "@/lib/realtime/coverage";
import type { RealtimeChannelState } from "@/lib/realtime/types";

import {
  useDashboardCardQuery as useQuery,
  useDashboardRefreshSnapshot,
  withRefreshPlaceholder,
} from "./auto-refresh-state";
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

function selectActiveVisitors(state: RealtimeChannelState) {
  if (state.status === "failed") return "error" as const;
  if (state.status !== "connected" || state.snapshotActiveNow === null)
    return null;
  return selectRealtimeCoverage(state).presenceReady
    ? state.activeNow
    : ("limited" as const);
}

function selectOnlineTrendEvents(state: RealtimeChannelState) {
  if (state.status !== "connected") return null;
  const { presenceReady, snapshotReady } = selectRealtimeCoverage(state);
  return presenceReady && snapshotReady
    ? (state.eventCollection ?? state.events)
    : null;
}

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
  const refresh = useDashboardRefreshSnapshot();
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
  // The header's Compare control (previous period, or the same period under
  // another filter) replaces the default previous-period reference and adds
  // a comparison series.
  const comparison = useDashboardComparisonQuery(window, filters);
  const compared = comparison !== null && options.withReference;
  const reference = comparison?.window ?? previousWindow(window);
  const referenceFilters = comparison?.filters ?? filters;
  const referenceKey = [
    "reference",
    reference.from,
    reference.to,
    filterQueryKey(referenceFilters),
  ];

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
      withRefreshPlaceholder(
        siteOverviewQueryOptions(
          id,
          window,
          filters,
          ready && family === "sites",
          context.transport,
        ),
        refresh,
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
  // Traffic responses carry their own previous period; an explicit
  // comparison reads the same endpoints for the comparison window/filter.
  const trafficComparison = useQuery(
    siteOverviewQueryOptions(
      siteId ?? "",
      reference,
      referenceFilters,
      ready && family === "traffic" && compared,
      context.transport,
    ),
  );
  const sitesComparison = useQueries({
    queries: (siteIds ?? []).map((id) =>
      withRefreshPlaceholder(
        siteOverviewQueryOptions(
          id,
          reference,
          referenceFilters,
          ready && family === "sites" && compared,
          context.transport,
        ),
        refresh,
      ),
    ),
  });
  const teamComparison = useQuery(
    teamDashboardQueryOptions({
      teamId: teamId ?? "",
      window: reference,
      enabled: ready && family === "team" && compared,
      filters: referenceFilters,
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
    queryKey: [...key("events-summary"), ...referenceKey],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchEventsSummary(siteId ?? "", reference, referenceFilters, {
          signal,
        }),
      ),
    enabled: ready && family === "event" && options.withReference,
    staleTime: STALE,
  });
  const eventTrendComparison = useQuery({
    queryKey: [...key("events-trend"), ...referenceKey],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchEventsTrend(siteId ?? "", reference, referenceFilters, {
          signal,
          limit: 1,
        }),
      ),
    enabled:
      ready &&
      family === "event" &&
      compared &&
      options.withSeries &&
      eventHasSeries(definitionId),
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
    queryKey: [...key("goal-summary", goalId), ...referenceKey],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchGoalSummary(siteId ?? "", goalId, reference, referenceFilters, {
          signal,
        }),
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
  const goalSeriesComparison = useQuery({
    queryKey: [...key("goal-timeseries", goalId), ...referenceKey],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchGoalTimeseries(siteId ?? "", goalId, reference, referenceFilters, {
          signal,
        }),
      ),
    enabled:
      ready &&
      family === "goal" &&
      Boolean(goalId) &&
      compared &&
      options.withSeries,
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
    queryKey: [...key("performance"), ...referenceKey],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchPerformance(siteId ?? "", reference, referenceFilters, {
          signal,
        }),
      ),
    enabled: ready && family === "performance" && options.withReference,
    staleTime: STALE,
  });
  // Realtime ignores the dashboard window and filters by design.
  const activeNow = useRealtimeChannelSelector(
    siteId,
    selectActiveVisitors,
    Object.is,
    { enabled: ready && family === "realtime" && filters.root === null },
  );
  // The live trend's last bucket follows the clock even when no event or
  // count change re-renders the tile.
  const liveSeries =
    ready &&
    family === "realtime" &&
    filters.root === null &&
    options.withSeries;
  const [minute, setMinute] = useState(() => Date.now());
  useEffect(() => {
    if (!liveSeries) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer = globalThis.setTimeout(
        () => {
          setMinute(Date.now());
          schedule();
        },
        60_000 - (Date.now() % 60_000) + 1,
      );
    };
    schedule();
    return () => globalThis.clearTimeout(timer);
  }, [liveSeries]);
  // The channel's recent events give the live tile a per-minute trend of
  // visitors online over the last 25 minutes, like the realtime page.
  const realtimeEvents = useRealtimeChannelSelector(
    siteId,
    selectOnlineTrendEvents,
    Object.is,
    {
      enabled:
        ready &&
        family === "realtime" &&
        filters.root === null &&
        options.withSeries,
    },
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
    // With a header comparison, the reference value and series come from the
    // comparison read (null until it arrives, so no stale change shows).
    const compare = (
      series: ScalarSeries | null,
      other: ScalarSeries | null | undefined,
      replaceReference: boolean,
    ): ScalarSeries | null =>
      series && compared
        ? {
            ...series,
            ...(replaceReference ? { reference: other?.value ?? null } : {}),
            comparisonPoints: other?.points ?? [],
          }
        : series;
    switch (family) {
      case "traffic":
        return settle(
          compare(
            traffic.data ? projectTraffic(definitionId, traffic.data) : null,
            trafficComparison.data
              ? projectTraffic(definitionId, trafficComparison.data)
              : null,
            true,
          ),
          traffic,
        );
      case "sites": {
        const merged = mergeOverviews(sites.map((query) => query.data));
        const mergedComparison = mergeOverviews(
          sitesComparison.map((query) => query.data),
        );
        return settle(
          compare(
            merged ? projectTraffic(definitionId, merged) : null,
            mergedComparison
              ? projectTraffic(definitionId, mergedComparison)
              : null,
            true,
          ),
          {
            isPending: sites.some((query) => query.isPending),
            isError: sites.some((query) => query.isError),
          },
        );
      }
      case "team":
        return settle(
          compare(
            projectTeamTraffic(definitionId, team.data?.data),
            projectTeamTraffic(definitionId, teamComparison.data?.data),
            true,
          ),
          team,
        );
      case "event":
        return settle(
          compare(
            projectEvents(
              definitionId,
              eventSummary.data,
              eventReference.data,
              eventTrend.data,
            ),
            projectEvents(
              definitionId,
              eventReference.data,
              undefined,
              eventTrendComparison.data,
            ),
            false,
          ),
          eventSummary,
        );
      case "goal":
        if (!goalId) return { status: "unsupported", series: null };
        return settle(
          compare(
            projectGoal(
              definitionId,
              basis,
              goalSummary.data,
              goalReference.data,
              goalSeries.data,
            ),
            projectGoal(
              definitionId,
              basis,
              goalReference.data,
              undefined,
              goalSeriesComparison.data,
            ),
            false,
          ),
          goalSummary,
        );
      case "performance":
        return settle(
          compare(
            projectPerformance(
              definitionId,
              statistic,
              performance.data,
              performanceReference.data,
            ),
            projectPerformance(
              definitionId,
              statistic,
              performanceReference.data,
              undefined,
            ),
            false,
          ),
          performance,
        );
      case "realtime":
        if (activeNow === "error") return { status: "error", series: null };
        if (activeNow === "limited")
          return { status: "realtime-limited", series: null };
        return activeNow === null
          ? { status: "loading", series: null }
          : {
              status: "ready",
              series: {
                value: activeNow,
                reference: null,
                points: realtimeEvents
                  ? readRealtimeOnlineTrend(
                      realtimeEvents,
                      Math.max(Date.now(), minute),
                      activeNow,
                    )
                  : [],
              },
            };
      default:
        return { status: "unsupported", series: null };
    }
  }, [
    activeNow,
    minute,
    realtimeEvents,
    basis,
    compared,
    context.effective.ok,
    definitionId,
    eventReference.data,
    eventSummary,
    eventTrend.data,
    eventTrendComparison.data,
    family,
    filters.root,
    goalId,
    goalReference.data,
    goalSeries.data,
    goalSeriesComparison.data,
    goalSummary,
    performance,
    performanceReference.data,
    statistic,
    sites,
    sitesComparison,
    team,
    teamComparison.data,
    traffic,
    trafficComparison.data,
  ]);
}
