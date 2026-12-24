import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { RiSave3Line } from "@remixicon/react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { GoalEditor } from "@/components/dashboard/site-pages/goals/goal-editor";
import { createGoal } from "@/lib/dashboard/client/data/goals";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { AppMessages } from "@/lib/i18n/messages";

/** Turns the condition on screen into a goal with a name. */
export function SaveGoalButton({
  messages,
  siteId,
  window,
  filterDsl,
  onSaved,
}: {
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly filterDsl: string;
  readonly onSaved: (goalId: string) => void;
}) {
  const labels = messages.goals;
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const save = async (input: { name: string; filterDsl: string }) => {
    setSaving(true);
    try {
      const { data } = await createGoal(siteId, input);
      await Promise.all(
        ["goals", "attribution-goals"].map((list) =>
          queryClient.invalidateQueries({
            queryKey: ["dashboard", list, siteId],
          }),
        ),
      );
      setOpen(false);
      toast.success(labels.created);
      onSaved(data.goal.id);
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : labels.saveFailed,
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <RiSave3Line data-icon="inline-start" />
        {messages.attribution.saveAsGoal}
      </Button>
      <GoalEditor
        open={open}
        initialFilterDsl={filterDsl}
        labels={labels}
        messages={messages}
        siteId={siteId}
        window={window}
        submitting={saving}
        onOpenChange={setOpen}
        onSubmit={save}
      />
    </>
  );
}
