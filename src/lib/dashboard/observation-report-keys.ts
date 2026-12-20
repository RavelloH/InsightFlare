import {
  eventKey,
  FORM_FIELD_EVENT_KEY,
} from "@/lib/edge/analytics/contract/event-identity";
import { supplementalReportKind } from "@/lib/edge/analytics/contract/supplemental-event-report";

/** Exact registered identities accepted by the dashboard's dedicated report links. */
export { FORM_FIELD_EVENT_KEY };
export const FORM_START_EVENT_KEY = eventKey("#form_start", true);
export const FORM_SUBMIT_EVENT_KEY = eventKey("#form_submit", true);
export const CLIPBOARD_EVENT_KEY = eventKey("#copy", true);
export function isFormReportKey(identity: string) {
  return (
    identity === FORM_START_EVENT_KEY || identity === FORM_SUBMIT_EVENT_KEY
  );
}
export function isObservationReportKey(identity: string) {
  return (
    isFormReportKey(identity) ||
    identity === CLIPBOARD_EVENT_KEY ||
    identity === FORM_FIELD_EVENT_KEY ||
    supplementalReportKind(identity) !== undefined
  );
}
