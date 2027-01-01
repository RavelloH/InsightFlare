import { useMemo } from "react";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { RiPriceTag3Line } from "@remixicon/react";

import { AnnotationEditor } from "@/components/dashboard/annotations/annotation-manager";
import { FunnelEditor } from "@/components/dashboard/site-pages/funnels/funnel-editor";
import { GoalEditor } from "@/components/dashboard/site-pages/goals/goal-editor";
import type { ProposedChange } from "@/lib/ai/conversations";
import type { TimeWindow } from "@/lib/dashboard/query-state";

import { useConversations } from "./conversations-provider";

export type SiteChange = Exclude<ProposedChange, { kind: "dashboard" }>;

/** The usual editor of its kind, which begins with what was proposed. */
export function ProposalEditor({
  change,
  siteId,
  timeZone,
  open,
  saving,
  onOpenChange,
  onSave,
}: {
  change: SiteChange;
  siteId: string;
  timeZone: string;
  open: boolean;
  saving: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (change: SiteChange) => void;
}) {
  const { messages } = useConversations();
  const range = change.kind === "annotation" ? null : change.result;
  const window = useMemo<TimeWindow>(
    () => ({
      preset: "custom",
      from: range?.from ?? 0,
      to: range?.to ?? 0,
      interval: "day",
      timeZone,
    }),
    [range, timeZone],
  );
  const draft = useMemo(
    () => (change.kind === "funnel" ? { ...change, notes: [] } : null),
    [change],
  );
  const close = (next: boolean) => {
    if (!saving) onOpenChange(next);
  };
  if (change.kind === "annotation") {
    const copy = messages.siteAnnotations;
    return (
      <ResponsiveDialog open={open} onOpenChange={close}>
        <ResponsiveDialogContent desktopClassName="max-w-xl">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiPriceTag3Line}>
              {copy.create}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {copy.description}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody>
            <AnnotationEditor
              row={{ ...change, title: change.name }}
              timeZone={change.timeZone}
              copy={copy}
              busy={saving}
              onBack={() => close(false)}
              onSave={({ title, ...value }) =>
                onSave({ ...change, ...value, name: title })
              }
            />
          </ResponsiveDialogBody>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    );
  }
  const common = {
    open,
    messages,
    siteId,
    window,
    submitting: saving,
    onOpenChange: close,
  };
  return change.kind === "goal" ? (
    <GoalEditor
      {...common}
      initialName={change.name}
      initialFilterDsl={change.filterDsl}
      labels={messages.goals}
      onSubmit={async (input) => onSave({ ...change, ...input })}
    />
  ) : (
    <FunnelEditor
      {...common}
      draft={draft}
      labels={messages.funnels}
      onSubmit={async (input) => onSave({ ...change, ...input })}
    />
  );
}
