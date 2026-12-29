import { createDatabaseRuntime } from "@/lib/db";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import { isSubrequestLimitError } from "@/lib/edge/scheduled-tasks/subrequest-budget";
import type { Env } from "@/lib/edge/types";
import { insightDayAt, insightDayStartMs } from "@/lib/insights/calendar";
import { type InsightSignal, perDay } from "@/lib/insights/detect";
import type { InsightHours } from "@/lib/insights/lifecycle";
import {
  detectSilence,
  detectSpike,
  followLiveInsights,
  HALF_HOUR_MS,
  HOUR_MS,
  LEAST_SILENCE_MS,
  LEAST_SPIKE,
  type LiveFinding,
  type LiveMoment,
  WINDOW_LOOKBACK_MS,
} from "@/lib/insights/live";

import { readLiveDays } from "./day-store";
import {
  type InsightSettingsRow,
  readEnabledInsightSettings,
  readRecentInsights,
  readSitesWithLiveInsights,
  storeLiveInsights,
} from "./insight-store";
import { IS_LOCAL_HOST_SQL } from "./local-host";

/** Sites whose visits are counted with one request. */
const SITES_PER_BATCH = 50;
/** Numbered, because a bare "?" takes the number after the highest so far. */
const SITE_PK_SQL = "(SELECT site_pk FROM site_identities WHERE site_id = ?1)";
const HOURS_SHOWN = 24;
/** Days whose sources tell what is usual. */
const SOURCE_DAYS = 28;

interface LiveCounts {
  readonly one: number;
  readonly three: number;
  readonly last: number | null;
}
interface LiveSite {
  readonly settings: InsightSettingsRow;
  readonly moment: LiveMoment;
  /** When the last full half hour ended. */
  readonly endMs: number;
}

/** Half hours are counted from midnight, like those of the days before. */
function liveSiteOf(settings: InsightSettingsRow, now: number): LiveSite {
  const { timeZone } = settings;
  const today = insightDayStartMs(insightDayAt(now, timeZone), timeZone);
  const endMs = today + Math.floor((now - today) / HALF_HOUR_MS) * HALF_HOUR_MS;
  // At midnight that is the last one of the day before.
  const day = insightDayAt(endMs - 1, timeZone);
  const startMs = insightDayStartMs(day, timeZone);
  const slotsUntil = (ms: number) => Math.ceil((ms - startMs) / HALF_HOUR_MS);
  const moment = {
    day,
    slot: slotsUntil(endMs) - 1,
    slots: slotsUntil(insightDayStartMs(day + 1, timeZone)),
  };
  return { settings, moment, endMs };
}

async function countPage(
  env: Env,
  sites: readonly LiveSite[],
  now: number,
): Promise<LiveCounts[]> {
  if (sites.length === 0) return [];
  const results = await createDatabaseRuntime(env.DB).batch(
    sites.map(({ settings, endMs }) => ({
      sql: `SELECT
          COUNT(DISTINCT CASE WHEN started_at >= ?3 AND started_at < ?4
            THEN visitor_id END) AS one,
          COUNT(DISTINCT CASE WHEN started_at < ?4
            THEN visitor_id END) AS three,
          MAX(started_at) AS last
        FROM visits
        WHERE site_pk = ${SITE_PK_SQL}
          AND started_at >= ?2 AND started_at <= ?5
          AND NOT ${IS_LOCAL_HOST_SQL}`,
      bindings: [
        settings.siteId,
        endMs - WINDOW_LOOKBACK_MS,
        endMs - HOUR_MS,
        endMs,
        now,
      ],
      tag: "insights.live.count",
    })),
  );
  return results.map(({ results: [row] }) => row as unknown as LiveCounts);
}

/** Null without one, or when only a developer has been there for long. */
async function readLastVisit(
  env: Env,
  siteId: string,
  before: number,
): Promise<number | null> {
  const row = await createDatabaseRuntime(env.DB).first<{
    last: number | null;
  }>({
    sql: `SELECT MAX(started_at) AS last FROM (
        SELECT started_at, hostname FROM visits
        WHERE site_pk = ${SITE_PK_SQL} AND started_at < ?2
        ORDER BY started_at DESC LIMIT 100
      ) WHERE NOT ${IS_LOCAL_HOST_SQL}`,
    bindings: [siteId, before],
    tag: "insights.live.last_visit",
  });
  return row?.last ?? null;
}

