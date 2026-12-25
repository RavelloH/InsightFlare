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
import {
  INSIGHT_DAY_VERSION,
  type InsightCounts,
  type InsightDay,
  type InsightDaySummary,
  type InsightGoalCounts,
  MAX_INSIGHT_NAMES,
} from "@/lib/insights/day-summary";

/** Days that are counted together; more would make one request too large. */
export const INSIGHT_DAY_CHUNK = 7;
/** More goals than this are not checked for insights. */
export const MAX_INSIGHT_GOALS = 20;
const MAX_CLIENTS = 100;
const MAX_LOCAL_HOSTS = 20;

/** Hosts of a developer's own machine or network. */
const localHostSql = (column: string) =>
  `(${column} IN ('localhost', '127.0.0.1', '[::1]', '::1')
    OR ${column} GLOB '*.local' OR ${column} GLOB '*.localhost'
    OR (${column} NOT GLOB '*[^0-9.]*' AND (${[
      "10.*",
      "192.168.*",
      "172.1[6-9].*",
      "172.2[0-9].*",
      "172.3[01].*",
    ]
      .map((range) => `${column} GLOB '${range}'`)
      .join(" OR ")})))`;

const countsSql = (name: string, where = "1", limit = MAX_INSIGHT_NAMES) =>
  `(SELECT json_group_object(name, amount) FROM (
    SELECT ${name} AS name, COUNT(DISTINCT visitor_id) AS amount
    FROM day_visits WHERE ${where}
    GROUP BY 1 ORDER BY amount DESC, name LIMIT ${limit}
  ))`;

/** One pass over the visits of the day; all numbers come from the copy. */
const VISITS_SQL = `
WITH all_visits AS MATERIALIZED (
  SELECT visitor_id, session_id, MAX(COALESCE(duration_ms, 0), 0) AS duration_ms,
    COALESCE(hostname, '') AS hostname, COALESCE(pathname, '') AS pathname,
    COALESCE(referrer_host, '') AS referrer_host,
    COALESCE(country, '') AS country,
    COALESCE(utm_campaign, '') AS utm_campaign,
    COALESCE(browser, '') AS browser, COALESCE(os, '') AS os,
    COALESCE(timezone, '') AS timezone
  FROM visits
  WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND started_at >= ? AND started_at < ?
),
day_visits AS (SELECT * FROM all_visits WHERE NOT ${localHostSql("hostname")})
SELECT
  (SELECT json_group_array(hostname) FROM (
    SELECT DISTINCT hostname FROM all_visits
    WHERE ${localHostSql("hostname")} ORDER BY hostname LIMIT ${MAX_LOCAL_HOSTS}
  )) AS localHosts,
  (SELECT COUNT(DISTINCT visitor_id) FROM day_visits) AS visitors,
  (SELECT COUNT(*) FROM day_visits) AS visits,
  (SELECT COUNT(DISTINCT session_id) FROM day_visits) AS sessions,
  (SELECT COUNT(*) FROM (
    SELECT 1 FROM day_visits GROUP BY session_id HAVING COUNT(*) = 1
  )) AS bounces,
  (SELECT COALESCE(SUM(duration_ms), 0) FROM day_visits) AS durationMs,
  ${countsSql(
    "referrer_host",
    "referrer_host = '' OR referrer_host NOT IN (SELECT hostname FROM day_visits)",
  )} AS source,
  ${countsSql("pathname")} AS page,
  ${countsSql("country")} AS country,
  ${countsSql("utm_campaign", "utm_campaign <> ''")} AS campaign,
  ${countsSql("json_array(browser, os, country, timezone)", "1", MAX_CLIENTS)} AS clients
`;

/** Events sent by a server have no visit and always count. */
const EVENTS_SQL = `
SELECT json_group_object(name, amount) AS event FROM (
  SELECT names.name AS name, COUNT(*) AS amount
  FROM events
  JOIN event_names AS names ON names.id = events.event_name_id
  LEFT JOIN visits
    ON visits.site_pk = events.site_pk AND visits.visit_id = events.visit_id
  WHERE events.site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND events.occurred_at >= ? AND events.occurred_at < ?
    AND NOT ${localHostSql("COALESCE(visits.hostname, '')")}
  GROUP BY names.name ORDER BY amount DESC, names.name LIMIT ${MAX_INSIGHT_NAMES}
)`;

