import { useId, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { Spinner } from "@insightflare/ui/spinner";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useSiteAnnotationAccess } from "@/components/dashboard/annotations/site-annotations-context";
import {
  insightKeys,
  isInsightConflict,
  saveInsightHandling,
} from "@/lib/dashboard/client/data/insights";
import { shortDateTime } from "@/lib/dashboard/format";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { InsightHandling, InsightItem } from "@/lib/insights/api";
import { insightDayStartMs } from "@/lib/insights/calendar";
import type { InsightTextContext } from "@/lib/insights/text";
import { useSiteAnnotationMutations } from "@/lib/site-annotations/client/mutations";

const NOON_MS = 12 * 60 * 60_000;

interface InsightActionProps {
  readonly siteId: string;
  readonly item: InsightItem;
  readonly text: InsightTextContext;
}

/** What the team decided, and for managers the way to decide. */
export function InsightDecision({
  siteId,
  item,
  text: { locale, messages },
  canManage,
}: InsightActionProps & { readonly canManage: boolean }) {
  const copy = messages.insights.handling;
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (handling: InsightHandling | null) =>
      saveInsightHandling(siteId, item, handling),
    onSettled: () =>
      Promise.all(
        [insightKeys.site(siteId), insightKeys.feeds].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      ),
    onError: (error) =>
      toast.error(
        isInsightConflict(error)
          ? copy.outdated
          : messages.insights.actionFailed,
      ),
  });
  const { handling } = item;
  if (!handling && !canManage) return null;
  const button = (label: string, value: InsightHandling | null) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={save.isPending}
      onClick={() => save.mutate(value)}
    >
      {save.isPending && save.variables === value ? (
        <Spinner data-icon="inline-start" />
      ) : null}
      {label}
    </Button>
  );
  return (
    <AutoResizer initial={false}>
      <AutoTransition
        initial={false}
        transitionKey={handling ?? "open"}
        duration={0.18}
        type="fade"
      >
        {handling ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="min-w-0 flex-1 basis-64">
              {(() => {
                const handledBy = item.handledBy?.trim();
                const time = shortDateTime(locale, item.handledAt ?? 0);
                if (handledBy) {
                  return formatI18nTemplate(
                    handling === "ignored" ? copy.ignoredBy : copy.normalBy,
                    { name: handledBy, time },
                  );
                }
                return formatI18nTemplate(
                  handling === "ignored" ? copy.ignoredAt : copy.normalAt,
                  { time },
                );
              })()}
            </p>
            {/* Once it is the usual level, there is nothing to take back. */}
            {canManage && !(handling === "normal" && item.status === "level")
              ? button(copy.undo, null)
              : null}
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {button(copy.ignore, "ignored")}
            {/* A trend is told once, a new level is usual already, and how
                fast pages were, how a source did or what was earned is never
                left out of what is usual. */}
            {item.family === "trend" ||
            item.family === "performance" ||
            item.family === "poorSource" ||
            item.family === "revenue" ||
            item.status === "level"
              ? null
              : button(copy.markNormal, "normal")}
          </div>
        )}
      </AutoTransition>
    </AutoResizer>
  );
}

/** One sentence that becomes an annotation of the first day. */
export function InsightReason({
  siteId,
  item,
  text: { messages },
}: InsightActionProps) {
  const copy = messages.insights.handling;
  const id = useId();
  const [reason, setReason] = useState("");
  const { create } = useSiteAnnotationMutations(
    useSiteAnnotationAccess()?.userId ?? "",
    siteId,
  );
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        const title = reason.trim();
        if (!title || create.isPending) return;
        create.mutate(
          {
            title,
            occurredAt:
              insightDayStartMs(item.startDay, item.timeZone) + NOON_MS,
          },
          {
            onSuccess: () => {
              setReason("");
              toast.success(copy.reasonSaved);
            },
            onError: () => toast.error(messages.insights.actionFailed),
          },
        );
      }}
    >
      <Label htmlFor={id}>{copy.reason}</Label>
      <div className="flex gap-2">
        <Input
          id={id}
          className="min-w-0 flex-1"
          value={reason}
          maxLength={120}
          placeholder={copy.reasonPlaceholder}
          disabled={create.isPending}
          onChange={(event) => setReason(event.target.value)}
        />
        <Button
          type="submit"
          variant="outline"
          disabled={!reason.trim() || create.isPending}
        >
          {create.isPending ? <Spinner data-icon="inline-start" /> : null}
          {copy.reasonSave}
        </Button>
      </div>
    </form>
  );
}
