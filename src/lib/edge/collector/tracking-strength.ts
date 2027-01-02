import type { TrackerClientPayload } from "@/lib/edge/types";
import { euPresence } from "@/lib/eu-presence";
import type { TrackingStrength } from "@/lib/site-settings";

/**
 * Whether a visitor may keep an ID for longer than a day. The script and the
 * collector both ask here, because a page can send an ID that an earlier
 * script stored:
 * - strong: always, also in the EU;
 * - smart: only when the visitor is known to be outside the EU;
 * - weak: never.
 */
export function allowsPersistentVisitorId(
  trackingStrength: TrackingStrength,
  request: Request,
): boolean {
  if (trackingStrength !== "smart") return trackingStrength === "strong";
  return euPresence((request as { cf?: unknown }).cf) === "outside";
}

/** Without a visitor ID, ingest derives one from IP, UA and the daily salt. */
export function applyTrackingStrength(
  payload: TrackerClientPayload,
  trackingStrength: TrackingStrength,
  request: Request,
): TrackerClientPayload {
  return payload.visitorId &&
    !allowsPersistentVisitorId(trackingStrength, request)
    ? { ...payload, visitorId: "" }
    : payload;
}
