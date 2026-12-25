// Events a plugin finds by itself: tied to the visit, and limited so that a
// page stuck in a loop cannot flood the reports.
import type { CollectProperties } from "@insightflare/sdk-core/collect-batch-v1";
import { capture, identityOf, off, S, settle, type Visit } from "../kernel";

const counts: Record<string, [view: string, sent: number] | undefined> = {};

/** The visit, or without one the address. */
export const viewOf = (visit?: Visit | null) => visit?.id_ ?? location.href;

export function record(
  feature: string,
  name: string,
  properties: object,
  visit?: Visit | null,
  at = Date.now(),
  max = 50,
) {
  settle();
  if (visit === undefined) visit = S.visit_;
  if (off(feature)) return false;
  const view = viewOf(visit);
  let count = counts[feature];
  if (count?.[0] != view) counts[feature] = count = [view, 0];
  if (
    count![1] >= max ||
    !capture(
      {
        kind: "event",
        name,
        // Events of the site itself: the collector has to know who found them.
        bridge: (name[0] == "#" ? undefined : feature) as "dataLayer",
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
