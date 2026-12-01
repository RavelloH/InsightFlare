import { useEffect, useMemo, useState } from "react";
import { RealtimeStatusDot } from "@insightflare/product-ui/realtime";
import { AnimatedNumber } from "@insightflare/ui/animated-number";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import { Clickable } from "@insightflare/ui/clickable";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";

import { realtimeStatusText } from "@/components/dashboard/realtime/realtime-status-indicator";
import { useRealtimeChannelSelector } from "@/hooks/use-realtime-channel";
import { intlLocale } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { selectRealtimeCoverage } from "@/lib/realtime/coverage";
import type {
  RealtimeChannelState,
  RealtimeConnectionState,
  RealtimeEvent,
  RealtimeEventCollection,
} from "@/lib/realtime/types";
import { resolveRealtimeEventKind } from "@/lib/realtime/types";
import Link from "@/lib/router";

import {
  RealtimeLiveSessions,
  RealtimeOnlineBreakdown,
  useLiveSessionRows,
} from "./realtime-live-sessions";
export const selectRealtimeHeaderState = (state: RealtimeChannelState) => ({
  activeNow: state.activeNow,
  status: state.status,
  hasConnected: state.hasConnected,
  ...selectRealtimeCoverage(state),
});
export type RealtimeHeaderState = ReturnType<typeof selectRealtimeHeaderState>;
export const areRealtimeHeaderStatesEqual = (
  left: RealtimeHeaderState,
  right: RealtimeHeaderState,
) =>
  left.activeNow === right.activeNow &&
  left.status === right.status &&
  left.hasConnected === right.hasConnected &&
  left.presenceReady === right.presenceReady &&
  left.snapshotReady === right.snapshotReady &&
  left.coverageLimited === right.coverageLimited &&
  left.retentionLimited === right.retentionLimited &&
  left.presenceLimited === right.presenceLimited;
export function RealtimeActiveBadge({
  activeNow,
  status,
  showValue,
  label,
  messages,
  pulse = false,
  open,
  onClick,
}: {
  activeNow: number;
  status: RealtimeConnectionState;
  showValue: boolean;
  label: string;
  messages: AppMessages;
  pulse?: boolean;
  open: boolean;
  onClick: () => void;
}) {
  const statusText = realtimeStatusText(messages, status);
  const valueText = showValue ? String(activeNow) : "--";

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Clickable
          onClick={onClick}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={`${messages.realtime.panelTitle}: ${label}: ${valueText} · ${statusText}`}
          enableHoverScale={false}
          tapScale={0.94}
          className="h-9 px-1 text-xs font-medium text-foreground/90 transition-colors hover:bg-muted"
        >
          <AutoTransition
            type="fade"
            duration={0.16}
            initial={false}
            presenceMode="wait"
            className="inline-flex items-center"
          >
            {showValue ? (
              <span key="active-now-value" className="inline-flex items-center">
                <AnimatedNumber
                  value={activeNow}
                  continuous
                  className="font-mono tabular-nums"
                />
              </span>
            ) : (
              <span
                key="active-now-empty"
                className="inline-flex w-0 overflow-hidden"
                aria-hidden
              />
            )}
          </AutoTransition>
          <span className={showValue ? "ml-2" : ""}>
            <RealtimeStatusDot
              status={status}
              pulse={status === "connected" && pulse}
            />
          </span>
        </Clickable>
      </TooltipTrigger>
      <TooltipContent side="bottom">{`${label}: ${valueText} · ${statusText}`}</TooltipContent>
    </Tooltip>
  );
}

const EMPTY_EVENTS: RealtimeEvent[] = [];
const MINUTE_MS = 60_000;
const TREND_MINUTES = 30;
const blockViewCounts = new WeakMap<
  readonly RealtimeEvent[],
  ReadonlyMap<number, number>
>();

