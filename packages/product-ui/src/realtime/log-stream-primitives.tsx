import { type ReactNode, type SyntheticEvent, useEffect, useRef } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import { VerticalScrollMask } from "@insightflare/ui/vertical-scroll-mask";
import type { PartialOptions } from "overlayscrollbars";

import { cn } from "../utils/cn";

const LOAD_MORE_THRESHOLD_PX = 160;

export const BROWSER_ICON_DIR = "/images/browser";
export const OS_ICON_DIR = "/images/os";
export {
  BROWSER_APPLE_ICON_KEYS,
  BROWSER_MONOCHROME_ICON_KEYS,
  OS_APPLE_ICON_KEYS,
  OS_MONOCHROME_ICON_KEYS,
  UNKNOWN_ICON_KEY,
} from "../icons";
export const VISITOR_AVATAR_COLORS = [
  "#0f172a",
  "#1d4ed8",
  "#0f766e",
  "#f59e0b",
  "#e11d48",
];

const PANEL_SCROLLBAR_OPTIONS = {
  update: {
    // Realtime list/detail content updates already call instance.update via syncKey.
    // Avoid scanning every mutation for image load listeners on each refresh.
    elementEvents: null,
  },
  overflow: {
    x: "hidden",
    y: "scroll",
  },
  scrollbars: {
    theme: "os-theme-insightflare",
    autoHide: "move",
    autoHideDelay: 420,
    autoHideSuspend: false,
  },
} satisfies PartialOptions;

function handleImageFallback(
  event: SyntheticEvent<HTMLImageElement>,
  fallbackSrc: string,
): void {
  const target = event.currentTarget;
  if (target.dataset.fallbackApplied === "true") return;
  target.dataset.fallbackApplied = "true";
  target.src = fallbackSrc;
}

export function LogoIcon({
  src,
  fallbackSrc,
  invertInDark = false,
}: {
  src: string;
  fallbackSrc: string;
  invertInDark?: boolean;
}) {
  return (
    <img
      key={src}
      src={src}
      alt=""
      width={16}
      height={16}
      className={`block h-4 w-4 shrink-0 object-contain ${invertInDark ? "dark:invert" : ""}`}
      loading="lazy"
      decoding="async"
      onError={(event) => {
        handleImageFallback(event, fallbackSrc);
      }}
    />
  );
}

export { DomainOrUrlIcon } from "../site-icon";

export function MetaItem({
  icon,
  label,
  hideLabelOnMobile = false,
}: {
  icon: ReactNode;
  label: string;
  hideLabelOnMobile?: boolean;
}) {
  const metaItem = (
    <span
      className="inline-flex max-w-full items-center gap-1.5 text-[11px] text-muted-foreground"
      aria-label={hideLabelOnMobile ? label : undefined}
    >
      <span className="inline-flex size-4 shrink-0 items-center justify-center">
        {icon}
      </span>
      <span
        className={cn(
          hideLabelOnMobile ? "hidden sm:inline sm:truncate" : "truncate",
        )}
      >
        {label}
      </span>
    </span>
  );

  return hideLabelOnMobile ? (
    <Tooltip>
      <TooltipTrigger asChild>{metaItem}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  ) : (
    metaItem
  );
}

function maybeReachScrollElementEnd(
  scrollElement: HTMLElement | null,
  onReachEnd?: (() => void) | null,
): void {
  if (!scrollElement || !onReachEnd) return;
  const remaining =
    scrollElement.scrollHeight -
    scrollElement.clientHeight -
    scrollElement.scrollTop;
  if (remaining <= LOAD_MORE_THRESHOLD_PX) {
    onReachEnd();
  }
}

export function LogStreamScrollbar({
  children,
  className,
  maskClassName,
  syncKey,
  onReachEnd,
}: {
  children: ReactNode;
  className?: string;
  maskClassName?: string;
  syncKey?: string | number | boolean | null;
  onReachEnd?: (() => void) | null;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const onReachEndRef = useRef<(() => void) | null>(onReachEnd ?? null);
  useEffect(() => {
    onReachEndRef.current = onReachEnd ?? null;
  }, [onReachEnd]);

  useEffect(() => {
    const viewport = hostRef.current;
    if (!viewport) return;
    const checkEnd = () =>
      maybeReachScrollElementEnd(viewport, onReachEndRef.current);
    viewport.addEventListener("scroll", checkEnd, { passive: true });
    const animationFrame = requestAnimationFrame(checkEnd);

    return () => {
      viewport.removeEventListener("scroll", checkEnd);
      cancelAnimationFrame(animationFrame);
    };
  }, []);

  useEffect(() => {
    const animationFrame = requestAnimationFrame(() =>
      maybeReachScrollElementEnd(hostRef.current, onReachEndRef.current),
    );
    return () => cancelAnimationFrame(animationFrame);
  }, [syncKey]);

  return (
    <VerticalScrollMask
      hostRef={hostRef}
      className={className}
      maskClassName={maskClassName}
      scrollbarOptions={PANEL_SCROLLBAR_OPTIONS}
      syncKey={syncKey}
    >
      {children}
    </VerticalScrollMask>
  );
}
