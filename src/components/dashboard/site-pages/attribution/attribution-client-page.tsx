import { useCallback, useMemo } from "react";
import { currencyExponent } from "@insightflare/sdk-core/currencies";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { RiNodeTree } from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { AnnotationCoverageNotice } from "@/components/dashboard/annotations/annotation-coverage-notice";
import { useSiteChartAnnotations } from "@/components/dashboard/annotations/site-annotations-context";
import { PageNotes } from "@/components/dashboard/common/page-notes";
import { ResourceEmptyState } from "@/components/dashboard/common/resource-empty-state";
import {
  useSiteVisitorIdentity,
  VisitorIdentityNotice,
} from "@/components/dashboard/common/visitor-identity-notice";
import {
  dashboardComparisonLabel,
  useDashboardComparisonQuery,
} from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { useDashboardQuery } from "@/components/dashboard/site-pages/common/use-dashboard-query";
import {
  currencyRequest,
  reportingNotes,
  useReportCurrency,
} from "@/components/dashboard/site-pages/revenue/revenue-currency";
import { RevenueCurrencyPicker } from "@/components/dashboard/site-pages/revenue/revenue-currency-picker";
import { compositionColors } from "@/components/dashboard/site-pages/revenue/revenue-trend";
import {
  ATTRIBUTION_COUNTINGS,
  ATTRIBUTION_LOOKBACKS,
  ATTRIBUTION_MODELS,
  type AttributionDimension,
  type AttributionMatch,
  type AttributionReport,
  DEFAULT_ATTRIBUTION_COUNTING,
  DEFAULT_ATTRIBUTION_LOOKBACK,
  formatAttributionMatch,
  parseAttributionConversion,
  parseAttributionMatch,
} from "@/lib/attribution/report";
import {
  type AttributionRequest,
  fetchAttributionPaths,
  fetchAttributionReport,
} from "@/lib/dashboard/client/data/attribution";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import { numberFormat } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";
import { filterScopePreferenceFromDocument } from "@/lib/filter-contract/scope-preference";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { createAttributionMetricItems } from "./attribution-metrics";
import { AttributionPaths } from "./attribution-paths";
import { AttributionTables } from "./attribution-tables";
import { AttributionTrendCard } from "./attribution-trend-card";
import {
  ConversionComparison,
  MAX_COMPARED_CONVERSIONS,
} from "./conversion-comparison";
import { ConversionPicker, useConversionName } from "./conversion-picker";
import { matchFor } from "./dimension-table";
import { SaveGoalButton } from "./save-goal-button";
import { SectionSelect } from "./section-select";
import { SelectionBar } from "./selection-bar";

const PURCHASE = "purchase";
const DEFAULT_MODEL = ATTRIBUTION_MODELS[0];

interface Period {
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
}

const reportKey = (
  name: "attribution-report" | "attribution-paths",
  siteId: string,
  { window, filters }: Period,
  request: AttributionRequest,
  currencyMode: string,
) =>
  [
    "dashboard",
    name,
    siteId,
    request.conversion,
    request.dimension,
    request.lookback,
    request.counting,
    request.renewals,
    currencyMode,
    window.from,
    window.to,
    window.timeZone,
    filterQueryKey(filters),
  ] as const;

/** The page and its tables ask for the same reports, so they share them. */
const attributionQuery = (
  siteId: string,
  period: Period,
  request: AttributionRequest,
  currencyMode: string,
  match?: AttributionMatch,
) => {
  const { window, filters } = period;
  // The channels are read once for the numbers, the chart and the tables.
  const trend = request.dimension === "channel" && !match;
  return {
    queryKey: [
      ...reportKey("attribution-report", siteId, period, request, currencyMode),
      trend ? window.interval : null,
      match ? formatAttributionMatch(match) : null,
    ],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      fetchAttributionReport(
        siteId,
        window,
        filters,
        { ...request, trend, ...(match && { match }) },
        signal,
      ),
  };
};

