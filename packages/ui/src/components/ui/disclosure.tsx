import { type ReactNode, useId, useState } from "react";
import { RiArrowDownSLine } from "@remixicon/react";
import { useReducedMotion } from "motion/react";

import { cn } from "../../lib/utils";
import { AutoResizer } from "./auto-resizer";
import { AutoTransition } from "./auto-transition";

export interface DisclosureProps {
  title: ReactNode;
  children: ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  className?: string;
  triggerClassName?: string;
  contentClassName?: string;
  border?: boolean;
}

/** Inline disclosure for content sections, not popup menus or tree navigation. */
export function Disclosure({
  title,
  children,
  open,
  defaultOpen = false,
  onOpenChange,
  disabled,
  className,
  triggerClassName,
  contentClassName,
  border = true,
}: DisclosureProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const expanded = open ?? internalOpen;
  const id = useId();
  const reducedMotion = useReducedMotion();
  const change = () => {
    const next = !expanded;
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  return (
    <section
      data-slot="disclosure"
      className={cn(
        "min-w-0",
        border && "border-t border-foreground/10",
        className,
      )}
    >
      <button
        data-slot="disclosure-trigger"
        type="button"
        disabled={disabled}
        aria-expanded={expanded}
        aria-controls={id}
        onClick={change}
        className={cn(
          "flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 py-3 text-left text-xs font-medium transition-colors enabled:hover:text-muted-foreground enabled:hover:[&>svg]:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50",
          triggerClassName,
        )}
      >
        <span className="min-w-0 flex-1">{title}</span>
        <RiArrowDownSLine
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-[color,transform] duration-200 motion-reduce:transition-none",
            expanded && "rotate-180",
          )}
        />
      </button>
      <div
        id={id}
        data-slot="disclosure-content"
        aria-hidden={!expanded}
        inert={!expanded}
      >
        <AutoResizer initial={false} duration={reducedMotion ? 0 : 0.24}>
          <AutoTransition
            initial={false}
            transitionKey={expanded ? "expanded" : "collapsed"}
            duration={reducedMotion ? 0 : 0.14}
            type="fade"
          >
            {expanded ? (
              <div
                className={cn(
                  "space-y-3 pb-4 text-xs leading-relaxed text-muted-foreground",
                  contentClassName,
                )}
              >
                {children}
              </div>
            ) : null}
          </AutoTransition>
        </AutoResizer>
      </div>
    </section>
  );
}
