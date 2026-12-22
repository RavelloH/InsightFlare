import type { ReactNode } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";

import { cn } from "@/lib/utils";

/** A short message that can appear, change or leave without a jump. */
export function AnimatedMessage({
  id,
  children,
  error = false,
}: {
  id?: string;
  children: ReactNode;
  error?: boolean;
}) {
  const visible = Boolean(children);
  return (
    <AutoResizer initial={false} duration={0.2}>
      <AutoTransition
        initial={false}
        transitionKey={typeof children === "string" ? children : `${visible}`}
        duration={0.14}
      >
        {visible && (
          <p
            id={id}
            role={error ? "alert" : undefined}
            className={cn(
              "pt-2 text-xs",
              error ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {children}
          </p>
        )}
      </AutoTransition>
    </AutoResizer>
  );
}