export interface InsightDayRange {
  readonly siteId: string;
  readonly timeZone: string;
  readonly firstDay: number;
  readonly lastDay: number;
}
type RowValues = Record<string, unknown>;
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
  const database = createDatabaseRuntime(env.DB);
  const results = await database.batch(
    days.flatMap((day) => {
      const bindings = [
        siteId,
        insightDayStartMs(day, timeZone),
        insightDayStartMs(day + 1, timeZone),
      ];
      return [
        { sql: VISITS_SQL, bindings, tag: "insights.days.count_visits" },
        { sql: EVENTS_SQL, bindings, tag: "insights.days.count_events" },
      ];
    }),
  );
  const goals = await countGoals(
    env,
    siteId,
    timeZone,
    days.map((day, index) => ({
      day,
      localHosts: JSON.parse(
        String((results[2 * index]!.results[0] as RowValues).localHosts),
      ) as string[],
    })),
  );
  const { columns } = schema.site_insight_days;

  await database.batch(
    days.map((day, index) => {
      const row = (offset: number) =>
        results[2 * index + offset]!.results[0] as RowValues;
      const visits = row(0);
      const counts = (value: unknown) =>
        JSON.parse(String(value)) as InsightCounts;
      const data: InsightDaySummary = {
        visitors: Number(visits.visitors),
        visits: Number(visits.visits),
        sessions: Number(visits.sessions),
        bounces: Number(visits.bounces),
        durationMs: Number(visits.durationMs),
        counts: {
          source: counts(visits.source),
          page: counts(visits.page),
          country: counts(visits.country),
          campaign: counts(visits.campaign),
          event: counts(row(1).event),
        },
        clients: counts(visits.clients),
      };
      return compileD1Mutation(
        onConflictDoUpdate(
          insert(schema.site_insight_days, {
            site_id: param(siteId),
            day: param(day),
            time_zone: param(timeZone),
            data_json: param(JSON.stringify(data)),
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
      );
    }),
  );
  const rowsRead = results.reduce(
    (total, { meta }) => total + Number(meta?.rows_read ?? 0),
    0,
  );
  // Counting the goals reads the same visits and events once more.
  return goals.some((day) => Object.keys(day).length > 0)
    ? 2 * rowsRead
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
 * days only miss a goal that is new or has another condition.
 */
export async function findMissingInsightDays(
  env: Env,
  range: InsightDayRange,
): Promise<{ missing: number[]; outdated: number[] }> {
  const [stored, goals] = await Promise.all([
    readStoredDays<{ day: number; goals: string }>(
      env,
      range,
      "day, goals_json AS goals",
    ),
    queryGoalDefinitionsPage(env, range.siteId, MAX_INSIGHT_GOALS),
  ]);
  const byDay = new Map(
    stored.map(({ day, goals: json }) => [
      day,
      JSON.parse(json) as StoredGoals,
    ]),
  );
  const missing: number[] = [];
  const outdated: number[] = [];
  for (let day = range.firstDay; day <= range.lastDay; day += 1) {
    const known = byDay.get(day);
    if (!known) missing.push(day);
    else if (
      goals.items.some(
        (goal) => known[goal.id]?.fingerprint !== goal.semanticFingerprint,
      )
    )
      outdated.push(day);
  }
  return { missing, outdated };
}

async function readStoredDays<Row extends object>(
  env: Env,
  range: InsightDayRange,
  columns: string,
): Promise<Row[]> {
  const { results } = await createDatabaseRuntime(env.DB).all<Row>({
    sql: `SELECT ${columns} FROM site_insight_days
      WHERE site_id = ? AND day BETWEEN ? AND ? AND time_zone = ?
        AND schema_version = ? ORDER BY day`,
    bindings: [
      range.siteId,
      range.firstDay,
      range.lastDay,
      range.timeZone,
      INSIGHT_DAY_VERSION,
    ],
    tag: "insights.days.read",
  });
  return results;
}

/**
 * The stored days of a range in order. Days counted for another time zone or
 * by an older version are left out, and so are goals whose condition changed.
 */
export async function readInsightDays(
  env: Env,
  range: InsightDayRange,
): Promise<InsightDay[]> {
  const [stored, goals] = await Promise.all([
    readStoredDays<{ day: number; data: string; goals: string }>(
      env,
      range,
      "day, data_json AS data, goals_json AS goals",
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
