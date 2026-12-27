import { useRef } from "react";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { RiFilter2Line } from "@remixicon/react";

import { FilterEditor } from "@/components/dashboard/filters/filter-editor";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { AppMessages } from "@/lib/i18n/messages";
export function GoalFilterDialog({
  open,
  filterDsl,
  labels,
  messages,
  siteId,
  window,
  observationOnly = true,
  onOpenChange,
  onApply,
}: {
  readonly open: boolean;
  readonly filterDsl: string;
  readonly labels: AppMessages["goals"];
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  /** Goals match single pages and events; other uses can filter by session. */
  readonly observationOnly?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onApply: (filterDsl: string) => void;
}) {
  // The buttons that open this are not its trigger, so it cannot know them.
  const opener = useRef<Element | null>(null);
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent
        desktopClassName="max-w-xl"
        onPointerDown={(event) => event.stopPropagation()}
        onOpenAutoFocus={() => {
          opener.current = document.activeElement;
        }}
        onCloseAutoFocus={(event) => {
          if (!(opener.current instanceof HTMLElement)) return;
          event.preventDefault();
          opener.current.focus();
        }}
      >
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle icon={RiFilter2Line}>
            {labels.filter}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>
        <ResponsiveDialogBody
          scrollable={false}
          className="px-4 pb-2 md:px-0 md:pb-0"
        >
          <FilterEditor
            className="min-h-0 flex-1"
            audience="private-dashboard"
            initialFilterDsl={filterDsl}
            messages={messages}
            observationOnly={observationOnly}
            siteId={siteId}
            window={window}
            resolvedScope="event"
            applyLabel={labels.apply}
            cancelLabel={labels.cancel}
            onApply={onApply}
            onCancel={() => onOpenChange(false)}
          />
        </ResponsiveDialogBody>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
