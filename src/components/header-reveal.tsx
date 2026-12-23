import type { ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";

import { cn } from "@/lib/utils";

/** Slides a row out from under what is above it, and back the same way. */
export function HeaderReveal({
  open,
  fade = false,
  className,
  children,
}: {
  open: boolean;
  /** For a row with no line above it, where a hard edge would show. */
  fade?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const reducedMotion = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          data-header-reveal
          // Anchored to the bottom, so the row moves with the opening edge.
          className={cn(
            "flex flex-col justify-end overflow-hidden",
            fade && "mask-t-from-[calc(100%-0.75rem)]",
          )}
          initial={{ height: 0, opacity: fade ? 0 : 1 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: fade ? 0 : 1 }}
          transition={{
            duration: reducedMotion ? 0 : 0.24,
            ease: "easeInOut",
          }}
        >
          <div className={className}>{children}</div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
