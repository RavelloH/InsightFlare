import type { RealtimeEvent } from "./types";
import { resolveRealtimeEventKind } from "./types";

export const REALTIME_ACTIVE_WINDOW_MS = 5 * 60 * 1000;

/**
 * Single presence rule shared by the channel counter and detailed views.
 * Feed events newest first. The first eligible record per visitor decides:
 * a leave consumes the visitor, hidden visits are skipped, and older
 * visibility records cannot override a newer one.
 */
export function createPresenceScanner(now: number) {
  const cutoff = now - REALTIME_ACTIVE_WINDOW_MS;
  const seenVisitors = new Set<string>();
  const latestVisitVisibility = new Map<string, "hidden" | "visible">();
  const active: RealtimeEvent[] = [];
  return {
    active,
    /** Returns false once the event is older than the active window. */
    accept(event: RealtimeEvent): boolean {
      if (event.eventAt < cutoff) return false;
      const kind = resolveRealtimeEventKind(event);
      if (kind === "visibility") {
        if (event.visitId && !latestVisitVisibility.has(event.visitId)) {
          latestVisitVisibility.set(
            event.visitId,
            event.visibilityState === "visible" ? "visible" : "hidden",
          );
        }
        return true;
      }
      if (kind === "identify") return true;
      if (
        !event.visitorId ||
        event.status === "hidden_pending" ||
        latestVisitVisibility.get(event.visitId) === "hidden" ||
        seenVisitors.has(event.visitorId)
      )
        return true;
      seenVisitors.add(event.visitorId);
      if (kind !== "leave") active.push(event);
      return true;
    },
  };
}