async function readHours(
  env: Env,
  siteId: string,
  endMs: number,
): Promise<InsightHours> {
  const from = endMs - HOURS_SHOWN * HOUR_MS;
  const { results } = await createDatabaseRuntime(env.DB).all<{
    hour: number;
    visitors: number;
  }>({
    sql: `SELECT CAST((started_at - ?2) / ${HOUR_MS} AS INTEGER) AS hour,
        COUNT(DISTINCT visitor_id) AS visitors
      FROM visits
      WHERE site_pk = ${SITE_PK_SQL}
        AND started_at >= ?2 AND started_at < ?3 AND NOT ${IS_LOCAL_HOST_SQL}
      GROUP BY 1`,
    bindings: [siteId, from, endMs],
    tag: "insights.live.hours",
  });
  const values = Array.from({ length: HOURS_SHOWN }, () => 0);
  for (const { hour, visitors } of results) values[hour] = visitors;
  return { from, values };
}

/** The source of most of the visitors who are more than usual, if there is one. */
async function readMainSource(
  env: Env,
  { settings: { siteId, timeZone }, moment, endMs }: LiveSite,
  spike: InsightSignal,
): Promise<InsightSignal | undefined> {
  const database = createDatabaseRuntime(env.DB);
  const top = await database.first<{ name: string; visitors: number }>({
    sql: `SELECT COALESCE(referrer_host, '') AS name,
        COUNT(DISTINCT visitor_id) AS visitors
      FROM visits
      WHERE site_pk = ${SITE_PK_SQL}
        AND started_at >= ?2 AND started_at < ?3 AND NOT ${IS_LOCAL_HOST_SQL}
        AND (COALESCE(referrer_host, '') = ''
          OR referrer_host <> COALESCE(hostname, ''))
      GROUP BY 1 ORDER BY visitors DESC, name LIMIT 1`,
    bindings: [siteId, endMs - (spike.hours ?? 1) * HOUR_MS, endMs],
    tag: "insights.live.source",
  });
  if (!top) return undefined;
  const usual = await database.first<{ share: number | null }>({
    sql: `SELECT SUM(COALESCE((SELECT value
          FROM json_each(data_json, '$.counts.source') WHERE key = ?1), 0))
        * 1.0 / SUM(json_extract(data_json, '$.visitors')) AS share
      FROM site_insight_days
      WHERE site_id = ?2 AND time_zone = ?3 AND day BETWEEN ?4 AND ?5`,
    bindings: [
      top.name,
      siteId,
      timeZone,
      moment.day - SOURCE_DAYS,
      moment.day - 1,
    ],
    tag: "insights.live.usual_source",
  });
  const expected = spike.expected * Math.min(1, usual?.share ?? 0);
  const source: InsightSignal = {
    ...spike,
    metric: "source",
    name: top.name,
    value: top.visitors,
    expected,
    change: (top.visitors - expected) / Math.max(expected, 1),
  };
  return source.value > expected && perDay(source) >= perDay(spike) / 2
    ? source
    : undefined;
}

async function checkSite(
  env: Env,
  site: LiveSite,
  counts: LiveCounts,
  isFollowed: boolean,
  now: number,
): Promise<number> {
  const { settings, moment, endMs } = site;
  const { siteId, timeZone } = settings;
  const isQuiet = counts.last === null || now - counts.last >= LEAST_SILENCE_MS;
  if (counts.three < LEAST_SPIKE && !isQuiet && !isFollowed) return 0;

  const days = await readLiveDays(env, { siteId, timeZone, day: moment.day });
  const lastVisit = isQuiet
    ? (counts.last ??
      (await readLastVisit(env, siteId, endMs - WINDOW_LOOKBACK_MS)))
    : null;
  const spike = detectSpike(counts, moment, days);
  const silence =
    lastVisit === null ? null : detectSilence(now - lastVisit, moment, days);
  if (!spike && !silence && !isFollowed) return 0;

  const hourly =
    spike || silence ? await readHours(env, siteId, endMs) : undefined;
  const found = (
    signal: InsightSignal | null,
    source?: InsightSignal,
  ): LiveFinding | null => signal && { signal, source, hourly };
  const known = await readRecentInsights(env, siteId, moment.day);
  const { insights, changes } = followLiveInsights({
    now,
    day: moment.day,
    insights: known,
    spike: found(
      spike,
      spike ? await readMainSource(env, site, spike) : undefined,
    ),
    silence: found(silence),
    hasVisits: !isQuiet,
    createId: () => crypto.randomUUID(),
  });
  const decided = new Set(
    known.flatMap(({ id, handling }) => (handling ? [id] : [])),
  );
  return storeLiveInsights(env, {
    settings,
    insights,
    reopened: insights
      .filter(({ id, handling }) => decided.has(id) && handling === null)
      .map(({ id }) => id),
    changes: changes.map((change) => ({
      ...change,
      notifiable: !change.handled,
    })),
  });
}

