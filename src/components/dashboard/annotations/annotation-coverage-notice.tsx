import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { RiInformationLine } from "@remixicon/react";

import type { Locale } from "@/lib/i18n/config";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

export type AnnotationCoverageStatus = "ok" | "error" | "truncated";

export function AnnotationCoverageNotice({
  status,
  locale,
}: {
  status?: AnnotationCoverageStatus;
  locale: Locale;
}) {
  const copy = getRuntimeMessages(locale).siteAnnotations;
  return (
    <AutoResizer initial={false} duration={0.2}>
      <AutoTransition
        initial={false}
        duration={0.15}
        transitionKey={status ?? "ok"}
      >
        {status && status !== "ok" ? (
          <p
            role="status"
            className="flex items-start gap-1.5 pb-2 text-xs text-muted-foreground"
          >
            <RiInformationLine className="mt-0.5 size-3.5 shrink-0" />
            <span>{status === "error" ? copy.loadError : copy.truncated}</span>
          </p>
        ) : null}
      </AutoTransition>
    </AutoResizer>
  );
}
