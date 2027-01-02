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
import { AutoResizer } from "@insightflare/ui/auto-resizer";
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
import {
  serializeDashboardSearchParams,
  withDashboardFilterSearchParams,
} from "@/lib/dashboard/filter-state";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { RetentionData } from "@/lib/dashboard-api/client/edge";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { buildRetentionLabels } from "@/lib/product-ui-labels/retention";

import { buildRetentionCsv } from "./export";
import {
  excludesEu,
  retentionIdentityNotice,
  withoutEuVisitors,
} from "./identity";
import {
  buildRetentionComparisonViewModel,
  buildRetentionSegmentViewModel,
  buildRetentionViewModel,
  retentionLoadingShape,
} from "./model";
import {
  RetentionBehaviorBar,
  RetentionBreakdownSelect,
  RetentionCalculationSelect,
  RetentionCountBySelect,
} from "./retention-behavior-bar";
import {
  type ListedRetentionCell,
  RetentionVisitorsDrawer,
} from "./retention-visitors-drawer";
import { retentionDimensionLabel, retentionSegmentLabel } from "./segments";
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
  const requestedComparison = useDashboardComparisonQuery(timeWindow, filters);
  const searchParams = useLiveSearchParams();
  const privateView = !siteId.startsWith(publicDashboardSiteId(""));
  const breakdownParam = searchParams.get("breakdown");
  const breakdown =
    privateView &&
    (breakdownParam === "referrer" ||
      breakdownParam === "country" ||
      breakdownParam === "device")
      ? breakdownParam
      : "";
  const countBy =
    privateView && searchParams.get("countBy") === "user" ? "user" : "";
  // Rows are values rather than dates with a breakdown, which has no
  // counterpart in another period.
  const comparisonQuery = breakdown ? null : requestedComparison;
  const comparisonLabel = dashboardComparisonLabel(messages, comparisonQuery);
  const comparisonFiltersKey = useMemo(
    () => (comparisonQuery ? filterQueryKey(comparisonQuery.filters) : "none"),
    [comparisonQuery],
  );
  const eventParam = (name: string): string => {
    const value = searchParams.get(name) ?? "";
    return privateView && parseEventKey(value) ? value : "";
  };
  const startEvent = eventParam("startEvent");
  const returnEvent = eventParam("returnEvent");
  const calculation =
    searchParams.get("retentionMode") === "onOrAfter" ? "onOrAfter" : "exact";
  const viewLabels = useMemo(() => {
    let result = buildRetentionLabels(messages);
    if (breakdown) {
      const hint = messages.retention.breakdownHint;
      result = {
        ...result,
        cohortDate: retentionDimensionLabel(breakdown, messages.retention),
        curveSubtitle: hint,
        matrixSubtitle: hint,
      };
    }
    if (calculation === "onOrAfter") {
      const hint = messages.retention.onOrAfterHint;
      result = { ...result, curveSubtitle: hint, matrixSubtitle: hint };
    }
    return result;
  }, [messages, calculation, breakdown]);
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
      breakdown,
      countBy,
      filtersKey,
      comparisonQuery?.mode ?? "none",
      comparisonQuery?.window.from ?? null,
      comparisonQuery?.window.to ?? null,
      comparisonQuery?.window.timeZone ?? null,
      comparisonFiltersKey,
    ],
    queryFn: async ({ signal }) => {
      const options = {
        granularity,
        startEvent,
        returnEvent,
        breakdown,
        countBy,
        signal,
      };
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
  // User IDs do not rotate, so only visitor counting needs the warning.
  const identity = countBy ? undefined : currentData?.visitorIdentity;
  // A property of the site, so it stays while another report loads.
  const [known, setKnown] = useState<{
    siteId: string;
    identity: RetentionData["visitorIdentity"];
  }>();
  const loadedIdentity = queryData?.current.visitorIdentity;
  if (
    loadedIdentity &&
    (known?.siteId !== siteId || known.identity !== loadedIdentity)
  )
    setKnown({ siteId, identity: loadedIdentity });
  const siteIdentity =
    countBy || known?.siteId !== siteId ? undefined : known.identity;
  // With EU visitors filtered out there is nothing left to warn about.
  const identityNotice =
    siteIdentity === "dailyEu" && excludesEu(filters)
      ? null
      : retentionIdentityNotice(siteIdentity, granularity, labels);
  const excludeEu = () => {
    const next = serializeDashboardSearchParams(
      withDashboardFilterSearchParams(
        new URLSearchParams(searchParams.toString()),
        withoutEuVisitors(filters),
      ),
    );
    replaceUrlWithoutNavigation(next ? `${pathname}?${next}` : pathname);
  };
  const segments = currentData?.segments;
  const segmentViewModel = useMemo(() => {
    if (!breakdown || !segments) return null;
    return buildRetentionSegmentViewModel(
      viewModel,
      segments.map((segment) => ({
        label: retentionSegmentLabel(
          breakdown,
          segment,
          locale,
          messages,
          identity,
        ),
        viewModel: buildRetentionViewModel(
          { ok: true, granularity, cohorts: segment.cohorts },
          locale,
          messages,
          labels,
          granularity,
          timeWindow,
          calculation,
        ),
      })),
    );
  }, [
    breakdown,
    segments,
    viewModel,
    locale,
    messages,
    labels,
    granularity,
    timeWindow,
    calculation,
    identity,
  ]);
  /** What the chart and the matrix list: dates, or breakdown values. */
  const rowViewModel = segmentViewModel ?? viewModel;
  const [listedCell, setListedCell] = useState<ListedRetentionCell | null>(
    null,
  );
  const listCell = (bucket: number, index: number) => {
    const cohort = viewModel.cohorts.find((item) => item.bucket === bucket);
    const cell = cohort?.cells[index];
    if (!cohort || !cell) return;
    setListedCell({
      cell: {
        granularity,
        cohort: bucket,
        period: index,
        ...(calculation === "onOrAfter" ? { onOrAfter: true } : {}),
        ...(startEvent ? { startEvent } : {}),
        ...(returnEvent ? { returnEvent } : {}),
        ...(countBy ? { countBy } : {}),
      },
      cohortLabel: cohort.label,
      size: cohort.size,
      returned: cell.visitors,
      partial: Boolean(cell.partial),
    });
  };
  const [chartView, setChartView] = useState<RetentionChartView>("curve");
  const [valueMode, setValueMode] = useState<RetentionValueMode>("rate");
  const [selectedPeriod, setSelectedPeriod] = useState<number | null>(null);
  const [selectedDates, setSelectedDates] = useState<number[]>([]);
  // Null until chosen, which shows the largest values.
  const [selectedValues, setSelectedValues] = useState<number[] | null>(null);
  const selectedCohorts = useMemo(
    () => (breakdown ? (selectedValues ?? [1, 2, 3]) : selectedDates),
    [breakdown, selectedValues, selectedDates],
  );
  const toggleRow = (bucket: number) => {
    if (breakdown)
      setSelectedValues(toggleRetentionCohort(selectedCohorts, bucket));
    else setSelectedDates(toggleRetentionCohort(selectedCohorts, bucket));
    setChartView("curve");
  };
  // A new range or definition drops the rows that are no longer there.
  const visibleCohorts = useMemo(
    () =>
      selectedCohorts.filter((bucket) =>
        rowViewModel.cohorts.some((cohort) => cohort.bucket === bucket),
      ),
    [selectedCohorts, rowViewModel],
  );
  const isEmpty = !resolvedLoading && !error && viewModel.cohorts.length === 0;
  const exportCsv = () => {
    // With a breakdown the file lists each value's cohorts by date.
    const sides = breakdown
      ? (segments ?? []).map((segment) => ({
          name: retentionSegmentLabel(breakdown, segment, locale, messages),
          viewModel: buildRetentionViewModel(
            { ok: true, granularity, cohorts: segment.cohorts },
            locale,
            messages,
            labels,
            granularity,
            timeWindow,
            calculation,
          ),
        }))
      : comparisonViewModel
        ? [
            {
              name: messages.dashboardHeader.compareCurrentPeriod,
              viewModel,
            },
            {
              name: comparisonLabel,
              viewModel: comparisonViewModel.comparison,
            },
          ]
        : [{ viewModel }];
    const day = (value: number) => new Date(value).toISOString().slice(0, 10);
    downloadCsv(
      `retention-${day(timeWindow.from)}-${day(timeWindow.to)}`,
      buildRetentionCsv(
        sides,
        labels,
        timeWindow.timeZone,
        breakdown ? retentionDimensionLabel(breakdown, labels) : undefined,
      ),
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
      {/* One block, so that no gap is left where there is no notice. */}
      <div>
        <PageHeading
          title={messages.retention.title}
          subtitle={messages.retention.subtitle}
          actions={
            <>
              {privateView ? (
                <RetentionBehaviorBar
                  siteId={siteId}
                  window={timeWindow}
                  labels={labels}
                  startEvent={startEvent}
                  returnEvent={returnEvent}
                  onStartEventChange={(value) => setParam("startEvent", value)}
                  onReturnEventChange={(value) =>
                    setParam("returnEvent", value)
                  }
                />
              ) : null}
              {privateView ? (
                <RetentionBreakdownSelect
                  labels={labels}
                  value={breakdown}
                  onChange={(value) => {
                    setSelectedValues(null);
                    setParam("breakdown", value);
                  }}
                />
              ) : null}
              {privateView ? (
                <RetentionCountBySelect
                  labels={labels}
                  value={countBy}
                  onChange={(value) => setParam("countBy", value)}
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
        <AutoResizer initial={false} duration={0.2}>
          <AutoTransition
            initial={false}
            duration={0.18}
            type="fade"
            transitionKey={identityNotice ?? "none"}
          >
            {identityNotice ? (
              <p className="pt-3 text-sm text-muted-foreground">
                {identityNotice}
                {siteIdentity === "dailyEu" ? (
                  <Clickable
                    className="ml-2 inline text-foreground underline underline-offset-4"
                    onClick={excludeEu}
                  >
                    {labels.identityExclude}
                  </Clickable>
                ) : null}
              </p>
            ) : null}
          </AutoTransition>
        </AutoResizer>
      </div>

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
            viewModel={rowViewModel}
            comparisonViewModel={comparisonViewModel}
            comparisonLabel={comparisonLabel}
            granularity={granularity}
            view={breakdown ? "curve" : chartView}
            curveOnly={Boolean(breakdown)}
            onViewChange={setChartView}
            valueMode={valueMode}
            onValueModeChange={setValueMode}
            selectedPeriod={selectedPeriod}
            selectedCohorts={visibleCohorts}
            onClearCohorts={() =>
              breakdown ? setSelectedValues([]) : setSelectedDates([])
            }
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
              viewModel={rowViewModel}
              annotations={breakdown ? undefined : annotations}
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
              onSelectPeriod={
                breakdown
                  ? undefined
                  : (index) => {
                      setSelectedPeriod(index);
                      setChartView("trend");
                    }
              }
              selectedCohorts={visibleCohorts}
              onToggleCohort={comparisonViewModel ? undefined : toggleRow}
              // Breakdown rows span many dates, and shared dashboards
              // list no visitors.
              onSelectCell={privateView && !breakdown ? listCell : undefined}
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
              subtitle={countBy ? labels.emptyUserHint : labels.emptyHint}
              icon={RiRepeat2Line}
            />
          )}
        </AutoTransition>
      )}
      <RetentionVisitorsDrawer
        locale={locale}
        messages={messages}
        siteId={siteId}
        pathname={pathname}
        window={timeWindow}
        filters={filters}
        listed={listedCell}
        onClose={() => setListedCell(null)}
      />
    </div>
  );
}
