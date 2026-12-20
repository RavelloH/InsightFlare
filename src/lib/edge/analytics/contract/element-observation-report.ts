import {
  ELEMENT_CLICK,
  ELEMENT_IMPRESSION,
} from "@/lib/events/element-observations";

import { eventKey } from "./event-identity";

export const ELEMENT_CLICK_KEY = eventKey(ELEMENT_CLICK, true);
export const ELEMENT_IMPRESSION_KEY = eventKey(ELEMENT_IMPRESSION, true);

export function isElementObservationKey(key: string): boolean {
  return key === ELEMENT_CLICK_KEY || key === ELEMENT_IMPRESSION_KEY;
}

/** These observations only share a Visit when existing tracking provided one.
 * Incomplete pairing cannot establish that the denominators are comparable. */
export const ELEMENT_PAIRED_VIEW_CTR = {
  status: "unavailable",
  reason: "no_shared_eligible_view_identity",
} as const;
