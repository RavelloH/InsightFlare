import { useCallback, useMemo } from "react";
import { currencyExponent } from "@insightflare/sdk-core/currencies";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { RiMoneyDollarCircleLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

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
import { fetchRevenueReport } from "@/lib/dashboard/client/data/revenue";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import {
  serializeDashboardSearchParams,
  withDashboardFilterSearchParams,
} from "@/lib/dashboard/filter-state";
import { numberFormat } from "@/lib/dashboard/format";
import {
  type FilterDocument,
  filterScopePreferenceFromDocument,
} from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { revenueRowActive, withRevenueRow } from "@/lib/revenue/filters";
import type { RevenueDimension, RevenueReport } from "@/lib/revenue/report";

import { RevenueBreakdownSection } from "./revenue-breakdown-section";
import {
  currencyRequest,
  reportingNotes,
  useReportCurrency,
} from "./revenue-currency";
import { RevenueCurrencyPicker } from "./revenue-currency-picker";
import { RevenueDistributionSection } from "./revenue-distribution-section";
import { RevenueGuide } from "./revenue-guide";
import { REVENUE_KINDS, revenueKindLabel } from "./revenue-kinds";
import { createRevenueMetricItems } from "./revenue-metrics";
import { RevenueOrdersSection } from "./revenue-orders-section";
import { parseRevenueTrend, type RevenueTrend } from "./revenue-trend";
import { RevenueTrendCard } from "./revenue-trend-card";

const ALL_KINDS = "all";
/** The trend that each summary card opens. */
const CARD_TRENDS: Readonly<Record<string, RevenueTrend>> = {
  gross: "revenue",
  refunds: "revenue",
  net: "revenue",
  orders: "orders",
  averageOrderValue: "aov",
  conversionRate: "conversion",
  revenuePerVisitor: "rpv",
};

/** The select needs a value for orders without a type. */
const UNCLASSIFIED = "unclassified";

const inCurrency = (report: RevenueReport | null | undefined, code: string) =>
  report?.currencies.find((item) => item.currency === code);

function Notices({
  labels,
  locale,
  filters,
  report,
}: {
  readonly labels: AppMessages["revenue"];
  readonly locale: Locale;
  readonly filters: FilterDocument;
  readonly report: RevenueReport | undefined;
}) {
  const diagnostics = report?.diagnostics;
  const reporting = report?.reporting;
  // After a conversion, only orders without a rate keep their currency.
  const unconverted = reporting?.currency
    ? report!.currencies.filter((row) => row.currency !== reporting.currency)
    : [];
  const total = (key: "orders" | "refunds") =>
    unconverted.reduce((sum, row) => sum + row[key], 0);
  const scope = filterScopePreferenceFromDocument(filters);
  const checks = (
    [
      [labels.unmatchedRefunds, diagnostics?.unmatchedRefunds],
      [
        labels.currencyMismatchedRefunds,
        diagnostics?.currencyMismatchedRefunds,
      ],
      [labels.overRefundedOrders, diagnostics?.overRefundedOrders],
      [labels.conflictingReports, diagnostics?.conflictingReports],
    ] as const
  ).filter(([, count]) => count);
  const notes = [
    ...reportingNotes(labels, reporting),
    ...(unconverted.length
      ? [
          formatI18nTemplate(labels.unconvertedNotice, {
            orders: numberFormat(locale, total("orders")),
            refunds: numberFormat(locale, total("refunds")),
          }),
        ]
      : []),
    ...(filters.root ? [labels.filterNotice] : []),
    ...(filters.root && (scope === "session" || scope === "visitor")
      ? [labels.scopeNotice]
      : []),
    ...checks.map(
      ([label, count]) => `${label}: ${numberFormat(locale, count!)}`,
    ),
  ];
  return <PageNotes notes={notes} />;
}

export function RevenueClientPage({
  locale,
  messages,
  siteId,
  pathname,
  canManage,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly pathname: string;
  readonly canManage: boolean;
}) {
  const labels = messages.revenue;
  const { window, filters, queryReady } = useDashboardQuery();
  const comparison = useDashboardComparisonQuery(window, filters);
  const comparisonLabel = dashboardComparisonLabel(messages, comparison);
  const searchParams = useLiveSearchParams();

  const request = currencyRequest(searchParams);

  const query = useQuery({
    queryKey: [
      "dashboard",
      "revenue-report",
      siteId,
      window.from,
      window.to,
      window.interval,
      window.timeZone,
      filterQueryKey(filters),
      request.mode,
      ...(comparison
        ? [
            comparison.window.from,
            comparison.window.to,
            comparison.window.interval,
            filterQueryKey(comparison.filters),
          ]
        : []),
    ],
    queryFn: async ({ signal }) => {
      const { source } = request;
      const [report, previous] = await Promise.all([
        fetchRevenueReport(siteId, window, filters, source, signal),
        comparison
          ? fetchRevenueReport(
              siteId,
              comparison.window,
              comparison.filters,
              source,
              signal,
            )
          : null,
      ]);
      return {
        report,
        // Without the rates of one period, the amounts are not comparable.
        previous:
          previous?.reporting.currency === report.reporting.currency
            ? previous
            : null,
      };
    },
    placeholderData: (data, last) =>
      last?.queryKey[2] === siteId ? data : undefined,
    enabled: queryReady,
  });
  const report = query.data?.report;
  const previousReport = query.data?.previous ?? null;
  const loading = query.isPending || query.isFetching;
  const identity = useSiteVisitorIdentity(siteId, report?.visitorIdentity);

  const { currency, converted } = useReportCurrency(
    request,
    report?.reporting,
    report?.currencies.map((row) => row.currency),
  );

  const current = inCurrency(report, currency);
  const previous = previousReport ? inCurrency(previousReport, currency) : null;
  const comparable = previousReport !== null;
  const tableComparison = useMemo(
    () =>
      comparable && comparison
        ? {
            label: comparisonLabel,
            window: comparison.window,
            filters: comparison.filters,
          }
        : null,
    [comparable, comparison, comparisonLabel],
  );

  const exponent = currencyExponent(currency) ?? 0;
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
  const selectRow = useCallback(
    (dimension: RevenueDimension, value: string | null) =>
      replaceSearch(
        withDashboardFilterSearchParams(
          searchParams,
          withRevenueRow(filters, dimension, value),
        ),
      ),
    [filters, replaceSearch, searchParams],
  );
  const trend = parseRevenueTrend(searchParams.get("trend"));
  const showTrend = useCallback(
    (next: RevenueTrend) => {
      const params = new URLSearchParams(searchParams.toString());
      if (next === "revenue") params.delete("trend");
      else params.set("trend", next);
      replaceSearch(params);
    },
    [replaceSearch, searchParams],
  );
  const kind = REVENUE_KINDS.find((item) =>
    revenueRowActive(filters, "kind", item),
  );

  const heading = (
    <PageHeading
      title={labels.title}
      subtitle={labels.subtitle}
      actions={
        <>
          <Select
            value={kind === undefined ? ALL_KINDS : kind || UNCLASSIFIED}
            onValueChange={(value) =>
              selectRow(
                "kind",
                value === ALL_KINDS
                  ? null
                  : value === UNCLASSIFIED
                    ? ""
                    : value,
              )
            }
          >
            <SelectTrigger aria-label={labels.kind}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_KINDS}>{labels.allKinds}</SelectItem>
              {REVENUE_KINDS.map((item) => (
                <SelectItem key={item} value={item || UNCLASSIFIED}>
                  {revenueKindLabel(labels, item)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {report ? (
            <RevenueCurrencyPicker
              locale={locale}
              messages={messages}
              reporting={report.reporting}
              currencies={report.currencies.map((row) => row.currency)}
              currency={currency}
              searchParams={searchParams}
              onChange={replaceSearch}
            />
          ) : null}
        </>
      }
    />
  );

  const guide = <RevenueGuide messages={messages} siteId={siteId} />;

  if (query.isError && !report)
    return (
      <div className="space-y-6">
        {heading}
        <ResourceEmptyState
          icon={<RiMoneyDollarCircleLine className="size-6" />}
          title={labels.loadFailed}
        />
        {guide}
      </div>
    );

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
        <Notices
          labels={labels}
          locale={locale}
          filters={filters}
          report={report}
        />
      </div>
      <MetricSummaryGrid
        columns={4}
        loading={loading}
        items={createRevenueMetricItems({
          locale,
          labels,
          report: current,
          previous,
          exponent,
          visitors: report?.visitors ?? null,
          previousVisitors: previousReport?.visitors ?? null,
          comparisonLabel,
        }).map((item) => {
          const opens = CARD_TRENDS[item.id];
          return opens
            ? {
                ...item,
                onClick: () => showTrend(opens),
                // The amounts share one chart, so none of them stands out.
                pressed: opens !== "revenue" && opens === trend,
              }
            : item;
        })}
      />
      <div>
        <AnnotationCoverageNotice locale={locale} status={annotationStatus} />
        <RevenueTrendCard
          locale={locale}
          messages={messages}
          siteId={siteId}
          window={window}
          filters={filters}
          comparison={comparison}
          comparisonLabel={comparisonLabel}
          currency={currency}
          converted={converted}
          exponent={exponent}
          report={report}
          previousReport={previousReport}
          current={current}
          previous={previous ?? undefined}
          enabled={queryReady && Boolean(currency)}
          loading={loading}
          trend={trend}
          onTrendChange={showTrend}
          onSelect={selectRow}
          annotations={annotations}
          annotationRange={window}
        />
      </div>
      <RevenueBreakdownSection
        locale={locale}
        messages={messages}
        siteId={siteId}
        window={window}
        filters={filters}
        comparison={tableComparison}
        currency={currency}
        converted={converted}
        exponent={exponent}
        countsVisitors={typeof report?.visitors === "number"}
        enabled={queryReady && Boolean(currency)}
        onSelect={selectRow}
      />
      <RevenueDistributionSection
        locale={locale}
        messages={messages}
        siteId={siteId}
        window={window}
        filters={filters}
        currency={currency}
        converted={converted}
        exponent={exponent}
        enabled={queryReady && Boolean(currency)}
      />
      <RevenueOrdersSection
        locale={locale}
        messages={messages}
        siteId={siteId}
        canManage={canManage}
        pathname={pathname}
        window={window}
        filters={filters}
        currency={currency}
        converted={converted}
        exponent={exponent}
        enabled={queryReady && Boolean(currency)}
        diagnostics={report?.diagnostics}
      />
      {guide}
    </div>
  );
}