const pathsQuery = (
  siteId: string,
  period: Period,
  request: AttributionRequest,
  currencyMode: string,
) => ({
  queryKey: reportKey(
    "attribution-paths",
    siteId,
    period,
    request,
    currencyMode,
  ),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchAttributionPaths(
      siteId,
      period.window,
      period.filters,
      request,
      signal,
    ),
});

const inCurrency = (
  report: AttributionReport | undefined,
  currency: string | null,
) => report?.groups.find((group) => group.currency === currency);

function attributionNotes(
  labels: AppMessages["attribution"],
  revenueLabels: AppMessages["revenue"],
  locale: Locale,
  filters: FilterDocument,
  report: AttributionReport | undefined,
  currency: string | null,
): string[] {
  const reporting = report?.reporting;
  // After a conversion, only orders without a rate keep their currency.
  const unconverted = reporting?.currency
    ? report!.groups
        .filter((group) => group.currency !== reporting.currency)
        .reduce((sum, group) => sum + group.conversions, 0)
    : 0;
  const refunds = inCurrency(report, currency)?.refundsMinor ?? "0";
  return [
    ...(reporting && !report?.groups.length ? [labels.noPurchases] : []),
    ...reportingNotes(revenueLabels, reporting),
    ...(unconverted
      ? [
          formatI18nTemplate(labels.unconvertedNotice, {
            orders: numberFormat(locale, unconverted),
          }),
        ]
      : []),
    ...(refunds === "0" ? [] : [labels.refundNotice]),
    ...(filters.root ? [labels.filterNotice] : []),
    ...(filters.root && filterScopePreferenceFromDocument(filters) !== "visitor"
      ? [labels.rateNotice]
      : []),
  ];
}

