/** Keeps what was confirmed about an event for its next analysis, and only
 * when somebody asks for it. */
import { Button } from "@insightflare/ui/button";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { saveEventMeaning } from "@/lib/custom-dashboards/client/custom-analyses";
import type { MeaningChange } from "@/lib/custom-dashboards/generator/meaning";
import type { GuidedFields } from "@/lib/custom-dashboards/presets/guided";
import type { AppMessages } from "@/lib/i18n/messages";

import type { AnalysisDesign } from "./use-analysis-plan";

export function PlanMemory({
  design,
  siteId,
  viewer,
  messages,
}: {
  readonly design: AnalysisDesign;
  readonly siteId: string;
  readonly viewer: string;
  readonly messages: AppMessages;
}) {
  const copy = messages.customAnalyses.metric.memory;
  const { eventKey, unsaved, remembers } = design;
  const queryClient = useQueryClient();
  const save = useMutation({
    /** Without a change, everything about the event is forgotten. */
    mutationFn: (change?: MeaningChange) =>
      saveEventMeaning(siteId, eventKey, change),
    onSuccess: async (meaning, change) => {
      const queryKey = ["analysis-guided-fields", viewer, siteId, eventKey];
      // One that began before this would bring back what was there then.
      await queryClient.cancelQueries({ queryKey });
      // What was answered stays as it is here, and can be kept once more.
      if (!change) design.keepAnswers();
      queryClient.setQueriesData<GuidedFields>(
        { queryKey },
        (read) => read && { ...read, meaning },
      );
      // What was stopped before it had anything starts again.
      void queryClient.invalidateQueries({
        queryKey,
        predicate: ({ state }) => state.data === undefined,
      });
    },
  });
  const changed = Object.keys(unsaved).length > 0;
  if (!changed && !remembers) return null;
  return (
    <section aria-label={copy.title} className="space-y-2">
      <p className="text-xs text-muted-foreground" role="status">
        {changed ? copy.hint : copy.kept}
      </p>
      <div className="flex flex-wrap gap-2">
        {changed && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={save.isPending}
            onClick={() => save.mutate(unsaved)}
          >
            {remembers ? copy.update : copy.save}
          </Button>
        )}
        {remembers && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={save.isPending}
            onClick={() => save.mutate(undefined)}
          >
            {copy.forget}
          </Button>
        )}
      </div>
      {save.isError && (
        <p role="alert" className="text-xs text-destructive">
          {copy.failed}
        </p>
      )}
    </section>
  );
}
