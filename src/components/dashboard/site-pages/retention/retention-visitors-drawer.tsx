import { useState } from "react";
import { DetailDrawer } from "@insightflare/product-ui/detail-drawer";
import { retentionPeriodLabel } from "@insightflare/product-ui/retention";
import { Tabs, TabsList, TabsTrigger } from "@insightflare/ui/tabs";

import { AnalysisJourneyTable } from "@/components/dashboard/site-pages/journeys/analysis-journey-table";
import { numberFormat } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { JourneyAnalysisContext } from "@/lib/edge/analytics/contract";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

type RetentionCell = Extract<
  JourneyAnalysisContext,
  { readonly type: "retention" }
>;

/** A cell of the matrix, with what it showed. */
export interface ListedRetentionCell {
  readonly cell: Omit<RetentionCell, "type" | "outcome">;
  readonly cohortLabel: string;
  readonly size: number;
  readonly returned: number;
  /** The period is still running, so the rest may yet come back. */
  readonly partial: boolean;
}

export function RetentionVisitorsDrawer({
  locale,
  messages,
  siteId,
  pathname,
  window,
  filters,
  listed,
  onClose,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly pathname: string;
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
  /** Null while the drawer is closed. */
  readonly listed: ListedRetentionCell | null;
  readonly onClose: () => void;
}) {
  const [outcome, setOutcome] = useState<RetentionCell["outcome"]>("returned");
  if (!listed) return null;
  const labels = messages.retention;
  const count = (value: number) => numberFormat(locale, value);
  return (
    <DetailDrawer
      ariaLabel={labels.cellVisitors}
      drawerKey="retention-visitors"
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <div className="min-w-0 space-y-6 p-4 md:p-6">
        <div className="min-w-0 space-y-2">
          <h2 className="text-xl font-semibold break-words">
            {listed.cohortLabel} ·{" "}
            {retentionPeriodLabel(labels, listed.cell.period)}
          </h2>
          <p className="text-sm text-muted-foreground">
            {labels.sizeDetail}: {count(listed.size)}
          </p>
        </div>
        <Tabs
          value={outcome}
          onValueChange={(next) => setOutcome(next as RetentionCell["outcome"])}
        >
          <TabsList>
            <TabsTrigger value="returned">
              {labels.cellReturned} ({count(listed.returned)})
            </TabsTrigger>
            <TabsTrigger value="notReturned">
              {listed.partial
                ? labels.cellNotReturnedYet
                : labels.cellNotReturned}{" "}
              ({count(Math.max(0, listed.size - listed.returned))})
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <AnalysisJourneyTable
          entity="visitor"
          siteId={siteId}
          pathname={pathname}
          locale={locale}
          messages={messages}
          window={window}
          filters={filters}
          analysisContext={{ type: "retention", outcome, ...listed.cell }}
        />
      </div>
    </DetailDrawer>
  );
}
