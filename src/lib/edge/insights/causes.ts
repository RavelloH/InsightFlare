import { systemEventRegistry } from "@insightflare/sdk-core/registry";

import { createDatabaseRuntime } from "@/lib/db";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import { insightDayStartMs } from "@/lib/insights/calendar";
import {
  causeSplitDays,
  findInsightCause,
  type InsightCause,
} from "@/lib/insights/cause";
import type { InsightDay } from "@/lib/insights/day-summary";
import {
  type InsightEvidence,
  type InsightRecord,
  isLiveOnly,
} from "@/lib/insights/lifecycle";

import { readInsightSplits } from "./day-store";
import { LOCAL_HOST } from "./local-host";

const LEAST_EVENTS = 10;
const LEAST_PAGE_SHARE = 0.7;

/** The page that most events of one name happened on during a day. */
async function findEventPage(
  env: Env,
  { siteId, timeZone }: { siteId: string; timeZone: string },
  { name, day, window, value, expected }: InsightEvidence,
): Promise<InsightCause | null> {
  if (window !== "day" || value <= expected) return null;
  // An old event of one's own with the name of a system event is not counted.
  const system = systemEventRegistry.get(name);
  // The plus sign keeps SQLite from reading all events of that name.
  const { results } = await createDatabaseRuntime(env.DB).all<{
    host: string | null;
    page: string | null;
    amount: number;
  }>({
    sql: `SELECT visits.hostname AS host, visits.pathname AS page,
        COUNT(*) AS amount
      FROM events
      LEFT JOIN visits ON visits.site_pk = events.site_pk
        AND visits.visit_id = events.visit_id
      WHERE events.site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
        AND events.occurred_at >= ?2 AND events.occurred_at < ?3
        AND +events.event_name_id IN
          (SELECT id FROM event_names WHERE name = ?4
            ${system ? `AND id = ${system.id}` : ""})
      GROUP BY visits.hostname, visits.pathname`,
    bindings: [
      siteId,
      insightDayStartMs(day, timeZone),
      insightDayStartMs(day + 1, timeZone),
      name,
    ],
    tag: "insights.causes.event_pages",
  });
  let total = 0;
  const pages = new Map<string, number>();
  for (const { host, page, amount } of results) {
    if (host && LOCAL_HOST.test(host)) continue;
    total += amount;
    if (page) pages.set(page, (pages.get(page) ?? 0) + amount);
  }
  const [top] = [...pages].sort((left, right) => right[1] - left[1]);
  return top && total >= LEAST_EVENTS && top[1] >= LEAST_PAGE_SHARE * total
    ? {
        metric: "event",
        name,
        day,
        window,
        items: [],
        page: { name: top[0], value: top[1], total },
      }
    : null;
}

/**
 * Looks for what the leading signal of each insight came from, and puts it on
 * the record. Insights of days that were not read keep what they have.
 */
export async function explainInsights(
  env: Env,
  site: { readonly siteId: string; readonly timeZone: string },
  days: readonly InsightDay[],
  insights: readonly InsightRecord[],
): Promise<void> {
  const first = days[0]?.day;
  if (first === undefined) return;
  const explained = insights.filter(
    (insight) =>
      insight.status !== "trend" &&
      !isLiveOnly(insight) &&
      insight.signals[0]!.day >= first,
  );
  const splits = await readInsightSplits(env, site, [
    ...new Set(
      explained.flatMap(({ signals }) => causeSplitDays(days, signals[0]!)),
    ),
  ]);
  for (const insight of explained) {
    const lead = insight.signals[0]!;
    const cause =
      lead.metric === "event"
        ? await findEventPage(env, site, lead)
        : findInsightCause(days, splits, lead, (name) => LOCAL_HOST.test(name));
    if (cause) insight.cause = cause;
    else delete insight.cause;
  }
}
