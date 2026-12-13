import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { useQuery } from "@tanstack/react-query";

import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  formatMinorAmount,
  formatRatio,
} from "@/lib/dashboard-api/client/revenue-format";
import type { RevenueSummaryData } from "@/lib/dashboard-api/contract/types/events";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

type RevenueLabels = AppMessages["events"]["revenue"];

export interface RevenueSummaryViewProps {
  locale: Locale;
  labels: RevenueLabels;
  data: RevenueSummaryData["data"] | undefined;
  loading: boolean;
  failed: boolean;
}

/**
 * Per-currency revenue. Amounts stay exact minor-unit strings formatted with
 * each currency's exponent; currencies are listed separately, never summed.
 */
export function RevenueSummaryView({
  locale,
  labels,
  data,
  loading,
  failed,
}: RevenueSummaryViewProps) {
  const currencies = data?.currencies ?? [];
  const diagnostics = data?.diagnostics;
  const checks = diagnostics
    ? [
        [labels.unmatchedRefunds, diagnostics.unmatchedRefunds],
        [
          labels.currencyMismatchedRefunds,
          diagnostics.currencyMismatchedRefunds,
        ],
        [labels.overRefundedOrders, diagnostics.overRefundedOrders],
      ].filter(([, count]) => Number(count) > 0)
    : [];
  const columns = [
    labels.currency,
    labels.gross,
    labels.refunds,
    labels.net,
    labels.orders,
    labels.averageOrderValue,
    labels.refundRate,
  ];
  return (
    <Card data-testid="revenue-summary" aria-busy={loading}>
      <CardHeader>
        <CardTitle>{labels.title}</CardTitle>
        <p className="text-sm text-muted-foreground">{labels.subtitle}</p>
        <p className="text-xs text-muted-foreground">{labels.filtersIgnored}</p>
      </CardHeader>
      <CardContent>
        {failed ? (
          <p className="text-sm text-muted-foreground">{labels.loadFailed}</p>
        ) : !loading && currencies.length === 0 ? (
          <p className="text-sm text-muted-foreground">{labels.empty}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm tabular-nums">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  {columns.map((column) => (
                    <th
                      key={column}
                      scope="col"
                      className="px-2 py-2 font-medium"
                    >
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {currencies.map((row) => (
                  <tr key={row.currency} className="border-b last:border-b-0">
                    <th scope="row" className="px-2 py-2 text-left font-medium">
                      {row.currency}
                    </th>
                    <td className="px-2 py-2">
                      {formatMinorAmount(row.grossMinor, row.exponent, locale)}
                    </td>
                    <td className="px-2 py-2">
                      {formatMinorAmount(
                        row.refundsMinor,
                        row.exponent,
                        locale,
                      )}
                    </td>
                    <td className="px-2 py-2">
                      {formatMinorAmount(row.netMinor, row.exponent, locale)}
                    </td>
                    <td className="px-2 py-2">
                      {row.orders.toLocaleString(locale)}
                    </td>
                    <td className="px-2 py-2">
                      {row.averageOrderValueMinor === null
                        ? "—"
                        : formatMinorAmount(
                            row.averageOrderValueMinor,
                            row.exponent,
                            locale,
                          )}
                    </td>
                    <td className="px-2 py-2">
                      {formatRatio(row.refundRateSameWindow, locale)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {checks.length > 0 ? (
          <div className="mt-4 border-t pt-3 text-sm">
            <p className="font-medium">{labels.diagnosticsTitle}</p>
            <ul className="mt-1 space-y-1 text-muted-foreground">
              {checks.map(([label, count]) => (
                <li key={String(label)}>
                  {label}: {Number(count).toLocaleString(locale)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function RevenueSection({
  locale,
  labels,
  siteId,
  window,
  transport,
  enabled,
}: {
  locale: Locale;
  labels: RevenueLabels;
  siteId: string;
  window: TimeWindow;
  transport?: PrivateReadTransport;
  enabled: boolean;
}) {
  const query = useQuery({
    queryKey: [
      "dashboard",
      "revenue-summary",
      siteId,
      window.from,
      window.to,
      window.timeZone,
    ],
    queryFn: ({ signal }) =>
      fetchPrivateJson<RevenueSummaryData>(
        "/api/private/revenue-summary",
        {
          siteId,
          from: window.from,
          to: window.to,
          timeZone: window.timeZone,
        },
        { signal, ...(transport ? { transport } : {}) },
      ),
    enabled,
  });
  return (
    <RevenueSummaryView
      locale={locale}
      labels={labels}
      data={query.data?.data}
      loading={query.isPending}
      failed={query.isError}
    />
  );
}
