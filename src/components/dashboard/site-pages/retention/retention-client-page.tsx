import { useCallback, useMemo, useState } from "react";
import {
  createRetentionMetricItems,
  RetentionChart,
  type RetentionChartView,
  RetentionMatrix,
  RetentionStateCard,
  type RetentionValueMode,
  toggleRetentionCohort,
} from "@insightflare/product-ui/retention";
import { downloadCsv } from "@insightflare/product-ui/tabbed-table";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Clickable } from "@insightflare/ui/clickable";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import { RiDownloadLine, RiPulseLine, RiRepeat2Line } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { AnnotationCoverageNotice } from "@/components/dashboard/annotations/annotation-coverage-notice";
import { useSiteChartAnnotations } from "@/components/dashboard/annotations/site-annotations-context";
import {
  dashboardComparisonLabel,
  useDashboardComparisonQuery,
} from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { useDashboardQuery } from "@/components/dashboard/site-pages/common/use-dashboard-query";
import { fetchRetention } from "@/lib/dashboard/client/data/index";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { publicDashboardSiteId } from "@/lib/dashboard/client/request";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { RetentionData } from "@/lib/dashboard-api/client/edge";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { buildRetentionLabels } from "@/lib/product-ui-labels/retention";

import { buildRetentionCsv } from "./export";
import {
  buildRetentionComparisonViewModel,
  buildRetentionViewModel,
  retentionLoadingShape,
} from "./model";
import {
  RetentionBehaviorBar,
  RetentionCalculationSelect,
} from "./retention-behavior-bar";
interface RetentionClientPageProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  pathname: string;
}
interface RetentionQueryData {
  current: RetentionData;
  comparison: RetentionData | null;
}
export function RetentionClientPage({
  locale,
  messages,
  siteId,
  pathname,
}: RetentionClientPageProps) {
  const labels = messages.retention;
  const { filters, window: timeWindow } = useDashboardQuery() as {
    filters: FilterDocument;
    window: TimeWindow;
  };
  const filtersKey = useMemo(() => filterQueryKey(filters), [filters]);
  const comparisonQuery = useDashboardComparisonQuery(timeWindow, filters);
  const comparisonLabel = dashboardComparisonLabel(messages, comparisonQuery);
  const comparisonFiltersKey = useMemo(
    () => (comparisonQuery ? filterQueryKey(comparisonQuery.filters) : "none"),
    [comparisonQuery],
  );
  const searchParams = useLiveSearchParams();
  const eventsAvailable = !siteId.startsWith(publicDashboardSiteId(""));
  const eventParam = (name: string): string => {
    const value = searchParams.get(name) ?? "";
    return eventsAvailable && parseEventKey(value) ? value : "";
  };
  const startEvent = eventParam("startEvent");
  const returnEvent = eventParam("returnEvent");
  const calculation =
    searchParams.get("retentionMode") === "onOrAfter" ? "onOrAfter" : "exact";
  const viewLabels = useMemo(() => {
    const base = buildRetentionLabels(messages);
    if (calculation === "exact") return base;
    const hint = messages.retention.onOrAfterHint;
    return { ...base, curveSubtitle: hint, matrixSubtitle: hint };
  }, [messages, calculation]);
  const granularity = timeWindow.interval;
  const setParam = useCallback(
    (name: string, value: string) => {
      const params = new URLSearchParams(searchParams.toString());
      if (value) params.set(name, value);
      else params.delete(name);
      const next = serializeDashboardSearchParams(params);
      replaceUrlWithoutNavigation(next ? `${pathname}?${next}` : pathname);
    },
    [pathname, searchParams],
  );
  const { annotations, annotationStatus } = useSiteChartAnnotations(
    siteId,
    timeWindow,
    {
      enabled: !comparisonQuery,
    },
  );
  const loadingShape = useMemo(
    () => retentionLoadingShape(timeWindow, granularity, filters),
    [filters, granularity, timeWindow],
  );

  const {
    data: queryData,
    isError: error,
    isFetching: loading,
    isPending,
  } = useQuery<RetentionQueryData>({
    queryKey: [
      "dashboard",
      "retention",
      siteId,
      timeWindow.from,
      timeWindow.to,
      timeWindow.interval,
      timeWindow.timeZone,
      granularity,
      startEvent,
      returnEvent,
      filtersKey,
      comparisonQuery?.mode ?? "none",
      comparisonQuery?.window.from ?? null,
      comparisonQuery?.window.to ?? null,
      comparisonQuery?.window.timeZone ?? null,
      comparisonFiltersKey,
    ],
    queryFn: async ({ signal }) => {
      const options = { granularity, startEvent, returnEvent, signal };
      const currentRequest = fetchRetention(
        siteId,
        timeWindow,
        filters,
        options,
      );
      if (!comparisonQuery) {
        return {
          current: await currentRequest,
          comparison: null,
        };
      }

      const [current, comparison] = await Promise.all([
        currentRequest,
        fetchRetention(
          siteId,
          comparisonQuery.window,
          comparisonQuery.filters,
          options,
        ),
      ]);
      return { current, comparison };
    },
    enabled: typeof window !== "undefined",
  });
  const initialLoading = isPending && queryData === undefined;
  const resolvedLoading = loading || initialLoading;

  const currentData = queryData?.current;
  const viewModel = useMemo(
    () =>
      buildRetentionViewModel(
        currentData ?? null,
        locale,
        messages,
        labels,
        granularity,
        timeWindow,
        calculation,
      ),
    [
      currentData,
      locale,
      messages,
      labels,
      granularity,
      timeWindow,
      calculation,
    ],
  );
  const comparisonViewModel = useMemo(() => {
    if (!comparisonQuery || !queryData?.comparison) return null;
    const comparison = buildRetentionViewModel(
      queryData.comparison,
      locale,
      messages,
      labels,
      granularity,
      comparisonQuery.window,
      calculation,
    );
    return buildRetentionComparisonViewModel(
      viewModel,
      comparison,
      timeWindow,
      comparisonQuery.window,
      granularity,
    );
  }, [
    calculation,
    comparisonQuery,
    granularity,
    labels,
    locale,
    messages,
    queryData?.comparison,
    timeWindow,
    viewModel,
  ]);
  const [chartView, setChartView] = useState<RetentionChartView>("curve");
  const [valueMode, setValueMode] = useState<RetentionValueMode>("rate");
  const [selectedPeriod, setSelectedPeriod] = useState<number | null>(null);
  const [selectedCohorts, setSelectedCohorts] = useState<number[]>([]);
  // A new range or definition drops the rows that are no longer there.
  const visibleCohorts = useMemo(
    () =>
      selectedCohorts.filter((bucket) =>
        viewModel.cohorts.some((cohort) => cohort.bucket === bucket),
      ),
    [selectedCohorts, viewModel],
  );
  const isEmpty = !resolvedLoading && !error && viewModel.cohorts.length === 0;
  const exportCsv = () => {
    const sides = comparisonViewModel
      ? [
          {
            name: messages.dashboardHeader.compareCurrentPeriod,
            viewModel,
          },
          { name: comparisonLabel, viewModel: comparisonViewModel.comparison },
        ]
      : [{ viewModel }];
    const day = (value: number) => new Date(value).toISOString().slice(0, 10);
    downloadCsv(
      `retention-${day(timeWindow.from)}-${day(timeWindow.to)}`,
      buildRetentionCsv(sides, labels, timeWindow.timeZone),
    );
  };
  const bodyState = resolvedLoading
    ? "loading"
    : error
      ? "error"
      : isEmpty
        ? "empty"
        : "ready";

  return (
    <div className="space-y-6">
      <PageHeading
        title={messages.retention.title}
        subtitle={messages.retention.subtitle}
        actions={
          <>
            {eventsAvailable ? (
              <RetentionBehaviorBar
                siteId={siteId}
                window={timeWindow}
                labels={labels}
                startEvent={startEvent}
                returnEvent={returnEvent}
                onStartEventChange={(value) => setParam("startEvent", value)}
                onReturnEventChange={(value) => setParam("returnEvent", value)}
              />
            ) : null}
            <RetentionCalculationSelect
              labels={labels}
              value={calculation}
              onChange={(value) =>
                setParam("retentionMode", value === "exact" ? "" : value)
              }
            />
          </>
        }
      />

      {resolvedLoading || (!error && !isEmpty) ? (
        <MetricSummaryGrid
          items={createRetentionMetricItems({
            locale,
            labels: viewLabels,
            viewModel,
            comparisonViewModel: comparisonViewModel?.comparison ?? null,
            comparisonLabel,
            granularity,
            loading: resolvedLoading,
          })}
        />
      ) : null}

      {resolvedLoading || (!error && !isEmpty) ? (
        <div className="space-y-4">
          <RetentionChart
            locale={locale}
            labels={viewLabels}
            viewModel={viewModel}
            comparisonViewModel={comparisonViewModel}
            comparisonLabel={comparisonLabel}
            granularity={granularity}
            view={chartView}
            onViewChange={setChartView}
            valueMode={valueMode}
            onValueModeChange={setValueMode}
            selectedPeriod={selectedPeriod}
            selectedCohorts={visibleCohorts}
            onClearCohorts={() => setSelectedCohorts([])}
            loading={resolvedLoading}
          />
          <div>
            <AnnotationCoverageNotice
              locale={locale}
              status={annotationStatus}
            />
            <RetentionMatrix
              locale={locale}
              labels={viewLabels}
              viewModel={viewModel}
              annotations={annotations}
              annotationWindow={timeWindow}
              comparisonViewModel={comparisonViewModel}
              comparisonLabel={comparisonLabel}
              loading={resolvedLoading}
              loadingShape={loadingShape}
              actions={
                resolvedLoading ? null : (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Clickable
                        className="size-6 text-muted-foreground hover:text-foreground"
                        onClick={exportCsv}
                        aria-label={labels.exportCsv}
                      >
                        <RiDownloadLine className="size-4" />
                      </Clickable>
                    </TooltipTrigger>
                    <TooltipContent>{labels.exportCsv}</TooltipContent>
                  </Tooltip>
                )
              }
              valueMode={valueMode}
              selectedPeriod={selectedPeriod}
              onSelectPeriod={(index) => {
                setSelectedPeriod(index);
                setChartView("trend");
              }}
              selectedCohorts={visibleCohorts}
              onToggleCohort={
                comparisonViewModel
                  ? undefined
                  : (bucket) => {
                      setSelectedCohorts((current) =>
                        toggleRetentionCohort(current, bucket),
                      );
                      setChartView("curve");
                    }
              }
            />
          </div>
        </div>
      ) : (
        <AutoTransition
          transitionKey={bodyState}
          duration={0.18}
          type="fade"
          presenceMode="wait"
        >
          {error ? (
            <RetentionStateCard
              title={labels.loadError}
              subtitle={messages.retention.subtitle}
              icon={RiPulseLine}
            />
          ) : (
            <RetentionStateCard
              title={labels.empty}
              subtitle={labels.emptyHint}
              icon={RiRepeat2Line}
            />
          )}
        </AutoTransition>
      )}
    </div>
  );
}
