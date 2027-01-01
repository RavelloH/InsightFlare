import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";
import { SYSTEM_EVENTS } from "@insightflare/sdk-core/registry";

import {
  buildTrafficChannelSqlExpression,
  isAiAssistantVisit,
  isPaymentReferrer,
} from "@/lib/analytics/traffic-channel-rules";
import {
  compileD1Mutation,
  createDatabaseRuntime,
  excluded,
  insert,
  onConflictDoUpdate,
  param,
  schema,
} from "@/lib/db";
import {
  EMPTY_FILTER_DOCUMENT,
  parseGoalFilter,
  prepareScopedQuery,
  queryWindowToTime,
} from "@/lib/edge/analytics/contract";
import {
  estimateGoalSummaryQueries,
  queryGoalSummariesFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/goal-summary";
import { queryGoalDefinitionsPage } from "@/lib/edge/analytics/providers/d1/internal/goals";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import type { SubrequestBudget } from "@/lib/edge/scheduled-tasks/subrequest-budget";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import { parseFilterDsl } from "@/lib/filter-contract";
import { analyticsFilterRegistry } from "@/lib/filter-contract/filter-registry";
import { insightDayAt, insightDayStartMs } from "@/lib/insights/calendar";
import { CAUSE_DAYS_READ } from "@/lib/insights/cause";
import {
  INSIGHT_DAY_VERSION,
  INSIGHT_SPLIT_PAIRS,
  type InsightCounts,
  type InsightDay,
  type InsightDaySummary,
  type InsightGoalCounts,
  type InsightLandings,
  type InsightSplits,
  MAX_INSIGHT_NAMES,
  MAX_SPLIT_NAMES,
  MAX_SPLIT_PARTS,
} from "@/lib/insights/day-summary";
import {
  HALF_HOUR_MS,
  LIVE_DAYS_READ,
  type LiveDay,
  WINDOW_LOOKBACK_MS,
  WindowCounter,
} from "@/lib/insights/live";
import {
  type InsightPerf,
  PERF_DAYS_READ,
  PerfCounter,
} from "@/lib/insights/performance";

import { IS_LOCAL_HOST_SQL, LOCAL_HOST } from "./local-host";
import { type SplitVisit, splitVisits } from "./splits";

/** Days that are counted together; more would make one request too large. */
export const INSIGHT_DAY_CHUNK = 7;
/** Fixed D1 calls per buildInsightDays chunk (goal definitions + batch upsert). */
const CHUNK_FIXED_SUBREQUESTS = 2;

/**
 * Maximum number of days that can be built in one chunk within the remaining
 * active subrequest budget (clamped to `INSIGHT_DAY_CHUNK`, or `0` when even
 * one day would exceed the remaining active budget).
 */
export function insightDayChunkSize(
  remainingSubrequests: number | undefined,
  hasGoals = false,
  goalCallsPerDay?: number,
  observedPerDay?: number,
): number {
  if (remainingSubrequests === undefined) return INSIGHT_DAY_CHUNK;
  const goalCalls = hasGoals ? Math.max(1, goalCallsPerDay ?? 1) : 0;
  const perDay = Math.max(2 + goalCalls, observedPerDay ?? 0);
  const available = remainingSubrequests - CHUNK_FIXED_SUBREQUESTS;
  if (available < perDay) return 0;
  return Math.min(INSIGHT_DAY_CHUNK, Math.floor(available / perDay));
}
/** More goals than this are not checked for insights. */
export const MAX_INSIGHT_GOALS = 20;
const MAX_CLIENTS = 100;
const MAX_LOCAL_HOSTS = 20;
/** Longer than this and a visit did more than arrive. */
const ENGAGED_MS = 10_000;
/** Days that are counted again for what new sources are found in. */
const ENGAGED_DAYS_READ = 35;
/** Days that are counted again for what revenue is usually. */
const REVENUE_DAYS_READ = 63;
/** Days that are counted again for what long trends compare. */
const TREND_DAYS_READ = 56;

/** Goals read the visits and events of a day again, several times over. */
const GOAL_ROWS_PER_ROW = 6;

const VISITS_PER_PAGE = 5_000;
interface VisitRow {
  readonly at: number;
  readonly id: number;
  readonly visitor: string;
  readonly session: string;
  readonly durationMs: number;
  readonly host: string;
  readonly page: string;
  readonly referrer: string;
  readonly country: string;
  readonly campaign: string;
  readonly utmSource: string;
  readonly utmMedium: string;
  readonly query: string;
  readonly browser: string;
  readonly os: string;
  readonly timeZone: string;
  readonly device: string;
  readonly lcp: number | null;
  readonly inp: number | null;
  readonly ttfb: number | null;
  readonly cls: number | null;
}
/**
 * The visits are counted here instead of in SQL: D1 also bills the rows that
 * a statement sorts or reads again from its own intermediate results, which
 * came to 34 times as many as there are visits.
 */
const VISITS_SQL = `
SELECT started_at AS at, rowid AS id, visitor_id AS visitor,
  session_id AS session, COALESCE(duration_ms, 0) AS durationMs,
  COALESCE(hostname, '') AS host, COALESCE(pathname, '') AS page,
  COALESCE(referrer_host, '') AS referrer, COALESCE(country, '') AS country,
  COALESCE(utm_campaign, '') AS campaign,
  COALESCE(utm_source, '') AS utmSource, COALESCE(utm_medium, '') AS utmMedium,
  CASE WHEN instr(LOWER(query_string), 'id=') > 0 THEN query_string
    ELSE '' END AS query,
  COALESCE(browser, '') AS browser,
  COALESCE(os, '') AS os, COALESCE(timezone, '') AS timeZone,
  COALESCE(device_type, '') AS device, perf_lcp_ms AS lcp,
  perf_inp_ms AS inp, perf_ttfb_ms AS ttfb, perf_cls AS cls
FROM visits
WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
  AND started_at >= ?2 AND started_at < ?4
  AND (started_at > ?2 OR rowid > ?3)
ORDER BY started_at, rowid LIMIT ${VISITS_PER_PAGE}`;

const SYSTEM_NAMES_SQL = SYSTEM_EVENTS.map(({ name }) => `'${name}'`).join();

/**
 * Events sent by a server have no visit and always count. The plus sign keeps
 * SQLite from reading all events of the site in the order of their names.
 */
const eventsSql = (hasLocalHosts: boolean) => `
SELECT json_group_object(name, amount) AS event FROM (
  SELECT names.name AS name, SUM(counted.amount) AS amount
  FROM (
    SELECT event_name_id, COUNT(*) AS amount FROM events
    WHERE events.site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
      AND events.occurred_at >= ?2 AND events.occurred_at < ?3
      ${
        hasLocalHosts
          ? `AND NOT EXISTS (SELECT 1 FROM visits
        WHERE visits.site_pk = events.site_pk
          AND visits.visit_id = events.visit_id
          AND visits.hostname IN (SELECT value FROM json_each(?4)))`
          : ""
      }
    GROUP BY +event_name_id
  ) AS counted
  CROSS JOIN event_names AS names ON names.id = counted.event_name_id
  -- An old event of one's own may bear the name of a system event.
  WHERE counted.event_name_id < 0 OR names.name NOT IN (${SYSTEM_NAMES_SQL})
  GROUP BY names.name ORDER BY amount DESC, names.name LIMIT ${MAX_INSIGHT_NAMES}
)`;

/** Purchases are confirmed by a server; TOTAL cannot overflow. */
const REVENUE_SQL = `
SELECT json_extract(properties_json, '$.currency') AS currency,
  COUNT(*) AS orders, TOTAL(purchase_amount_minor_gen) AS amount
FROM events
WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
  AND event_name_id = ${SYSTEM_EVENT_IDS["@purchase"]}
  AND occurred_at >= ?2 AND occurred_at < ?3
GROUP BY 1`;

/** Different visitors by name. */
class VisitorCounter {
  private readonly visitors = new Map<string, Set<string>>();

  add(name: string, visitor: string) {
    const known = this.visitors.get(name);
    if (known) known.add(visitor);
    else this.visitors.set(name, new Set([visitor]));
  }

  top(limit: number, isLeftOut?: (name: string) => boolean): InsightCounts {
    return Object.fromEntries(
      [...this.visitors]
        .filter(([name]) => !isLeftOut?.(name))
        .map(([name, visitors]) => [name, visitors.size] as const)
        .sort(
          ([leftName, left], [rightName, right]) =>
            right - left || (leftName < rightName ? -1 : 1),
        )
        .slice(0, limit),
    );
  }
}

function isElsewhereReferrer(
  hosts: ReadonlySet<string>,
): (host: string) => boolean {
  const bare = (host: string) => host.replace(/^www\./u, "");
  const own = [...hosts].map(bare);
  return (host: string) =>
    host !== "" &&
    !LOCAL_HOST.test(host) &&
    !isPaymentReferrer(host) &&
    !own.some((other) => {
      const name = bare(host);
      return (
        name === other ||
        name.endsWith(`.${other}`) ||
        other.endsWith(`.${name}`)
      );
    });
}

/**
 * Sessions by the host they came from elsewhere, and of those the ones that did
 * more than arrive.
 */
function countLandings(
  sessions: ReadonlyMap<string, number>,
  durations: ReadonlyMap<string, number>,
  referrers: ReadonlyMap<string, string>,
  hosts: ReadonlySet<string>,
): { engaged: InsightCounts; landed: InsightLandings } {
  const isElsewhere = isElsewhereReferrer(hosts);
  const counts = new Map<string, [number, number]>();
  for (const [session, pages] of sessions) {
    const host = referrers.get(session)!;
    if (!isElsewhere(host)) continue;
    const count = counts.get(host) ?? [0, 0];
    count[0] += 1;
    if (pages >= 2 || durations.get(session)! >= ENGAGED_MS) count[1] += 1;
    counts.set(host, count);
  }
  const largest = (of: 0 | 1) =>
    [...counts]
      .filter(([, count]) => count[of] > 0)
      .sort(
        ([leftHost, left], [rightHost, right]) =>
          right[of] - left[of] ||
          (leftHost < rightHost ? -1 : leftHost > rightHost ? 1 : 0),
      )
      .slice(0, MAX_INSIGHT_NAMES);
  return {
    engaged: Object.fromEntries(
      largest(1).map(([host, [, engaged]]) => [host, engaged]),
    ),
    landed: Object.fromEntries(largest(0)),
  };
}

interface CountedDay {
  readonly summary: InsightDaySummary;
  readonly localHosts: string[];
  readonly rowsRead: number;
}

interface CountDayBudgetOptions {
  readonly shouldStop?: ScheduledTaskContext["shouldStop"];
  readonly subrequestBudget?: SubrequestBudget;
  /** True when earlier days in the chunk are already complete and flushable. */
  readonly canYieldForNextRun?: boolean;
  /** Minimum active subrequests to reserve for finishing this day + flush. */
  readonly minRemainingForFinish?: number;
}

const NOT_LOCAL_HOST_SQL = `(hostname IS NULL OR NOT ${IS_LOCAL_HOST_SQL})`;
const LOCAL_HOST_ONLY_SQL = `(hostname IS NOT NULL AND ${IS_LOCAL_HOST_SQL})`;
const SITE_PK_PARAM1_SQL =
  "(SELECT site_pk FROM site_identities WHERE site_id = ?1)";
const PERF_BUCKET = Math.log(1.08);
const PERF_MAX_PAGES = 10;
const PERF_MAX_CELLS = 16;
const PERF_OTHER_CELL = '["","",""]';
const PERF_SCOPES_CTE = `
  pv AS (
    SELECT
      visitor_id,
      COALESCE(pathname, '') AS page,
      json_array(
        COALESCE(country, ''),
        COALESCE(browser, ''),
        COALESCE(device_type, '')
      ) AS cell,
      CASE WHEN perf_lcp_ms >= 0 THEN perf_lcp_ms END AS lcp,
      CASE WHEN perf_inp_ms >= 0 THEN perf_inp_ms END AS inp,
      CASE WHEN perf_ttfb_ms >= 0 THEN perf_ttfb_ms END AS ttfb,
      CASE WHEN perf_cls >= 0 THEN perf_cls END AS cls,
      (CASE WHEN perf_lcp_ms >= 0 THEN 1 ELSE 0 END)
        + (CASE WHEN perf_inp_ms >= 0 THEN 1 ELSE 0 END)
        + (CASE WHEN perf_ttfb_ms >= 0 THEN 1 ELSE 0 END)
        + (CASE WHEN perf_cls >= 0 THEN 1 ELSE 0 END) AS samples
    FROM visits
    WHERE site_pk = ${SITE_PK_PARAM1_SQL}
      AND started_at >= ?2 AND started_at < ?3
      AND ${NOT_LOCAL_HOST_SQL}
      AND (perf_lcp_ms >= 0 OR perf_inp_ms >= 0 OR perf_ttfb_ms >= 0 OR perf_cls >= 0)
  ),
  top_pages AS (
    SELECT page AS scope
    FROM pv
    WHERE page <> ''
    GROUP BY page
    ORDER BY SUM(samples) DESC, page
    LIMIT ${PERF_MAX_PAGES}
  ),
  scoped AS (
    SELECT '' AS scope, visitor_id, cell, lcp, inp, ttfb, cls, samples FROM pv
    UNION ALL
    SELECT pv.page AS scope, pv.visitor_id, pv.cell, pv.lcp, pv.inp, pv.ttfb, pv.cls, pv.samples
    FROM pv
    JOIN top_pages tp ON tp.scope = pv.page
  )`;
const SPLIT_DAY_VISITS_CTE = `
  own_hosts AS (
    SELECT DISTINCT COALESCE(hostname, '') AS host
    FROM visits
    WHERE site_pk = ${SITE_PK_PARAM1_SQL}
      AND started_at >= ?2 AND started_at < ?4
      AND ${NOT_LOCAL_HOST_SQL}
  ),
  session_visits AS (
    SELECT
      visitor_id,
      started_at,
      FIRST_VALUE(COALESCE(referrer_host, '')) OVER (
        PARTITION BY session_id ORDER BY started_at, rowid
      ) AS first_referrer,
      COALESCE(pathname, '') AS page,
      COALESCE(country, '') AS country,
      COALESCE(utm_campaign, '') AS campaign
    FROM visits
    WHERE site_pk = ${SITE_PK_PARAM1_SQL}
      AND started_at >= ?3 AND started_at < ?4
      AND ${NOT_LOCAL_HOST_SQL}
  ),
  dv AS (
    SELECT
      visitor_id,
      CASE
        WHEN first_referrer <> '' AND first_referrer IN (SELECT host FROM own_hosts)
        THEN '' ELSE first_referrer
      END AS source,
      page,
      country,
      campaign
    FROM session_visits
    WHERE started_at >= ?2
  )`;

function splitPairSql(
  ofCol: (typeof INSIGHT_SPLIT_PAIRS)[number][0],
  byCol: (typeof INSIGHT_SPLIT_PAIRS)[number][1],
): string {
  return `WITH ${SPLIT_DAY_VISITS_CTE},
  top_of AS (
    SELECT ${ofCol} AS of_name, COUNT(DISTINCT visitor_id) AS total
    FROM dv
    ${ofCol === "campaign" ? "WHERE campaign <> ''" : ""}
    GROUP BY 1 ORDER BY total DESC, of_name LIMIT ${MAX_SPLIT_NAMES}
  ),
  paired AS (
    SELECT dv.${ofCol} AS of_name, dv.${byCol} AS by_name,
      COUNT(DISTINCT dv.visitor_id) AS amount
    FROM dv
    JOIN top_of ON top_of.of_name = dv.${ofCol}
    GROUP BY 1, 2
  ),
  ranked AS (
    SELECT of_name, by_name, amount,
      ROW_NUMBER() OVER (PARTITION BY of_name ORDER BY amount DESC, by_name) AS rn
    FROM paired
  )
  SELECT of_name AS ofName, by_name AS byName, amount
  FROM ranked WHERE rn <= ${MAX_SPLIT_PARTS}
  ORDER BY of_name, amount DESC, by_name`;
}

/**
 * Bounded SQL fact aggregation fallback for a single day whose visit pagination
 * would exceed the per-invocation subrequest budget. Executes all visit
 * aggregates in one `database.batch()` call plus one `eventsSql` query (2 D1
 * calls total regardless of visit count) with exact parity to `countDay`.
 */
export async function countDayBySqlBatch(
  env: Env,
  siteId: string,
  timeZone: string,
  day: number,
  priorRowsRead = 0,
): Promise<CountedDay> {
  const database = createDatabaseRuntime(env.DB);
  const startMs = insightDayStartMs(day, timeZone);
  const endMs = insightDayStartMs(day + 1, timeZone);
  const lookbackStartMs = startMs - WINDOW_LOOKBACK_MS;
  const slots = Math.ceil((endMs - startMs) / HALF_HOUR_MS);

  const batchResults = await database.batch([
    {
      sql: `SELECT
          COUNT(DISTINCT visitor_id) AS visitors,
          COUNT(*) AS visits,
          COUNT(DISTINCT session_id) AS sessions,
          COALESCE(SUM(CASE WHEN COALESCE(duration_ms, 0) > 0 THEN duration_ms ELSE 0 END), 0) AS durationMs
        FROM visits
        WHERE site_pk = ${SITE_PK_PARAM1_SQL}
          AND started_at >= ?2 AND started_at < ?3
          AND ${NOT_LOCAL_HOST_SQL}`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_totals",
    },
    {
      sql: `SELECT COUNT(*) AS bounces FROM (
          SELECT session_id FROM visits
          WHERE site_pk = ${SITE_PK_PARAM1_SQL}
            AND started_at >= ?2 AND started_at < ?3
            AND ${NOT_LOCAL_HOST_SQL}
          GROUP BY session_id HAVING COUNT(*) = 1
        )`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_bounces",
    },
    {
      sql: `SELECT DISTINCT hostname AS host FROM visits
        WHERE site_pk = ${SITE_PK_PARAM1_SQL}
          AND started_at >= ?2 AND started_at < ?3
          AND ${LOCAL_HOST_ONLY_SQL}
        ORDER BY host`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_local_hosts",
    },
    {
      sql: `SELECT COALESCE(referrer_host, '') AS name, COUNT(DISTINCT visitor_id) AS amount
        FROM visits
        WHERE site_pk = ${SITE_PK_PARAM1_SQL}
          AND started_at >= ?2 AND started_at < ?3
          AND ${NOT_LOCAL_HOST_SQL}
          AND (COALESCE(referrer_host, '') = ''
            OR COALESCE(referrer_host, '') NOT IN (
              SELECT DISTINCT COALESCE(hostname, '') FROM visits
              WHERE site_pk = ${SITE_PK_PARAM1_SQL}
                AND started_at >= ?2 AND started_at < ?3
                AND ${NOT_LOCAL_HOST_SQL}
            ))
        GROUP BY 1 ORDER BY amount DESC, name LIMIT ${MAX_INSIGHT_NAMES}`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_sources",
    },
    {
      sql: `SELECT COALESCE(pathname, '') AS name, COUNT(DISTINCT visitor_id) AS amount
        FROM visits
        WHERE site_pk = ${SITE_PK_PARAM1_SQL}
          AND started_at >= ?2 AND started_at < ?3
          AND ${NOT_LOCAL_HOST_SQL}
        GROUP BY 1 ORDER BY amount DESC, name LIMIT ${MAX_INSIGHT_NAMES}`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_pages",
    },
    {
      sql: `SELECT COALESCE(country, '') AS name, COUNT(DISTINCT visitor_id) AS amount
        FROM visits
        WHERE site_pk = ${SITE_PK_PARAM1_SQL}
          AND started_at >= ?2 AND started_at < ?3
          AND ${NOT_LOCAL_HOST_SQL}
        GROUP BY 1 ORDER BY amount DESC, name LIMIT ${MAX_INSIGHT_NAMES}`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_countries",
    },
    {
      sql: `SELECT utm_campaign AS name, COUNT(DISTINCT visitor_id) AS amount
        FROM visits
        WHERE site_pk = ${SITE_PK_PARAM1_SQL}
          AND started_at >= ?2 AND started_at < ?3
          AND ${NOT_LOCAL_HOST_SQL}
          AND utm_campaign IS NOT NULL AND utm_campaign <> ''
        GROUP BY 1 ORDER BY amount DESC, name LIMIT ${MAX_INSIGHT_NAMES}`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_campaigns",
    },
    {
      sql: `SELECT json_array(
            COALESCE(browser, ''),
            COALESCE(os, ''),
            COALESCE(country, ''),
            COALESCE(timezone, '')
          ) AS name,
          COUNT(DISTINCT visitor_id) AS amount
        FROM visits
        WHERE site_pk = ${SITE_PK_PARAM1_SQL}
          AND started_at >= ?2 AND started_at < ?3
          AND ${NOT_LOCAL_HOST_SQL}
        GROUP BY 1 ORDER BY amount DESC, name LIMIT ${MAX_CLIENTS}`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_clients",
    },
    {
      sql: `SELECT
          MIN(started_at) AS first,
          MAX(started_at) AS last,
          COALESCE(MAX(next_at - started_at), 0) AS gap
        FROM (
          SELECT started_at, LEAD(started_at) OVER (ORDER BY started_at, rowid) AS next_at
          FROM visits
          WHERE site_pk = ${SITE_PK_PARAM1_SQL}
            AND started_at >= ?2 AND started_at < ?3
            AND ${NOT_LOCAL_HOST_SQL}
        )`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_window_bounds",
    },
    {
      sql: `WITH vs AS (
          SELECT DISTINCT
            CAST(
              ((started_at - ?2) - CASE
                WHEN started_at < ?2 AND (started_at - ?2) % ${HALF_HOUR_MS} != 0
                THEN ${HALF_HOUR_MS} ELSE 0 END) / ${HALF_HOUR_MS}
              AS INTEGER
            ) AS slot,
            visitor_id
          FROM visits
          WHERE site_pk = ${SITE_PK_PARAM1_SQL}
            AND started_at >= ?3 AND started_at < ?4
            AND ${NOT_LOCAL_HOST_SQL}
        ),
        ordered AS (
          SELECT slot, LAG(slot) OVER (PARTITION BY visitor_id ORDER BY slot) AS prevSlot
          FROM vs
        )
        SELECT slot, prevSlot, COUNT(*) AS cnt
        FROM ordered
        GROUP BY slot, prevSlot`,
      bindings: [siteId, startMs, lookbackStartMs, endMs],
      tag: "insights.days.sql_window_slots",
    },
    ...INSIGHT_SPLIT_PAIRS.map(([ofCol, byCol]) => ({
      sql: splitPairSql(ofCol, byCol),
      bindings: [siteId, startMs, lookbackStartMs, endMs],
      tag: `insights.days.sql_split_${ofCol}_${byCol}`,
    })),
    {
      sql: `WITH ${SPLIT_DAY_VISITS_CTE}
        SELECT source AS name, COUNT(DISTINCT visitor_id) AS amount
        FROM dv
        GROUP BY 1 ORDER BY amount DESC, name LIMIT ${MAX_SPLIT_PARTS}`,
      bindings: [siteId, startMs, lookbackStartMs, endMs],
      tag: "insights.days.sql_split_visitors_source",
    },
    {
      sql: `SELECT DISTINCT COALESCE(hostname, '') AS host
        FROM visits
        WHERE site_pk = ${SITE_PK_PARAM1_SQL}
          AND started_at >= ?2 AND started_at < ?3
          AND ${NOT_LOCAL_HOST_SQL}`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_own_hosts",
    },
    {
      sql: `WITH ordered AS (
          SELECT
            session_id,
            COALESCE(referrer_host, '') AS referrer,
            CASE WHEN started_at >= ?2 THEN 1 ELSE 0 END AS in_day,
            CASE
              WHEN started_at >= ?2 AND COALESCE(duration_ms, 0) > 0 THEN duration_ms
              ELSE 0
            END AS day_dur,
            ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY started_at, rowid) AS rn
          FROM visits
          WHERE site_pk = ${SITE_PK_PARAM1_SQL}
            AND started_at >= ?3 AND started_at < ?4
            AND ${NOT_LOCAL_HOST_SQL}
        ),
        per_session AS (
          SELECT
            MAX(CASE WHEN rn = 1 THEN referrer END) AS referrer,
            SUM(in_day) AS day_pages,
            SUM(day_dur) AS day_duration
          FROM ordered
          GROUP BY session_id
          HAVING SUM(in_day) > 0
        )
        SELECT
          referrer AS name,
          COUNT(*) AS landed,
          SUM(
            CASE
              WHEN day_pages >= 2 OR day_duration >= ${ENGAGED_MS} THEN 1
              ELSE 0
            END
          ) AS engaged
        FROM per_session
        WHERE referrer <> ''
        GROUP BY referrer`,
      bindings: [siteId, startMs, lookbackStartMs, endMs],
      tag: "insights.days.sql_landings",
    },
    {
      sql: `WITH ${PERF_SCOPES_CTE}
        SELECT scope, COUNT(DISTINCT visitor_id) AS visitors
        FROM scoped
        GROUP BY scope`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_perf_visitors",
    },
    {
      sql: `WITH ${PERF_SCOPES_CTE},
        ranked_cells AS (
          SELECT scope, cell,
            ROW_NUMBER() OVER (PARTITION BY scope ORDER BY SUM(samples) DESC, cell) AS rn
          FROM scoped
          GROUP BY scope, cell
        ),
        mapped AS (
          SELECT s.scope,
            CASE WHEN rc.rn <= ${PERF_MAX_CELLS} THEN s.cell ELSE '${PERF_OTHER_CELL}' END AS cell,
            s.lcp, s.inp, s.ttfb, s.cls
          FROM scoped s
          JOIN ranked_cells rc ON rc.scope = s.scope AND rc.cell = s.cell
        ),
        unpivoted AS (
          SELECT scope, cell, 'lcp' AS metric,
            CAST(ROUND(LN(lcp + 1) / ${PERF_BUCKET}) AS INTEGER) AS bucket
          FROM mapped WHERE lcp IS NOT NULL
          UNION ALL
          SELECT scope, cell, 'inp' AS metric,
            CAST(ROUND(LN(inp + 1) / ${PERF_BUCKET}) AS INTEGER) AS bucket
          FROM mapped WHERE inp IS NOT NULL
          UNION ALL
          SELECT scope, cell, 'ttfb' AS metric,
            CAST(ROUND(LN(ttfb + 1) / ${PERF_BUCKET}) AS INTEGER) AS bucket
          FROM mapped WHERE ttfb IS NOT NULL
          UNION ALL
          SELECT scope, cell, 'cls' AS metric,
            CAST(ROUND(LN(cls * 1000 + 1) / ${PERF_BUCKET}) AS INTEGER) AS bucket
          FROM mapped WHERE cls IS NOT NULL
        )
        SELECT scope, cell, metric, bucket, COUNT(*) AS amount
        FROM unpivoted
        GROUP BY scope, cell, metric, bucket`,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.sql_perf_buckets",
    },
    {
      sql: `WITH session_visits AS (
          SELECT
            visitor_id,
            started_at,
            FIRST_VALUE(
              CASE WHEN ${buildTrafficChannelSqlExpression()} = 'ai_assistant' THEN 1 ELSE 0 END
            ) OVER (PARTITION BY session_id ORDER BY started_at, rowid) AS is_ai
          FROM visits
          WHERE site_pk = ${SITE_PK_PARAM1_SQL}
            AND started_at >= ?3 AND started_at < ?4
            AND ${NOT_LOCAL_HOST_SQL}
        )
        SELECT COUNT(DISTINCT visitor_id) AS ai
        FROM session_visits
        WHERE started_at >= ?2 AND is_ai = 1`,
      bindings: [siteId, startMs, lookbackStartMs, endMs],
      tag: "insights.days.sql_ai",
    },
    {
      sql: REVENUE_SQL,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.count_revenue",
    },
  ]);

  let rowsRead = priorRowsRead;
  for (const result of batchResults) {
    rowsRead += Number(result.meta?.rows_read ?? 0);
  }

  const totals = (batchResults[0]?.results[0] ?? {}) as {
    visitors?: number;
    visits?: number;
    sessions?: number;
    durationMs?: number;
  };
  const bouncesRow = (batchResults[1]?.results[0] ?? {}) as {
    bounces?: number;
  };
  const allLocalHosts = (
    (batchResults[2]?.results ?? []) as { host: string }[]
  ).map((row) => row.host);
  const toCounts = (rows: unknown[] | undefined): InsightCounts =>
    Object.fromEntries(
      ((rows ?? []) as { name: string; amount: number }[]).map(
        ({ name, amount }) => [name, Number(amount)],
      ),
    );
  const bounds = (batchResults[8]?.results[0] ?? {}) as {
    first?: number | null;
    last?: number | null;
    gap?: number;
  };
  const slotTransitions = (batchResults[9]?.results ?? []) as {
    slot: number;
    prevSlot: number | null;
    cnt: number;
  }[];
  const differences = [1, 3].map(() =>
    Array.from({ length: slots + 1 }, () => 0),
  );
  for (const { slot, prevSlot, cnt } of slotTransitions) {
    const before = prevSlot ?? -Infinity;
    for (const [index, hours] of [1, 3].entries()) {
      const from = Math.max(slot, before + 2 * hours, 0);
      const to = Math.min(slot + 2 * hours, slots);
      if (from < to) {
        differences[index]![from]! += Number(cnt);
        differences[index]![to]! -= Number(cnt);
      }
    }
  }
  const [one, three] = differences.map((diff) => {
    let count = 0;
    return diff.slice(0, slots).map((delta) => (count += delta));
  });

  const splits: Record<string, Record<string, Record<string, number>>> = {};
  const splitBatchOffset = 10;
  for (const [index, [ofCol, byCol]] of INSIGHT_SPLIT_PAIRS.entries()) {
    const pairRows = (batchResults[splitBatchOffset + index]?.results ??
      []) as {
      ofName: string;
      byName: string;
      amount: number;
    }[];
    const grouped: Record<string, Record<string, number>> = {};
    for (const { ofName, byName, amount } of pairRows) {
      grouped[ofName] ??= {};
      grouped[ofName][byName] = Number(amount);
    }
    splits[`${ofCol}>${byCol}`] = grouped;
  }
  splits["visitors>source"] = {
    "": toCounts(
      batchResults[splitBatchOffset + INSIGHT_SPLIT_PAIRS.length]?.results,
    ),
  };

  const ownHostsOffset = splitBatchOffset + INSIGHT_SPLIT_PAIRS.length + 1;
  const ownHosts = new Set(
    ((batchResults[ownHostsOffset]?.results ?? []) as { host: string }[]).map(
      (row) => row.host,
    ),
  );
  const isElsewhere = isElsewhereReferrer(ownHosts);
  const landingRows = (
    (batchResults[ownHostsOffset + 1]?.results ?? []) as {
      name: string;
      landed: number;
      engaged: number;
    }[]
  )
    .filter(({ name }) => isElsewhere(name))
    .map(
      ({ name, landed: landedCount, engaged: engagedCount }) =>
        [name, [Number(landedCount), Number(engagedCount)] as const] as const,
    );
  const largestLanding = (of: 0 | 1) =>
    [...landingRows]
      .filter(([, count]) => count[of] > 0)
      .sort(
        ([leftHost, left], [rightHost, right]) =>
          right[of] - left[of] ||
          (leftHost < rightHost ? -1 : leftHost > rightHost ? 1 : 0),
      )
      .slice(0, MAX_INSIGHT_NAMES);
  const engaged: InsightCounts = Object.fromEntries(
    largestLanding(1).map(([host, [, engagedCount]]) => [host, engagedCount]),
  );
  const landed: InsightLandings = Object.fromEntries(largestLanding(0));

  const perfVisitorsRows = (batchResults[ownHostsOffset + 2]?.results ??
    []) as {
    scope: string;
    visitors: number;
  }[];
  const perfBucketRows = (batchResults[ownHostsOffset + 3]?.results ?? []) as {
    scope: string;
    cell: string;
    metric: "lcp" | "inp" | "ttfb" | "cls";
    bucket: number;
    amount: number;
  }[];
  const perf: InsightPerf = {};
  for (const { scope, visitors: scopeVisitors } of perfVisitorsRows) {
    perf[scope] = { visitors: Number(scopeVisitors), cells: {} };
  }
  for (const { scope, cell, metric, bucket, amount } of perfBucketRows) {
    const entry = perf[scope];
    if (!entry) continue;
    const cellEntry = (entry.cells[cell] ??= {});
    const histogram = (cellEntry[metric] ??= {});
    histogram[String(bucket)] = Number(amount);
  }

  const aiRow = (batchResults[ownHostsOffset + 4]?.results[0] ?? {}) as {
    ai?: number;
  };
  const revenueRows = (batchResults[ownHostsOffset + 5]?.results ?? []) as {
    currency: string;
    orders: number;
    amount: number;
  }[];

  const hasLocalHosts = allLocalHosts.length > 0;
  const events = await database.all<{ event: string }>({
    sql: eventsSql(hasLocalHosts),
    bindings: [
      siteId,
      startMs,
      endMs,
      ...(hasLocalHosts ? [JSON.stringify(allLocalHosts)] : []),
    ],
    tag: "insights.days.count_events",
  });
  rowsRead += Number(events.meta?.rows_read ?? 0);

  return {
    summary: {
      visitors: Number(totals.visitors ?? 0),
      visits: Number(totals.visits ?? 0),
      sessions: Number(totals.sessions ?? 0),
      ai: Number(aiRow.ai ?? 0),
      bounces: Number(bouncesRow.bounces ?? 0),
      durationMs: Number(totals.durationMs ?? 0),
      counts: {
        source: toCounts(batchResults[3]?.results),
        page: toCounts(batchResults[4]?.results),
        country: toCounts(batchResults[5]?.results),
        campaign: toCounts(batchResults[6]?.results),
        event: JSON.parse(events.results[0]!.event) as InsightCounts,
      },
      clients: toCounts(batchResults[7]?.results),
      windows: {
        one: one!,
        three: three!,
        first: bounds.first ?? null,
        last: bounds.last ?? null,
        gap: Number(bounds.gap ?? 0),
      },
      engaged,
      landed,
      splits,
      perf,
      revenue: Object.fromEntries(
        revenueRows.map(({ currency, orders, amount }) => [
          currency,
          [Number(orders), Number(amount)],
        ]),
      ),
    },
    localHosts: allLocalHosts.slice(0, MAX_LOCAL_HOSTS),
    rowsRead,
  };
}

type CountDayResult =
  | { readonly completed: true; readonly day: CountedDay }
  | { readonly completed: false; readonly rowsRead: number };

async function countDay(
  env: Env,
  siteId: string,
  timeZone: string,
  day: number,
  budgetOptions?: CountDayBudgetOptions,
): Promise<CountDayResult> {
  const database = createDatabaseRuntime(env.DB);
  const startMs = insightDayStartMs(day, timeZone);
  const endMs = insightDayStartMs(day + 1, timeZone);
  const visitors = new Set<string>();
  const aiSessions = new Set<string>();
  const aiVisitors = new Set<string>();
  const sessions = new Map<string, number>();
  const durations = new Map<string, number>();
  const hosts = new Set<string>();
  const localHosts = new Set<string>();
  const sources = new VisitorCounter();
  const pages = new VisitorCounter();
  const countries = new VisitorCounter();
  const campaigns = new VisitorCounter();
  const clients = new VisitorCounter();
  const referrers = new Map<string, string>();
  const splitRows = new Map<string, SplitVisit>();
  const windows = new WindowCounter(startMs, endMs);
  const perf = new PerfCounter();
  let visits = 0;
  let durationMs = 0;
  let rowsRead = 0;

  const budget = budgetOptions?.subrequestBudget;
  const minRemaining = budgetOptions?.minRemainingForFinish ?? 0;

  let after = { at: startMs - WINDOW_LOOKBACK_MS, id: 0 };
  let pagesRead = 0;
  for (;;) {
    if (budgetOptions) {
      if (budgetOptions.canYieldForNextRun) {
        if (
          pagesRead > 0 &&
          (budgetOptions.shouldStop?.() ||
            (budget && budget.remaining() <= minRemaining))
        ) {
          return { completed: false, rowsRead };
        }
      } else if (
        (budget && budget.remaining() <= minRemaining) ||
        (pagesRead > 0 && budgetOptions.shouldStop?.())
      ) {
        return {
          completed: true,
          day: await countDayBySqlBatch(env, siteId, timeZone, day, rowsRead),
        };
      }
    }
    const { results, meta } = await database.all<VisitRow>({
      sql: VISITS_SQL,
      bindings: [siteId, after.at, after.id, endMs],
      tag: "insights.days.read_visits",
    });
    pagesRead += 1;
    rowsRead += Number(meta?.rows_read ?? 0);
    for (const row of results) {
      const { at, visitor, host, country } = row;
      const isLocal = LOCAL_HOST.test(host);
      if (!isLocal) {
        windows.add(at, visitor);
        // Later pages of a session do not have the referrer that brought it.
        if (!referrers.has(row.session)) {
          referrers.set(row.session, row.referrer);
          if (
            isAiAssistantVisit({
              referrerHost: row.referrer,
              queryString: row.query,
              utmSource: row.utmSource,
              utmMedium: row.utmMedium,
              utmCampaign: row.campaign,
            })
          )
            aiSessions.add(row.session);
        }
      }
      // Those of the evening before only have a part in the first windows.
      if (at < startMs) continue;
      if (isLocal) {
        localHosts.add(host);
        continue;
      }
      visits += 1;
      durationMs += Math.max(row.durationMs, 0);
      hosts.add(host);
      visitors.add(visitor);
      if (aiSessions.has(row.session)) aiVisitors.add(visitor);
      sessions.set(row.session, (sessions.get(row.session) ?? 0) + 1);
      durations.set(
        row.session,
        (durations.get(row.session) ?? 0) + Math.max(row.durationMs, 0),
      );
      sources.add(row.referrer, visitor);
      pages.add(row.page, visitor);
      countries.add(country, visitor);
      if (row.campaign) campaigns.add(row.campaign, visitor);
      const split = {
        visitor,
        source: referrers.get(row.session)!,
        page: row.page,
        country,
        campaign: row.campaign,
      };
      splitRows.set(JSON.stringify(Object.values(split)), split);
      perf.add({
        page: row.page,
        visitor,
        country,
        browser: row.browser,
        device: row.device,
        values: row,
      });
      clients.add(
        JSON.stringify([row.browser, row.os, country, row.timeZone]),
        visitor,
      );
    }
    if (results.length < VISITS_PER_PAGE) break;
    after = results.at(-1)!;
  }

  const hasLocalHosts = localHosts.size > 0;
  // A visit from a local host that went on after midnight still counts when
  // the new day has no other one. Looking up each visit would cost more.
  // Batch events and revenue into one D1 call so a single-page day stays at 2
  // subrequests (visits + events/revenue).
  const [events, revenue] = await database.batch([
    {
      sql: eventsSql(hasLocalHosts),
      bindings: [
        siteId,
        startMs,
        endMs,
        ...(hasLocalHosts ? [JSON.stringify([...localHosts])] : []),
      ],
      tag: "insights.days.count_events",
    },
    {
      sql: REVENUE_SQL,
      bindings: [siteId, startMs, endMs],
      tag: "insights.days.count_revenue",
    },
  ]);
  rowsRead +=
    Number(events?.meta?.rows_read ?? 0) +
    Number(revenue?.meta?.rows_read ?? 0);
  const eventRow = (events?.results[0] ?? { event: "{}" }) as { event: string };
  const revenueRows = (revenue?.results ?? []) as {
    currency: string;
    orders: number;
    amount: number;
  }[];
  return {
    completed: true,
    day: {
      summary: {
        visitors: visitors.size,
        visits,
        sessions: sessions.size,
        ai: aiVisitors.size,
        bounces: [...sessions.values()].filter((count) => count === 1).length,
        durationMs,
        counts: {
          source: sources.top(
            MAX_INSIGHT_NAMES,
            (name) => name !== "" && hosts.has(name),
          ),
          page: pages.top(MAX_INSIGHT_NAMES),
          country: countries.top(MAX_INSIGHT_NAMES),
          campaign: campaigns.top(MAX_INSIGHT_NAMES),
          event: JSON.parse(eventRow.event) as InsightCounts,
        },
        clients: clients.top(MAX_CLIENTS),
        windows: windows.windows(),
        ...countLandings(sessions, durations, referrers, hosts),
        splits: splitVisits([...splitRows.values()], hosts),
        perf: perf.result(),
        revenue: Object.fromEntries(
          revenueRows.map(({ currency, orders, amount }) => [
            currency,
            [orders, amount],
          ]),
        ),
      },
      localHosts: [...localHosts].sort().slice(0, MAX_LOCAL_HOSTS),
      rowsRead,
    },
  };
}

export interface InsightDayRange {
  readonly siteId: string;
  readonly timeZone: string;
  readonly firstDay: number;
  readonly lastDay: number;
}
interface StoredGoal extends InsightGoalCounts {
  readonly fingerprint: string;
}
type StoredGoals = Record<string, StoredGoal>;

type GoalDefinitionItem = Awaited<
  ReturnType<typeof queryGoalDefinitionsPage>
>["items"][number];

const SAMPLE_LOCAL_HOSTS = Array.from(
  { length: MAX_LOCAL_HOSTS },
  (_, index) => `local-${index}.localhost`,
);

function goalSummaryFilter(
  siteId: string,
  window: {
    readonly startMs: number;
    readonly endExclusiveMs: number;
    readonly nowMs: number;
    readonly timeZone: string;
  },
  localHosts: readonly string[],
) {
  // An event without a visit has no host and still counts.
  const { filters } = prepareScopedQuery("goal-summary", {
    // The planner reads only the subject of the context.
    context: { subject: { kind: "site", siteId } } as never,
    filters: parseFilterDsl(
      localHosts.length > 0
        ? `NOT (page.hostname in ${JSON.stringify(localHosts)})`
        : "",
      analyticsFilterRegistry,
    ),
    time: queryWindowToTime(window),
  });
  return filters ?? EMPTY_FILTER_DOCUMENT;
}

async function countGoalsForDay(
  env: Env,
  siteId: string,
  timeZone: string,
  day: number,
  localHosts: readonly string[],
  items: readonly GoalDefinitionItem[],
  conditions: readonly ReturnType<typeof parseGoalFilter>[],
): Promise<StoredGoals> {
  if (items.length === 0) return {};
  const endExclusiveMs = insightDayStartMs(day + 1, timeZone);
  const window = {
    startMs: insightDayStartMs(day, timeZone),
    endExclusiveMs,
    nowMs: endExclusiveMs,
    timeZone,
  };
  const rows = await queryGoalSummariesFromD1(
    env,
    siteId,
    window,
    goalSummaryFilter(siteId, window, localHosts),
    conditions,
  );
  return Object.fromEntries(
    items.map((goal, index) => [
      goal.id,
      {
        visitors: rows[index]!.totalVisitors,
        converted: rows[index]!.convertedVisitors,
        fingerprint: goal.semanticFingerprint,
      },
    ]),
  );
}

async function countGoals(
  env: Env,
  siteId: string,
  timeZone: string,
  days: readonly { readonly day: number; readonly localHosts: string[] }[],
): Promise<StoredGoals[]> {
  const { items } = await queryGoalDefinitionsPage(
    env,
    siteId,
    MAX_INSIGHT_GOALS,
  );
  if (items.length === 0) return days.map(() => ({}));
  const conditions = items.map(parseGoalFilter);
  const result: StoredGoals[] = [];
  for (const { day, localHosts } of days) {
    result.push(
      await countGoalsForDay(
        env,
        siteId,
        timeZone,
        day,
        localHosts,
        items,
        conditions,
      ),
    );
  }
  return result;
}

export interface BuildInsightDaysProgress {
  readonly builtDays: number;
  readonly stopped: boolean;
  readonly observedPerDay: number;
}

export interface BuildInsightDaysOptions {
  readonly shouldStop?: ScheduledTaskContext["shouldStop"];
  readonly subrequestBudget?: SubrequestBudget;
  readonly estimatedPerDay?: number;
  readonly onProgress?: (progress: BuildInsightDaysProgress) => void;
}

/**
 * Counts up to `INSIGHT_DAY_CHUNK` days in a row and stores them. Days that
 * are already there are replaced. Returns about how many rows were read.
 *
 * When `options.subrequestBudget` or `options.shouldStop` is provided, days are
 * counted sequentially while tracking actual subrequests per day so completed
 * days are flushed before exhausting the teardown reserve.
 */
export async function buildInsightDays(
  env: Env,
  input: InsightDayRange,
  options?: BuildInsightDaysOptions,
): Promise<number> {
  const { siteId, timeZone, firstDay, lastDay } = input;
  const length = lastDay - firstDay + 1;
  if (!Number.isInteger(length) || length < 1 || length > INSIGHT_DAY_CHUNK)
    throw new RangeError("invalid_insight_day_range");
  const days = Array.from({ length }, (_, index) => firstDay + index);
  const { columns } = schema.site_insight_days;

  const storeCompleted = async (
    entries: readonly {
      readonly day: number;
      readonly counted: CountedDay;
      readonly goals: StoredGoals;
    }[],
  ) => {
    if (entries.length === 0) return;
    await createDatabaseRuntime(env.DB).batch(
      entries.map(({ day, counted, goals }) =>
        compileD1Mutation(
          onConflictDoUpdate(
            insert(schema.site_insight_days, {
              site_id: param(siteId),
              day: param(day),
              time_zone: param(timeZone),
              data_json: param(JSON.stringify(counted.summary)),
              goals_json: param(JSON.stringify(goals)),
              schema_version: param(INSIGHT_DAY_VERSION),
            }),
            ["site_id", "day"],
            {
              time_zone: excluded(columns.time_zone),
              data_json: excluded(columns.data_json),
              goals_json: excluded(columns.goals_json),
              schema_version: excluded(columns.schema_version),
            },
          ),
          { tag: "insights.days.store" },
        ),
      ),
    );
  };

  if (options?.subrequestBudget || options?.shouldStop) {
    const budget = options.subrequestBudget;
    const { items } = await queryGoalDefinitionsPage(
      env,
      siteId,
      MAX_INSIGHT_GOALS,
    );
    const conditions = items.map(parseGoalFilter);
    const completed: {
      readonly day: number;
      readonly counted: CountedDay;
      readonly goals: StoredGoals;
    }[] = [];
    let maxObservedDayCost = Math.max(
      options.estimatedPerDay ?? (items.length > 0 ? 3 : 2),
      2,
    );
    let stopped = false;
    let yieldedRowsRead = 0;

    const estimatedGoalCalls =
      items.length > 0 ? Math.max(1, maxObservedDayCost - 2) : 0;

    for (const day of days) {
      if (completed.length > 0) {
        if (options.shouldStop?.()) {
          stopped = true;
          break;
        }
        // Always reserve 1 active subrequest for the final batch upsert.
        if (budget && budget.remaining() < maxObservedDayCost + 1) {
          stopped = true;
          break;
        }
      }
      const usedBefore = budget?.used() ?? 0;
      // Reserve: 1 SQL batch fallback + 1 events + goal calls + 1 final upsert.
      const minRemainingForFinish = 1 + 1 + estimatedGoalCalls + 1;
      const countedResult = await countDay(env, siteId, timeZone, day, {
        shouldStop: options.shouldStop,
        subrequestBudget: budget,
        canYieldForNextRun: completed.length > 0,
        minRemainingForFinish,
      });
      if (!countedResult.completed) {
        yieldedRowsRead += countedResult.rowsRead;
        stopped = true;
        break;
      }
      const counted = countedResult.day;
      const goals = await countGoalsForDay(
        env,
        siteId,
        timeZone,
        day,
        counted.localHosts,
        items,
        conditions,
      );
      if (budget) {
        const dayCost = budget.used() - usedBefore;
        if (dayCost > maxObservedDayCost) maxObservedDayCost = dayCost;
      }
      completed.push({ day, counted, goals });
    }

    await storeCompleted(completed);
    options.onProgress?.({
      builtDays: completed.length,
      stopped,
      observedPerDay: maxObservedDayCost,
    });
    const completedRowsRead = completed.reduce(
      (total, entry) => total + entry.counted.rowsRead,
      0,
    );
    const completedTotal = completed.some(
      (entry) => Object.keys(entry.goals).length > 0,
    )
      ? (1 + GOAL_ROWS_PER_ROW) * completedRowsRead
      : completedRowsRead;
    return completedTotal + yieldedRowsRead;
  }

  const counted = (
    await Promise.all(days.map((day) => countDay(env, siteId, timeZone, day)))
  ).map((entry) => {
    if (!entry.completed) throw new Error("unexpected_incomplete_insight_day");
    return entry.day;
  });
  const goals = await countGoals(
    env,
    siteId,
    timeZone,
    days.map((day, index) => ({
      day,
      localHosts: counted[index]!.localHosts,
    })),
  );
  await storeCompleted(
    days.map((day, index) => ({
      day,
      counted: counted[index]!,
      goals: goals[index]!,
    })),
  );
  const rowsRead = counted.reduce((total, day) => total + day.rowsRead, 0);
  return goals.some((day) => Object.keys(day).length > 0)
    ? (1 + GOAL_ROWS_PER_ROW) * rowsRead
    : rowsRead;
}

/** The first day with a visit or an event; null for a site without data. */
export async function readFirstInsightDay(
  env: Env,
  siteId: string,
  timeZone: string,
): Promise<number | null> {
  const row = await createDatabaseRuntime(env.DB).first<{
    visit: number | null;
    event: number | null;
  }>({
    sql: `SELECT
      (SELECT MIN(started_at) FROM visits
        WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL}) AS visit,
      (SELECT MIN(occurred_at) FROM events
        WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL}) AS event`,
    bindings: [siteId, siteId],
    tag: "insights.days.first",
  });
  const times = [row?.visit, row?.event].filter(
    (time): time is number => typeof time === "number",
  );
  return times.length > 0
    ? Math.max(0, insightDayAt(Math.min(...times), timeZone))
    : null;
}

/**
 * Days of a range that have to be counted before they can be read. `outdated`
 * days only miss a goal that is new or has another condition, the times of day
 * that what happens now is compared with, what causes or new sources are found
 * in, how fast pages were, or who came from an AI assistant.
 */
export async function findMissingInsightDays(
  env: Env,
  range: InsightDayRange,
): Promise<{
  missing: number[];
  outdated: number[];
  hasGoals: boolean;
  goalCallsPerDay: number;
}> {
  const [stored, goals] = await Promise.all([
    readStoredDays<{
      day: number;
      goals: string;
      hasWindows: number;
      hasSplits: number;
      hasEngaged: number;
      hasLanded: number;
      hasPerf: number;
      hasRevenue: number;
      hasAi: number;
    }>(
      env,
      range,
      `day, goals_json AS goals,
        json_type(data_json, '$.windows') IS NOT NULL AS hasWindows,
        json_type(data_json, '$.splits') IS NOT NULL AS hasSplits,
        json_type(data_json, '$.engaged') IS NOT NULL AS hasEngaged,
        json_type(data_json, '$.landed') IS NOT NULL AS hasLanded,
        json_type(data_json, '$.perf') IS NOT NULL AS hasPerf,
        json_type(data_json, '$.revenue') IS NOT NULL AS hasRevenue,
        json_type(data_json, '$.ai') IS NOT NULL AS hasAi`,
    ),
    queryGoalDefinitionsPage(env, range.siteId, MAX_INSIGHT_GOALS),
  ]);
  const byDay = new Map(
    stored.map(({ day, goals: json, ...has }) => [
      day,
      { goals: JSON.parse(json) as StoredGoals, ...has },
    ]),
  );
  const missing: number[] = [];
  const outdated: number[] = [];
  for (let day = range.firstDay; day <= range.lastDay; day += 1) {
    const known = byDay.get(day);
    if (!known) missing.push(day);
    else if (
      (!known.hasWindows && day > range.lastDay - LIVE_DAYS_READ) ||
      (!known.hasSplits && day > range.lastDay - CAUSE_DAYS_READ) ||
      ((!known.hasEngaged || !known.hasLanded) &&
        day > range.lastDay - ENGAGED_DAYS_READ) ||
      (!known.hasPerf && day > range.lastDay - PERF_DAYS_READ) ||
      (!known.hasRevenue && day > range.lastDay - REVENUE_DAYS_READ) ||
      (!known.hasAi && day > range.lastDay - TREND_DAYS_READ) ||
      goals.items.some(
        (goal) =>
          known.goals[goal.id]?.fingerprint !== goal.semanticFingerprint,
      )
    )
      outdated.push(day);
  }
  let goalCallsPerDay = 0;
  if (goals.items.length > 0) {
    const endExclusiveMs = insightDayStartMs(range.lastDay + 1, range.timeZone);
    const sampleWindow = {
      startMs: insightDayStartMs(range.lastDay, range.timeZone),
      endExclusiveMs,
      nowMs: endExclusiveMs,
      timeZone: range.timeZone,
    };
    const conditions = goals.items.map(parseGoalFilter);
    goalCallsPerDay = estimateGoalSummaryQueries(
      range.siteId,
      sampleWindow,
      goalSummaryFilter(range.siteId, sampleWindow, SAMPLE_LOCAL_HOSTS),
      conditions,
    );
  }
  return {
    missing,
    outdated,
    hasGoals: goals.items.length > 0,
    goalCallsPerDay,
  };
}

type StoredDayRange = Omit<InsightDayRange, "timeZone"> &
  Partial<Pick<InsightDayRange, "timeZone">>;

async function readStoredDays<Row extends object>(
  env: Env,
  range: StoredDayRange,
  columns: string,
): Promise<Row[]> {
  const { results } = await createDatabaseRuntime(env.DB).all<Row>({
    sql: `SELECT ${columns} FROM site_insight_days
      WHERE site_id = ? AND day BETWEEN ? AND ?
        AND time_zone = COALESCE(?, time_zone) AND schema_version = ?
      ORDER BY day`,
    bindings: [
      range.siteId,
      range.firstDay,
      range.lastDay,
      range.timeZone ?? null,
      INSIGHT_DAY_VERSION,
    ],
    tag: "insights.days.read",
  });
  return results;
}

/**
 * The stored days of a range in order. Days counted for another time zone than
 * a given one or by an older version are left out, and so are goals whose
 * condition changed.
 */
export async function readInsightDays(
  env: Env,
  range: StoredDayRange,
): Promise<InsightDay[]> {
  const [stored, goals] = await Promise.all([
    readStoredDays<{ day: number; data: string; goals: string }>(
      env,
      range,
      `day, json_remove(data_json, '$.splits', '$.perf') AS data,
        goals_json AS goals`,
    ),
    queryGoalDefinitionsPage(env, range.siteId, MAX_INSIGHT_GOALS),
  ]);
  const fingerprints = new Map(
    goals.items.map((goal) => [goal.id, goal.semanticFingerprint]),
  );
  return stored.map((row) => ({
    ...(JSON.parse(row.data) as InsightDaySummary),
    day: row.day,
    goals: Object.fromEntries(
      Object.entries(JSON.parse(row.goals) as StoredGoals).filter(
        ([id, goal]) => fingerprints.get(id) === goal.fingerprint,
      ),
    ),
  }));
}

/** The splits of some days, by day; days without them are left out. */
export async function readInsightSplits(
  env: Env,
  range: Pick<InsightDayRange, "siteId" | "timeZone">,
  days: readonly number[],
): Promise<Map<number, InsightSplits>> {
  if (days.length === 0) return new Map();
  const { results } = await createDatabaseRuntime(env.DB).all<{
    day: number;
    splits: string | null;
  }>({
    sql: `SELECT day, json_extract(data_json, '$.splits') AS splits
      FROM site_insight_days
      WHERE site_id = ? AND day IN (SELECT value FROM json_each(?))
        AND time_zone = ? AND schema_version = ?`,
    bindings: [
      range.siteId,
      JSON.stringify(days),
      range.timeZone,
      INSIGHT_DAY_VERSION,
    ],
    tag: "insights.days.read_splits",
  });
  return new Map(
    results.flatMap(({ day, splits }) =>
      splits ? [[day, JSON.parse(splits) as InsightSplits]] : [],
    ),
  );
}

/** How fast pages were, by day; days without that are left out. */
export async function readInsightPerf(
  env: Env,
  range: InsightDayRange,
): Promise<Map<number, InsightPerf>> {
  const rows = await readStoredDays<{ day: number; perf: string | null }>(
    env,
    range,
    "day, json_extract(data_json, '$.perf') AS perf",
  );
  return new Map(
    rows.flatMap(({ day, perf }) =>
      perf ? [[day, JSON.parse(perf) as InsightPerf]] : [],
    ),
  );
}

/** What is usual at each time of day, for the days before a given one. */
export async function readLiveDays(
  env: Env,
  range: Pick<InsightDayRange, "siteId" | "timeZone"> & {
    readonly day: number;
  },
): Promise<LiveDay[]> {
  const rows = await readStoredDays<{ day: number; windows: string | null }>(
    env,
    {
      siteId: range.siteId,
      timeZone: range.timeZone,
      firstDay: range.day - LIVE_DAYS_READ,
      lastDay: range.day - 1,
    },
    "day, json_extract(data_json, '$.windows') AS windows",
  );
  return rows.flatMap(({ day, windows }) =>
    windows
      ? [{ day, windows: JSON.parse(windows) as LiveDay["windows"] }]
      : [],
  );
}
