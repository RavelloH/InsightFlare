import { GROWING_PRESETS } from "@/lib/realtime/report-window";
import type { RealtimeConnectionState } from "@/lib/realtime/types";

/** Site sections whose reports overlay live activity on the ordinary query. */
const LIVE_REPORT_SECTIONS = new Set(["", "geo"]);

export type LiveDashboardState =
  | { status: "live" }
  | {
      status: "off";
      reason: "unsupported" | "filtered" | "comparison" | "range";
    }
  | {
      status: "pending";
      reason: "connecting" | "reconnecting" | "failed" | "busy";
    };

export interface LiveDashboardInput {
  /** The realtime page itself. */
  native: boolean;
  /** A report on this page currently overlays live activity. */
  live: boolean;
  section: string | null;
  filtered: boolean;
  comparison: boolean;
  preset: string;
  connection: RealtimeConnectionState;
  hasConnected: boolean;
  /** Local coverage or retention budget prevents exact live statistics. */
  limited: boolean;
}

/** Section of a site URL below its base, or null outside the site. */
export function resolveSiteSection(
  pathname: string,
  siteBase: string | undefined,
): string | null {
  if (!siteBase) return null;
  if (pathname === siteBase || pathname === `${siteBase}/`) return "";
  if (!pathname.startsWith(`${siteBase}/`)) return null;
  return pathname.slice(siteBase.length + 1).split("/")[0] ?? "";
}

function connectionState(
  input: LiveDashboardInput,
): Extract<LiveDashboardState, { status: "pending" }> | null {
  if (input.connection === "failed")
    return { status: "pending", reason: "failed" };
  if (input.connection === "connected") return null;
  return {
    status: "pending",
    reason: input.hasConnected ? "reconnecting" : "connecting",
  };
}

/** One user-facing state; reasons follow the order a user can act on them. */
export function resolveLiveDashboardState(
  input: LiveDashboardInput,
): LiveDashboardState {
  if (input.native) return connectionState(input) ?? { status: "live" };
  if (input.live) return { status: "live" };
  if (input.section === null || !LIVE_REPORT_SECTIONS.has(input.section))
    return { status: "off", reason: "unsupported" };
  if (input.filtered) return { status: "off", reason: "filtered" };
  if (input.comparison) return { status: "off", reason: "comparison" };
  if (!(GROWING_PRESETS as readonly string[]).includes(input.preset))
    return { status: "off", reason: "range" };
  const pending = connectionState(input);
  if (pending) return pending;
  if (input.limited) return { status: "pending", reason: "busy" };
  return { status: "pending", reason: "connecting" };
}
