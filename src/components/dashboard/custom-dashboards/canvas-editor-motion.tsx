import type { ReactNode } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";

import { cn } from "@/lib/utils";

/**
 * A block with nothing in it still takes its place in a parent that spaces
 * its children (`space-y-*` or a grid gap), which would leave a blank band.
 * `pull` is the parent's gap as a negative top margin, applied only while the
 * block is empty; the margin eases with the height so nothing jumps.
 */
interface Spacing {
  readonly empty?: boolean;
  readonly pull?: string;
}

const SETTLE = "transition-[margin] duration-200";

/**
 * The editor's one way to change what a block shows: the block fades from the
 * old content to the new while its height follows, the same pair the other
 * editors use. `id` names the content; the block animates when it changes and
 * stays still on first render so opening the dialog does not play it.
 */
export function Reveal({
  id,
  children,
  className,
  empty,
  pull,
}: Spacing & {
  readonly id: string | number;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    // The side padding keeps focus outlines from being clipped by the resizer.
    <AutoResizer
      initial={false}
      duration={0.2}
      className={cn("-mx-1 max-w-none", SETTLE, empty && pull)}
    >
      <AutoTransition
        transitionKey={id}
        initial={false}
        duration={0.16}
        type="fade"
        presenceMode="wait"
        className={cn("px-1", className)}
      >
        {children}
      </AutoTransition>
    </AutoResizer>
  );
}

/**
 * A list that grows and shrinks smoothly, whose new rows fade in. Rows that
 * leave go at once; the list closes the gap by animating its height.
 */
export function Growing({
  children,
  className,
  empty,
  pull,
}: Spacing & {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <AutoResizer
      initial={false}
      duration={0.2}
      className={cn("-mx-1 max-w-none", SETTLE, empty && pull)}
    >
      <div className={cn("px-1", className)}>{children}</div>
    </AutoResizer>
  );
}

/** One row of a growing list: it fades in when it first appears. */
export function Row({
  id,
  children,
  className,
}: {
  readonly id: string | number;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <AutoTransition
      transitionKey={id}
      initial
      duration={0.18}
      type="fade"
      className={className}
    >
      {children}
    </AutoTransition>
  );
}
