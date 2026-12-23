import { useCallback, useMemo, useState } from "react";
import {
  currencyExponent,
  isRevenueCurrency,
  revenueCurrencies,
} from "@insightflare/sdk-core/currencies";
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
import { RiInformationLine, RiMoneyDollarCircleLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { AnnotationCoverageNotice } from "@/components/dashboard/annotations/annotation-coverage-notice";
import { useSiteChartAnnotations } from "@/components/dashboard/annotations/site-annotations-context";
import { CurrencyPicker } from "@/components/dashboard/common/currency-picker";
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
import { formatI18nTemplate } from "@/lib/i18n/template";
import { revenueRowActive, withRevenueRow } from "@/lib/revenue/filters";
import type { RevenueDimension, RevenueReport } from "@/lib/revenue/report";

import { RevenueBreakdownSection } from "./revenue-breakdown-section";
import { RevenueGuide } from "./revenue-guide";
import { REVENUE_KINDS, revenueKindLabel } from "./revenue-kinds";
import { createRevenueMetricItems } from "./revenue-metrics";
import { RevenueOrdersSection } from "./revenue-orders-section";
import { RevenueTrendCard } from "./revenue-trend-card";

const CURRENCY_PARAM = "currency";
const CONVERT_PARAM = "convert";
/** Shown while there are no orders and the site has no report currency. */
const FALLBACK_CURRENCY = "USD";
/** In the picker, a currency to convert to. */
const CONVERT_PREFIX = "convert:";
const ALL_KINDS = "all";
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
  const isConverted = reporting?.originals.some(
    (code) => code !== reporting.currency,
  );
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
  const notes = [
    ...(reporting?.unavailable ? [labels.ratesUnavailable] : []),
    ...(reporting?.currency && isConverted
      ? [
          formatI18nTemplate(labels.convertedNotice, {
            currency: reporting.currency,
          }) + (reporting.provisional ? ` ${labels.provisionalNotice}` : ""),
        ]
      : []),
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
  return (
    <AutoResizer initial={false} duration={0.2}>
      <AutoTransition
        initial={false}
        duration={0.15}
        transitionKey={notes.join("\n")}
        role="status"
      >
        {notes.length ? (
          // The gap to the heading, which goes away with the notes.
          <div className="space-y-1.5 pt-6 text-xs text-muted-foreground">
            {notes.map((note) => (
              <p key={note} className="flex items-start gap-1.5">
                <RiInformationLine className="mt-0.5 size-3.5 shrink-0" />
                <span>{note}</span>
              </p>
            ))}
          </div>
        ) : null}
      </AutoTransition>
    </AutoResizer>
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

  const requested = searchParams.get(CURRENCY_PARAM) ?? "";
  const target = searchParams.get(CONVERT_PARAM) ?? "";
  // The report holds every original currency, so choosing one reads nothing.
  const mode = isRevenueCurrency(target)
    ? target
    : isRevenueCurrency(requested)
      ? "original"
      : "site";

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
      mode,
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
      const source =
        mode === "site"
          ? null
          : mode === "original"
            ? { currency: requested, converted: false }
            : { currency: mode, converted: true };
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

  // Without a choice, keep the currency on screen while a filter changes
  // which one has the most orders.
  const [shown, setShown] = useState("");
  const reportCurrency = report?.reporting.currency ?? null;
  const converted = reportCurrency !== null;
  const original =
    [requested, shown].find((code) => inCurrency(report, code)) ??
    report?.currencies[0]?.currency;
  if (!converted && original && original !== shown) setShown(original);
  // Without orders, the page still shows its zeros in some currency.
  const currency = report
    ? (reportCurrency ??
      original ??
      [requested, shown].find(isRevenueCurrency) ??
      FALLBACK_CURRENCY)
    : "";

  const current = inCurrency(report, currency);
  const previous = previousReport ? inCurrency(previousReport, currency) : null;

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
  const reporting = report?.reporting;
  const currencyGroups = useMemo(() => {
    const originals = converted
      ? (reporting?.originals ?? [])
      : (report?.currencies.map((row) => row.currency) ?? []);
    const all = new Set([
      ...(reporting?.siteCurrency ? [reporting.siteCurrency] : []),
      ...originals,
      ...revenueCurrencies(),
    ]);
    return [
      {
        key: "original",
        label: labels.originalCurrencies,
        items: originals.map((code) => ({ value: code, currency: code })),
      },
      {
        key: "convert",
        label: labels.convertTo,
        items: [...all].map((code) => ({
          value: CONVERT_PREFIX + code,
          currency: code,
        })),
      },
    ];
  }, [converted, labels, report, reporting]);
  const selectCurrency = (value: string) => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete(CURRENCY_PARAM);
    params.delete(CONVERT_PARAM);
    if (!value.startsWith(CONVERT_PREFIX)) params.set(CURRENCY_PARAM, value);
    else {
      const code = value.slice(CONVERT_PREFIX.length);
      if (code !== reporting?.siteCurrency) params.set(CONVERT_PARAM, code);
    }
    replaceSearch(params);
  };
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
            <CurrencyPicker
              locale={locale}
              messages={messages}
              label={labels.currency}
              value={converted ? CONVERT_PREFIX + currency : currency}
              display={
                converted
                  ? formatI18nTemplate(labels.convertedTo, { currency })
                  : currency
              }
              groups={currencyGroups}
              onChange={selectCurrency}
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
        currency={currency}
        converted={converted}
        exponent={exponent}
        countsVisitors={typeof report?.visitors === "number"}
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
        converted={converted}
        exponent={exponent}
        enabled={queryReady && Boolean(currency)}
      />
      {guide}
    </div>
  );
}
