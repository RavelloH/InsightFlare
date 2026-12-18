import { type ReactElement, type ReactNode, useRef, useState } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";

function overflows(element: Element): boolean {
  return (
    element.scrollWidth > element.clientWidth + 1 ||
    element.scrollHeight > element.clientHeight + 1
  );
}

/** The trigger, or any text inside it, is cut off (truncate, line clamp). */
function isCutOff(element: HTMLElement | null): boolean {
  if (!element) return false;
  if (overflows(element)) return true;
  return Array.from(element.querySelectorAll("*")).some(
    (child) => child.clientWidth > 0 && overflows(child),
  );
}

/**
 * Hover hint for card text (a cut-off label, an exact value, a segment).
 * It replaces the browser's native title="" tip with the app Tooltip so
 * every hover in a card looks the same. `whenTruncated` opens it only when
 * the text is actually cut off, so a label that fits shows nothing extra.
 * Carries its own provider, and mounts the floating layer only while open,
 * so a card full of hints costs nothing until one is hovered and plots
 * rendered outside the app shell (tests, previews) still work.
 */
export function HoverHint({
  content,
  children,
  side = "top",
  whenTruncated = false,
}: {
  readonly content: ReactNode;
  readonly children: ReactElement;
  readonly side?: "top" | "right" | "bottom" | "left";
  readonly whenTruncated?: boolean;
}) {
  const trigger = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  if (content === null || content === undefined || content === "")
    return children;
  return (
    <TooltipProvider>
      <Tooltip
        open={open}
        onOpenChange={(next) => {
          if (next && whenTruncated && !isCutOff(trigger.current)) return;
          setOpen(next);
        }}
      >
        <TooltipTrigger asChild ref={trigger as never}>
          {children}
        </TooltipTrigger>
        {open ? (
          <TooltipContent
            side={side}
            sideOffset={4}
            className="max-w-64 break-words"
          >
            {content}
          </TooltipContent>
        ) : null}
      </Tooltip>
    </TooltipProvider>
  );
}