// The immutable block reference is the cache key. Only opened panels read
// this projection; old blocks can be collected with their scalar summaries.
export function buildPanelMinuteViews(
  events: RealtimeEventCollection,
  now: number,
): number[] {
  const first = Math.floor(now / MINUTE_MS) - TREND_MINUTES + 1;
  const counts = Array<number>(TREND_MINUTES).fill(0);
  const add = (minute: number, count: number) => {
    const i = minute - first;
    if (i >= 0 && i < TREND_MINUTES) counts[i] += count;
  };
  const isView = (event: RealtimeEvent) =>
    resolveRealtimeEventKind(event) === "pageview";
  if (events.forEachBlock) {
    events.forEachBlock((block) => {
      let summary = blockViewCounts.get(block);
      if (!summary) {
        const next = new Map<number, number>();
        for (const event of block) {
          if (!isView(event)) continue;
          const minute = Math.floor(event.eventAt / MINUTE_MS);
          next.set(minute, (next.get(minute) ?? 0) + 1);
        }
        blockViewCounts.set(block, next);
        summary = next;
      }
      for (const [minute, count] of summary) add(minute, count);
    });
  } else {
    events.forEach((event) => {
      if (isView(event)) add(Math.floor(event.eventAt / MINUTE_MS), 1);
    });
  }
  return counts;
}

