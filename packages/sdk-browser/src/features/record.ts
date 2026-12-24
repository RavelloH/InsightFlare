// Events a plugin finds by itself: tied to the visit, and limited so that a
// page stuck in a loop cannot flood the reports.
import type { CollectProperties } from "@insightflare/sdk-core/collect-batch-v1";
import { capture, identityOf, off, S, settle, type Visit } from "../kernel";

const MAX_PER_VISIT = 50;
const counts: Record<string, [view: string, sent: number] | undefined> = {};

/** The visit, or without one the address. */
export const viewOf = (visit?: Visit | null) => visit?.id_ ?? location.href;

export function record(
  feature: string,
  name: string,
  properties: Record<string, string | number | boolean | undefined>,
  visit?: Visit | null,
  at = Date.now(),
) {
  settle();
  if (visit === undefined) visit = S.visit_;
  if (off(feature)) return false;
  const view = viewOf(visit);
  let count = counts[feature];
  if (count?.[0] != view) counts[feature] = count = [view, 0];
  if (
    count![1] >= MAX_PER_VISIT ||
    !capture(
      {
        kind: "event",
        name,
        identity: identityOf(visit),
        // Fields without a value are left out of the record.
        properties: properties as CollectProperties,
      },
      visit,
      at,
    )
  )
    return false;
  count![1]++;
  return true;
}
