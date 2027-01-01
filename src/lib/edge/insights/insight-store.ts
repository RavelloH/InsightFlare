import {
  FALLBACK_TIME_ZONE,
  normalizeTimeZone,
} from "@/lib/analytics/time-zone";
import { createDatabaseRuntime, type DatabaseStatement } from "@/lib/db";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import type { SubrequestBudget } from "@/lib/edge/scheduled-tasks/subrequest-budget";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import {
  INSIGHT_CATEGORY_FAMILIES,
  type InsightDetail,
  type InsightFeedItem,
  type InsightFeedSite,
  type InsightFilters,
  type InsightItem,
  type InsightSettings,
} from "@/lib/insights/api";
import { randomInsightSlot } from "@/lib/insights/calendar";
import type { InsightLevel, InsightSignal } from "@/lib/insights/detect";
import {
  INSIGHT_MEMORY_DAYS,
  type InsightChange,
  type InsightChangeKind,
  type InsightHandling,
  type InsightRecord,
} from "@/lib/insights/lifecycle";

type DatabaseEnv = Pick<Env, "DB">;

export interface InsightSettingsRow {
  readonly siteId: string;
  readonly enabled: number;
  readonly timeZone: string;
  readonly runSlot: number;
  readonly pending: "history" | "run" | null;
  readonly firstDay: number | null;
  readonly lastDay: number | null;
  readonly lastRunAt: number | null;
  readonly failedAt: number | null;
  readonly levels: string;
  readonly decisions: number;
}

const DAY_MS = 86_400_000;
/** Days for which a change that is over is still worth a look. */
const CURRENT_DAYS = 7;
/** Enough for a silence that nobody ended, for example while nothing ran. */
const LIVE_DAYS = 30;
const CHANGES_PER_PAGE = 200;
/** The others follow half an hour later. */
const NEW_SITES_PER_RUN = 50;

const SETTINGS_COLUMNS = `site_id AS siteId, enabled, time_zone AS timeZone,
  run_slot AS runSlot, pending, first_day AS firstDay, last_day AS lastDay,
  last_run_at AS lastRunAt, failed_at AS failedAt, levels_json AS levels,
  decisions`;

/** The most common one of the latest visits. */
async function readVisitorTimeZone(
  env: DatabaseEnv,
  siteId: string,
): Promise<string> {
  const { results } = await createDatabaseRuntime(env.DB).all<{
    timeZone: string;
  }>({
    sql: `SELECT timezone AS timeZone FROM (
        SELECT timezone FROM visits
        WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
        ORDER BY started_at DESC LIMIT 500
      ) WHERE timezone <> ''
      GROUP BY timezone ORDER BY COUNT(*) DESC, timezone`,
    bindings: [siteId],
    tag: "insights.settings.visitor_time_zone",
  });
  return (
    results.map((row) => normalizeTimeZone(row.timeZone)).find(Boolean) ?? ""
  );
}

/**
 * Insights are on without anyone asking for them once a site has data. Sites
 * that already have settings, also ones that turned insights off, stay as they
 * are. Days start in the time zone that the team owner has chosen, or else in
 * the one of most visitors.
 */
