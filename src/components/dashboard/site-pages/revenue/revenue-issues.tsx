import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@insightflare/ui/alert-dialog";
import { Clickable } from "@insightflare/ui/clickable";
import { Spinner } from "@insightflare/ui/spinner";
import { TableCell, TableHead, TableRow } from "@insightflare/ui/table";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import {
  RiCloseLine,
  RiErrorWarningLine,
  RiEyeOffLine,
} from "@remixicon/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  AnalyticsDetailsTooltipTarget,
  AnalyticsTimeTooltipTarget,
} from "@/components/dashboard/analytics-time-tooltip";
import { AnalyticsDataTable } from "@/components/dashboard/common/analytics-data-table";
import { RelativeTimeValue } from "@/components/dashboard/journeys/journey-display";
import { dismissRevenueConflict } from "@/lib/dashboard/client/data/revenue";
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
  siteId,
  canManage,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly issues: readonly RevenueIssue[];
  /** Of everything with an issue, also what is not listed. */
  readonly total: number;
  readonly onOpen: (eventId: string) => void;
  readonly siteId: string;
  /** May ignore rejected reports. */
  readonly canManage: boolean;
}) {
  const labels = messages.revenue;
  const queryClient = useQueryClient();
  const [target, setTarget] = useState<number | null>(null);
  const dismiss = useMutation({
    mutationFn: (id: number) => dismissRevenueConflict(siteId, id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["dashboard", "revenue-report", siteId],
      });
      setTarget(null);
    },
    onError: () => toast.error(labels.dismissFailed),
  });
  if (!issues.length) return null;
  const names: Readonly<Record<RevenueIssueKind, string>> = {
    unmatched: labels.issueUnmatched,
    currency_mismatch: labels.issueCurrencyMismatch,
    over_refunded: labels.issueOverRefunded,
    conflicting_report: labels.issueConflictingReport,
  };
  const dismissible =
    canManage && issues.some((row) => row.conflictId !== null);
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
        maxHeightClassName="max-h-96"
        tableClassName="min-w-[40rem]"
        header={
          <TableRow>
            <TableHead className="pl-4">{labels.refundIssue}</TableHead>
            <TableHead>{labels.orderId}</TableHead>
            <TableHead className="text-right">{labels.amount}</TableHead>
            <TableHead className="text-center">{labels.time}</TableHead>
            {dismissible ? <TableHead className="w-10" /> : null}
          </TableRow>
        }
        rows={issues}
        getRowKey={(row, index) => `${row.issue}:${row.orderId}:${index}`}
        renderRow={(row) => ({
          children: (
            <>
              <TableCell adjustCheckboxPadding={false} className="pl-4">
                {/* As tall as the ignore button, which not every row has. */}
                <div className="flex h-6 items-center">{names[row.issue]}</div>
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
              {dismissible ? (
                <TableCell
                  adjustCheckboxPadding={false}
                  className="text-center"
                >
                  {row.conflictId !== null ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Clickable
                          className="size-6 text-muted-foreground transition-colors hover:text-foreground"
                          aria-label={`${labels.dismissIssue}: ${row.orderId}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            setTarget(row.conflictId);
                          }}
                        >
                          <RiEyeOffLine className="size-4" />
                        </Clickable>
                      </TooltipTrigger>
                      <TooltipContent>{labels.dismissIssue}</TooltipContent>
                    </Tooltip>
                  ) : null}
                </TableCell>
              ) : null}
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
                    if (event.target !== event.currentTarget) return;
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    onOpen(row.eventId!);
                  },
                },
        })}
        renderSkeletonRow={() => null}
        skeletonRows={0}
        columnCount={dismissible ? 5 : 4}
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
      <AlertDialog
        // Closes by itself once the row is gone, as after changing sites.
        open={issues.some(
          (row) => row.conflictId === target && target !== null,
        )}
        onOpenChange={(open) => {
          if (!open && !dismiss.isPending) setTarget(null);
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle icon={RiEyeOffLine}>
              {labels.dismissTitle}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {labels.dismissDescription}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={dismiss.isPending}>
              <RiCloseLine /> {labels.cancel}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={dismiss.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (target !== null) dismiss.mutate(target);
              }}
            >
              {dismiss.isPending ? <Spinner /> : <RiEyeOffLine />}{" "}
              {labels.dismissIssue}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