export function AttributionClientPage({
  locale,
  messages,
  siteId,
  pathname,
  canManage = false,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly pathname: string;
  /** Whether the user can save goals. */
  readonly canManage?: boolean;
}) {
  const labels = messages.attribution;
  const { window, filters, queryReady } = useDashboardQuery();
  const comparison = useDashboardComparisonQuery(window, filters);
  const searchParams = useLiveSearchParams();
  const queryClient = useQueryClient();

  const requestedConversion = searchParams.get("conversion") ?? "";
  const parsedConversion = parseAttributionConversion(requestedConversion);
  const conversion = parsedConversion ? requestedConversion : PURCHASE;
  const condition =
    parsedConversion?.kind === "filter" ? parsedConversion.filterDsl : null;
  const purchases = conversion === PURCHASE;
  const model =
    ATTRIBUTION_MODELS.find((item) => item === searchParams.get("model")) ??
    DEFAULT_MODEL;
  const lookback =
    ATTRIBUTION_LOOKBACKS.find(
      (item) => String(item) === searchParams.get("lookback"),
    ) ?? DEFAULT_ATTRIBUTION_LOOKBACK;
  const counting =
    ATTRIBUTION_COUNTINGS.find(
      (item) => item === searchParams.get("counting"),
    ) ?? DEFAULT_ATTRIBUTION_COUNTING;
  const renewals = purchases && searchParams.get("renewals") === "1";
  const currencyChoice = useMemo(
    () => currencyRequest(searchParams),
    [searchParams],
  );
  const credited = searchParams.get("credited");
  const match = useMemo(
    () => (credited === null ? null : parseAttributionMatch(credited)),
    [credited],
  );
  /** The conversion of the page, and the ones to compare it with. */
  const comparedKey = JSON.stringify(
    [
      ...new Set([
        conversion,
        ...searchParams.getAll("versus").filter(parseAttributionConversion),
      ]),
    ].slice(0, MAX_COMPARED_CONVERSIONS),
  );
  const compared = useMemo(
    () => JSON.parse(comparedKey) as string[],
    [comparedKey],
  );
  const nameOf = useConversionName(messages, siteId);
  const requestFor = useCallback(
    (dimension: AttributionDimension, of = conversion) =>
      [
        {
          conversion: of,
          dimension,
          lookback,
          counting,
          renewals,
          source: currencyChoice.source,
        },
        of === PURCHASE ? currencyChoice.mode : "",
      ] as const,
    [conversion, counting, currencyChoice, lookback, renewals],
  );
  const queryFor = useCallback(
    (dimension: AttributionDimension, period: Period) =>
      attributionQuery(siteId, period, ...requestFor(dimension)),
    [requestFor, siteId],
  );
  const pathsFor = useCallback(
    (dimension: AttributionDimension, period: Period) =>
      pathsQuery(siteId, period, ...requestFor(dimension)),
    [requestFor, siteId],
  );
  const keep = <Report,>(
    data: Report | undefined,
    last: { readonly queryKey: readonly unknown[] } | undefined,
  ) =>
    last?.queryKey[2] === siteId && last.queryKey[3] === conversion
      ? data
      : undefined;
  const main = queryFor("channel", { window, filters });
  const query = useQuery({
    ...main,
    placeholderData: keep,
    enabled: queryReady,
  });
  const comparisonQuery = useQuery({
    ...queryFor("channel", comparison ?? { window, filters }),
    placeholderData: keep,
    enabled: queryReady && comparison !== null,
  });
  const paths = useQuery({
    ...pathsFor("channel", { window, filters }),
    placeholderData: keep,
    enabled: queryReady,
  });
  const comparisonPaths = useQuery({
    ...pathsFor("channel", comparison ?? { window, filters }),
    placeholderData: keep,
    enabled: queryReady && comparison !== null,
  });
  const report = query.data;
  // Without the rates of one period, the amounts are not comparable.
  const comparable =
    comparison !== null &&
    comparisonQuery.data !== undefined &&
    comparisonQuery.data.reporting?.currency === report?.reporting?.currency;
  const loading =
    query.isPending || query.isFetching || comparisonQuery.isFetching;

  const currencies = useMemo(
    () =>
      report?.groups.flatMap((group) =>
        group.currency === null ? [] : [group.currency],
      ) ?? [],
    [report],
  );
  const shown = useReportCurrency(
    currencyChoice,
    report?.reporting,
    currencies,
  );
  const currency = purchases ? shown.currency : null;
  const exponent = currencyExponent(currency ?? "") ?? 0;

  const requestKey = JSON.stringify(main.queryKey);
  /** For the tables, to which the selected value applies. */
  const loadIn = useCallback(
    (period: Period, dimension: AttributionDimension, of?: string) =>
      queryClient.fetchQuery(
        attributionQuery(
          siteId,
          period,
          ...requestFor(dimension, of),
          matchFor(match, dimension),
        ),
      ),
    [match, queryClient, requestFor, siteId],
  );
  const load = useCallback(
    (dimension: AttributionDimension, of?: string) =>
      loadIn({ window, filters }, dimension, of),
    [filters, loadIn, window],
  );

  const pathsKey = JSON.stringify(
    pathsFor("channel", { window, filters }).queryKey,
  );
  const loadPaths = useCallback(
    (dimension: AttributionDimension) =>
      queryClient.fetchQuery(pathsFor(dimension, { window, filters })),
    [filters, pathsFor, queryClient, window],
  );
  const previousReport = comparable ? comparisonQuery.data : undefined;
  // A channel has the same colour in all charts of the page.
  const colors = useMemo(
    () =>
      compositionColors(
        inCurrency(report, currency)?.items,
        inCurrency(previousReport, currency)?.items,
      ),
    [currency, previousReport, report],
  );

  const { annotations, annotationStatus } = useSiteChartAnnotations(
    siteId,
    window,
    { enabled: queryReady },
  );

  const replaceSearch = useCallback(
    (params: URLSearchParams) => {
      const next = serializeDashboardSearchParams(params);
      replaceUrlWithoutNavigation(next ? `${pathname}?${next}` : pathname);
    },
    [pathname],
  );
  /** Values that are the default stay out of the address. */
  const setParam = useCallback(
    (name: string, value: string, fallback: string) => {
      const params = new URLSearchParams(searchParams.toString());
      if (value === fallback) params.delete(name);
      else params.set(name, value);
      replaceSearch(params);
    },
    [replaceSearch, searchParams],
  );

  const setMatch = useCallback(
    (next: AttributionMatch | null) =>
      setParam("credited", next ? formatAttributionMatch(next) : "", ""),
    [setParam],
  );
  const setCompared = useCallback(
    (others: readonly string[]) => {
      const params = new URLSearchParams(searchParams.toString());
      // `compare` is the comparison with another period or filter.
      params.delete("versus");
      for (const other of others) params.append("versus", other);
      replaceSearch(params);
    },
    [replaceSearch, searchParams],
  );
  const removeCompared = useCallback(
    (removed: string) =>
      setCompared(compared.slice(1).filter((item) => item !== removed)),
    [compared, setCompared],
  );

  const canSave = canManage && condition !== null;
  const comparisonLabel = dashboardComparisonLabel(messages, comparison);
  const comparedPeriod = comparable ? comparison : null;
  const tableComparison = useMemo(
    () =>
      comparedPeriod && {
        label: comparisonLabel,
        requestKey: JSON.stringify(
          queryFor("channel", comparedPeriod).queryKey,
        ),
        load: (dimension: AttributionDimension) =>
          loadIn(comparedPeriod, dimension),
      },
    [comparedPeriod, comparisonLabel, loadIn, queryFor],
  );
  const heading = (
    <PageHeading
      title={labels.title}
      subtitle={labels.subtitle}
      actions={
        <>
          <ConversionPicker
            messages={messages}
            siteId={siteId}
            window={window}
            value={conversion}
            enabled={queryReady}
            onChange={(value) => setParam("conversion", value, PURCHASE)}
          />
          {/* The margins take back the gap and the room for focus rings. */}
          <AutoResizer
            initial={false}
            duration={0.2}
            animateWidth
            animateHeight={false}
            className="-my-0.5 -mr-0.5 -ml-2"
          >
            <AutoTransition
              initial={false}
              duration={0.15}
              transitionKey={
                purchases ? "purchases" : canSave ? "condition" : "visitors"
              }
            >
              {purchases ? (
                <div className="flex items-center gap-2 py-0.5 pr-0.5 pl-2">
                  <Select
                    value={renewals ? "1" : "0"}
                    onValueChange={(value) => setParam("renewals", value, "0")}
                  >
                    <SelectTrigger aria-label={labels.renewals}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="0">
                        {labels.withoutRenewals}
                      </SelectItem>
                      <SelectItem value="1">{labels.withRenewals}</SelectItem>
                    </SelectContent>
                  </Select>
                  {currency && report?.reporting ? (
                    <RevenueCurrencyPicker
                      locale={locale}
                      messages={messages}
                      reporting={report.reporting}
                      currencies={currencies}
                      currency={currency}
                      searchParams={searchParams}
                      onChange={replaceSearch}
                    />
                  ) : null}
                </div>
              ) : (
                <div className="flex items-center gap-2 py-0.5 pr-0.5 pl-2">
                  {canSave ? (
                    <SaveGoalButton
                      messages={messages}
                      siteId={siteId}
                      window={window}
                      filterDsl={condition}
                      onSaved={(goalId) =>
                        setParam("conversion", `goal:${goalId}`, PURCHASE)
                      }
                    />
                  ) : null}
                  <SectionSelect
                    label={labels.counting}
                    value={counting}
                    options={ATTRIBUTION_COUNTINGS.map(
                      (item) => [item, labels.countings[item]] as const,
                    )}
                    onChange={(value) =>
                      setParam("counting", value, DEFAULT_ATTRIBUTION_COUNTING)
                    }
                  />
                </div>
              )}
            </AutoTransition>
          </AutoResizer>
          <SectionSelect
            label={labels.model}
            value={model}
            options={ATTRIBUTION_MODELS.map(
              (item) => [item, labels.models[item]] as const,
            )}
            onChange={(value) => setParam("model", value, DEFAULT_MODEL)}
          />
          <Select
            value={String(lookback)}
            onValueChange={(value) =>
              setParam("lookback", value, String(DEFAULT_ATTRIBUTION_LOOKBACK))
            }
          >
            <SelectTrigger aria-label={labels.lookback}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ATTRIBUTION_LOOKBACKS.map((days) => (
                <SelectItem key={days} value={String(days)}>
                  {formatI18nTemplate(labels.lookbackDays, { days })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </>
      }
    />
  );

  const failed = query.isError && !report;
  const identity = useSiteVisitorIdentity(siteId, report?.visitorIdentity);
  const tables = {
    locale,
    messages,
    requestKey,
    enabled: queryReady && currency !== "",
    match,
    onMatch: setMatch,
  };
  return (
    <div className="space-y-6">
      <div>
        {heading}
        <VisitorIdentityNotice
          identity={identity}
          daily={labels.identityDaily}
          dailyEu={labels.identityDailyEu}
          excludeLabel={messages.common.excludeEuVisitors}
          filters={filters}
          pathname={pathname}
        />
        <PageNotes
          notes={attributionNotes(
            labels,
            messages.revenue,
            locale,
            filters,
            report,
            currency,
          )}
        />
      </div>
      <AutoTransition
        initial={false}
        duration={0.15}
        transitionKey={failed ? "failed" : "report"}
      >
        {failed ? (
          <ResourceEmptyState
            icon={<RiNodeTree className="size-6" />}
            title={labels.loadFailed}
          />
        ) : (
          <div className="space-y-6">
            <MetricSummaryGrid
              columns={purchases ? 4 : 3}
              loading={loading}
              items={createAttributionMetricItems({
                locale,
                messages,
                purchases,
                counting,
                renewals,
                current: {
                  group: inCurrency(report, currency),
                  visitors: report?.trend?.visitors,
                },
                previous: comparable
                  ? {
                      group: inCurrency(comparisonQuery.data, currency),
                      visitors: comparisonQuery.data?.trend?.visitors,
                    }
                  : null,
                exponent,
                comparisonLabel,
              })}
            />
            <div>
              <AnnotationCoverageNotice
                locale={locale}
                status={annotationStatus}
              />
              <AttributionTrendCard
                locale={locale}
                messages={messages}
                window={window}
                comparison={comparable ? comparison.window : null}
                comparisonLabel={comparisonLabel}
                report={report}
                previousReport={previousReport}
                currency={currency}
                exponent={exponent}
                loading={loading}
                model={model}
                annotations={annotations}
              />
            </div>
            <div className="space-y-4">
              <SelectionBar
                locale={locale}
                messages={messages}
                match={match}
                onClear={() => setMatch(null)}
              />
              <AttributionTables
                {...tables}
                load={load}
                comparison={tableComparison}
                currency={currency}
                exponent={exponent}
                model={model}
              />
            </div>
            <ConversionComparison
              {...tables}
              conversions={compared}
              nameOf={nameOf}
              load={load}
              currency={currency}
              model={model}
              counting={counting}
              picker={
                <ConversionPicker
                  messages={messages}
                  siteId={siteId}
                  window={window}
                  value=""
                  label={labels.conversionsTitle}
                  placeholder={labels.addConversion}
                  exclude={compared}
                  enabled={queryReady}
                  onChange={(value) =>
                    setCompared([...compared.slice(1), value])
                  }
                />
              }
              onRemove={removeCompared}
            />
            <AttributionPaths
              locale={locale}
              messages={messages}
              report={paths.data}
              previousReport={comparable ? comparisonPaths.data : undefined}
              comparisonLabel={comparisonLabel}
              loading={paths.isFetching || query.isPending}
              failed={paths.isError}
              colors={colors}
              load={loadPaths}
              requestKey={pathsKey}
              currency={currency}
              exponent={exponent}
              enabled={queryReady && currency !== ""}
            />
          </div>
        )}
      </AutoTransition>
    </div>
  );
}
