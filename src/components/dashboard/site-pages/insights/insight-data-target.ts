import { systemEventRegistry } from "@insightflare/sdk-core/registry";

import { DIRECT_REFERRER_FILTER_VALUE } from "@/components/dashboard/referrers/referrer-utils";
import { DETAIL_QUERY_PARAM } from "@/components/dashboard/site-pages/common/detail-query-param";
import {
  EMPTY_DASHBOARD_FILTER_DOCUMENT,
  serializeDashboardSearchParams,
  withDashboardFilterSearchParams,
} from "@/lib/dashboard/filter-state";
import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { FilterCondition, FilterFieldId } from "@/lib/filter-contract";
import { insightDayStartMs } from "@/lib/insights/calendar";
import type { InsightCauseView } from "@/lib/insights/cause";
import type { InsightMetric } from "@/lib/insights/detect";
import type { InsightEvidence } from "@/lib/insights/lifecycle";
import { halfHourEnd, HOUR_MS } from "@/lib/insights/live";
import { isPerfMetric } from "@/lib/insights/performance";

const FILTER_FIELDS: Partial<Record<InsightMetric, string>> = {
  source: "referrer.domain",
  page: "page.path",
  country: "geo.country",
  campaign: "utm.campaign",
  referrer: "referrer.domain",
  engagement: "referrer.domain",
  ai: "traffic.channel",
  lcp: "page.path",
  inp: "page.path",
  ttfb: "page.path",
  cls: "page.path",
};
/** The others are told by the overview. */
const SECTIONS: Partial<Record<InsightMetric, string>> = {
  event: "/events",
  goal: "/goals",
  revenue: "/revenue",
  unknownCountry: "/geo",
  lcp: "/performance",
  inp: "/performance",
  ttfb: "/performance",
  cls: "/performance",
};
const WINDOW_DAYS = { day: 1, week: 7, month: 28, hours: 1 };

export type InsightViewSignal = InsightEvidence & {
  /** All hosts of a source site; `name` is the one with the most visits. */
  readonly hosts?: readonly string[];
  /** A cause of the change, to be seen together with it. */
  readonly also?: InsightCauseView;
};

/** A spike was counted up to a half hour; a silence lasts up to now. */
function lastHours(
  metric: InsightMetric,
  hours: number,
  at: number,
  timeZone: string,
) {
  const to = metric === "stopped" ? at : halfHourEnd(at, timeZone);
  return { from: to - hours * HOUR_MS, to };
}

const condition = (field: string, name: string): FilterCondition => ({
  kind: "condition",
  target: { kind: "field", field: field as FilterFieldId },
  operator: "eq",
  value: name || DIRECT_REFERRER_FILTER_VALUE,
});

/** Where the numbers of a signal can be seen, and the time they are from. */
export function insightDataTarget(
  { metric, name, hosts, also, window, day, hours, at }: InsightViewSignal,
  timeZone: string,
): { path: string; range: { from: number; to: number } } {
  const field = FILTER_FIELDS[metric];
  let params = new URLSearchParams();
  // Only the first page of a session has its referrer.
  if (metric === "engagement") params.set("scope", "session");
  if (metric === "revenue") params.set("currency", name);
  else if (metric === "goal") params.set(DETAIL_QUERY_PARAM, name);
  else if (metric === "event")
    // Events that the tracker sends itself have an address of their own.
    params.set(
      DETAIL_QUERY_PARAM,
      systemEventRegistry.get(name) ? eventKey(name, true) : name,
    );

  const conditions: FilterCondition[] = [];
  // Without a name, the speed of the whole site is meant.
  if (field && (name || !isPerfMetric(metric)))
    conditions.push(
      hosts && hosts.length > 1
        ? { ...condition(field, name), operator: "in", value: [...hosts] }
        : condition(field, name),
    );
  if (also) conditions.push(condition(FILTER_FIELDS[also.metric]!, also.name));
  if (conditions.length > 0) {
    // Only the first page of a session has its referrer.
    if (
      also &&
      conditions.length > 1 &&
      [metric, also.metric].includes("source")
    )
      params.set("scope", "session");
    params = withDashboardFilterSearchParams(params, {
      ...EMPTY_DASHBOARD_FILTER_DOCUMENT,
      root:
        conditions.length > 1
          ? { kind: "and", children: conditions }
          : conditions[0]!,
    });
  }
  const query = serializeDashboardSearchParams(params);
  return {
    path: (SECTIONS[metric] ?? "") + (query ? `?${query}` : ""),
    range:
      window === "hours" && hours && at
        ? lastHours(metric, hours, at, timeZone)
        : {
            from: insightDayStartMs(day - WINDOW_DAYS[window] + 1, timeZone),
            to: insightDayStartMs(day + 1, timeZone),
          },
  };
}
