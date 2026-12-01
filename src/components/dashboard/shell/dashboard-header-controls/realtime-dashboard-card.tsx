import {
  RealtimeRelativeTime,
  RealtimeStatusDot,
} from "@insightflare/product-ui/realtime";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import { RiDashboard3Line } from "@remixicon/react";

import { intlLocale } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import type { LiveDashboardState } from "./realtime-dashboard-state";

export interface LiveDashboardActions {
  onClearFilters?: () => void;
  onCloseComparison?: () => void;
  onViewToday?: () => void;
}

function stateKey(state: LiveDashboardState): string {
  return state.status === "live"
    ? `live:${state.scope}`
    : `${state.status}:${state.reason}`;
}

function markKey(state: LiveDashboardState): string {
  if (state.status !== "pending") return state.status;
  return state.reason === "failed" ? "failed" : "pending";
}

function StatusMark({ state }: { state: LiveDashboardState }) {
  if (state.status === "live")
    return <RealtimeStatusDot status="connected" pulse />;
  if (state.status === "pending")
    return (
      <RealtimeStatusDot
        status={state.reason === "failed" ? "failed" : "disconnected"}
        pulse={false}
      />
    );
  return (
    <span className="relative inline-flex size-4 items-center justify-center">
      <span className="inline-flex size-2 rounded-full border border-neutral-indicator" />
    </span>
  );
}

export function RealtimeDashboardCard({
  state,
  lastUpdateAt,
  messages,
  locale,
  actions,
}: {
  state: LiveDashboardState;
  lastUpdateAt: number | null;
  messages: AppMessages;
  locale: Locale;
  actions: LiveDashboardActions;
}) {
  const labels = messages.realtime;
  const statusLabel =
    state.status === "live"
      ? labels.liveStatusLive
      : state.status === "off"
        ? labels.liveStatusOff
        : state.reason === "connecting"
          ? labels.liveStatusConnecting
          : state.reason === "reconnecting"
            ? labels.liveStatusRecovering
            : state.reason === "busy"
              ? labels.liveStatusLimited
              : labels.liveStatusFailed;
  const message =
    state.status === "live"
      ? state.scope === "list"
        ? labels.liveMessageList
        : labels.liveMessageLive
      : {
          unsupported: labels.liveMessageUnsupported,
          filtered: labels.liveMessageFiltered,
          comparison: labels.liveMessageComparison,
          range: labels.liveMessageRange,
          search: labels.liveMessageSearch,
          connecting: labels.liveMessageConnecting,
          reconnecting: labels.liveMessageReconnecting,
          failed: labels.liveMessageFailed,
          busy: labels.liveMessageBusy,
        }[state.reason];
  const action =
    state.status !== "off"
      ? null
      : state.reason === "filtered" && actions.onClearFilters
        ? { label: labels.liveClearFilters, run: actions.onClearFilters }
        : state.reason === "comparison" && actions.onCloseComparison
          ? {
              label: labels.liveCloseComparison,
              run: actions.onCloseComparison,
            }
          : state.reason === "range" && actions.onViewToday
            ? { label: labels.liveViewToday, run: actions.onViewToday }
            : null;
  const key = stateKey(state);

  return (
    <Card
      size="sm"
      className="w-full gap-0 py-3"
      data-realtime-dashboard-card
      data-state={key}
    >
      <CardContent className="space-y-2 px-3">
        <div className="flex items-center justify-between gap-3">
          <h3 className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground [&>svg]:size-3.5">
            <RiDashboard3Line />
            {labels.liveDashboardTitle}
          </h3>
          {/* The ripple overflows its dot; keep it outside the width
              resizer, which clips its content. */}
          <span className="inline-flex items-center gap-1 text-[11px] text-foreground">
            <AutoTransition
              as="span"
              type="fade"
              duration={0.16}
              initial={false}
              presenceMode="wait"
              className="inline-flex"
            >
              <span key={markKey(state)} className="inline-flex">
                <StatusMark state={state} />
              </span>
            </AutoTransition>
            <AutoResizer animateWidth animateHeight={false} duration={0.2}>
              <AutoTransition
                as="span"
                type="fade"
                duration={0.16}
                initial={false}
                presenceMode="wait"
              >
                <span key={statusLabel} className="whitespace-nowrap">
                  {statusLabel}
                </span>
              </AutoTransition>
            </AutoResizer>
          </span>
        </div>
        <AutoResizer duration={0.24}>
          <AutoTransition
            type="fade"
            duration={0.18}
            initial={false}
            presenceMode="wait"
          >
            <div key={key} className="space-y-2.5">
              <p className="text-xs leading-5 text-muted-foreground">
                {message}
              </p>
              {state.status === "live" && lastUpdateAt !== null ? (
                <p className="flex items-center justify-between gap-3 text-[11px]">
                  <span className="text-muted-foreground">
                    {labels.liveLastUpdate}
                  </span>
                  <span className="font-mono text-foreground tabular-nums">
                    <RealtimeRelativeTime
                      locale={intlLocale(locale)}
                      timestamp={lastUpdateAt}
                    />
                  </span>
                </p>
              ) : null}
              {action ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={action.run}
                >
                  {action.label}
                </Button>
              ) : null}
            </div>
          </AutoTransition>
        </AutoResizer>
      </CardContent>
    </Card>
  );
}