export function RealtimePanelTrend({
  events,
  label,
  locale,
  startLabel,
  endLabel,
}: {
  events: RealtimeEventCollection;
  label: string;
  locale: string;
  startLabel?: string;
  endLabel?: string;
}) {
  const [minute, setMinute] = useState(
    () => Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS,
  );
  useEffect(() => {
    let timer: number;
    const schedule = () => {
      timer = window.setTimeout(
        () => {
          setMinute(Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS);
          schedule();
        },
        Math.max(1, MINUTE_MS - (Date.now() % MINUTE_MS) + 1),
      );
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, []);
  const values = useMemo(
    () => buildPanelMinuteViews(events, minute),
    [events, minute],
  );
  const max = Math.max(1, ...values);
  const format = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  return (
    <div className="space-y-1.5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div
        role="img"
        aria-label={
          label + ": " + values.map((value) => format.format(value)).join(", ")
        }
        className="flex h-8 items-end gap-px"
        data-realtime-panel-trend
      >
        {values.map((value, i) => (
          <div
            key={minute - (TREND_MINUTES - 1 - i) * MINUTE_MS}
            className="min-w-0 flex-1 rounded-none bg-primary/60 transition-[height,background-color] duration-300 ease-out hover:bg-primary motion-reduce:transition-none"
            style={{
              height:
                value === 0 ? "1px" : Math.max(2, (value / max) * 32) + "px",
            }}
            title={format.format(value)}
            aria-hidden="true"
          />
        ))}
      </div>
      {startLabel && endLabel ? (
        <div
          className="flex justify-between text-[10px] text-muted-foreground"
          aria-hidden="true"
        >
          <span>{startLabel}</span>
          <span>{endLabel}</span>
        </div>
      ) : null}
    </div>
  );
}

const selectPanelState = (state: RealtimeChannelState) => {
  const header = selectRealtimeHeaderState(state);
  return {
    ...header,
    visitorsLast30m: state.visitorsLast30m,
    viewsLast30m: state.viewsLast30m,
    events:
      header.snapshotReady && state.status === "connected"
        ? (state.eventCollection ?? state.events)
        : EMPTY_EVENTS,
  };
};
type PanelState = ReturnType<typeof selectPanelState>;
const equalPanelState = (left: PanelState, right: PanelState) =>
  areRealtimeHeaderStatesEqual(left, right) &&
  left.visitorsLast30m === right.visitorsLast30m &&
  left.viewsLast30m === right.viewsLast30m &&
  left.events === right.events;

export type HeaderAnalysisMode =
  "native" | "incremental" | "filtered" | "snapshot";

export function resolveHeaderAnalysisMode(
  native: boolean,
  filtered: boolean,
  incremental = false,
): HeaderAnalysisMode {
  if (native) return "native";
  return filtered ? "filtered" : incremental ? "incremental" : "snapshot";
}

export function RealtimeStatusPanel({
  siteId,
  messages,
  mode,
  locale,
  realtimeHref,
  onNavigate,
}: {
  siteId: string | undefined;
  messages: AppMessages;
  mode: HeaderAnalysisMode;
  locale: Locale;
  realtimeHref?: string;
  onNavigate?: () => void;
}) {
  const state = useRealtimeChannelSelector(
    siteId,
    selectPanelState,
    equalPanelState,
    { enabled: Boolean(siteId), publishIntervalMs: 1000 },
  );
  const labels = messages.realtime;
  const modeText =
    mode === "native"
      ? labels.panelModeNative
      : mode === "incremental"
        ? labels.panelModeIncremental
        : mode === "filtered"
          ? labels.panelModeFiltered
          : labels.panelModeSnapshot;
  const ready = state.snapshotReady && state.status === "connected";
  const presenceReady = state.presenceReady && state.status === "connected";
  const sessionsReady = ready && presenceReady;
  const rows = useLiveSessionRows(state.events, sessionsReady);
  const limitation = state.retentionLimited
    ? labels.retentionLimited
    : state.coverageLimited
      ? labels.snapshotLimited
      : state.presenceLimited
        ? labels.presenceUnavailable
        : null;
  const siteBase = realtimeHref?.replace(/\/realtime$/, "");

  return (
    <div className="flex min-h-full flex-col gap-5">
      <Card size="sm" className="w-full gap-0 py-3">
        <CardContent className="space-y-3 px-3">
          <div className="flex items-end justify-between gap-4">
            <div className="space-y-1">
              <p className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <RealtimeStatusDot
                  status={state.status}
                  pulse={presenceReady && mode !== "snapshot"}
                />
                {labels.activeNow}
              </p>
              <div className="font-mono text-3xl font-semibold tabular-nums">
                <AutoTransition
                  type="fade"
                  duration={0.16}
                  initial={false}
                  presenceMode="wait"
                >
                  {presenceReady ? (
                    <span key="value">
                      <AnimatedNumber value={state.activeNow} continuous />
                    </span>
                  ) : (
                    <span key="empty">--</span>
                  )}
                </AutoTransition>
              </div>
            </div>
            <dl className="grid shrink-0 grid-cols-2 gap-x-5 text-right">
              {(
                [
                  [labels.panelVisitors30m, state.visitorsLast30m],
                  [labels.panelViews30m, state.viewsLast30m],
                ] as const
              ).map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <dt className="text-[11px] text-muted-foreground">{label}</dt>
                  <dd className="font-mono text-sm font-medium tabular-nums">
                    {ready ? <AnimatedNumber value={value} continuous /> : "--"}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
          <AutoResizer duration={0.24}>
            {ready ? (
              <RealtimePanelTrend
                events={state.events}
                label={labels.panelViewsTrend}
                locale={intlLocale(locale)}
                startLabel={labels.panelTrendStart}
                endLabel={labels.panelTrendEnd}
              />
            ) : null}
          </AutoResizer>
        </CardContent>
      </Card>
      <AutoTransition type="fade" duration={0.2} initial={false}>
        {sessionsReady ? (
          <div key="sessions" className="space-y-5">
            <RealtimeOnlineBreakdown
              rows={rows}
              messages={messages}
              locale={locale}
            />
            <RealtimeLiveSessions
              rows={rows}
              events={state.events}
              messages={messages}
              locale={locale}
              siteBase={siteBase}
              onNavigate={onNavigate}
            />
          </div>
        ) : null}
      </AutoTransition>
      <div className="mt-auto space-y-3 border-t pt-3">
        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <AutoTransition type="fade" duration={0.16} initial={false}>
            <span key={state.status} className="block shrink-0">
              {realtimeStatusText(messages, state.status)}
            </span>
          </AutoTransition>
          <AutoTransition type="fade" initial={false}>
            <span key={mode} className="block text-right">
              {modeText}
            </span>
          </AutoTransition>
        </div>
        <AutoResizer duration={0.24}>
          <AutoTransition type="fade" duration={0.18} initial={false}>
            {limitation ? (
              <p
                key={limitation}
                className="border border-dashed px-3 py-2 text-xs text-muted-foreground"
                data-realtime-panel-limitation
              >
                {limitation}
              </p>
            ) : null}
          </AutoTransition>
        </AutoResizer>
        {realtimeHref && mode !== "native" ? (
          <Button variant="outline" className="w-full" asChild>
            <Link href={realtimeHref} onClick={onNavigate}>
              {labels.panelOpenRealtime}
            </Link>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