export async function startInsightsOfNewSites(
  env: DatabaseEnv,
  options?: {
    readonly shouldStop?: ScheduledTaskContext["shouldStop"];
    readonly subrequestBudget?: SubrequestBudget;
  },
): Promise<{ readonly stopped: boolean }> {
  if (options?.shouldStop?.()) return { stopped: true };
  const database = createDatabaseRuntime(env.DB);
  const { results } = await database.all<{
    siteId: string;
    ownerTimeZone: string | null;
  }>({
    sql: `SELECT sites.id AS siteId,
        json_extract(users.preferences_json, '$.timeZone') AS ownerTimeZone
      FROM sites
      JOIN site_identities ON site_identities.site_id = sites.id
      LEFT JOIN teams ON teams.id = sites.team_id
      LEFT JOIN users ON users.id = teams.owner_user_id
      WHERE NOT EXISTS (SELECT 1 FROM site_insight_settings
          WHERE site_insight_settings.site_id = sites.id)
        AND (EXISTS (SELECT 1 FROM visits
            WHERE visits.site_pk = site_identities.site_pk)
          OR EXISTS (SELECT 1 FROM events
            WHERE events.site_pk = site_identities.site_pk))
      ORDER BY sites.id LIMIT ${NEW_SITES_PER_RUN}`,
    tag: "insights.settings.new_sites",
  });
  if (results.length === 0) return { stopped: false };
  const statements: DatabaseStatement[] = [];
  const now = Date.now();
  let stopped = false;
  for (const { siteId, ownerTimeZone } of results) {
    if (options?.shouldStop?.()) {
      stopped = true;
      break;
    }
    let timeZone = normalizeTimeZone(ownerTimeZone);
    if (!timeZone) {
      // Reserve 1 active subrequest for the final batched INSERT.
      if (
        options?.subrequestBudget &&
        options.subrequestBudget.remaining() <= 1
      ) {
        stopped = true;
        break;
      }
      timeZone = (await readVisitorTimeZone(env, siteId)) || FALLBACK_TIME_ZONE;
    }
    statements.push({
      sql: `INSERT INTO site_insight_settings (site_id, enabled, time_zone,
          run_slot, pending, updated_at)
        SELECT id, 1, ?, ?, 'history', ? FROM sites WHERE id = ?
        ON CONFLICT(site_id) DO NOTHING`,
      bindings: [timeZone, randomInsightSlot(), now, siteId],
      tag: "insights.settings.start",
    });
  }
  if (statements.length > 0) {
    await database.batch(statements);
  }
  return { stopped };
}

export async function readEnabledInsightSettings(
  env: DatabaseEnv,
): Promise<InsightSettingsRow[]> {
  const { results } = await createDatabaseRuntime(
    env.DB,
  ).all<InsightSettingsRow>({
    sql: `SELECT ${SETTINGS_COLUMNS} FROM site_insight_settings
      WHERE enabled = 1 ORDER BY site_id`,
    tag: "insights.settings.enabled",
  });
  return results;
}

export async function readInsightSettings(
  env: DatabaseEnv,
  siteId: string,
): Promise<InsightSettings | null> {
  const row = await createDatabaseRuntime(env.DB).first<InsightSettingsRow>({
    sql: `SELECT ${SETTINGS_COLUMNS} FROM site_insight_settings WHERE site_id = ?`,
    bindings: [siteId],
    tag: "insights.settings.get",
  });
  return row
    ? {
        enabled: row.enabled === 1,
        timeZone: row.timeZone,
        runSlot: row.runSlot,
        pending: row.pending,
        lastDay: row.lastDay,
        lastRunAt: row.lastRunAt,
        failed: row.failedAt !== null,
        historyDays:
          row.lastDay === null || row.firstDay === null
            ? null
            : Math.max(0, row.lastDay - row.firstDay + 1),
      }
    : null;
}

/**
 * Turning insights on asks for the history, and a new time zone for a new
 * count of the days, because both have other days than what is stored.
 * A mere switch leaves the time zone and time as they are; its values are only
 * for sites without settings.
 */
export async function saveInsightSettings(
  env: DatabaseEnv,
  input: {
    readonly siteId: string;
    readonly enabled: boolean;
    readonly timeZone: string;
    readonly runSlot: number;
    readonly onlySwitch?: boolean;
    readonly userId: string;
  },
): Promise<void> {
  const now = Date.now();
  const { siteId, enabled, timeZone, runSlot, onlySwitch, userId } = input;
  const chosen = (column: string) =>
    `${onlySwitch ? "site_insight_settings" : "excluded"}.${column}`;
  await createDatabaseRuntime(env.DB).run({
    sql: `INSERT INTO site_insight_settings (site_id, enabled, time_zone,
        run_slot, pending, updated_by_user_id, updated_at)
      VALUES (?1, ?2, ?3, ?4, CASE WHEN ?2 = 1 THEN 'history' END, ?5, ?6)
      ON CONFLICT(site_id) DO UPDATE SET
        pending = CASE
          WHEN excluded.enabled = 0 THEN NULL
          WHEN enabled = 0 THEN 'history'
          WHEN time_zone <> ${chosen("time_zone")} THEN COALESCE(pending, 'run')
          ELSE pending END,
        failed_at = CASE WHEN enabled = excluded.enabled
          AND time_zone = ${chosen("time_zone")} THEN failed_at END,
        enabled = excluded.enabled,
        time_zone = ${chosen("time_zone")},
        run_slot = ${chosen("run_slot")},
        updated_by_user_id = excluded.updated_by_user_id,
        updated_at = excluded.updated_at`,
    bindings: [siteId, enabled ? 1 : 0, timeZone, runSlot, userId, now],
    tag: "insights.settings.save",
  });
}

