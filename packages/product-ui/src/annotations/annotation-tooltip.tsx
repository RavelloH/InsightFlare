import { type ReactElement, useState } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";

import type { ChartAnnotation } from "./annotation-layout";

const MAX_DETAILS = 12;

/** Shared native UI tooltip for SVG markers and HTML cohort labels. */
export function AnnotationTooltip({
  items,
  formatTime,
  children,
  side = "right",
}: {
  items: readonly ChartAnnotation[];
  formatTime?: (timestamp: number) => string;
  children: ReactElement;
  side?: "top" | "right" | "left";
}) {
  // Do not allocate portal subscriptions or detail trees for untouched marks.
  const [hasOpened, setHasOpened] = useState(false);
  return (
    <Tooltip
      onOpenChange={(open) => {
        if (open) setHasOpened(true);
      }}
    >
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      {hasOpened ? (
        <TooltipContent
          side={side}
          align="start"
          sideOffset={8}
          collisionPadding={8}
          className="max-w-[min(20rem,85vw)] break-words"
        >
          <div
            className="flex max-h-[min(20rem,70dvh)] min-w-0 flex-col overflow-y-auto"
            data-annotation-tooltip=""
          >
            {items.slice(0, MAX_DETAILS).map((item) => (
              <div
                key={item.id}
                data-annotation-tooltip-item=""
                className="min-w-0 shrink-0 space-y-1 border-t border-background/20 py-2 first:border-t-0 first:pt-0 last:pb-0"
              >
                <div className="font-medium break-words">{item.title}</div>
                {formatTime ? (
                  <div className="font-mono tabular-nums text-background/70">
                    {formatTime(item.occurredAt)}
                  </div>
                ) : null}
                {item.description ? (
                  <div className="whitespace-pre-wrap break-words text-background/85">
                    {item.description}
                  </div>
                ) : null}
              </div>
            ))}
            {items.length > MAX_DETAILS ? (
              <div className="shrink-0 border-t border-background/20 pt-2 text-background/70 tabular-nums">
                +{items.length - MAX_DETAILS}
              </div>
            ) : null}
          </div>
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
}

export function annotationAccessibleLabel(
  items: readonly ChartAnnotation[],
  formatTime?: (timestamp: number) => string,
): string {
  return (
    items
      .slice(0, MAX_DETAILS)
      .map(
        (item) =>
          item.title +
          (formatTime ? " (" + formatTime(item.occurredAt) + ")" : ""),
      )
      .join("; ") +
    (items.length > MAX_DETAILS ? "; +" + (items.length - MAX_DETAILS) : "")
  );
}
