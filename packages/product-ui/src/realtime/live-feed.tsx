import { type ReactNode, useEffect, useRef, useState } from "react";
import { type HTMLMotionProps, motion } from "motion/react";

/**
 * Live feed motion, shared with the marketing site's realtime list: a new row
 * slides in from above with a one-off highlight, the others make room on a
 * spring, and a row pushed out fades away downwards.
 */
export const LIVE_FEED_SPRING = {
  type: "spring",
  stiffness: 380,
  damping: 36,
  mass: 0.9,
} as const;
const LIVE_FEED_EASE = [0.22, 1, 0.36, 1] as const;

/**
 * Keys that entered after the first render. Rows present on mount are not
 * new; only later arrivals flash.
 */
export function useLiveFeedArrivals(keys: readonly string[]): Set<string> {
  const seen = useRef<Set<string> | null>(null);
  const known = seen.current;
  const arrivals = new Set<string>();
  if (known) for (const key of keys) if (!known.has(key)) arrivals.add(key);
  useEffect(() => {
    const next = seen.current ?? new Set<string>();
    for (const key of keys) next.add(key);
    seen.current = next;
  });
  return arrivals;
}

export interface LiveFeedRowProps extends Omit<
  HTMLMotionProps<"li">,
  "children" | "initial" | "animate" | "exit" | "transition" | "layout"
> {
  children: ReactNode;
  /** Highlight once on mount; latched so later renders cannot cut it off. */
  flash?: boolean;
  reduceMotion?: boolean;
}

export function LiveFeedRow({
  children,
  flash = false,
  reduceMotion = false,
  className,
  ...props
}: LiveFeedRowProps) {
  const [highlight] = useState(flash && !reduceMotion);
  return (
    <motion.li
      layout={reduceMotion ? false : "position"}
      initial={reduceMotion ? false : { opacity: 0, y: -22 }}
      animate={{ opacity: 1, y: 0 }}
      exit={
        reduceMotion
          ? { opacity: 0, transition: { duration: 0.18 } }
          : { opacity: 0, y: 12, transition: { duration: 0.28 } }
      }
      transition={{
        layout: LIVE_FEED_SPRING,
        y: LIVE_FEED_SPRING,
        opacity: { duration: 0.45, ease: LIVE_FEED_EASE },
      }}
      className={["relative list-none", className].filter(Boolean).join(" ")}
      {...props}
    >
      {children}
      {highlight ? (
        <motion.span
          aria-hidden="true"
          data-live-feed-flash
          className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_right,color-mix(in_oklab,var(--primary)_22%,transparent),transparent_75%)]"
          initial={{ opacity: 1 }}
          animate={{ opacity: 0 }}
          transition={{ duration: 1.6, ease: LIVE_FEED_EASE }}
        />
      ) : null}
    </motion.li>
  );
}
