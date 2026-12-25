import { DetailDrawer } from "@insightflare/product-ui/detail-drawer";

import { AnalysisJourneyTable } from "@/components/dashboard/site-pages/journeys/analysis-journey-table";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type {
  SessionPathOptions,
  SessionPathSelection,
} from "@/lib/session-paths/report";

/** Sessions of a report, with what it said about them. */
export interface ListedPathSessions {
  readonly label: string;
  readonly detail: string;
  readonly selection: SessionPathSelection | null;
  /** The report that has them. */
  readonly options: SessionPathOptions;
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
}

/** The sessions behind a number of the paths page. */
export function PathSessionsDrawer({
  locale,
  messages,
  siteId,
  pathname,
  listed,
  onClose,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly pathname: string;
  /** Null while the drawer is closed. */
  readonly listed: ListedPathSessions | null;
  readonly onClose: () => void;
}) {
  if (!listed) return null;
  return (
    <DetailDrawer
      ariaLabel={messages.sessionPaths.viewSessions}
      drawerKey="path-sessions"
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <div className="min-w-0 space-y-6 p-4 md:p-6">
        <div className="min-w-0 space-y-2">
          <h2 className="text-xl font-semibold break-words">{listed.label}</h2>
          <p className="text-sm text-muted-foreground">{listed.detail}</p>
        </div>
        <AnalysisJourneyTable
          entity="session"
          siteId={siteId}
          pathname={pathname}
          locale={locale}
          messages={messages}
          window={listed.window}
          filters={listed.filters}
          analysisContext={{
            type: "path",
            options: listed.options,
            selection: listed.selection,
          }}
        />
      </div>
    </DetailDrawer>
  );
}
