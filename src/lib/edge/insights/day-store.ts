import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";
import { SYSTEM_EVENTS } from "@insightflare/sdk-core/registry";

import {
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
import { queryGoalSummariesFromD1 } from "@/lib/edge/analytics/providers/d1/internal/goal-summary";
import { queryGoalDefinitionsPage } from "@/lib/edge/analytics/providers/d1/internal/goals";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import { parseFilterDsl } from "@/lib/filter-contract";
import { analyticsFilterRegistry } from "@/lib/filter-contract/filter-registry";
import { insightDayAt, insightDayStartMs } from "@/lib/insights/calendar";
import { CAUSE_DAYS_READ } from "@/lib/insights/cause";
import {
  INSIGHT_DAY_VERSION,
  type InsightCounts,
  type InsightDay,
  type InsightDaySummary,
  type InsightGoalCounts,
  type InsightLandings,
  type InsightSplits,
  MAX_INSIGHT_NAMES,
} from "@/lib/insights/day-summary";
import {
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

import { LOCAL_HOST } from "./local-host";
import { type SplitVisit, splitVisits } from "./splits";

/** Days that are counted together; more would make one request too large. */
export const INSIGHT_DAY_CHUNK = 7;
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
  const bare = (host: string) => host.replace(/^www\./u, "");
  const own = [...hosts].map(bare);
  const isElsewhere = (host: string) =>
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
      .sort(([, left], [, right]) => right[of] - left[of])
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

async function countDay(
  env: Env,
  siteId: string,
  timeZone: string,
  day: number,
): Promise<CountedDay> {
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

  let after = { at: startMs - WINDOW_LOOKBACK_MS, id: 0 };
  for (;;) {
    const { results, meta } = await database.all<VisitRow>({
      sql: VISITS_SQL,
      bindings: [siteId, after.at, after.id, endMs],
      tag: "insights.days.read_visits",
    });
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
  const events = await database.all<{ event: string }>({
    sql: eventsSql(hasLocalHosts),
    bindings: [
      siteId,
      startMs,
      endMs,
      ...(hasLocalHosts ? [JSON.stringify([...localHosts])] : []),
    ],
    tag: "insights.days.count_events",
  });
  rowsRead += Number(events.meta?.rows_read ?? 0);
  const revenue = await database.all<{
    currency: string;
    orders: number;
    amount: number;
  }>({
    sql: REVENUE_SQL,
    bindings: [siteId, startMs, endMs],
    tag: "insights.days.count_revenue",
  });
  rowsRead += Number(revenue.meta?.rows_read ?? 0);
  return {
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
        event: JSON.parse(events.results[0]!.event) as InsightCounts,
      },
      clients: clients.top(MAX_CLIENTS),
      windows: windows.windows(),
      ...countLandings(sessions, durations, referrers, hosts),
      splits: splitVisits([...splitRows.values()], hosts),
      perf: perf.result(),
      revenue: Object.fromEntries(
        revenue.results.map(({ currency, orders, amount }) => [
          currency,
          [orders, amount],
        ]),
      ),
    },
    localHosts: [...localHosts].sort().slice(0, MAX_LOCAL_HOSTS),
    rowsRead,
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
    const endExclusiveMs = insightDayStartMs(day + 1, timeZone);
    const window = {
      startMs: insightDayStartMs(day, timeZone),
      endExclusiveMs,
      nowMs: endExclusiveMs,
      timeZone,
    };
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
    const rows = await queryGoalSummariesFromD1(
      env,
      siteId,
      window,
      filters ?? EMPTY_FILTER_DOCUMENT,
      conditions,
    );
    result.push(
      Object.fromEntries(
        items.map((goal, index) => [
          goal.id,
          {
            visitors: rows[index]!.totalVisitors,
            converted: rows[index]!.convertedVisitors,
            fingerprint: goal.semanticFingerprint,
          },
        ]),
      ),
    );
  }
  return result;
}

/**
 * Counts up to `INSIGHT_DAY_CHUNK` days in a row and stores them. Days that
 * are already there are replaced. Returns about how many rows were read.
 */
export async function buildInsightDays(
  env: Env,
  input: InsightDayRange,
): Promise<number> {
  const { siteId, timeZone, firstDay, lastDay } = input;
  const length = lastDay - firstDay + 1;
  if (!Number.isInteger(length) || length < 1 || length > INSIGHT_DAY_CHUNK)
    throw new RangeError("invalid_insight_day_range");
  const days = Array.from({ length }, (_, index) => firstDay + index);
  const counted = await Promise.all(
    days.map((day) => countDay(env, siteId, timeZone, day)),
  );
  const goals = await countGoals(
    env,
    siteId,
    timeZone,
    days.map((day, index) => ({
      day,
      localHosts: counted[index]!.localHosts,
    })),
  );
  const { columns } = schema.site_insight_days;

  await createDatabaseRuntime(env.DB).batch(
    days.map((day, index) =>
      compileD1Mutation(
        onConflictDoUpdate(
          insert(schema.site_insight_days, {
            site_id: param(siteId),
            day: param(day),
            time_zone: param(timeZone),
            data_json: param(JSON.stringify(counted[index]!.summary)),
            goals_json: param(JSON.stringify(goals[index])),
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
): Promise<{ missing: number[]; outdated: number[] }> {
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
  return { missing, outdated };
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
