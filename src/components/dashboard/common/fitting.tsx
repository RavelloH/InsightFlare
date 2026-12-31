import type { ReactNode } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";

import { cn } from "@/lib/utils";

/** Something small within a line, whose width follows what it shows. Long text
 * needs a limit in `className`, since it would be cut off without a sign. */
export function Fitting({
  id,
  children,
  className,
}: {
  id: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <AutoResizer
      animateWidth
      animateHeight={false}
      initial={false}
      duration={0.2}
    >
      <AutoTransition
        initial={false}
        transitionKey={id}
        duration={0.12}
        className={cn("whitespace-nowrap", className)}
      >
        {children}
      </AutoTransition>
    </AutoResizer>
  );
}
