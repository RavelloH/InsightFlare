import { useCallback, useState } from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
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

import { ResourceEmptyState } from "@/components/dashboard/common/resource-empty-state";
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
import { revenueRowActive, withRevenueRow } from "@/lib/revenue/filters";
import type { RevenueDimension, RevenueReport } from "@/lib/revenue/report";

import { RevenueBreakdownCard } from "./revenue-breakdown-card";
import { REVENUE_KINDS, revenueKindLabel } from "./revenue-kinds";
import { createRevenueMetricItems } from "./revenue-metrics";
import { RevenueOrdersSection } from "./revenue-orders-section";
import { RevenueTrendChart } from "./revenue-trend-chart";

const CURRENCY_PARAM = "currency";
const ALL_KINDS = "all";
/** The select needs a value for orders without a type. */
const UNCLASSIFIED = "unclassified";
const NO_TIMESTAMPS: readonly number[] = [];

const inCurrency = (report: RevenueReport | null | undefined, code: string) =>
  report?.currencies.find((item) => item.currency === code);

function Notices({
  labels,
  locale,
  filters,
  diagnostics,
}: {
  readonly labels: AppMessages["revenue"];
  readonly locale: Locale;
  readonly filters: FilterDocument;
  readonly diagnostics: RevenueReport["diagnostics"] | undefined;
}) {
  const scope = filterScopePreferenceFromDocument(filters);
  const checks = (
    [
      [labels.unmatchedRefunds, diagnostics?.unmatchedRefunds],
      [
        labels.currencyMismatchedRefunds,
        diagnostics?.currencyMismatchedRefunds,
      ],
      [labels.overRefundedOrders, diagnostics?.overRefundedOrders],
    ] as const
  ).filter(([, count]) => count);
  return (
    <>
      {filters.root ? (
        <p className="text-xs text-muted-foreground">
          {labels.filterNotice}
          {scope === "session" || scope === "visitor"
            ? ` ${labels.scopeNotice}`
            : null}
        </p>
      ) : null}
      {checks.length ? (
        <div
          role="status"
          className="flex flex-wrap gap-x-6 gap-y-1 border border-warning-border bg-warning-surface px-4 py-3 text-xs text-warning-text"
        >
          <span className="font-medium">{labels.diagnosticsTitle}</span>
          {checks.map(([label, count]) => (
            <span key={label}>
              {label}: {numberFormat(locale, count!)}
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

export function RevenueClientPage({
  locale,
  messages,
  siteId,
  pathname,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly pathname: string;
}) {
  const labels = messages.revenue;
  const { window, filters, queryReady } = useDashboardQuery();
  const comparison = useDashboardComparisonQuery(window, filters);
  const comparisonLabel = dashboardComparisonLabel(messages, comparison);
  const searchParams = useLiveSearchParams();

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
      const [report, previous] = await Promise.all([
        fetchRevenueReport(siteId, window, filters, signal),
        comparison
          ? fetchRevenueReport(
              siteId,
              comparison.window,
              comparison.filters,
              signal,
            )
          : null,
      ]);
      return { report, previous };
    },
    placeholderData: (data, last) =>
      last?.queryKey[2] === siteId ? data : undefined,
    enabled: queryReady,
  });
  const report = query.data?.report;
  const previousReport = query.data?.previous ?? null;
  const loading = query.isPending || query.isFetching;

  // Without a choice, keep the currency on screen while a filter changes
  // which one has the most orders.
  const [shown, setShown] = useState("");
  const requested = searchParams.get(CURRENCY_PARAM) ?? "";
  const currency =
    [requested, shown].find((code) => inCurrency(report, code)) ??
    report?.currencies[0]?.currency ??
    "";
  if (currency && currency !== shown) setShown(currency);

  const current = inCurrency(report, currency);
  const previous = previousReport ? inCurrency(previousReport, currency) : null;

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
          {report?.currencies.length ? (
            <Select
              value={currency}
              onValueChange={(value) => {
                const params = new URLSearchParams(searchParams.toString());
                params.set(CURRENCY_PARAM, value);
                replaceSearch(params);
              }}
            >
              <SelectTrigger aria-label={labels.currency}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {report.currencies.map((item) => (
                  <SelectItem key={item.currency} value={item.currency}>
                    {item.currency}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
        </>
      }
    />
  );

  const failed = query.isError && !report;
  if (failed || (report && !currency))
    return (
      <div className="space-y-6">
        {heading}
        <Notices
          labels={labels}
          locale={locale}
          filters={filters}
          diagnostics={report?.diagnostics}
        />
        <ResourceEmptyState
          icon={<RiMoneyDollarCircleLine className="size-6" />}
          title={
            failed
              ? labels.loadFailed
              : filters.root
                ? labels.emptyFiltered
                : labels.empty
          }
          description={
            failed
              ? ""
              : filters.root
                ? labels.emptyFilteredHint
                : labels.emptyHint
          }
        />
      </div>
    );

  return (
    <div className="space-y-6">
      {heading}
      <Notices
        labels={labels}
        locale={locale}
        filters={filters}
        diagnostics={report?.diagnostics}
      />
      <MetricSummaryGrid
        columns={3}
        loading={loading}
        items={createRevenueMetricItems({
          locale,
          labels,
          report: current,
          previous,
          comparisonLabel,
        })}
      />
      <Card className="overflow-visible">
        <CardHeader>
          <CardTitle>
            {labels.trendTitle}
            {currency ? ` (${currency})` : null}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <RevenueTrendChart
            locale={locale}
            labels={labels}
            window={window}
            timestamps={report?.timestamps ?? NO_TIMESTAMPS}
            report={current}
            previous={previous}
            comparisonLabel={comparisonLabel}
            loading={loading}
          />
        </CardContent>
      </Card>
      <RevenueBreakdownCard
        locale={locale}
        messages={messages}
        siteId={siteId}
        window={window}
        filters={filters}
        currency={currency}
        exponent={current?.exponent ?? null}
        enabled={queryReady && Boolean(currency)}
        onSelect={selectRow}
      />
      <RevenueOrdersSection
        locale={locale}
        messages={messages}
        siteId={siteId}
        pathname={pathname}
        window={window}
        filters={filters}
        currency={currency}
        enabled={queryReady && Boolean(currency)}
      />
    </div>
  );
}
