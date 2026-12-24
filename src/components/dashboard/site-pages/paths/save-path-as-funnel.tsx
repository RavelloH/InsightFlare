import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { FunnelEditor } from "@/components/dashboard/site-pages/funnels/funnel-editor";
import { createFunnel } from "@/lib/dashboard/client/data/funnels";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { AppMessages } from "@/lib/i18n/messages";
import { useRouter } from "@/lib/router";
import { pathNodeFilterDsl } from "@/lib/session-paths/funnel";
import { isMergedAnchor } from "@/lib/session-paths/report";

import { pathNodeLabel } from "./path-anchor-picker";

const MAX_NAME_LENGTH = 120;

/** The editor of a new funnel with the steps of a path. */
export function SavePathAsFunnel({
  messages,
  siteId,
  window,
  steps,
  funnelHref,
  onClose,
}: {
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  /** Null while nothing is saved. */
  readonly steps: readonly string[] | null;
  readonly funnelHref: (funnelId: string) => string;
  readonly onClose: () => void;
}) {
  const labels = messages.funnels;
  const router = useRouter();
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const draft = useMemo(
    () =>
      steps && {
        name: steps.map(pathNodeLabel).join(" > ").slice(0, MAX_NAME_LENGTH),
        steps: steps.map((node, index) => ({
          id: `step-${Date.now()}-${index}`,
          name: pathNodeLabel(node).slice(0, MAX_NAME_LENGTH),
          filterDsl: pathNodeFilterDsl(node),
        })),
        notes: [
          messages.sessionPaths.funnelNotice,
          ...(steps.some(isMergedAnchor)
            ? [messages.sessionPaths.funnelMergedNotice]
            : []),
        ],
      },
    [messages, steps],
  );
  return (
    <FunnelEditor
      open={steps !== null}
      draft={draft}
      labels={labels}
      messages={messages}
      siteId={siteId}
      window={window}
      submitting={saving}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
      onSubmit={async (input) => {
        setSaving(true);
        try {
          const { data } = await createFunnel(siteId, input);
          await queryClient.invalidateQueries({
            queryKey: ["dashboard", "funnels", siteId],
          });
          onClose();
          toast.success(labels.created, {
            action: {
              label: labels.open,
              onClick: () => void router.push(funnelHref(data.funnel.id)),
            },
          });
        } catch (error) {
          toast.error(
            error instanceof Error && error.message
              ? error.message
              : labels.saveFailed,
          );
        } finally {
          setSaving(false);
        }
      }}
    />
  );
}
