import { eventKey } from "@/lib/edge/analytics/contract/event-identity";

/** Exact registered identities accepted by the dashboard's dedicated report links. */
export const FORM_START_EVENT_KEY = eventKey("#form_start", true);
export const FORM_SUBMIT_EVENT_KEY = eventKey("#form_submit", true);
export const CLIPBOARD_EVENT_KEY = eventKey("#copy", true);
export function isFormReportKey(identity: string) {
  return (
    identity === FORM_START_EVENT_KEY || identity === FORM_SUBMIT_EVENT_KEY
  );
}
export function isObservationReportKey(identity: string) {
  return isFormReportKey(identity) || identity === CLIPBOARD_EVENT_KEY;
}