/** False when insights are off. */
export async function requestInsightRun(
  env: DatabaseEnv,
  siteId: string,
): Promise<boolean> {
  const result = await createDatabaseRuntime(env.DB).run({
    sql: `UPDATE site_insight_settings
      SET pending = COALESCE(pending, 'run'), failed_at = NULL
      WHERE site_id = ? AND enabled = 1`,
    bindings: [siteId],
    tag: "insights.settings.request",
  });
  return Number(result.meta.changes) > 0;
}

/** Says nothing about settings that were changed in the meantime. */
export async function markInsightFailure(
  env: DatabaseEnv,
  { siteId, timeZone, lastDay }: InsightSettingsRow,
): Promise<void> {
  await createDatabaseRuntime(env.DB).run({
    sql: `UPDATE site_insight_settings SET failed_at = ?
      WHERE site_id = ? AND enabled = 1 AND time_zone = ? AND last_day IS ?`,
    bindings: [Date.now(), siteId, timeZone, lastDay],
    tag: "insights.settings.fail",
  });
}

interface InsightRow {
  readonly id: string;
  readonly siteId: string;
  readonly family: InsightRecord["family"];
  readonly direction: InsightRecord["direction"];
  readonly status: InsightRecord["status"];
  readonly important: number;
  readonly startDay: number;
  readonly lastDay: number;
  readonly timeZone: string;
  readonly data: string;
  readonly handling: InsightHandling | null;
  readonly handledAt: number | null;
  readonly handledPeak: number | null;
  readonly handledBy: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const INSIGHT_COLUMNS = `site_insights.id, site_id AS siteId, family, direction, status, important,
  start_day AS startDay, last_day AS lastDay, time_zone AS timeZone,
  data_json AS data, handling, handled_at AS handledAt,
  handled_peak AS handledPeak,
  (SELECT COALESCE(NULLIF(users.name, ''), users.username) FROM users
    WHERE users.id = handled_by_user_id) AS handledBy,
  site_insights.created_at AS createdAt,
  site_insights.updated_at AS updatedAt`;

type InsightData = Pick<
  InsightRecord,
  | "signals"
  | "peak"
  | "automated"
  | "weekly"
  | "rebased"
  | "series"
  | "live"
  | "hourly"
  | "cause"
  | "referrer"
  | "untracked"
>;

function recordOf(row: InsightRow): InsightRecord {
  const { id, family, direction, status, startDay, lastDay } = row;
  const { handling, handledPeak } = row;
  return {
    id,
    family,
    direction,
    status,
    important: row.important === 1,
    startDay,
    lastDay,
    handling,
    handledPeak,
    ...(JSON.parse(row.data) as InsightData),
  };
}

/** The insights that still have a say on the days from `firstDay` on. */
export async function readRecentInsights(
  env: DatabaseEnv,
  siteId: string,
  firstDay: number,
): Promise<InsightRecord[]> {
  const { results } = await createDatabaseRuntime(env.DB).all<InsightRow>({
    sql: `SELECT ${INSIGHT_COLUMNS} FROM site_insights
      WHERE site_id = ? AND (last_day >= ? OR status = 'open')
      ORDER BY start_day, id`,
    bindings: [siteId, firstDay - INSIGHT_MEMORY_DAYS],
    tag: "insights.recent",
  });
  return results.map(recordOf);
}

/**
 * Insights from before there were charts, or from before the chart could be
 * made. Days are only counted in the present time zone.
 */
export async function readInsightsWithoutSeries(
  env: DatabaseEnv,
  { siteId, timeZone }: Pick<InsightSettingsRow, "siteId" | "timeZone">,
): Promise<InsightRecord[]> {
  const { results } = await createDatabaseRuntime(env.DB).all<InsightRow>({
    sql: `SELECT ${INSIGHT_COLUMNS} FROM site_insights
      WHERE site_id = ? AND time_zone = ?
        AND json_extract(data_json, '$.series') IS NULL
        AND json_extract(data_json, '$.hourly') IS NULL
      ORDER BY start_day, id`,
    bindings: [siteId, timeZone],
    tag: "insights.without_series",
  });
  return results.map(recordOf);
}

interface FoundInsights {
  readonly settings: InsightSettingsRow;
  /** Only the ones that are new or different. */
  readonly insights: readonly InsightRecord[];
  /** Insights that changed so much that a decision does not hold anymore. */
  readonly reopened: readonly string[];
  readonly changes: readonly (InsightChange & {
    readonly notifiable: boolean;
  })[];
}

/**
 * An insight keeps the time zone in which it was found. Nothing is stored when
 * the settings changed or someone decided about an insight in the meantime.
 */
function foundInsightStatements(
  { settings, insights, reopened, changes }: FoundInsights,
  now: number,
) {
  const { siteId, timeZone, lastDay, decisions } = settings;
  const unchanged = `EXISTS (SELECT 1 FROM site_insight_settings
    WHERE site_id = ?1 AND enabled = 1 AND time_zone = ?2 AND last_day IS ?3
      AND decisions = ?4)`;
  const guard = [siteId, timeZone, lastDay, decisions];
  const field = (path: string) => `json_extract(value, '$.${path}')`;
  const statements: DatabaseStatement[] = [];
  if (insights.length > 0)
    statements.push({
      sql: `INSERT INTO site_insights (id, site_id, family, direction, status,
          important, start_day, last_day, time_zone, data_json, handled_peak,
          created_at, updated_at)
        SELECT ${field("id")}, ?1, ${field("family")}, ${field("direction")},
          ${field("status")}, ${field("important")}, ${field("startDay")},
          ${field("lastDay")}, ?2, ${field("data")},
          ${field("handledPeak")}, ?5, ?5
        FROM json_each(?6) WHERE ${unchanged}
        ON CONFLICT(id) DO UPDATE SET status = excluded.status,
          important = excluded.important, start_day = excluded.start_day,
          last_day = excluded.last_day, data_json = excluded.data_json,
          handled_peak = excluded.handled_peak, updated_at = excluded.updated_at`,
      bindings: [
        ...guard,
        now,
        JSON.stringify(
          insights.map((insight) => {
            const {
              signals,
              peak,
              automated,
              weekly,
              rebased,
              series,
              live,
              hourly,
              cause,
              referrer,
              untracked,
              handling: _handling,
              ...columns
            } = insight;
            const data: InsightData = {
              signals,
              peak,
              automated,
              weekly,
              rebased,
              series,
              live,
              hourly,
              cause,
              referrer,
              untracked,
            };
            return { ...columns, data: JSON.stringify(data) };
          }),
        ),
      ],
      tag: "insights.store",
    });
  if (reopened.length > 0)
    statements.push({
      sql: `UPDATE site_insights SET handling = NULL, handled_at = NULL,
          handled_peak = NULL,
          handled_by_user_id = NULL
        WHERE site_id = ?1 AND id IN (SELECT value FROM json_each(?5))
          AND ${unchanged}`,
      bindings: [...guard, JSON.stringify(reopened)],
      tag: "insights.reopen",
    });
  if (changes.length > 0)
    statements.push({
      sql: `INSERT INTO site_insight_changes (insight_id, site_id, kind, day,
          notifiable, data_json, created_at)
        SELECT ${field("insightId")}, ?1, ${field("kind")}, ${field("day")},
          ${field("notifiable")}, ${field("data")}, ?5
        FROM json_each(?6) WHERE ${unchanged} ORDER BY key`,
      bindings: [
        ...guard,
        now,
        JSON.stringify(
          changes.map(({ insightId, kind, day, notifiable, lead, live }) => ({
            insightId,
            kind,
            day,
            notifiable,
            data: JSON.stringify({ lead, live }),
          })),
        ),
      ],
      tag: "insights.changes.store",
    });
  return { statements, unchanged, guard };
}

/**
 * Stores what one analysis found and that these days are done, all or nothing.
 * The result of the last statement tells whether it was.
 */
export async function storeInsightAnalysis(
  env: DatabaseEnv,
  input: FoundInsights & {
    readonly firstDay: number | null;
    readonly lastDay: number;
    readonly levels: readonly InsightLevel[];
    /** Stored days before this one are not needed anymore. */
    readonly keepDaysFrom: number;
  },
): Promise<boolean> {
  const { pending } = input.settings;
  const now = Date.now();
  const { statements, unchanged, guard } = foundInsightStatements(input, now);
  statements.push(
    {
      sql: `DELETE FROM site_insight_days
        WHERE site_id = ?1 AND day < ?5 AND ${unchanged}`,
      bindings: [...guard, input.keepDaysFrom],
      tag: "insights.days.purge",
    },
    {
      sql: `UPDATE site_insight_settings SET first_day = ?5, last_day = ?6,
          last_run_at = ?7, failed_at = NULL, levels_json = ?8,
          pending = CASE WHEN pending IS ?9 THEN NULL ELSE pending END
        WHERE site_id = ?1 AND enabled = 1 AND time_zone = ?2
          AND last_day IS ?3 AND decisions = ?4`,
      bindings: [
        ...guard,
        input.firstDay,
        input.lastDay,
        now,
        JSON.stringify(input.levels),
        pending,
      ],
      tag: "insights.settings.done",
    },
  );
  const results = await createDatabaseRuntime(env.DB).batch(statements);
  return Number(results.at(-1)?.meta.changes) > 0;
}

/**
 * Stores what was found while a day is not over; the day stays undone. Returns
 * how many changes were stored: none if somebody decided something meanwhile.
 */
export async function storeLiveInsights(
  env: DatabaseEnv,
  input: FoundInsights,
): Promise<number> {
  const { statements } = foundInsightStatements(input, Date.now());
  if (statements.length === 0) return 0;
  const results = await createDatabaseRuntime(env.DB).batch(statements);
  return input.changes.length > 0 ? Number(results.at(-1)?.meta.changes) : 0;
}

/** The sites with a change that was still going on when it was last looked. */
export async function readSitesWithLiveInsights(
  env: DatabaseEnv,
  siteIds: readonly string[],
): Promise<Set<string>> {
  const { results } = await createDatabaseRuntime(env.DB).all<{
    siteId: string;
  }>({
    sql: `SELECT DISTINCT site_id AS siteId FROM site_insights
      WHERE site_id IN (SELECT value FROM json_each(?)) AND last_day >= ?
        AND json_extract(data_json, '$.live.active') = 1`,
    bindings: [
      JSON.stringify(siteIds),
      Math.floor(Date.now() / DAY_MS) - LIVE_DAYS,
    ],
    tag: "insights.live.active",
  });
  return new Set(results.map(({ siteId }) => siteId));
}

export interface InsightCursor {
  readonly day: number;
  readonly id: string;
}

/** What was decided about is not open anymore, whatever its numbers do. */
const STATUS_SQL: Record<NonNullable<InsightFilters["status"]>, string> = {
  open: "AND status = 'open' AND handling IS NULL",
  recovered: "AND status = 'recovered'",
  level: "AND status = 'level'",
  handled: "AND handling IS NOT NULL",
};

/** Newest first. Callers must have checked the access to the sites. */
export async function listInsights(
  env: DatabaseEnv,
  siteIds: string | readonly string[],
  options: InsightFilters & {
    readonly limit: number;
    readonly cursor?: InsightCursor;
    /** Match active dates that overlap these bounds on the site's local calendar. */
    readonly fromDay?: number;
    readonly toDay?: number;
    /** Undecided ones of the last days, important ones first. */
    readonly current?: boolean;
  },
): Promise<{ items: InsightFeedItem[]; next: InsightCursor | null }> {
  const {
    category,
    status,
    important,
    limit,
    cursor,
    current,
    fromDay,
    toDay,
  } = options;
  const families = category ? INSIGHT_CATEGORY_FAMILIES[category] : [];
  const { results } = await createDatabaseRuntime(env.DB).all<InsightRow>({
    sql: `SELECT ${INSIGHT_COLUMNS} FROM site_insights
      WHERE site_id IN (SELECT value FROM json_each(?))
        ${
          families.length > 0
            ? `AND family IN (${families.map(() => "?").join(", ")})`
            : // Discoveries are asked for on their own.
              "AND family <> 'referrer'"
        }
        ${status ? STATUS_SQL[status] : ""}
        ${important ? "AND important = 1" : ""}
        ${fromDay === undefined ? "" : "AND last_day >= ?"}
        ${toDay === undefined ? "" : "AND start_day < ?"}
        ${current ? "AND handling IS NULL AND (status = 'open' OR last_day >= ?)" : ""}
        ${cursor ? "AND (last_day, id) < (?, ?)" : ""}
      ORDER BY ${current ? "important DESC, " : ""}last_day DESC, id DESC
      LIMIT ?`,
    bindings: [
      JSON.stringify([siteIds].flat()),
      ...families,
      ...(fromDay === undefined ? [] : [fromDay]),
      ...(toDay === undefined ? [] : [toDay]),
      ...(current ? [Math.floor(Date.now() / DAY_MS) - CURRENT_DAYS] : []),
      ...(cursor ? [cursor.day, cursor.id] : []),
      limit + 1,
    ],
    tag: "insights.list",
  });
  const rows = results.slice(0, limit);
  const last = rows.at(-1);
  return {
    items: rows.map((row) => {
      const {
        peak: _peak,
        handledPeak: _handledPeak,
        rebased: _rebased,
        ...item
      } = recordOf(row);
      const { timeZone, createdAt, updatedAt, handledAt, handledBy } = row;
      return {
        ...item,
        siteId: row.siteId,
        timeZone,
        createdAt,
        updatedAt,
        handledAt,
        handledBy,
      };
    }),
    next:
      results.length > limit && last
        ? { day: last.lastDay, id: last.id }
        : null,
  };
}

export async function readInsight(
  env: DatabaseEnv,
  siteId: string,
  id: string,
): Promise<(InsightRecord & { readonly timeZone: string }) | null> {
  const row = await createDatabaseRuntime(env.DB).first<InsightRow>({
    sql: `SELECT ${INSIGHT_COLUMNS} FROM site_insights
      WHERE id = ? AND site_id = ?`,
    bindings: [id, siteId],
    tag: "insights.get",
  });
  return row ? { ...recordOf(row), timeZone: row.timeZone } : null;
}

/**
 * Null takes the decision back. "changed" when an analysis has updated the
 * insight since the person saw it, or when a change has become the usual
 * level, which can neither be called normal any more nor be taken back.
 */
export async function saveInsightHandling(
  env: DatabaseEnv,
  input: {
    readonly siteId: string;
    readonly id: string;
    readonly handling: InsightHandling | null;
    /** `updatedAt` of the insight that the person saw. */
    readonly seenAt: number;
    readonly userId: string;
  },
): Promise<"saved" | "changed" | "missing"> {
  const { siteId, id, handling, seenAt, userId } = input;
  const matching = `id = ? AND site_id = ? AND updated_at = ?
    AND handling IS NOT ?
    AND NOT (status = 'level' AND 'normal' IN (?, IFNULL(handling, '')))`;
  const matched = [id, siteId, seenAt, handling, handling ?? ""];
  const db = createDatabaseRuntime(env.DB);
  const [, result] = await db.batch([
    {
      // An analysis that is under way starts over, but only for a decision.
      sql: `UPDATE site_insight_settings SET decisions = decisions + 1
        WHERE site_id = ?
          AND EXISTS (SELECT 1 FROM site_insights WHERE ${matching})`,
      bindings: [siteId, ...matched],
      tag: "insights.handle.count",
    },
    {
      sql: `UPDATE site_insights SET handling = ?, handled_by_user_id = ?,
          handled_at = ?, handled_peak = CASE WHEN ? IS NOT NULL
            THEN json_extract(data_json, '$.peak') END
        WHERE ${matching}`,
      bindings: [
        handling,
        handling && userId,
        handling && Date.now(),
        handling,
        ...matched,
      ],
      tag: "insights.handle",
    },
  ]);
  if (Number(result?.meta.changes) > 0) return "saved";
  // The same decision again: the first one stands.
  const current = await db.first<{ readonly same: number }>({
    sql: `SELECT updated_at = ? AND handling IS ? AS same FROM site_insights
      WHERE id = ? AND site_id = ?`,
    bindings: [seenAt, handling, id, siteId],
    tag: "insights.handle.same",
  });
  if (!current) return "missing";
  return current.same ? "saved" : "changed";
}

export async function readInsightChanges(
  env: DatabaseEnv,
  insightId: string,
): Promise<InsightDetail["changes"][number][]> {
  const { results } = await createDatabaseRuntime(env.DB).all<{
    kind: InsightChangeKind;
    day: number;
    lead: string | null;
  }>({
    sql: `SELECT kind, day, json_extract(data_json, '$.lead') AS lead
      FROM site_insight_changes WHERE insight_id = ? ORDER BY id LIMIT 200`,
    bindings: [insightId],
    tag: "insights.changes.list",
  });
  return results.map(({ kind, day, lead }) => ({
    kind,
    day,
    lead: lead ? (JSON.parse(lead) as InsightSignal) : null,
  }));
}

/** The sites of teams with what is needed to turn insights on and off. */
export async function readInsightSitesOfTeams(
  env: DatabaseEnv,
  teamIds: readonly string[],
): Promise<(InsightFeedSite & { readonly teamId: string })[]> {
  const { results } = await createDatabaseRuntime(env.DB).all<{
    id: string;
    teamId: string;
    enabled: number | null;
    timeZone: string | null;
    runSlot: number | null;
    lastDay: number | null;
  }>({
    sql: `SELECT sites.id, sites.team_id AS teamId, enabled,
        time_zone AS timeZone, run_slot AS runSlot, last_day AS lastDay
      FROM sites
      LEFT JOIN site_insight_settings AS settings
        ON settings.site_id = sites.id
      WHERE sites.team_id IN (SELECT value FROM json_each(?))
      ORDER BY sites.id`,
    bindings: [JSON.stringify(teamIds)],
    tag: "insights.feed.sites",
  });
  // Without settings insights start by themselves.
  return results.map((row) => ({ ...row, enabled: row.enabled !== 0 }));
}

/** Goals that were deleted since keep their name. */
export async function readInsightGoalNames(
  env: DatabaseEnv,
  siteIds: string | readonly string[],
  items: readonly Pick<InsightItem, "signals">[],
): Promise<Record<string, string>> {
  const ids = new Set(
    items.flatMap(({ signals }) =>
      signals.flatMap(({ metric, name }) => (metric === "goal" ? [name] : [])),
    ),
  );
  if (ids.size === 0) return {};
  const { results } = await createDatabaseRuntime(env.DB).all<{
    id: string;
    name: string;
  }>({
    sql: `SELECT id, name FROM analysis_definitions
      WHERE site_id IN (SELECT value FROM json_each(?))
        AND id IN (SELECT value FROM json_each(?))`,
    bindings: [JSON.stringify([siteIds].flat()), JSON.stringify([...ids])],
    tag: "insights.goal_names",
  });
  return Object.fromEntries(results.map(({ id, name }) => [id, name]));
}

/** One site of a team, or all that it has at the moment. */
export interface InsightScope {
  readonly teamId: string;
  readonly siteId: string | null;
}

const SCOPE_SQL = `IN (SELECT id FROM sites
  WHERE team_id = ?1 AND (?2 IS NULL OR id = ?2))`;

/** Numbers only go up, for all sites together. */
export async function readLastInsightChangeId(
  env: DatabaseEnv,
): Promise<number> {
  const row = await createDatabaseRuntime(env.DB).first<{ id: number | null }>({
    sql: "SELECT MAX(id) AS id FROM site_insight_changes",
    tag: "insights.changes.last",
  });
  return row?.id ?? 0;
}

/** Of the sites whose analysis is expected to go on every day. */
export async function readFollowedInsightSettings(
  env: DatabaseEnv,
  scope: InsightScope,
): Promise<{ timeZone: string; runSlot: number; lastDay: number }[]> {
  const { results } = await createDatabaseRuntime(env.DB).all<{
    timeZone: string;
    runSlot: number;
    lastDay: number;
  }>({
    sql: `SELECT time_zone AS timeZone, run_slot AS runSlot, last_day AS lastDay
      FROM site_insight_settings
      WHERE site_id ${SCOPE_SQL} AND enabled = 1 AND failed_at IS NULL
        AND last_day IS NOT NULL`,
    bindings: [scope.teamId, scope.siteId],
    tag: "insights.settings.followed",
  });
  return results;
}

export interface InsightChangeToTell extends Pick<
  InsightRecord,
  "family" | "direction" | "startDay" | "lastDay"
> {
  readonly id: number;
  readonly insightId: string;
  readonly siteId: string;
  readonly site: string;
  readonly kind: InsightChangeKind;
  readonly lead: string | null;
  readonly important: number;
  readonly data: string;
  /** Whether it was told while it happened, to whoever wanted that. */
  readonly live: number;
  readonly timeZone: string;
  /** In milliseconds. */
  readonly createdAt: number;
}

/** The last change before a time, so that only the ones since then are read. */
export async function readInsightChangeIdBefore(
  env: DatabaseEnv,
  since: number,
): Promise<{ after: number; upTo: number } | null> {
  const database = createDatabaseRuntime(env.DB);
  let first: number | null = null;
  let last: number | null = null;
  // There is no index by time, but later ones have higher numbers.
  for (;;) {
    const page: {
      first: number | null;
      last: number | null;
      changes: number;
    } | null = await database.first({
      sql: `SELECT MIN(id) AS first, MAX(id) AS last, COUNT(*) AS changes
        FROM (
          SELECT id, created_at FROM site_insight_changes
          WHERE ?1 IS NULL OR id < ?1
          ORDER BY id DESC LIMIT ${CHANGES_PER_PAGE}
        ) WHERE created_at >= ?2`,
      bindings: [first, since],
      tag: "insights.changes.since",
    });
    if (!page?.first) break;
    first = page.first;
    last ??= page.last;
    if (page.changes < CHANGES_PER_PAGE) break;
  }
  return first !== null && last !== null
    ? { after: first - 1, upTo: last }
    : null;
}

/** Changes that are news, oldest first, unless the team has dealt with them. */
export async function readInsightChangesToTell(
  env: DatabaseEnv,
  input: {
    readonly scope: InsightScope;
    readonly after: number;
    readonly upTo: number;
    readonly kinds: readonly InsightChangeKind[];
    readonly families: readonly string[];
    readonly direction: InsightRecord["direction"] | null;
    readonly importantOnly: boolean;
    readonly limit: number;
  },
): Promise<InsightChangeToTell[]> {
  const { results } = await createDatabaseRuntime(
    env.DB,
  ).all<InsightChangeToTell>({
    sql: `SELECT changes.id, changes.insight_id AS insightId,
        changes.site_id AS siteId, changes.kind,
        COALESCE(NULLIF(sites.domain, ''), sites.name) AS site,
        json_extract(changes.data_json, '$.lead') AS lead,
        insights.family, insights.direction, insights.important,
        insights.start_day AS startDay, insights.last_day AS lastDay,
        insights.data_json AS data, insights.time_zone AS timeZone,
        COALESCE(json_extract(changes.data_json, '$.live'), 0) AS live,
        changes.created_at AS createdAt
      FROM site_insight_changes AS changes
      JOIN site_insights AS insights ON insights.id = changes.insight_id
      JOIN sites ON sites.id = changes.site_id
      WHERE changes.site_id ${SCOPE_SQL}
        AND changes.id > ?3 AND changes.id <= ?4
        AND changes.notifiable = 1 AND insights.handling IS NULL
        AND changes.kind IN (SELECT value FROM json_each(?5))
        AND insights.family IN (SELECT value FROM json_each(?6))
        AND (?7 IS NULL OR insights.direction = ?7)
        AND (?8 = 0 OR insights.important = 1)
      ORDER BY changes.id LIMIT ?9`,
    bindings: [
      input.scope.teamId,
      input.scope.siteId,
      input.after,
      input.upTo,
      JSON.stringify(input.kinds),
      JSON.stringify(input.families),
      input.direction,
      Number(input.importantOnly),
      input.limit,
    ],
    tag: "insights.changes.to_tell",
  });
  return results;
}