export interface LiveInsightsResult {
  readonly changes: number;
  readonly failed: number;
  /** True when every enabled site after `afterSiteId` was checked. */
  readonly done: boolean;
  /** Last site ID processed in lexicographic order; resume strictly after it. */
  readonly lastSiteId?: string;
}

/**
 * Looks at the last hours of every site that is analyzed every day. Only what
 * cannot wait for the analysis is found: far more visitors than usual, and no
 * visits at all. Returns how many changes were stored and cursor progress.
 */
export async function runLiveInsights(
  {
    env,
    logger,
    shouldStop,
    subrequestBudget,
  }: Pick<
    ScheduledTaskContext,
    "env" | "logger" | "shouldStop" | "subrequestBudget"
  >,
  options?: { readonly afterSiteId?: string },
): Promise<LiveInsightsResult> {
  let changes = 0;
  let failed = 0;
  let lastSiteId = options?.afterSiteId;
  if (shouldStop?.()) {
    return {
      changes,
      failed,
      done: false,
      ...(lastSiteId ? { lastSiteId } : {}),
    };
  }
  const now = Date.now();
  const sites = (await readEnabledInsightSettings(env))
    .filter(
      ({ lastDay, siteId }) =>
        lastDay !== null && (!lastSiteId || siteId > lastSiteId),
    )
    .map((settings) => liveSiteOf(settings, now));
  if (sites.length === 0) {
    return {
      changes,
      failed,
      done: true,
      ...(lastSiteId ? { lastSiteId } : {}),
    };
  }
  let stoppedEarly = false;
  let processedSites = 0;
  for (let start = 0; start < sites.length; start += SITES_PER_BATCH) {
    if (shouldStop?.()) {
      stoppedEarly = true;
      break;
    }
    // Avoid starting another page fetch (countPage + readSitesWithLiveInsights)
    // once we have already made progress and lack budget to check its sites.
    if (
      processedSites > 0 &&
      subrequestBudget &&
      subrequestBudget.remaining() <= 2
    ) {
      stoppedEarly = true;
      break;
    }
    const pageSites = sites.slice(start, start + SITES_PER_BATCH);
    let counts: LiveCounts[];
    let followed: Set<string>;
    try {
      counts = await countPage(env, pageSites, now);
      if (shouldStop?.()) {
        stoppedEarly = true;
        break;
      }
      followed = await readSitesWithLiveInsights(
        env,
        pageSites.map(({ settings }) => settings.siteId),
      );
    } catch (error) {
      if (isSubrequestLimitError(error)) {
        stoppedEarly = true;
        break;
      }
      throw error;
    }
    for (const [index, site] of pageSites.entries()) {
      const count = counts[index];
      if (!count || shouldStop?.()) {
        stoppedEarly = true;
        break;
      }
      const { siteId } = site.settings;
      try {
        changes += await checkSite(env, site, count, followed.has(siteId), now);
        lastSiteId = siteId;
        processedSites += 1;
      } catch (error) {
        if (isSubrequestLimitError(error)) {
          stoppedEarly = true;
          break;
        }
        failed += 1;
        lastSiteId = siteId;
        processedSites += 1;
        await logger.error(
          "live_site_failed",
          "The last hours of a site could not be checked",
          {
            siteId,
            error:
              error instanceof Error ? error.message.slice(0, 500) : "unknown",
          },
        );
      }
    }
    if (stoppedEarly) break;
  }
  return {
    changes,
    failed,
    done: !stoppedEarly,
    ...(lastSiteId ? { lastSiteId } : {}),
  };
}
