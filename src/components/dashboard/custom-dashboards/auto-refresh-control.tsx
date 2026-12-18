import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatedNumber } from "@insightflare/ui/animated-number";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { Button } from "@insightflare/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@insightflare/ui/dropdown-menu";
import { RiArrowDownSLine, RiRefreshLine } from "@remixicon/react";
import { useIsFetching } from "@tanstack/react-query";

import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

import {
  isDashboardRefreshQuery,
  parseRefreshInterval,
  REFRESH_INTERVALS,
  type RefreshInterval,
} from "./auto-refresh-state";
import { HoverHint } from "./hover-hint";

export function refreshPreferenceKey(userId: string, dashboardId: string) {
  return "insightflare:dashboard-refresh:" + userId + ":" + dashboardId;
}

export function useAutoRefreshTimer({
  storageKey,
  paused,
  busy,
  onRefresh,
}: {
  storageKey: string;
  paused: boolean;
  busy: boolean;
  onRefresh: () => boolean;
}) {
  const [interval, setIntervalState] = useState<RefreshInterval>(0);
  const [remaining, setRemaining] = useState(0);
  const [visible, setVisible] = useState(true);
  const deadline = useRef<number | null>(null);
  const latest = useRef({ paused, busy, onRefresh });
  useEffect(() => {
    latest.current = { paused, busy, onRefresh };
  }, [paused, busy, onRefresh]);
  useEffect(() => {
    let saved: RefreshInterval = 0;
    try {
      saved = parseRefreshInterval(window.localStorage.getItem(storageKey));
    } catch {
      /* blocked storage */
    }
    deadline.current = saved ? Date.now() + saved * 1000 : null;
    setIntervalState(saved);
    setRemaining(saved);
  }, [storageKey]);
  const choose = useCallback(
    (next: RefreshInterval) => {
      deadline.current = next ? Date.now() + next * 1000 : null;
      setIntervalState(next);
      setRemaining(next);
      try {
        window.localStorage.setItem(storageKey, String(next));
      } catch {
        /* session-only preference */
      }
    },
    [storageKey],
  );

  const refresh = useCallback(() => {
    const current = latest.current;
    if (
      current.paused ||
      current.busy ||
      document.hidden ||
      !current.onRefresh()
    )
      return false;
    deadline.current = interval ? Date.now() + interval * 1000 : null;
    setRemaining(interval);
    return true;
  }, [interval]);

  useEffect(() => {
    const tick = () => {
      if (document.hidden || paused) return;
      if (!interval || deadline.current === null) return;
      const seconds = Math.max(
        0,
        Math.ceil((deadline.current - Date.now()) / 1000),
      );
      if (seconds === 0 && refresh()) return;
      setRemaining(seconds);
    };
    const visibility = () => {
      setVisible(!document.hidden);
      if (!document.hidden) tick();
    };
    visibility();
    const timer =
      interval && !paused ? window.setInterval(tick, 1000) : undefined;
    document.addEventListener("visibilitychange", visibility);
    return () => {
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [interval, paused, refresh]);
  return { interval, remaining, choose, refresh, visible };
}

/** A portal keeps the timer owned by the current dashboard, not the shell.
 * It also avoids one countdown render per second across the card grid. */
export function DashboardAutoRefreshControl({
  dashboardId,
  userId,
  messages,
  paused,
  onRefresh,
}: {
  dashboardId: string;
  userId: string;
  messages: AppMessages;
  paused: boolean;
  onRefresh: () => boolean;
}) {
  const busy =
    useIsFetching({ type: "active", predicate: isDashboardRefreshQuery }) > 0;
  const copy = messages.customDashboards.autoRefresh;
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const { interval, remaining, choose, refresh, visible } = useAutoRefreshTimer(
    {
      storageKey: refreshPreferenceKey(userId, dashboardId),
      paused,
      busy,
      onRefresh,
    },
  );
  useEffect(() => {
    setSlot(document.getElementById("dashboard-auto-refresh-" + dashboardId));
  }, [dashboardId]);
  if (!slot) return null;
  const active = interval > 0;
  const running = active && !paused && visible;
  const seconds = remaining % 60;
  const minutes = Math.floor(remaining / 60);
  const label = active
    ? formatI18nTemplate(copy.countdown, {
        time: minutes + ":" + String(seconds).padStart(2, "0"),
      })
    : copy.title;
  const labels = [
    copy.off,
    copy.thirtySeconds,
    copy.oneMinute,
    copy.fiveMinutes,
    copy.fifteenMinutes,
    copy.thirtyMinutes,
  ];
  return createPortal(
    <DropdownMenu modal={false}>
      <HoverHint content={label}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            aria-label={label}
            data-auto-refresh={active ? "on" : "off"}
            data-refresh-busy={busy || undefined}
            className="shrink-0 gap-1.5"
          >
            <RiRefreshLine
              data-icon="inline-start"
              className={cn(
                "text-muted-foreground",
                (running || busy) && "motion-safe:animate-spin",
                active && "text-primary",
              )}
            />
            <AutoResizer
              animateWidth
              animateHeight={false}
              initial={false}
              className="inline-flex items-center"
            >
              {active ? (
                <span
                  className="inline-flex items-center whitespace-nowrap font-mono tabular-nums"
                  aria-hidden="true"
                >
                  <AnimatedNumber value={minutes} />
                  <span>:</span>
                  <AnimatedNumber
                    value={seconds}
                    format={{ minimumIntegerDigits: 2, useGrouping: false }}
                  />
                </span>
              ) : (
                <span className="hidden whitespace-nowrap sm:inline">
                  {copy.title}
                </span>
              )}
            </AutoResizer>
            <RiArrowDownSLine
              data-icon="inline-end"
              className="hidden text-muted-foreground sm:block"
            />
          </Button>
        </DropdownMenuTrigger>
      </HoverHint>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuLabel>{copy.title}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup
          value={String(interval)}
          onValueChange={(value) => choose(parseRefreshInterval(value))}
        >
          {REFRESH_INTERVALS.map((value, index) => (
            <DropdownMenuRadioItem key={value} value={String(value)}>
              {labels[index]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={paused || busy}
          onSelect={() => {
            refresh();
          }}
        >
          <RiRefreshLine />
          {copy.now}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
    slot,
  );
}
