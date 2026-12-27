import {
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";

import type { ChartAnnotation } from "./annotation-layout";

const MAX_DETAILS = 12;

function isTouchLikePointer(pointerType: string | null): boolean {
  return pointerType === "touch" || pointerType === "pen";
}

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
  const [open, setOpen] = useState(false);
  const [pinnedByTouch, setPinnedByTouch] = useState(false);
  const pinnedByTouchRef = useRef(false);
  const lastPointerTypeRef = useRef<string | null>(null);
  const triggerRef = useRef<Element | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const dismissTouchTooltip = useCallback(() => {
    pinnedByTouchRef.current = false;
    setPinnedByTouch(false);
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!pinnedByTouch) return;

    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        (triggerRef.current?.contains(target) ||
          contentRef.current?.contains(target))
      ) {
        return;
      }
      dismissTouchTooltip();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        dismissTouchTooltip();
      }
    };

    document.addEventListener("pointerdown", handleOutsidePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener(
        "pointerdown",
        handleOutsidePointerDown,
        true,
      );
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [pinnedByTouch, dismissTouchTooltip]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) {
      setHasOpened(true);
      setOpen(true);
      return;
    }
    if (pinnedByTouchRef.current) return;
    setOpen(false);
  }, []);

  const handlePointerDown = useCallback((event: ReactPointerEvent) => {
    lastPointerTypeRef.current = event.pointerType;
  }, []);

  const handleTouchStart = useCallback(() => {
    lastPointerTypeRef.current = "touch";
  }, []);

  const handleClick = useCallback(() => {
    if (!isTouchLikePointer(lastPointerTypeRef.current)) return;
    const nextOpen = !pinnedByTouchRef.current;
    pinnedByTouchRef.current = nextOpen;
    setPinnedByTouch(nextOpen);
    if (nextOpen) setHasOpened(true);
    setOpen(nextOpen);
  }, []);

  return (
    <Tooltip open={open} onOpenChange={handleOpenChange}>
      <TooltipTrigger
        asChild
        ref={(node) => {
          triggerRef.current = node;
        }}
        onPointerDown={handlePointerDown}
        onTouchStart={handleTouchStart}
        onClick={handleClick}
      >
        {children}
      </TooltipTrigger>
      {hasOpened ? (
        <TooltipContent
          ref={contentRef}
          side={side}
          align="start"
          sideOffset={8}
          collisionPadding={8}
          onEscapeKeyDown={dismissTouchTooltip}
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
