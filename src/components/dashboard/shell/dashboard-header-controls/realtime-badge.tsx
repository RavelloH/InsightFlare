import { RealtimeStatusDot } from "@insightflare/product-ui/realtime";
import { AnimatedNumber } from "@insightflare/ui/animated-number";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";

import { realtimeStatusText } from "@/components/dashboard/realtime/realtime-status-indicator";
import { useRealtimeChannelSelector } from "@/hooks/use-realtime-channel";
import type { AppMessages } from "@/lib/i18n/messages";
import { selectRealtimeCoverage } from "@/lib/realtime/coverage";
import type {
  RealtimeChannelState,
  RealtimeConnectionState,
} from "@/lib/realtime/types";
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
        <button
          type="button"
          onClick={onClick}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={`${messages.realtime.panelTitle}: ${label}: ${valueText} · ${statusText}`}
          className="inline-flex h-9 items-center rounded-md px-1 text-xs font-medium text-foreground/90 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{`${label}: ${valueText} · ${statusText}`}</TooltipContent>
    </Tooltip>
  );
}

const selectPanelState = (state: RealtimeChannelState) => ({
  ...selectRealtimeHeaderState(state),
  visitorsLast30m: state.visitorsLast30m,
  viewsLast30m: state.viewsLast30m,
});
type PanelState = ReturnType<typeof selectPanelState>;
const equalPanelState = (left: PanelState, right: PanelState) =>
  areRealtimeHeaderStatesEqual(left, right) &&
  left.visitorsLast30m === right.visitorsLast30m &&
  left.viewsLast30m === right.viewsLast30m;

export type HeaderAnalysisMode = "native" | "filtered" | "snapshot";

export function resolveHeaderAnalysisMode(
  native: boolean,
  filtered: boolean,
): HeaderAnalysisMode {
  if (native) return "native";
  return filtered ? "filtered" : "snapshot";
}

export function RealtimeStatusPanel({
  siteId,
  messages,
  mode,
}: {
  siteId: string | undefined;
  messages: AppMessages;
  mode: HeaderAnalysisMode;
}) {
  const state = useRealtimeChannelSelector(
    siteId,
    selectPanelState,
    equalPanelState,
    { enabled: Boolean(siteId) },
  );
  const labels = messages.realtime;
  const modeText =
    mode === "native"
      ? labels.panelModeNative
      : mode === "filtered"
        ? labels.panelModeFiltered
        : labels.panelModeSnapshot;
  const ready = state.snapshotReady && state.status === "connected";
  const presenceReady = state.presenceReady && state.status === "connected";

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">{labels.panelSiteScope}</p>
        <p className="text-sm text-muted-foreground">{labels.activeNow}</p>
        <div className="font-mono text-3xl font-semibold tabular-nums">
          {presenceReady ? (
            <AnimatedNumber value={state.activeNow} continuous />
          ) : (
            "--"
          )}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        {(
          [
            [labels.panelVisitors30m, state.visitorsLast30m],
            [labels.panelViews30m, state.viewsLast30m],
          ] as const
        ).map(([label, value]) => (
          <div key={label} className="min-w-0 rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">{label}</p>
            <div className="mt-1 font-mono text-xl font-medium tabular-nums">
              {ready ? <AnimatedNumber value={value} continuous /> : "--"}
            </div>
          </div>
        ))}
      </div>
      <div className="space-y-2 border-t pt-4">
        <h3 className="text-sm font-medium">{labels.panelAnalysisMode}</h3>
        <AutoTransition type="fade" initial={false}>
          <p
            key={
              state.retentionLimited
                ? "retention-limited"
                : state.coverageLimited
                  ? "limited"
                  : state.presenceLimited
                    ? "presence-limited"
                    : mode
            }
            className="text-sm text-muted-foreground"
          >
            {state.retentionLimited
              ? labels.retentionLimited
              : state.coverageLimited
                ? labels.snapshotLimited
                : state.presenceLimited
                  ? labels.presenceUnavailable
                  : modeText}
          </p>
        </AutoTransition>
      </div>
      <div className="flex items-center justify-between gap-3 border-t pt-4 text-sm">
        <span className="text-muted-foreground">{labels.panelConnection}</span>
        <span className="inline-flex items-center gap-1">
          <RealtimeStatusDot status={state.status} pulse={false} />
          {realtimeStatusText(messages, state.status)}
        </span>
      </div>
    </div>
  );
}
