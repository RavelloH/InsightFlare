import { AutoTransition } from "@insightflare/ui/auto-transition";

export type RealtimeConnectionState =
  "connecting" | "connected" | "disconnected" | "failed";

export interface RealtimeStatusLabels {
  readonly connected: string;
  readonly connecting: string;
  readonly reconnecting: string;
  readonly failed: string;
}

export interface RealtimeStatusDotProps {
  readonly status: RealtimeConnectionState;
  readonly pulse?: boolean;
}

export function realtimeStatusLabel(
  labels: RealtimeStatusLabels,
  status: RealtimeConnectionState,
): string {
  if (status === "connected") return labels.connected;
  if (status === "connecting") return labels.connecting;
  if (status === "disconnected") return labels.reconnecting;
  return labels.failed;
}

export function RealtimeStatusDot({
  status,
  pulse = true,
}: RealtimeStatusDotProps) {
  return (
    <AutoTransition
      type="scale"
      duration={0.14}
      initial={false}
      className="relative inline-flex size-4 items-center justify-center"
    >
      {status === "connected" ? (
        <span
          key="connected"
          className="relative inline-flex size-4 items-center justify-center"
        >
          {pulse ? (
            <span className="absolute inline-flex size-3 rounded-full bg-success-indicator/70 motion-safe:animate-ping" />
          ) : null}
          <span className="inline-flex size-2 rounded-full bg-success-indicator" />
        </span>
      ) : status === "connecting" ? (
        <span
          key="connecting"
          className="relative inline-flex size-4 items-center justify-center"
        >
          <span className="inline-flex size-2 rounded-full bg-neutral-indicator motion-safe:animate-pulse" />
        </span>
      ) : status === "disconnected" ? (
        <span
          key="disconnected"
          className="relative inline-flex size-4 items-center justify-center"
        >
          {pulse ? (
            <span className="absolute inline-flex size-3 rounded-full bg-warning-indicator/70 motion-safe:animate-ping" />
          ) : null}
          <span className="inline-flex size-2 rounded-full bg-warning-indicator" />
        </span>
      ) : (
        <span
          key="failed"
          className="relative inline-flex size-4 items-center justify-center"
        >
          {pulse ? (
            <span className="absolute inline-flex size-3 rounded-full bg-danger-indicator/70 motion-safe:animate-ping" />
          ) : null}
          <span className="inline-flex size-2 rounded-full bg-danger-indicator" />
        </span>
      )}
    </AutoTransition>
  );
}
