import { TableCell, TableHead, TableRow } from "@insightflare/ui/table";
import { RiErrorWarningLine } from "@remixicon/react";

import {
  AnalyticsDetailsTooltipTarget,
  AnalyticsTimeTooltipTarget,
} from "@/components/dashboard/analytics-time-tooltip";
import { AnalyticsDataTable } from "@/components/dashboard/common/analytics-data-table";
import { RelativeTimeValue } from "@/components/dashboard/journeys/journey-display";
import { numberFormat } from "@/lib/dashboard/format";
import { formatMinorAmount } from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { RevenueIssue, RevenueIssueKind } from "@/lib/revenue/report";

/** What the data checks of the page count; a row opens its order. */
export function RevenueIssues({
  locale,
  messages,
  issues,
  total,
  onOpen,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly issues: readonly RevenueIssue[];
  /** Of everything with an issue, also what is not listed. */
  readonly total: number;
  readonly onOpen: (eventId: string) => void;
}) {
  const labels = messages.revenue;
  if (!issues.length) return null;
  const names: Readonly<Record<RevenueIssueKind, string>> = {
    unmatched: labels.issueUnmatched,
    currency_mismatch: labels.issueCurrencyMismatch,
    over_refunded: labels.issueOverRefunded,
    conflicting_report: labels.issueConflictingReport,
  };
  const money = (value: NonNullable<RevenueIssue["recorded"]>) =>
    `${formatMinorAmount(value.amountMinor, value.exponent, locale)} ${value.currency}`;
  return (
    <section className="space-y-3">
      <h2 className="inline-flex items-center gap-2 text-sm font-medium">
        <RiErrorWarningLine className="size-4 shrink-0" />
        {labels.issuesTitle}
      </h2>
      <AnalyticsDataTable<RevenueIssue>
        minTableWidth="40rem"
        tableClassName="min-w-[40rem]"
        header={
          <TableRow>
            <TableHead className="pl-4">{labels.refundIssue}</TableHead>
            <TableHead>{labels.orderId}</TableHead>
            <TableHead className="text-right">{labels.amount}</TableHead>
            <TableHead className="text-center">{labels.time}</TableHead>
          </TableRow>
        }
        rows={issues}
        getRowKey={(row, index) => `${row.issue}:${row.orderId}:${index}`}
        renderRow={(row) => ({
          children: (
            <>
              <TableCell adjustCheckboxPadding={false} className="pl-4">
                {names[row.issue]}
              </TableCell>
              <TableCell adjustCheckboxPadding={false} className="max-w-64">
                <AnalyticsDetailsTooltipTarget
                  className="block truncate"
                  locale={locale}
                  request={{
                    key: `revenue-issue:${row.issue}:${row.orderId}:${row.occurredAt}`,
                    items: [
                      {
                        label: labels.orderId,
                        value: row.orderId,
                        copyValue: row.orderId,
                      },
                    ],
                  }}
                >
                  <span className="block truncate font-mono">
                    {row.orderId}
                  </span>
                </AnalyticsDetailsTooltipTarget>
              </TableCell>
              <TableCell
                adjustCheckboxPadding={false}
                className="text-right font-mono tabular-nums"
              >
                {row.recorded && money(row.recorded) !== money(row) ? (
                  <span className="text-muted-foreground">
                    {money(row.recorded)} →{" "}
                  </span>
                ) : null}
                {money(row)}
              </TableCell>
              <TableCell
                adjustCheckboxPadding={false}
                className="text-center font-mono text-muted-foreground"
              >
                <AnalyticsTimeTooltipTarget
                  className="block truncate"
                  locale={locale}
                  timestamp={row.occurredAt}
                >
                  <RelativeTimeValue
                    locale={locale}
                    timestamp={row.occurredAt}
                  />
                </AnalyticsTimeTooltipTarget>
              </TableCell>
            </>
          ),
          // A rejected report may have no recorded order to open.
          props:
            row.eventId === null
              ? undefined
              : {
                  role: "button",
                  tabIndex: 0,
                  className:
                    "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
                  onClick: () => onOpen(row.eventId!),
                  onKeyDown: (event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    onOpen(row.eventId!);
                  },
                },
        })}
        renderSkeletonRow={() => null}
        skeletonRows={0}
        columnCount={4}
        errorContent={labels.loadFailed}
        emptyContent={labels.ordersEmpty}
        enableTimeTooltips
        messages={messages}
      />
      {total > issues.length ? (
        <p className="text-xs text-muted-foreground">
          {formatI18nTemplate(labels.issuesLimited, {
            count: numberFormat(locale, issues.length),
          })}
        </p>
      ) : null}
    </section>
  );
}
