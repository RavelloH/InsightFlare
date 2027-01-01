import { systemEventRegistry } from "@insightflare/sdk-core/registry";

import { DIRECT_REFERRER_FILTER_VALUE } from "@/components/dashboard/referrers/referrer-utils";
import { DETAIL_QUERY_PARAM } from "@/components/dashboard/site-pages/common/detail-query-param";
import {
  EMPTY_DASHBOARD_FILTER_DOCUMENT,
  serializeDashboardSearchParams,
  withDashboardFilterSearchParams,
} from "@/lib/dashboard/filter-state";
import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { FilterFieldId } from "@/lib/filter-contract";
import { insightDayStartMs } from "@/lib/insights/calendar";
import type { InsightMetric } from "@/lib/insights/detect";
import type { InsightEvidence } from "@/lib/insights/lifecycle";
import { HALF_HOUR_MS, HOUR_MS } from "@/lib/insights/live";

const FILTER_FIELDS: Partial<Record<InsightMetric, string>> = {
  source: "referrer.domain",
  page: "page.path",
  country: "geo.country",
  campaign: "utm.campaign",
  referrer: "referrer.domain",
};
/** The others are told by the overview. */
const SECTIONS: Partial<Record<InsightMetric, string>> = {
  event: "/events",
  goal: "/goals",
  unknownCountry: "/geo",
};
const WINDOW_DAYS = { day: 1, week: 7, month: 28, hours: 1 };

/** Where the numbers of a signal can be seen, and the time they are from. */
export function insightDataTarget(
  { metric, name, window, day, hours, at }: InsightEvidence,
  timeZone: string,
): { path: string; range: { from: number; to: number } } {
  const field = FILTER_FIELDS[metric];
  let params = new URLSearchParams();
  if (metric === "goal") params.set(DETAIL_QUERY_PARAM, name);
  else if (metric === "event")
    // Events that the tracker sends itself have an address of their own.
    params.set(
      DETAIL_QUERY_PARAM,
      systemEventRegistry.get(name) ? eventKey(name, true) : name,
    );
  else if (field)
    params = withDashboardFilterSearchParams(params, {
      ...EMPTY_DASHBOARD_FILTER_DOCUMENT,
      root: {
        kind: "condition",
        target: { kind: "field", field: field as FilterFieldId },
        operator: "eq",
        value: name || DIRECT_REFERRER_FILTER_VALUE,
      },
    });
  const query = serializeDashboardSearchParams(params);
  return {
    path: (SECTIONS[metric] ?? "") + (query ? `?${query}` : ""),
    // The last hours may have begun on the day before. They are full half
    // hours, so they ended up to one before they were looked at.
    range:
      window === "hours" && hours && at
        ? { from: at - hours * HOUR_MS - HALF_HOUR_MS, to: at }
        : {
            from: insightDayStartMs(day - WINDOW_DAYS[window] + 1, timeZone),
            to: insightDayStartMs(day + 1, timeZone),
          },
  };
}
