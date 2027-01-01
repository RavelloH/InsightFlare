import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  listInsights,
  readInsight,
  readInsightChanges,
  readInsightGoalNames,
  readInsightSettings,
  requestInsightRun,
  saveInsightHandling,
  saveInsightSettings,
  startInsightsOfNewSites,
} from "@/lib/edge/insights/insight-store";
import { runInsightTask } from "@/lib/edge/insights/task";
import { createInvocationLogger } from "@/lib/edge/observability/logger";
import { runClaimedTask } from "@/lib/edge/scheduled-tasks/execution";
import type {
  ScheduledTaskContext,
  ScheduledTaskStopReason,
} from "@/lib/edge/scheduled-tasks/runner";
import {
  createSubrequestBudget,
  MIN_SUBREQUEST_LIMIT,
  withSubrequestBudget,
} from "@/lib/edge/scheduled-tasks/subrequest-budget";
import {
  CONTINUATION_DELAY_MS,
  MAX_CONTINUATIONS,
  RETRY_DELAY_MS,
  TaskRunner,
} from "@/lib/edge/scheduled-tasks/task-runner";
import type { Env } from "@/lib/edge/types";
import { insightDayAt } from "@/lib/insights/calendar";
import { createNotificationRule } from "@/lib/notifications/edge/rule-store";

const SITE = "site-1";
const TIME_ZONE = "Europe/Berlin";
const DAY_MS = 86_400_000;
/** 04:00 in Berlin. */
const NOW = Date.parse("2026-12-10T03:00:00Z");
const YESTERDAY = Date.parse("2026-12-09") / DAY_MS;

let db: DatabaseSync;
let env: Env;
const errors = vi.fn();

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  errors.mockReset();
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO users (id, username, email)
      VALUES ('user-1', 'owner', 'owner@example.test');
    INSERT INTO teams (id, name, slug, owner_user_id)
      VALUES ('team-1', 'Team', 'team', 'user-1');
    INSERT INTO sites (id, team_id, name, domain) VALUES
      ('site-1', 'team-1', 'Site', 'example.com'),
      ('site-2', 'team-1', 'Other', 'other.example');
    INSERT OR IGNORE INTO site_identities (site_pk, site_id)
      VALUES (1, 'site-1'), (2, 'site-2');
  `);
  env = {
    DB: createSqliteD1Database(db),
    MAIN_SECRET: "test-secret",
  } as unknown as Env;
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
});

let visits = 0;
/** Visitors at noon in Berlin on a day before yesterday (0) or later. */
function visitors(daysBefore: number, count: number, siteId = SITE) {
  const { site_pk: sitePk } = db
    .prepare("SELECT site_pk FROM site_identities WHERE site_id = ?")
    .get(siteId)!;
  const at = (YESTERDAY - daysBefore) * DAY_MS + 11 * 3_600_000;
  const insert = db.prepare(
    `INSERT INTO visits (visit_id, site_id, site_pk, visitor_id, session_id,
       status, started_at, last_activity_at, duration_ms, pathname, hostname,
       country)
     VALUES (?, ?, ?, ?, ?, 'finalized', ?, ?, 1000, '/', 'example.com', 'DE')`,
  );
  for (let index = 0; index < count; index += 1) {
    const id = `visit-${(visits += 1)}`;
    insert.run(id, siteId, sitePk!, `visitor-${index}`, id, at, at);
  }
}
function history(days: number, spikes: Record<number, number> = {}) {
  for (let before = 0; before < days; before += 1)
    visitors(before, spikes[before] ?? 20 + (before % 3));
}

const enable = (values: Partial<Parameters<typeof saveInsightSettings>[1]>) =>
  saveInsightSettings(env, {
    siteId: SITE,
    enabled: true,
    timeZone: TIME_ZONE,
    runSlot: 7,
    userId: "user-1",
    ...values,
  });
const run = (shouldStop?: () => ScheduledTaskStopReason | null) =>
  runInsightTask({
    env,
    logger: { error: errors },
    shouldStop,
  } as unknown as ScheduledTaskContext);
const settings = () => readInsightSettings(env, SITE);
const insights = async () =>
  (await listInsights(env, SITE, { limit: 50 })).items;
const changes = () =>
  db
    .prepare(
      "SELECT kind, day, notifiable FROM site_insight_changes ORDER BY id",
    )
    .all()
    .map((row) => ({ ...row, day: YESTERDAY - Number(row.day) }));
const tomorrow = (days = 1) => vi.setSystemTime(NOW + days * DAY_MS);

describe("the insight task", () => {
  it("has nothing to do without data or when it is turned off", async () => {
    await expect(run()).resolves.toMatchObject({ status: "skipped" });
    expect(await settings()).toBeNull();
    await enable({ enabled: false });
    visitors(0, 3);
    await expect(run()).resolves.toMatchObject({ status: "skipped" });
    expect(await settings()).toMatchObject({ enabled: false, pending: null });
  });

  it("starts by itself once a site has data", async () => {
    history(60, { 5: 200 });
    db.exec("UPDATE visits SET timezone = 'Mars/Base-' || visitor_id");
    db.exec(`UPDATE visits SET timezone = 'Asia/Tokyo'
      WHERE started_at = (SELECT MAX(started_at) FROM visits)`);
    await expect(run()).resolves.toMatchObject({
      status: "success",
      summary: { sitesProcessed: 1 },
    });
    // The more common ones are not time zones.
    const started = await settings();
    expect(started).toMatchObject({
      enabled: true,
      timeZone: "Asia/Tokyo",
      pending: null,
    });
    expect(started!.runSlot).toBeGreaterThanOrEqual(4);
    expect(started!.runSlot).toBeLessThanOrEqual(15);
    expect(await insights()).toMatchObject([{ family: "traffic" }]);
    expect(changes()).not.toContainEqual(
      expect.objectContaining({ notifiable: 1 }),
    );
    // The other site has no data yet.
    expect(await readInsightSettings(env, "site-2")).toBeNull();
  });

  it("tells what most of a change came from", async () => {
    history(60, { 0: 200 });
    const yesterday = YESTERDAY * DAY_MS;
    db.prepare(
      "UPDATE visits SET referrer_host = 'news.example' WHERE started_at >= ?",
    ).run(yesterday);
    db.exec(`
      INSERT INTO event_names (site_pk, name) VALUES (1, 'signup');
    `);
    db.prepare(
      `INSERT INTO events (site_pk, event_id, event_name_id, occurred_at,
         received_at, source, visit_id, properties_json, node_count,
         payload_bytes)
       SELECT 1, 'event-' || visit_id,
         (SELECT id FROM event_names WHERE name = 'signup'), started_at,
         started_at, 'browser', visit_id, '{}', 1, 2
       FROM visits`,
    ).run();
    await enable({});
    await run();

    const found = await insights();
    expect(
      found.find(
        ({ family, direction }) => family === "traffic" && direction === "up",
      )!.cause,
    ).toMatchObject({
      metric: "visitors",
      items: [{ metric: "source", name: "news.example", value: 200 }],
    });
    expect(found.find(({ family }) => family === "event")!.cause).toMatchObject(
      {
        metric: "event",
        page: { name: "/", value: 200, total: 200 },
      },
    );

    // Asking again finds causes that are not there, without a new day.
    db.exec(
      "UPDATE site_insights SET data_json = json_remove(data_json, '$.cause')",
    );
    await requestInsightRun(env, SITE);
    await expect(run()).resolves.toMatchObject({ summary: { days: 0 } });
    expect(
      (await insights()).filter(({ cause }) => cause).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("prefers the time zone of the team owner", async () => {
    visitors(0, 3);
    visitors(0, 3, "site-2");
    db.exec("UPDATE visits SET timezone = 'Asia/Tokyo'");
    db.exec(
      `UPDATE users SET preferences_json = '{"timeZone":"Europe/Paris"}'`,
    );
    await run();
    expect(await settings()).toMatchObject({ timeZone: "Europe/Paris" });
    db.exec("DELETE FROM site_insight_settings");
    db.exec("UPDATE users SET preferences_json = '{}'");
    db.exec("UPDATE visits SET timezone = '' WHERE site_id = 'site-2'");
    await run();
    expect(await settings()).toMatchObject({ timeZone: "Asia/Tokyo" });
    expect(await readInsightSettings(env, "site-2")).toMatchObject({
      timeZone: "UTC",
    });
  });

  it("shows the last 30 days when it is turned on, without messages", async () => {
    history(100, { 20: 200, 80: 200 });
    await enable({});
    expect(await settings()).toMatchObject({ pending: "history" });
    await expect(run()).resolves.toMatchObject({
      status: "success",
      summary: { sitesProcessed: 1, days: 30, failed: 0 },
    });

    expect(await settings()).toMatchObject({
      pending: null,
      failed: false,
      lastDay: YESTERDAY,
      lastRunAt: NOW,
      historyDays: 100,
    });
    // The spike before these 30 days is only part of the history.
    expect(await insights()).toMatchObject([
      {
        family: "traffic",
        status: "recovered",
        startDay: YESTERDAY - 20,
        timeZone: TIME_ZONE,
      },
    ]);
    expect(changes()).toEqual([
      { kind: "new", day: 20, notifiable: 0 },
      { kind: "recovered", day: 18, notifiable: 0 },
    ]);
    await expect(run()).resolves.toMatchObject({ status: "skipped" });
  });

  it("analyzes the day before once, when its time has come", async () => {
    history(60);
    await enable({ runSlot: 9 });
    await run();
    vi.setSystemTime(NOW + DAY_MS);
    visitors(-1, 200);
    // 04:00, but the site is set to 04:30.
    await expect(run()).resolves.toMatchObject({ status: "skipped" });
    vi.setSystemTime(NOW + DAY_MS + 30 * 60_000);
    await expect(run()).resolves.toMatchObject({
      summary: { days: 1, changes: 1 },
    });
    expect(changes()).toEqual([{ kind: "new", day: -1, notifiable: 1 }]);

    // Another time on the same day does not analyze it again.
    await enable({ runSlot: 40 });
    vi.setSystemTime(NOW + DAY_MS + 17 * 3_600_000);
    await expect(run()).resolves.toMatchObject({ status: "skipped" });
    expect(await insights()).toHaveLength(1);
  });

  it("analyzes now on request", async () => {
    history(60);
    await enable({ runSlot: 40 });
    await run();
    tomorrow();
    visitors(-1, 20);
    await expect(run()).resolves.toMatchObject({ status: "skipped" });
    expect(await requestInsightRun(env, SITE)).toBe(true);
    expect(await settings()).toMatchObject({ pending: "run" });
    await expect(run()).resolves.toMatchObject({ summary: { days: 1 } });
    // Asking again finds nothing new, but it is answered.
    await requestInsightRun(env, SITE);
    await expect(run()).resolves.toMatchObject({
      summary: { sitesProcessed: 1, days: 0 },
    });
    expect(await settings()).toMatchObject({
      pending: null,
      lastDay: YESTERDAY + 1,
    });
    await enable({ enabled: false });
    expect(await requestInsightRun(env, SITE)).toBe(false);
  });

  it("adds missing charts on request without judging again", async () => {
    history(60, { 5: 200 });
    await enable({});
    await run();
    const [before] = await insights();
    const { id } = before!;
    const told = changes();
    expect(
      await saveInsightHandling(env, {
        siteId: SITE,
        id,
        handling: "ignored",
        seenAt: before!.updatedAt,
        userId: "user-1",
      }),
    ).toBe("saved");
    const withChart = (await readInsight(env, SITE, id))!.series!;
    expect(withChart.values.length).toBeGreaterThan(5);
    db.exec(
      "UPDATE site_insights SET data_json = json_remove(data_json, '$.series')",
    );
    await run();
    expect((await readInsight(env, SITE, id))!.series).toBeUndefined();

    await requestInsightRun(env, SITE);
    await expect(run()).resolves.toMatchObject({ summary: { days: 0 } });
    expect((await readInsight(env, SITE, id))!.series).toEqual(withChart);
    expect(await insights()).toEqual([
      {
        ...before,
        updatedAt: expect.any(Number),
        handling: "ignored",
        handledAt: NOW,
        handledBy: "owner",
      },
    ]);
    expect(changes()).toEqual(told);
    expect(await settings()).toMatchObject({ pending: null, failed: false });
  });

  it("only adds charts that can be made as they would have been", async () => {
    history(125, { 20: 200 });
    await enable({});
    await run();
    const [spike] = await insights();
    const copy = (id: string, daysBefore: number, timeZone = TIME_ZONE) =>
      db
        .prepare(
          `INSERT INTO site_insights (id, site_id, family, direction, status,
             important, start_day, last_day, time_zone, data_json, created_at,
             updated_at)
           SELECT ?2, site_id, family, direction, status, important, ?1, ?1,
             ?3, json_remove(data_json, '$.series'), created_at, updated_at
           FROM site_insights WHERE id = ?4`,
        )
        .run(YESTERDAY - daysBefore, id, timeZone, spike!.id);
    copy("old", 80);
    copy("too-old", 129);
    copy("elsewhere", 80, "Asia/Tokyo");
    // Long after the chart of the old one.
    db.prepare("DELETE FROM site_insight_days WHERE day = ?").run(
      YESTERDAY - 65,
    );
    // Also when there is a new day.
    tomorrow();
    await requestInsightRun(env, SITE);
    await expect(run()).resolves.toMatchObject({ summary: { days: 1 } });
    const chart = async (id: string) =>
      (await readInsight(env, SITE, id))!.series;
    expect(await chart("old")).toMatchObject({ first: YESTERDAY - 91 });
    expect(await chart("too-old")).toBeUndefined();
    expect(await chart("elsewhere")).toBeUndefined();
  });

  it("makes up for a week and tells only what is still going on", async () => {
    history(60);
    await enable({});
    await run();
    for (const day of [1, 2, 3, 6, 7, 9, 10]) visitors(-day, 21);
    visitors(-4, 200);
    visitors(-5, 21);
    visitors(-8, 21);
    visitors(-11, 200);
    visitors(-12, 210);
    tomorrow(12);
    await expect(run()).resolves.toMatchObject({ summary: { days: 7 } });
    // The spike on the 4th is older than a week and is not judged anymore.
    expect(changes()).toEqual([{ kind: "new", day: -11, notifiable: 1 }]);
    const days = db
      .prepare("SELECT COUNT(*) AS count FROM site_insight_days")
      .get();
    expect(days).toEqual({ count: 72 });
  });

  it("does not tell a change that is over when it is made up for", async () => {
    history(60);
    await enable({});
    await run();
    visitors(-1, 200);
    for (const day of [2, 3, 4]) visitors(-day, 21);
    tomorrow(4);
    await run();
    expect(changes()).toEqual([
      { kind: "new", day: -1, notifiable: 0 },
      { kind: "recovered", day: -3, notifiable: 0 },
    ]);
  });

  it("keeps what the team decided until a change doubles", async () => {
    history(60);
    await enable({});
    await run();
    visitors(-1, 100);
    tomorrow();
    await run();
    const [{ id }] = await insights();
    const handle = async (
      handling: "ignored" | "normal" | null,
      siteId = SITE,
      seenAt?: number,
    ) =>
      saveInsightHandling(env, {
        siteId,
        id: id!,
        handling,
        seenAt: seenAt ?? (await insights())[0]!.updatedAt,
        userId: "user-1",
      });
    expect(await handle("ignored", "site-2")).toBe("missing");
    expect(await handle("ignored", SITE, NOW)).toBe("changed");
    // Nothing was decided, so no analysis has to start over.
    expect(
      db.prepare("SELECT SUM(decisions) AS n FROM site_insight_settings").get(),
    ).toMatchObject({ n: 0 });
    expect(await insights()).toMatchObject([{ handling: null }]);
    expect(await handle("ignored")).toBe("saved");
    const about = () =>
      db
        .prepare(
          "SELECT handled_peak IS json_extract(data_json, '$.peak') AS same, handled_peak AS peak FROM site_insights",
        )
        .get();
    expect(about()).toMatchObject({ same: 1 });
    expect(await insights()).toMatchObject([
      { handling: "ignored", handledBy: "owner", handledAt: NOW + DAY_MS },
    ]);
    const filtered = async (status: "open" | "handled") =>
      (await listInsights(env, SITE, { limit: 5, status })).items.length;
    expect([await filtered("open"), await filtered("handled")]).toEqual([0, 1]);

    visitors(-2, 110);
    tomorrow(2);
    await run();
    expect(await insights()).toMatchObject([{ handling: "ignored" }]);
    expect(changes()).toHaveLength(1);

    visitors(-3, 400);
    tomorrow(3);
    await run();
    expect(await insights()).toMatchObject([
      { handling: null, handledBy: null, handledAt: null, status: "open" },
    ]);
    expect(about()).toMatchObject({ peak: null });
    expect(changes().at(-1)).toEqual({
      kind: "bigger",
      day: -3,
      notifiable: 1,
    });

    // Over again, but nobody has to hear about it.
    await handle("normal");
    visitors(-4, 21);
    visitors(-5, 21);
    tomorrow(5);
    await run();
    expect(changes().at(-1)).toEqual({
      kind: "recovered",
      day: -5,
      notifiable: 0,
    });
    await handle(null);
    expect(await insights()).toMatchObject([
      { handling: null, handledAt: null },
    ]);
  });

  it("does not take back what has become the usual level", async () => {
    history(60);
    await enable({});
    await run();
    visitors(-1, 100);
    tomorrow();
    await run();
    const [{ id, updatedAt }] = await insights();
    const handle = (handling: "ignored" | "normal" | null) =>
      saveInsightHandling(env, {
        siteId: SITE,
        id: id!,
        handling,
        seenAt: updatedAt!,
        userId: "user-1",
      });
    expect(await handle("normal")).toBe("saved");
    db.exec("UPDATE site_insights SET status = 'level'");
    expect(await handle(null)).toBe("changed");
    expect(await insights()).toMatchObject([{ handling: "normal" }]);

    // One that is already the usual level needs no such decision.
    db.exec("UPDATE site_insights SET handling = NULL");
    expect(await handle("normal")).toBe("changed");
    expect(await insights()).toMatchObject([{ handling: null }]);
    expect(await handle("ignored")).toBe("saved");
    expect(await handle(null)).toBe("saved");
  });

  it("does not start over for a decision that was already made", async () => {
    history(60);
    await enable({});
    await run();
    visitors(-1, 100);
    tomorrow();
    await run();
    const [{ id, updatedAt }] = await insights();
    const counted = [];
    for (const handling of [null, "ignored", "ignored", null, null] as const) {
      const result = await saveInsightHandling(env, {
        siteId: SITE,
        id: id!,
        handling,
        seenAt: updatedAt!,
        userId: "user-1",
      });
      expect(result).toBe("saved");
      counted.push(
        (
          db
            .prepare("SELECT SUM(decisions) AS n FROM site_insight_settings")
            .get() as { n: number }
        ).n,
      );
    }
    expect(counted).toEqual([0, 1, 1, 2, 2]);
  });

  it("keeps the first of two equal decisions", async () => {
    history(60);
    await enable({});
    await run();
    visitors(-1, 100);
    tomorrow();
    await run();
    const [{ id, updatedAt }] = await insights();
    const ignore = () =>
      saveInsightHandling(env, {
        siteId: SITE,
        id: id!,
        handling: "ignored",
        seenAt: updatedAt!,
        userId: "user-1",
      });
    expect(await ignore()).toBe("saved");
    db.exec("UPDATE site_insights SET handled_at = 1, handled_peak = 2");
    expect(await ignore()).toBe("saved");
    expect(
      db
        .prepare(
          "SELECT handled_at AS at, handled_peak AS peak FROM site_insights",
        )
        .get(),
    ).toMatchObject({ at: 1, peak: 2 });
  });

  it("starts over when someone decides while it runs", async () => {
    history(60);
    await enable({});
    await run();
    visitors(-1, 100);
    tomorrow();
    await run();
    visitors(-2, 400);
    tomorrow(2);
    const [seen] = await insights();
    // Right before the first attempt is stored.
    const batch = env.DB.batch.bind(env.DB);
    let decided: string | undefined;
    env.DB.batch = async (statements) => {
      if (!decided) {
        decided = "started";
        decided = await saveInsightHandling(env, {
          siteId: SITE,
          id: seen!.id,
          handling: "ignored",
          seenAt: seen!.updatedAt,
          userId: "user-1",
        });
      }
      return batch(statements);
    };
    await run();
    expect(decided).toBe("saved");
    // The decision was about the smaller change.
    expect(await insights()).toMatchObject([
      { handling: null, handledAt: null },
    ]);
    expect(changes()).toMatchObject([{ kind: "new" }, { kind: "bigger" }]);
  });

  it("goes on where it was stopped", async () => {
    history(100, { 20: 200 });
    await enable({});
    const counted = () =>
      Number(
        db.prepare("SELECT COUNT(*) AS n FROM site_insight_days").get()!.n,
      );
    await expect(
      run(() => (counted() >= 14 ? "time_limit" : null)),
    ).resolves.toMatchObject({ stopped: "time_limit" });
    const before = counted();
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(92);
    expect(await settings()).toMatchObject({ pending: "history" });
    await run();
    expect(counted()).toBe(92);
    expect(await insights()).toHaveLength(1);
  });

  it("waits with the history when enough was read today", async () => {
    history(100);
    await enable({});
    db.prepare(
      `INSERT INTO scheduled_task_runs (id, invocation_id, task_key, task_name,
         trigger_type, status, started_at_ms, summary_json, expires_at)
       VALUES ('r', 'i', 'site_insights', 'n', 'cron', 'success', ?, ?, 0)`,
    ).run(NOW - 60_000, JSON.stringify({ historyRows: 2_000_000 }));
    await expect(run()).resolves.toMatchObject({
      summary: { sitesProcessed: 0, waiting: 1 },
    });
    expect(await settings()).toMatchObject({ pending: "history" });
    tomorrow();
    visitors(-1, 21);
    await expect(run()).resolves.toMatchObject({
      summary: { sitesProcessed: 1, waiting: 0 },
    });
  });

  it("waits for enough history", async () => {
    history(20);
    await enable({});
    await run();
    expect(await settings()).toMatchObject({
      historyDays: 20,
      lastDay: YESTERDAY,
      pending: null,
    });
    // Without any visit there is no first day.
    await saveInsightSettings(env, {
      siteId: "site-2",
      enabled: true,
      timeZone: "UTC",
      runSlot: 4,
      userId: "user-1",
    });
    await run();
    expect(await readInsightSettings(env, "site-2")).toMatchObject({
      historyDays: null,
      lastDay: YESTERDAY,
    });
    expect(errors).not.toHaveBeenCalled();
  });

  it("counts the days again for another time zone", async () => {
    history(60, { 0: 200 });
    await enable({});
    await run();
    await enable({ timeZone: "Asia/Tokyo" });
    expect(await settings()).toMatchObject({ pending: "run" });
    await run();
    expect(await settings()).toMatchObject({
      pending: null,
      timeZone: "Asia/Tokyo",
    });
    const zones = db
      .prepare("SELECT DISTINCT time_zone FROM site_insight_days")
      .all();
    expect(zones).toEqual([{ time_zone: "Asia/Tokyo" }]);

    // What was found belongs to the days as they were then.
    visitors(-1, 20);
    visitors(-2, 20);
    tomorrow(2);
    await run();
    expect(await insights()).toMatchObject([
      { status: "recovered", timeZone: TIME_ZONE },
    ]);
  });

  it("does not blame new settings for a failure of the old ones", async () => {
    history(60);
    await enable({});
    db.exec("UPDATE site_insight_settings SET levels_json = '{}'");
    errors.mockImplementationOnce(() => enable({ timeZone: "Asia/Tokyo" }));
    await expect(run()).resolves.toMatchObject({ summary: { failed: 1 } });
    expect(await settings()).toMatchObject({
      timeZone: "Asia/Tokyo",
      failed: false,
    });
  });

  it("counts a new goal for the days before it", async () => {
    history(60);
    await enable({});
    await run();
    db.prepare(
      `INSERT INTO analysis_definitions (id, site_id, kind, name, config_json,
         config_version) VALUES ('goal-1', ?, 'goal', 'Home', ?, 1)`,
    ).run(
      SITE,
      JSON.stringify({
        filterDslVersion: 1,
        filterDsl: 'page.path eq "/"',
      }),
    );
    visitors(-1, 21);
    tomorrow();
    await run();
    const counted = db
      .prepare(
        "SELECT COUNT(*) AS n FROM site_insight_days WHERE goals_json <> '{}'",
      )
      .get();
    expect(counted).toEqual({ n: 61 });
    expect(
      await readInsightGoalNames(env, SITE, [
        { signals: [{ metric: "goal", name: "goal-1" }] as never },
      ]),
    ).toEqual({ "goal-1": "Home" });
    expect(await readInsightGoalNames(env, SITE, [])).toEqual({});
  });

  it("goes on with other sites when one fails, and tries later", async () => {
    history(60);
    visitors(0, 5, "site-2");
    await enable({});
    await enable({ siteId: "site-2", timeZone: "UTC" });
    db.exec(
      "UPDATE site_insight_settings SET levels_json = '{}' WHERE site_id = 'site-1'",
    );
    await expect(run()).resolves.toMatchObject({
      status: "partial",
      summary: { sitesProcessed: 1, failed: 1 },
    });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(await settings()).toMatchObject({ failed: true });
    await expect(run()).resolves.toMatchObject({ status: "skipped" });

    db.exec("UPDATE site_insight_settings SET levels_json = '[]'");
    vi.setSystemTime(NOW + 3 * 3_600_000);
    await expect(run()).resolves.toMatchObject({ status: "success" });
    expect(await settings()).toMatchObject({ failed: false });
  });

  it("stores nothing when the settings change while it works", async () => {
    history(60, { 5: 200 });
    await enable({});
    let calls = 0;
    const result = await runInsightTask({
      env: {
        ...env,
        DB: {
          prepare: (sql: string) => env.DB.prepare(sql),
          batch: (statements: D1PreparedStatement[]) => {
            // Just before the first result is stored.
            if (statements.length > 2 && calls === 0) {
              const pending = db
                .prepare("SELECT COUNT(*) AS n FROM site_insight_days")
                .get()!.n;
              if (Number(pending) === 60) {
                calls += 1;
                db.exec("UPDATE site_insight_settings SET enabled = 0");
              }
            }
            return env.DB.batch(statements);
          },
        } as unknown as D1Database,
      },
      logger: { error: errors },
    } as unknown as ScheduledTaskContext);
    expect(calls).toBe(1);
    expect(result).toMatchObject({ summary: { sitesProcessed: 0 } });
    expect(await insights()).toEqual([]);
    expect(changes()).toEqual([]);
  });

  it("removes everything with the site", async () => {
    history(60, { 5: 200 });
    await enable({});
    await run();
    expect(await insights()).toHaveLength(1);
    db.prepare("DELETE FROM sites WHERE id = ?").run(SITE);
    for (const table of [
      "site_insight_settings",
      "site_insight_days",
      "site_insights",
      "site_insight_changes",
    ])
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({
        n: 0,
      });
  });

  it("completes a 92-day backfill across continuations under a 50-subrequest D1 limit", async () => {
    history(100, { 20: 200 });
    await enable({});
    const nowSec = Math.trunc(NOW / 1000);
    db.prepare(
      `INSERT OR REPLACE INTO scheduled_task_schedule_state
         (task_key, enabled, next_run_at, schedule_anchor_at)
       VALUES ('site_insights', 1, ?, ?)`,
    ).run(nowSec, nowSec);

    const createCountingD1 = (limit: number) => {
      const base = createSqliteD1Database(db);
      let subrequests = 0;
      const bump = () => {
        subrequests += 1;
        if (subrequests > limit) {
          throw new Error(`Too many subrequests (${subrequests} > ${limit})`);
        }
      };
      const rawMap = new WeakMap<object, D1PreparedStatement>();
      const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
        const proxy = new Proxy(stmt, {
          get(target, prop, receiver) {
            if (prop === "bind") {
              return (...args: unknown[]) => wrap(target.bind(...args));
            }
            if (
              prop === "all" ||
              prop === "first" ||
              prop === "run" ||
              prop === "raw"
            ) {
              return (...args: unknown[]) => {
                bump();
                return (
                  target[prop] as (...values: unknown[]) => Promise<unknown>
                )(...args);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        rawMap.set(proxy, stmt);
        return proxy;
      };
      return {
        d1: {
          prepare(sql: string) {
            return wrap(base.prepare(sql));
          },
          batch(batchStatements: D1PreparedStatement[]) {
            bump();
            return base.batch(
              batchStatements.map((item) => rawMap.get(item) ?? item),
            );
          },
        } as unknown as D1Database,
        count: () => subrequests,
        reset: () => {
          subrequests = 0;
        },
      };
    };

    const counter = createCountingD1(50);
    let invocations = 0;
    let stoppedCount = 0;
    for (;;) {
      invocations += 1;
      expect(invocations).toBeLessThanOrEqual(20);
      counter.reset();
      const claimToken = `claim-${invocations}`;
      db.prepare(
        `UPDATE scheduled_task_schedule_state
         SET claim_token = ?, claim_expires_at = ?
         WHERE task_key = 'site_insights'`,
      ).run(claimToken, nowSec + 600);
      const budget = createSubrequestBudget(50, 10);
      const trackedEnv = withSubrequestBudget(
        { DB: counter.d1, MAIN_SECRET: "test-secret" } as unknown as Env,
        budget,
      );
      const logger = createInvocationLogger({
        source: "do",
        trigger: "scheduled",
      });
      const result = await runClaimedTask(
        trackedEnv,
        {
          taskKey: "site_insights",
          claimToken,
          triggerType: "cron",
          scheduledTime: NOW,
          subrequestBudget: budget,
          shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
        },
        logger,
      );
      expect(result.ok).toBe(true);
      expect(counter.count()).toBeLessThanOrEqual(50);
      // Claim is released and run row is finalized on every invocation.
      expect(
        db
          .prepare(
            "SELECT claim_token, claim_expires_at FROM scheduled_task_schedule_state WHERE task_key = 'site_insights'",
          )
          .get(),
      ).toEqual({ claim_token: null, claim_expires_at: null });
      const latestRun = db
        .prepare(
          "SELECT status, id FROM scheduled_task_runs ORDER BY started_at_ms DESC, rowid DESC LIMIT 1",
        )
        .get() as { status: string; id: string };
      expect(latestRun.status).toBe("success");
      const logCount = Number(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM scheduled_task_run_logs WHERE run_id = ?",
          )
          .get(latestRun.id)!.n,
      );
      expect(logCount).toBeGreaterThan(0);

      if (!result.ok || !result.outcome.stopped) break;
      expect(result.outcome.stopped).toBe("subrequest_limit");
      stoppedCount += 1;
    }

    expect(stoppedCount).toBeGreaterThan(0);
    expect(
      Number(
        db.prepare("SELECT COUNT(*) AS n FROM site_insight_days").get()!.n,
      ),
    ).toBe(92);
    expect(await settings()).toMatchObject({
      pending: null,
      lastDay: YESTERDAY,
    });
    expect(await insights()).toHaveLength(1);
  });

  it("stops startInsightsOfNewSites cooperatively and batches setting inserts", async () => {
    for (let index = 3; index <= 52; index += 1) {
      const id = `site-${String(index).padStart(2, "0")}`;
      db.prepare(
        "INSERT INTO sites (id, team_id, name, domain) VALUES (?, 'team-1', ?, ?)",
      ).run(id, `Site ${index}`, `${id}.example`);
      db.prepare(
        "INSERT INTO site_identities (site_pk, site_id) VALUES (?, ?)",
      ).run(index, id);
      visitors(0, 1, id);
    }

    const batchStatements: string[][] = [];
    const tracedEnv = {
      DB: createSqliteD1Database(db, {
        preparedSql: [],
        bindings: [],
        batchStatements,
      }),
      MAIN_SECRET: "test-secret",
    } as unknown as Env;

    let checks = 0;
    const outcome = await startInsightsOfNewSites(tracedEnv, {
      shouldStop: () => ((checks += 1) > 6 ? "subrequest_limit" : null),
    });
    expect(outcome.stopped).toBe(true);
    expect(batchStatements).toHaveLength(1);
    expect(batchStatements[0]).toHaveLength(5);
    expect(
      Number(
        db.prepare("SELECT COUNT(*) AS n FROM site_insight_settings").get()!.n,
      ),
    ).toBe(5);

    // Onboard the remaining 45 sites under a 50-subrequest budget across continuations.
    let totalRuns = 0;
    for (;;) {
      totalRuns += 1;
      expect(totalRuns).toBeLessThanOrEqual(5);
      const budget = createSubrequestBudget(50, 10);
      const budgetedEnv = withSubrequestBudget(env, budget);
      const step = await startInsightsOfNewSites(budgetedEnv, {
        shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
        subrequestBudget: budget,
      });
      expect(budget.used()).toBeLessThanOrEqual(40);
      if (!step.stopped) break;
    }
    expect(
      Number(
        db.prepare("SELECT COUNT(*) AS n FROM site_insight_settings").get()!.n,
      ),
    ).toBe(50);
  });

  it("stops checking 25 quiet sites before exceeding the 50-subrequest budget", async () => {
    for (let index = 1; index <= 25; index += 1) {
      const id = `quiet-${String(index).padStart(2, "0")}`;
      db.prepare(
        "INSERT INTO sites (id, team_id, name, domain) VALUES (?, 'team-1', ?, ?)",
      ).run(id, `Quiet ${index}`, `${id}.example`);
      db.prepare(
        "INSERT INTO site_identities (site_pk, site_id) VALUES (?, ?)",
      ).run(index + 10, id);
      db.prepare(
        `INSERT INTO site_insight_settings
           (site_id, enabled, time_zone, run_slot, pending, first_day, last_day, updated_at)
         VALUES (?, 1, 'UTC', 40, NULL, ?, ?, ?)`,
      ).run(id, YESTERDAY - 30, YESTERDAY, NOW);
    }

    const budget = createSubrequestBudget(50, 10);
    const trackedEnv = withSubrequestBudget(env, budget);
    const outcome = await runInsightTask({
      env: trackedEnv,
      logger: { error: errors, warn: vi.fn() },
      subrequestBudget: budget,
      shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
    } as unknown as ScheduledTaskContext);

    expect(outcome.stopped).toBe("subrequest_limit");
    expect(outcome.status).toBe("success");
    expect(budget.used()).toBeLessThanOrEqual(45);
    expect(errors).not.toHaveBeenCalled();
  });

  it("guards markInsightFailure so logs flush and claims release cleanly", async () => {
    history(60);
    await enable({});
    db.exec("UPDATE site_insight_settings SET levels_json = '{}'");
    const nowSec = Math.trunc(NOW / 1000);
    const claimToken = "claim-fail-mark";
    db.prepare(
      `INSERT OR REPLACE INTO scheduled_task_schedule_state
         (task_key, enabled, next_run_at, schedule_anchor_at, claim_token, claim_expires_at)
       VALUES ('site_insights', 1, ?, ?, ?, ?)`,
    ).run(nowSec, nowSec, claimToken, nowSec + 600);

    const baseDb = createSqliteD1Database(db);
    const failingMarkEnv = {
      ...env,
      DB: {
        prepare(sql: string) {
          const stmt = baseDb.prepare(sql);
          if (!sql.includes("SET failed_at = ?")) return stmt;
          return {
            ...stmt,
            bind: () => ({
              ...stmt,
              run: async () => {
                throw new Error("Too many subrequests");
              },
            }),
          } as unknown as D1PreparedStatement;
        },
        batch: (batchStatements: D1PreparedStatement[]) =>
          baseDb.batch(batchStatements),
      } as unknown as D1Database,
    } as Env;

    const observability = createInvocationLogger({
      source: "do",
      trigger: "scheduled",
    });
    const result = await runClaimedTask(
      failingMarkEnv,
      {
        taskKey: "site_insights",
        claimToken,
        triggerType: "cron",
        scheduledTime: NOW,
      },
      observability,
    );

    expect(result).toMatchObject({
      ok: true,
      outcome: {
        status: "partial",
        summary: { failed: 1 },
      },
    });
    const runRow = db
      .prepare(
        "SELECT id, status FROM scheduled_task_runs WHERE task_key = 'site_insights'",
      )
      .get() as { id: string; status: string };
    expect(runRow.status).toBe("partial");
    const logEvents = db
      .prepare(
        "SELECT level, event FROM scheduled_task_run_logs WHERE run_id = ? ORDER BY sequence",
      )
      .all(runRow.id) as Array<{ level: string; event: string }>;
    expect(logEvents).toContainEqual({ level: "error", event: "site_failed" });
    expect(logEvents).toContainEqual({
      level: "warn",
      event: "site_failure_mark_failed",
    });
    expect(
      db
        .prepare(
          "SELECT claim_token, claim_expires_at FROM scheduled_task_schedule_state WHERE task_key = 'site_insights'",
        )
        .get(),
    ).toEqual({ claim_token: null, claim_expires_at: null });
  });

  it("guards readEnabledInsightSettings errors inside runInsightTask", async () => {
    const warn = vi.fn();
    const baseDb = createSqliteD1Database(db);
    let enabledReads = 0;
    const failingReadEnv = {
      ...env,
      DB: {
        prepare(sql: string) {
          const stmt = baseDb.prepare(sql);
          if (
            sql.includes("FROM site_insight_settings\n      WHERE enabled = 1")
          ) {
            enabledReads += 1;
            if (enabledReads >= 2) {
              return {
                ...stmt,
                all: async () => {
                  throw new Error("Too many subrequests");
                },
              } as unknown as D1PreparedStatement;
            }
          }
          return stmt;
        },
        batch: (batchStatements: D1PreparedStatement[]) =>
          baseDb.batch(batchStatements),
      } as unknown as D1Database,
    } as Env;

    const outcome = await runInsightTask({
      env: failingReadEnv,
      logger: { error: errors, warn },
    } as unknown as ScheduledTaskContext);
    expect(outcome).toMatchObject({
      status: "success",
      stopped: "subrequest_limit",
      checkpoint: { phase: "daily" },
      summary: { failed: 0 },
    });
    expect(warn).toHaveBeenCalledWith(
      "settings_read_failed",
      expect.any(String),
      expect.objectContaining({ error: "Too many subrequests" }),
    );
  });

  it("progresses past 25 quiet prefix sites through live, notifications, and daily across continuations and DO cold restart", async () => {
    const createCountingD1 = (limit: number) => {
      const base = createSqliteD1Database(db);
      let subrequests = 0;
      const bump = () => {
        subrequests += 1;
        if (subrequests > limit) {
          throw new Error(`Too many subrequests (${subrequests} > ${limit})`);
        }
      };
      const rawMap = new WeakMap<object, D1PreparedStatement>();
      const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
        const proxy = new Proxy(stmt, {
          get(target, prop, receiver) {
            if (prop === "bind") {
              return (...args: unknown[]) => wrap(target.bind(...args));
            }
            if (
              prop === "all" ||
              prop === "first" ||
              prop === "run" ||
              prop === "raw"
            ) {
              return (...args: unknown[]) => {
                bump();
                return (
                  target[prop] as (...values: unknown[]) => Promise<unknown>
                )(...args);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        rawMap.set(proxy, stmt);
        return proxy;
      };
      return {
        d1: {
          prepare(sql: string) {
            return wrap(base.prepare(sql));
          },
          batch(batchStatements: D1PreparedStatement[]) {
            bump();
            return base.batch(
              batchStatements.map((item) => rawMap.get(item) ?? item),
            );
          },
        } as unknown as D1Database,
        count: () => subrequests,
        reset: () => {
          subrequests = 0;
        },
      };
    };

    // 25 quiet prefix sites (already up to date for daily, quiet for live).
    for (let index = 1; index <= 25; index += 1) {
      const id = `a-quiet-${String(index).padStart(2, "0")}`;
      db.prepare(
        "INSERT INTO sites (id, team_id, name, domain) VALUES (?, 'team-1', ?, ?)",
      ).run(id, `Quiet ${index}`, `${id}.example`);
      db.prepare(
        "INSERT INTO site_identities (site_pk, site_id) VALUES (?, ?)",
      ).run(index + 10, id);
      db.prepare(
        `INSERT INTO site_insight_settings
           (site_id, enabled, time_zone, run_slot, pending, first_day, last_day, updated_at)
         VALUES (?, 1, 'UTC', 40, NULL, ?, ?, ?)`,
      ).run(id, YESTERDAY - 30, YESTERDAY, NOW);
    }

    // 26th site sorted AFTER all 25 quiet sites: has baseline + live spike AND daily due.
    const lateSiteId = "z-site-26";
    db.prepare(
      "INSERT INTO sites (id, team_id, name, domain) VALUES (?, 'team-1', 'Late Site', 'late.example')",
    ).run(lateSiteId);
    db.prepare(
      "INSERT INTO site_identities (site_pk, site_id) VALUES (50, ?)",
    ).run(lateSiteId);
    // Seed 20 days of baseline history on z-site-26 and run initial history analysis.
    for (let before = 1; before <= 35; before += 1) {
      visitors(before, 15, lateSiteId);
    }
    await saveInsightSettings(env, {
      siteId: lateSiteId,
      enabled: true,
      timeZone: "UTC",
      runSlot: 4,
      userId: "user-1",
    });
    // Build initial history up to YESTERDAY - 1 (so YESTERDAY is due in daily phase).
    vi.setSystemTime(NOW - DAY_MS);
    await run();
    vi.setSystemTime(NOW);
    // Add yesterday's visits (for daily analysis) and a live spike in the last hour.
    visitors(0, 15, lateSiteId);
    const spikeAt = NOW - 30 * 60_000;
    const insertVisit = db.prepare(
      `INSERT INTO visits (visit_id, site_id, site_pk, visitor_id, session_id,
         status, started_at, last_activity_at, duration_ms, pathname, hostname,
         country)
       VALUES (?, ?, 50, ?, ?, 'finalized', ?, ?, 1000, '/', 'late.example', 'DE')`,
    );
    for (let index = 0; index < 80; index += 1) {
      insertVisit.run(
        `late-spike-${index}`,
        lateSiteId,
        `late-visitor-${index}`,
        `late-spike-${index}`,
        spikeAt,
        spikeAt,
      );
    }

    // Create an enabled health notification rule that listens for live insights.
    db.prepare(
      `INSERT OR IGNORE INTO team_members (team_id, user_id, role, site_ids_json)
       VALUES ('team-1', 'user-1', 'owner', '[]')`,
    ).run();
    await createNotificationRule(
      env,
      {
        isAdmin: true,
        user: {
          id: "user-1",
          username: "owner",
          email: "owner@example.test",
          name: "Owner",
          systemRole: "admin",
        },
      } as never,
      {
        teamId: "team-1",
        siteId: lateSiteId,
        name: "Live alert",
        type: "health",
        schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
        recipient: { mode: "all_team_members" },
        condition: {
          check: "insight",
          categories: ["traffic", "data"],
          direction: "both",
          importantOnly: false,
          moments: ["live"],
        },
      },
    );

    const nowSec = Math.trunc(NOW / 1000);
    db.prepare(
      `INSERT OR REPLACE INTO scheduled_task_schedule_state
         (task_key, enabled, next_run_at, schedule_anchor_at)
       VALUES ('site_insights', 1, ?, ?)`,
    ).run(nowSec, nowSec);

    // Minimal DurableObjectStorage + TaskRunner harness to exercise real DO cold restart.
    const storageValues = new Map<string, unknown>();
    let alarmAt: number | null = null;
    const storage = {
      get: async (key: string) => structuredClone(storageValues.get(key)),
      put: async (key: string, value: unknown) => {
        storageValues.set(key, structuredClone(value));
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number) => {
        alarmAt = at;
      },
    };
    const counter = createCountingD1(50);
    const runnerEnv = {
      DB: counter.d1,
      MAIN_SECRET: "test-secret",
    } as unknown as Env;
    const makeRunner = () =>
      new TaskRunner(
        { storage, waitUntil: vi.fn() } as unknown as DurableObjectState,
        runnerEnv,
      );

    let runner = makeRunner();
    expect(
      await runner.start({
        taskKey: "site_insights",
        trigger: "cron",
        scheduledTime: NOW,
      }),
    ).toBe(true);

    let rounds = 0;
    const perRoundCounts: number[] = [];
    while (alarmAt !== null && alarmAt <= Date.now()) {
      rounds += 1;
      expect(rounds).toBeLessThanOrEqual(MAX_CONTINUATIONS);
      // Simulate a DO cold restart right after the first continuation is persisted.
      if (rounds === 2) {
        runner = makeRunner();
      }
      alarmAt = null;
      counter.reset();
      await runner.alarm();
      perRoundCounts.push(counter.count());
      expect(counter.count()).toBeLessThanOrEqual(50);
    }

    // Must take multiple continuations (because 25 quiet prefix sites exceed 1 invocation),
    // yet finish well below MAX_CONTINUATIONS.
    expect(rounds).toBeGreaterThan(1);
    expect(rounds).toBeLessThan(15);

    // Late site (after the 25 quiet prefix sites) must have been checked for live spike,
    // notified via live health rule, AND analyzed in the daily phase.
    const lateInsights = (await listInsights(env, lateSiteId, { limit: 10 }))
      .items;
    expect(lateInsights.some((item) => item.live?.active)).toBe(true);
    const notificationCount = Number(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM notification_messages WHERE site_id = ?",
        )
        .get(lateSiteId)!.n,
    );
    expect(notificationCount).toBeGreaterThanOrEqual(1);
    expect(await readInsightSettings(env, lateSiteId)).toMatchObject({
      lastDay: YESTERDAY,
      pending: null,
    });
    expect(storageValues.get("state")).toEqual({});
  });

  it(
    "completes complex-goal site analysis under a 50-subrequest limit without exhausting reserve",
    { timeout: 15_000 },
    async () => {
      history(14, { 5: 120 });
      await enable({});
      // 16 complex goals force goal-summary.ts to recursively split queries per day.
      for (let g = 0; g < 16; g += 1) {
        const clauses = Array.from(
          { length: 8 },
          (_, k) => `event.payload("/cg_${k}") eq "v_${g}_${k}"`,
        ).join(" OR ");
        db.prepare(
          `INSERT INTO analysis_definitions
           (id, site_id, kind, name, config_json, config_version)
         VALUES (?, ?, 'goal', ?, ?, 1)`,
        ).run(
          `cg-${g}`,
          SITE,
          `Complex ${g}`,
          JSON.stringify({
            filterDslVersion: 1,
            filterDsl: `event.name eq "cg_ev_${g}" AND (${clauses})`,
          }),
        );
      }

      const nowSec = Math.trunc(NOW / 1000);
      db.prepare(
        `INSERT OR REPLACE INTO scheduled_task_schedule_state
         (task_key, enabled, next_run_at, schedule_anchor_at)
       VALUES ('site_insights', 1, ?, ?)`,
      ).run(nowSec, nowSec);

      const createCountingD1 = (limit: number) => {
        const base = createSqliteD1Database(db);
        let subrequests = 0;
        const bump = () => {
          subrequests += 1;
          if (subrequests > limit) {
            throw new Error(`Too many subrequests (${subrequests} > ${limit})`);
          }
        };
        const rawMap = new WeakMap<object, D1PreparedStatement>();
        const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
          const proxy = new Proxy(stmt, {
            get(target, prop, receiver) {
              if (prop === "bind") {
                return (...args: unknown[]) => wrap(target.bind(...args));
              }
              if (
                prop === "all" ||
                prop === "first" ||
                prop === "run" ||
                prop === "raw"
              ) {
                return (...args: unknown[]) => {
                  bump();
                  return (
                    target[prop] as (...values: unknown[]) => Promise<unknown>
                  )(...args);
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          rawMap.set(proxy, stmt);
          return proxy;
        };
        return {
          d1: {
            prepare(sql: string) {
              return wrap(base.prepare(sql));
            },
            batch(batchStatements: D1PreparedStatement[]) {
              bump();
              return base.batch(
                batchStatements.map((item) => rawMap.get(item) ?? item),
              );
            },
          } as unknown as D1Database,
          count: () => subrequests,
          reset: () => {
            subrequests = 0;
          },
        };
      };

      const counter = createCountingD1(50);
      let checkpoint: Record<string, unknown> | undefined;
      let invocations = 0;
      for (;;) {
        invocations += 1;
        expect(invocations).toBeLessThanOrEqual(30);
        counter.reset();
        const claimToken = `cg-claim-${invocations}`;
        db.prepare(
          `UPDATE scheduled_task_schedule_state
         SET claim_token = ?, claim_expires_at = ?
         WHERE task_key = 'site_insights'`,
        ).run(claimToken, nowSec + 600);
        const budget = createSubrequestBudget(50, 10);
        const trackedEnv = withSubrequestBudget(
          { DB: counter.d1, MAIN_SECRET: "test-secret" } as unknown as Env,
          budget,
        );
        const logger = createInvocationLogger({
          source: "do",
          trigger: "scheduled",
        });
        const result = await runClaimedTask(
          trackedEnv,
          {
            taskKey: "site_insights",
            claimToken,
            triggerType: "cron",
            scheduledTime: NOW,
            subrequestBudget: budget,
            checkpoint,
            shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
          },
          logger,
        );
        expect(result.ok).toBe(true);
        expect(counter.count()).toBeLessThanOrEqual(50);
        expect(
          db
            .prepare(
              "SELECT claim_token FROM scheduled_task_schedule_state WHERE task_key = 'site_insights'",
            )
            .get(),
        ).toEqual({ claim_token: null });
        if (!result.ok || !result.outcome.stopped) break;
        checkpoint = result.outcome.checkpoint;
      }

      expect(invocations).toBeGreaterThan(1);
      expect(await settings()).toMatchObject({
        pending: null,
        lastDay: YESTERDAY,
      });
    },
  );

  it("distinguishes retryable global D1 read errors from per-site partial failures", async () => {
    history(40);
    await enable({});
    const nowSec = Math.trunc(NOW / 1000);
    db.prepare(
      `INSERT OR REPLACE INTO scheduled_task_schedule_state
         (task_key, enabled, next_run_at, schedule_anchor_at)
       VALUES ('site_insights', 1, ?, ?)`,
    ).run(nowSec, nowSec);

    const baseDb = createSqliteD1Database(db);
    let failSettings = true;
    let failHistory = true;
    const transientD1 = {
      prepare(sql: string) {
        const stmt = baseDb.prepare(sql);
        if (
          failSettings &&
          sql.includes("FROM site_insight_settings\n      WHERE enabled = 1")
        ) {
          return {
            ...stmt,
            all: async () => {
              failSettings = false;
              throw new Error("D1_ERROR: database temporarily unavailable");
            },
          } as unknown as D1PreparedStatement;
        }
        if (
          failHistory &&
          sql.includes("FROM scheduled_task_runs") &&
          sql.includes("historyRows")
        ) {
          return {
            ...stmt,
            bind: (...args: unknown[]) => {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                first: async () => {
                  failHistory = false;
                  throw new Error("D1_ERROR: history query timeout");
                },
              } as unknown as D1PreparedStatement;
            },
          } as unknown as D1PreparedStatement;
        }
        return stmt;
      },
      batch: (batchStatements: D1PreparedStatement[]) =>
        baseDb.batch(batchStatements),
    } as unknown as D1Database;

    const storageValues = new Map<string, unknown>();
    let alarmAt: number | null = null;
    const storage = {
      get: async (key: string) => structuredClone(storageValues.get(key)),
      put: async (key: string, value: unknown) => {
        storageValues.set(key, structuredClone(value));
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number) => {
        alarmAt = at;
      },
    };
    const runner = new TaskRunner(
      { storage, waitUntil: vi.fn() } as unknown as DurableObjectState,
      { DB: transientD1, MAIN_SECRET: "test-secret" } as unknown as Env,
    );

    await runner.start({
      taskKey: "site_insights",
      trigger: "cron",
      scheduledTime: NOW,
    });

    // Attempt 1: global readEnabledInsightSettings fails -> run fails, releaseTask records error, retry scheduled.
    alarmAt = null;
    await runner.alarm();
    expect(
      db
        .prepare(
          "SELECT claim_token, last_error FROM scheduled_task_schedule_state WHERE task_key = 'site_insights'",
        )
        .get(),
    ).toEqual({
      claim_token: null,
      last_error: "Error: D1_ERROR: database temporarily unavailable",
    });
    expect(alarmAt).toBe(NOW + RETRY_DELAY_MS);

    // Attempt 2 (retry 1): global readHistoryRowsToday fails -> run fails, releaseTask records error, retry 2 scheduled.
    vi.setSystemTime(NOW + RETRY_DELAY_MS);
    alarmAt = null;
    await runner.alarm();
    expect(
      db
        .prepare(
          "SELECT claim_token, last_error FROM scheduled_task_schedule_state WHERE task_key = 'site_insights'",
        )
        .get(),
    ).toEqual({
      claim_token: null,
      last_error: "Error: D1_ERROR: history query timeout",
    });
    expect(alarmAt).toBe(NOW + 2 * RETRY_DELAY_MS);

    // Attempt 3 (retry 2): D1 recovered -> completes cleanly across continuations and clears last_error.
    vi.setSystemTime(NOW + 2 * RETRY_DELAY_MS);
    while (alarmAt !== null && alarmAt <= Date.now()) {
      alarmAt = null;
      await runner.alarm();
    }
    expect(
      db
        .prepare(
          "SELECT claim_token, last_error FROM scheduled_task_schedule_state WHERE task_key = 'site_insights'",
        )
        .get(),
    ).toEqual({
      claim_token: null,
      last_error: null,
    });
    expect(await settings()).toMatchObject({
      pending: null,
      lastDay: YESTERDAY,
    });
  });

  it("reserves finalization budget for a full 500-entry log flush, run finish, and claim release", async () => {
    const nowSec = Math.trunc(NOW / 1000);
    const claimToken = "claim-full-log-flush";
    db.prepare(
      `INSERT OR REPLACE INTO scheduled_task_schedule_state
         (task_key, enabled, next_run_at, schedule_anchor_at, claim_token, claim_expires_at)
       VALUES ('site_insights', 1, ?, ?, ?, ?)`,
    ).run(nowSec, nowSec, claimToken, nowSec + 600);

    const baseDb = createSqliteD1Database(db);
    let totalCalls = 0;
    const rawMap = new WeakMap<object, D1PreparedStatement>();
    const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const proxy = new Proxy(stmt, {
        get(target, prop, receiver) {
          if (prop === "bind") {
            return (...args: unknown[]) => wrap(target.bind(...args));
          }
          if (
            prop === "all" ||
            prop === "first" ||
            prop === "run" ||
            prop === "raw"
          ) {
            return (...args: unknown[]) => {
              totalCalls += 1;
              if (totalCalls > 50) {
                throw new Error(`Too many subrequests (${totalCalls} > 50)`);
              }
              return (
                target[prop] as (...values: unknown[]) => Promise<unknown>
              )(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      rawMap.set(proxy, stmt);
      return proxy;
    };
    const countingDb = {
      prepare: (sql: string) => wrap(baseDb.prepare(sql)),
      batch: (statements: D1PreparedStatement[]) => {
        totalCalls += 1;
        if (totalCalls > 50) {
          throw new Error(`Too many subrequests (${totalCalls} > 50)`);
        }
        return baseDb.batch(statements.map((item) => rawMap.get(item) ?? item));
      },
    } as unknown as D1Database;

    const budget = createSubrequestBudget();
    expect(budget.limit).toBe(50);
    expect(budget.reserve).toBe(14);
    const trackedEnv = withSubrequestBudget(
      { DB: countingDb, MAIN_SECRET: "test-secret" } as unknown as Env,
      budget,
    );
    const observability = createInvocationLogger({
      source: "do",
      trigger: "scheduled",
    });
    const result = await runClaimedTask(
      trackedEnv,
      {
        taskKey: "site_insights",
        claimToken,
        triggerType: "cron",
        scheduledTime: NOW,
        subrequestBudget: budget,
        shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
        handler: async (taskCtx) => {
          // Fill the entire 500-entry log buffer (requiring 10 batch calls to flush).
          for (let index = 0; index < 500; index += 1) {
            await taskCtx.logger.info("log_fill", `Entry ${index}`, { index });
          }
          // Consume active budget right up to the soft threshold.
          while (!taskCtx.shouldStop?.()) {
            await taskCtx.env.DB.prepare("SELECT 1 AS ok").first();
          }
          expect(taskCtx.shouldStop?.()).toBe("subrequest_limit");
          return { status: "success", stopped: "subrequest_limit" };
        },
      },
      observability,
    );

    expect(result).toMatchObject({
      ok: true,
      outcome: { status: "success", stopped: "subrequest_limit" },
    });
    // 36 active + 10 log-flush batches + 1 run-finish + 1 claim-release = 48 <= 50.
    expect(totalCalls).toBeLessThanOrEqual(50);
    const runRow = db
      .prepare(
        "SELECT id, status FROM scheduled_task_runs WHERE task_key = 'site_insights'",
      )
      .get() as { id: string; status: string };
    expect(runRow.status).toBe("success");
    const flushedLogs = Number(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM scheduled_task_run_logs WHERE run_id = ?",
        )
        .get(runRow.id)!.n,
    );
    expect(flushedLogs).toBe(500);
    expect(
      db
        .prepare(
          "SELECT claim_token FROM scheduled_task_schedule_state WHERE task_key = 'site_insights'",
        )
        .get(),
    ).toEqual({ claim_token: null });
  });

  it("checkpoints refreshed days for a high-visit paginated site across continuations and preserves late-event refresh on future runs", async () => {
    const startDay = YESTERDAY - 3;
    const storedSummary = JSON.stringify({
      visitors: 10,
      visits: 10,
      sessions: 10,
      ai: 0,
      bounces: 10,
      durationMs: 1000,
      counts: { source: {}, page: {}, country: {}, campaign: {}, event: {} },
      clients: {},
      windows: Array.from({ length: 48 }, () => [0, 0]),
      engaged: {},
      landed: {},
      splits: {},
      perf: {},
      revenue: {},
    });
    // Pre-populate stored days up to YESTERDAY - 1 (lastDay = YESTERDAY - 3, due = YESTERDAY).
    // Day YESTERDAY is missing; recent refresh targets are [YESTERDAY - 3, YESTERDAY - 1, YESTERDAY].
    const insertDay = db.prepare(
      `INSERT INTO site_insight_days
         (site_id, day, time_zone, data_json, goals_json, schema_version)
       VALUES (?, ?, 'UTC', ?, '{}', 1)`,
    );
    for (let day = startDay - 20; day <= YESTERDAY - 1; day += 1) {
      insertDay.run(SITE, day, storedSummary);
    }
    db.prepare(
      `INSERT INTO site_insight_settings
         (site_id, enabled, time_zone, run_slot, pending, first_day, last_day, updated_at)
       VALUES (?, 1, 'UTC', 4, NULL, ?, ?, ?)`,
    ).run(SITE, startDay - 20, startDay, NOW - 3 * DAY_MS);

    // Mock D1 pagination on `insights.days.read_visits`: each day requires 10 full
    // 5,000-row pages + 1 terminating empty page (11 visit calls + 1 events call = 12/day).
    // Each day fits in one invocation (14 calls incl. fixed chunk overhead), but all 3
    // days [YESTERDAY-3, YESTERDAY-1, YESTERDAY] exceed one 36-call active budget.
    const baseDb = createSqliteD1Database(db);
    const pagesPerDay = 10;
    const dayReadStarts = new Map<number, number>();
    const makePageRows = (endMs: number, pageIndex: number) =>
      Array.from({ length: 5000 }, (_, idx) => ({
        at: endMs - 60_000 + (idx % 10),
        id: pageIndex * 5000 + idx + 1,
        visitor: `v-${pageIndex}-${idx % 20}`,
        session: `s-${pageIndex}-${idx % 20}`,
        durationMs: 1000,
        host: "example.com",
        page: "/",
        referrer: "",
        country: "US",
        campaign: "",
        browser: "Chrome",
        os: "Linux",
        timeZone: "UTC",
      }));

    const paginatedDb = {
      prepare(sql: string) {
        const stmt = baseDb.prepare(sql);
        if (
          !sql.includes("FROM visits") ||
          !sql.includes("ORDER BY started_at, rowid LIMIT")
        ) {
          return stmt;
        }
        return {
          ...stmt,
          bind(...bindings: unknown[]) {
            const afterId = Number(bindings[2] ?? 0);
            const endMs = Number(bindings[3] ?? 0);
            const day = insightDayAt(endMs - 1, "UTC");
            const pageIndex = Math.floor(afterId / 5000);
            return {
              ...stmt.bind(...bindings),
              async all() {
                if (afterId === 0) {
                  dayReadStarts.set(day, (dayReadStarts.get(day) ?? 0) + 1);
                }
                if (pageIndex < pagesPerDay) {
                  return {
                    results: makePageRows(endMs, pageIndex),
                    meta: { rows_read: 5000 },
                  };
                }
                return { results: [], meta: { rows_read: 0 } };
              },
            } as unknown as D1PreparedStatement;
          },
        } as unknown as D1PreparedStatement;
      },
      batch: (statements: D1PreparedStatement[]) => baseDb.batch(statements),
    } as unknown as D1Database;

    const paginatedEnv = {
      DB: paginatedDb,
      MAIN_SECRET: "test-secret",
    } as unknown as Env;

    let checkpoint: Record<string, unknown> | undefined = { phase: "daily" };
    let invocations = 0;
    const seenCheckpoints: Array<Record<string, unknown> | undefined> = [];
    for (;;) {
      invocations += 1;
      expect(invocations).toBeLessThanOrEqual(5);
      const budget = createSubrequestBudget(50, 14);
      const trackedEnv = withSubrequestBudget(paginatedEnv, budget);
      const outcome = await runInsightTask({
        env: trackedEnv,
        logger: { error: errors, warn: vi.fn() },
        subrequestBudget: budget,
        checkpoint,
        shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
      } as unknown as ScheduledTaskContext);
      expect(outcome.status).toBe("success");
      expect(budget.used()).toBeLessThanOrEqual(45);
      seenCheckpoints.push(outcome.checkpoint);
      if (!outcome.stopped) break;
      expect(outcome.stopped).toBe("subrequest_limit");
      checkpoint = outcome.checkpoint;
    }

    // Completed across continuations (not stuck for 51 invocations) with checkpointed refreshedDays.
    expect(invocations).toBeGreaterThan(1);
    expect(invocations).toBeLessThanOrEqual(4);
    expect(
      seenCheckpoints.some(
        (cp) =>
          cp &&
          typeof cp.dailySite === "object" &&
          Array.isArray(
            (cp.dailySite as { refreshedDays?: number[] }).refreshedDays,
          ) &&
          (cp.dailySite as { refreshedDays: number[] }).refreshedDays.length >
            0,
      ),
    ).toBe(true);
    expect(await settings()).toMatchObject({ lastDay: YESTERDAY });
    // Each of the 3 target days was counted exactly once (no redundant rewrites).
    expect(dayReadStarts.get(YESTERDAY - 3)).toBe(1);
    expect(dayReadStarts.get(YESTERDAY - 1)).toBe(1);
    expect(dayReadStarts.get(YESTERDAY)).toBe(1);

    // Future regular run (fresh cycle with no checkpoint) still recalculates late-event days.
    vi.setSystemTime(NOW + DAY_MS);
    dayReadStarts.clear();
    let regularCheckpoint: Record<string, unknown> | undefined = {
      phase: "daily",
    };
    for (let step = 0; step < 5; step += 1) {
      const budget = createSubrequestBudget(50, 14);
      const trackedEnv = withSubrequestBudget(paginatedEnv, budget);
      const outcome = await runInsightTask({
        env: trackedEnv,
        logger: { error: errors, warn: vi.fn() },
        subrequestBudget: budget,
        checkpoint: regularCheckpoint,
        shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
      } as unknown as ScheduledTaskContext);
      if (!outcome.stopped) break;
      regularCheckpoint = outcome.checkpoint;
    }
    expect(await settings()).toMatchObject({ lastDay: YESTERDAY + 1 });
    expect(dayReadStarts.get(YESTERDAY)).toBe(1);
    expect(dayReadStarts.get(YESTERDAY + 1)).toBe(1);
  });

  it("does not misclassify non-quota D1 errors as subrequest_limit on either side of the budget threshold", async () => {
    const runAtUsedBeforeRead = async (
      usedBeforeRead: number,
      errorMessage: string,
    ) => {
      const budget = createSubrequestBudget(50, 14); // activeLimit = 36
      budget.consume(usedBeforeRead);
      const baseDb = createSqliteD1Database(db);
      const failingDb = {
        prepare(sql: string) {
          const stmt = baseDb.prepare(sql);
          if (
            sql.includes("FROM site_insight_settings\n      WHERE enabled = 1")
          ) {
            return {
              ...stmt,
              all: async () => {
                throw new Error(errorMessage);
              },
            } as unknown as D1PreparedStatement;
          }
          return stmt;
        },
        batch: (statements: D1PreparedStatement[]) => baseDb.batch(statements),
      } as unknown as D1Database;
      const trackedEnv = withSubrequestBudget(
        { DB: failingDb, MAIN_SECRET: "test-secret" } as unknown as Env,
        budget,
      );
      return runInsightTask({
        env: trackedEnv,
        logger: { error: errors, warn: vi.fn() },
        subrequestBudget: budget,
        checkpoint: { phase: "daily" },
        shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
      } as unknown as ScheduledTaskContext);
    };

    // Call 35 of 36 active (below threshold): non-quota D1 error throws for real retry.
    await expect(
      runAtUsedBeforeRead(34, "D1_ERROR: database unavailable"),
    ).rejects.toThrow("D1_ERROR: database unavailable");

    // Call 36 of 36 active (exact threshold where consume(1) makes budget.exhausted() true):
    // identical non-quota D1 error must STILL throw instead of becoming status=success/stopped=subrequest_limit.
    await expect(
      runAtUsedBeforeRead(35, "D1_ERROR: database unavailable"),
    ).rejects.toThrow("D1_ERROR: database unavailable");

    // Confirmed Cloudflare subrequest quota error at threshold DOES yield a cooperative continuation.
    await expect(
      runAtUsedBeforeRead(35, "Too many subrequests"),
    ).resolves.toMatchObject({
      status: "success",
      stopped: "subrequest_limit",
      checkpoint: { phase: "daily" },
      summary: { failed: 0 },
    });
  });

  it("completes 1,000 all-quiet enabled sites across MAX_CONTINUATIONS and a DO cold restart via TaskRunner", async () => {
    const nowSec = Math.trunc(NOW / 1000);
    db.prepare(
      `INSERT OR REPLACE INTO scheduled_task_schedule_state
         (task_key, enabled, next_run_at, schedule_json, schedule_anchor_at)
       VALUES ('site_insights', 1, ?, '{"kind":"interval","everyMinutes":30}', ?)`,
    ).run(nowSec, nowSec);

    db.exec("BEGIN");
    const insertSite = db.prepare(
      "INSERT OR IGNORE INTO sites (id, team_id, name, domain) VALUES (?, 'team-1', ?, ?)",
    );
    const insertIdentity = db.prepare(
      "INSERT OR IGNORE INTO site_identities (site_pk, site_id) VALUES (?, ?)",
    );
    const insertSetting = db.prepare(
      `INSERT OR REPLACE INTO site_insight_settings
         (site_id, enabled, time_zone, run_slot, pending, first_day, last_day, updated_at)
       VALUES (?, 1, 'UTC', 0, NULL, ?, ?, ?)`,
    );
    for (let i = 1; i <= 1000; i += 1) {
      const id = `quiet-${String(i).padStart(4, "0")}`;
      insertSite.run(id, `Quiet ${i}`, `${id}.example`);
      insertIdentity.run(100 + i, id);
      insertSetting.run(id, YESTERDAY - 30, YESTERDAY, NOW);
    }
    db.exec("COMMIT");

    const storageValues = new Map<string, unknown>();
    let alarmAt: number | null = null;
    const storage = {
      get: async (key: string) => structuredClone(storageValues.get(key)),
      put: async (key: string, value: unknown) => {
        storageValues.set(key, structuredClone(value));
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number) => {
        alarmAt = at;
      },
    };
    const makeRunner = () =>
      new TaskRunner(
        { storage, waitUntil: vi.fn() } as unknown as DurableObjectState,
        env,
      );

    let runner = makeRunner();
    await runner.start({
      taskKey: "site_insights",
      trigger: "cron",
      scheduledTime: NOW,
    });

    // Burst 1: runs up to MAX_CONTINUATIONS + 1 (51) immediate invocations,
    // then preserves checkpoint with a delayed alarm instead of clearing state.
    let burst1Runs = 0;
    while (alarmAt !== null && alarmAt <= Date.now()) {
      alarmAt = null;
      await runner.alarm();
      burst1Runs += 1;
    }
    expect(burst1Runs).toBe(MAX_CONTINUATIONS + 1);
    const pausedState = storageValues.get("state") as {
      pending?: {
        continuations: number;
        delayedContinuations?: number;
        checkpoint?: { phase?: string; liveAfterSiteId?: string };
      };
    };
    expect(pausedState.pending?.continuations).toBe(0);
    expect(pausedState.pending?.delayedContinuations).toBe(1);
    expect(pausedState.pending?.checkpoint?.phase).toBe("live");
    const pausedCursor = pausedState.pending?.checkpoint?.liveAfterSiteId;
    expect(pausedCursor).toBeDefined();
    expect(pausedCursor! < "quiet-1000").toBe(true);
    expect(alarmAt).toBe(Date.now() + CONTINUATION_DELAY_MS);

    // Simulate a DO cold restart before the delayed continuation fires.
    runner = makeRunner();
    let totalRuns = burst1Runs;
    while (alarmAt !== null && totalRuns < 200) {
      if (alarmAt > Date.now()) vi.setSystemTime(alarmAt);
      alarmAt = null;
      await runner.alarm();
      totalRuns += 1;
    }

    expect(totalRuns).toBeGreaterThan(MAX_CONTINUATIONS + 1);
    expect(totalRuns).toBeLessThan(150);
    expect(alarmAt).toBeNull();
    expect(storageValues.get("state")).toEqual({});
    expect(
      db
        .prepare(
          "SELECT claim_token, last_error FROM scheduled_task_schedule_state WHERE task_key = 'site_insights'",
        )
        .get(),
    ).toEqual({ claim_token: null, last_error: null });
  });

  it("completes daily analysis end-to-end through TaskRunner at MIN_SUBREQUEST_LIMIT with real setup overhead", async () => {
    const nowSec = Math.trunc(NOW / 1000);
    db.prepare(
      `INSERT OR REPLACE INTO scheduled_task_schedule_state
         (task_key, enabled, next_run_at, schedule_json, schedule_anchor_at)
       VALUES ('site_insights', 1, ?, '{"kind":"interval","everyMinutes":30}', ?)`,
    ).run(nowSec, nowSec);
    // Site with pending='history' and zero data (the exact low-limit probe case).
    db.prepare(
      `INSERT OR REPLACE INTO site_insight_settings
         (site_id, enabled, time_zone, run_slot, pending, first_day, last_day, updated_at)
       VALUES (?, 1, ?, 0, 'history', NULL, NULL, ?)`,
    ).run(SITE, TIME_ZONE, NOW);

    const storageValues = new Map<string, unknown>();
    let alarmAt: number | null = null;
    const storage = {
      get: async (key: string) => structuredClone(storageValues.get(key)),
      put: async (key: string, value: unknown) => {
        storageValues.set(key, structuredClone(value));
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number) => {
        alarmAt = at;
      },
    };
    const lowLimitEnv = {
      ...env,
      TASK_SUBREQUEST_LIMIT: String(MIN_SUBREQUEST_LIMIT),
    } as Env;
    const runner = new TaskRunner(
      { storage, waitUntil: vi.fn() } as unknown as DurableObjectState,
      lowLimitEnv,
    );

    await runner.start({
      taskKey: "site_insights",
      trigger: "cron",
      scheduledTime: NOW,
    });
    let runs = 0;
    while (alarmAt !== null && runs < 10) {
      if (alarmAt > Date.now()) vi.setSystemTime(alarmAt);
      alarmAt = null;
      await runner.alarm();
      runs += 1;
    }
    expect(runs).toBeLessThan(10);
    expect(alarmAt).toBeNull();
    expect(storageValues.get("state")).toEqual({});
    expect(await settings()).toMatchObject({
      pending: null,
      lastDay: YESTERDAY,
    });
  });

  it(
    "makes forward progress on a 20-goal worst-case site at MIN_SUBREQUEST_LIMIT through TaskRunner",
    { timeout: 20_000 },
    async () => {
      history(3);
      await enable({});
      // 20 complex goals with many event.payload clauses so each goal splits into its own query.
      for (let g = 0; g < 20; g += 1) {
        const clauses = Array.from(
          { length: 12 },
          (_, k) => `event.payload("/wg_${k}") eq "v_${g}_${k}"`,
        ).join(" OR ");
        db.prepare(
          `INSERT INTO analysis_definitions
             (id, site_id, kind, name, config_json, config_version)
           VALUES (?, ?, 'goal', ?, ?, 1)`,
        ).run(
          `wg-${g}`,
          SITE,
          `Worst Goal ${g}`,
          JSON.stringify({
            filterDslVersion: 1,
            filterDsl: `event.name eq "wg_ev_${g}" AND (${clauses})`,
          }),
        );
      }

      const nowSec = Math.trunc(NOW / 1000);
      db.prepare(
        `INSERT OR REPLACE INTO scheduled_task_schedule_state
           (task_key, enabled, next_run_at, schedule_json, schedule_anchor_at)
         VALUES ('site_insights', 1, ?, '{"kind":"interval","everyMinutes":30}', ?)`,
      ).run(nowSec, nowSec);

      const storageValues = new Map<string, unknown>();
      let alarmAt: number | null = null;
      const storage = {
        get: async (key: string) => structuredClone(storageValues.get(key)),
        put: async (key: string, value: unknown) => {
          storageValues.set(key, structuredClone(value));
        },
        getAlarm: async () => alarmAt,
        setAlarm: async (at: number) => {
          alarmAt = at;
        },
      };
      const minLimitEnv = {
        ...env,
        TASK_SUBREQUEST_LIMIT: String(MIN_SUBREQUEST_LIMIT),
      } as Env;
      const runner = new TaskRunner(
        { storage, waitUntil: vi.fn() } as unknown as DurableObjectState,
        minLimitEnv,
      );

      await runner.start({
        taskKey: "site_insights",
        trigger: "cron",
        scheduledTime: NOW,
      });
      let runs = 0;
      while (alarmAt !== null && runs < 15) {
        if (alarmAt > Date.now()) vi.setSystemTime(alarmAt);
        alarmAt = null;
        await runner.alarm();
        runs += 1;
      }
      expect(runs).toBeLessThan(15);
      expect(alarmAt).toBeNull();
      expect(storageValues.get("state")).toEqual({});
      expect(await settings()).toMatchObject({
        pending: null,
        lastDay: YESTERDAY,
      });
      expect(
        Number(
          db.prepare("SELECT COUNT(*) AS n FROM site_insight_days").get()!.n,
        ),
      ).toBeGreaterThanOrEqual(3);
    },
  );

  it("refreshes live checks and notifications during long daily continuation chains without losing daily checkpoint progress", async () => {
    // Seed 35 days of baseline history on SITE and analyze up to YESTERDAY - 2.
    for (let before = 2; before <= 36; before += 1) {
      visitors(before, 15, SITE);
    }
    await saveInsightSettings(env, {
      siteId: SITE,
      enabled: true,
      timeZone: TIME_ZONE,
      runSlot: 4,
      userId: "user-1",
    });
    vi.setSystemTime(NOW - 2 * DAY_MS);
    await run();
    vi.setSystemTime(NOW);
    visitors(1, 15, SITE);
    visitors(0, 15, SITE);

    // Add a live traffic spike in the last hour + enabled live health rule.
    const spikeAt = NOW - 30 * 60_000;
    const insertVisit = db.prepare(
      `INSERT INTO visits (visit_id, site_id, site_pk, visitor_id, session_id,
         status, started_at, last_activity_at, duration_ms, pathname, hostname,
         country)
       VALUES (?, ?, 1, ?, ?, 'finalized', ?, ?, 1000, '/', 'example.com', 'DE')`,
    );
    for (let i = 0; i < 80; i += 1) {
      insertVisit.run(
        `chain-spike-${i}`,
        SITE,
        `chain-visitor-${i}`,
        `chain-spike-${i}`,
        spikeAt,
        spikeAt,
      );
    }
    db.prepare(
      `INSERT OR IGNORE INTO team_members (team_id, user_id, role, site_ids_json)
       VALUES ('team-1', 'user-1', 'owner', '[]')`,
    ).run();
    await createNotificationRule(
      env,
      {
        isAdmin: true,
        user: {
          id: "user-1",
          username: "owner",
          email: "owner@example.test",
          name: "Owner",
          systemRole: "admin",
        },
      } as never,
      {
        teamId: "team-1",
        siteId: SITE,
        name: "Live alert during daily chain",
        type: "health",
        schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
        recipient: { mode: "all_team_members" },
        condition: {
          check: "insight",
          categories: ["traffic", "data"],
          direction: "both",
          importantOnly: false,
          moments: ["live"],
        },
      },
    );

    // Simulate a daily continuation where 30 minutes have elapsed since lastLiveAtMs,
    // with persisted dailySite & dailyAttempts progress. Verify both live detection +
    // live notification delivery AND preservation of dailySite / dailyAttempts across
    // the interleaved live refresh.
    const budget = createSubrequestBudget(50, 14);
    const trackedEnv = withSubrequestBudget(env, budget);
    const outcome = await runInsightTask({
      env: trackedEnv,
      runId: "run-live-refresh",
      startedAt: NOW,
      logger: { info: vi.fn(), warn: vi.fn(), error: errors },
      subrequestBudget: budget,
      checkpoint: {
        phase: "daily",
        lastLiveAtMs: NOW - 30 * 60_000,
        dailyAttempts: { "site-other": 1 },
        dailySite: {
          siteId: SITE,
          timeZone: TIME_ZONE,
          lastDay: YESTERDAY,
          refreshedDays: [YESTERDAY - 2],
        },
      },
      shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
    } as unknown as ScheduledTaskContext);

    expect(errors).not.toHaveBeenCalled();
    // Live spike must have been detected AND notified during the daily continuation chain.
    const liveItems = (await listInsights(env, SITE, { limit: 10 })).items;
    expect(liveItems.some((item) => item.live?.active)).toBe(true);
    const notifCount = Number(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM notification_messages WHERE site_id = ?",
        )
        .get(SITE)!.n,
    );
    expect(notifCount).toBeGreaterThanOrEqual(1);
    // If it paused before finishing daily, daily checkpoint progress + updated lastLiveAtMs are preserved.
    if (outcome.stopped) {
      expect(outcome.checkpoint).toMatchObject({
        lastLiveAtMs: NOW,
        dailyAttempts: { "site-other": 1 },
      });
    } else {
      expect(await settings()).toMatchObject({
        pending: null,
        lastDay: YESTERDAY,
      });
    }

    // Also verify that pausing mid-live-refresh preserves dailySite & dailyAttempts verbatim.
    const pausedOutcome = await runInsightTask({
      env,
      runId: "run-live-refresh-paused",
      startedAt: NOW,
      logger: { info: vi.fn(), warn: vi.fn(), error: errors },
      checkpoint: {
        phase: "daily",
        lastLiveAtMs: NOW - 30 * 60_000,
        dailyAttempts: { "site-other": 1 },
        dailySite: {
          siteId: SITE,
          timeZone: TIME_ZONE,
          lastDay: YESTERDAY,
          refreshedDays: [YESTERDAY - 2],
        },
      },
      shouldStop: () => "subrequest_limit",
    } as unknown as ScheduledTaskContext);
    expect(pausedOutcome.stopped).toBe("subrequest_limit");
    expect(pausedOutcome.checkpoint).toMatchObject({
      phase: "daily",
      lastLiveAtMs: NOW - 30 * 60_000,
      dailyAttempts: { "site-other": 1 },
      dailySite: {
        siteId: SITE,
        timeZone: TIME_ZONE,
        lastDay: YESTERDAY,
        refreshedDays: [YESTERDAY - 2],
      },
    });
  });
});

describe("reading insights", () => {
  beforeEach(() => {
    const insert = db.prepare(
      `INSERT INTO site_insights (id, site_id, family, direction, status,
         important, start_day, last_day, time_zone, data_json, created_at,
         updated_at)
       VALUES (?, ?, ?, 'up', ?, ?, 100, ?, 'UTC', ?, 1, 1)`,
    );
    const data = JSON.stringify({
      signals: [],
      peak: 3,
      automated: false,
      weekly: true,
      rebased: false,
    });
    insert.run("a", SITE, "traffic", "open", 1, 105, data);
    insert.run("b", SITE, "event", "recovered", 0, 105, data);
    insert.run("c", SITE, "stopped", "level", 1, 103, data);
    insert.run("x", "site-2", "traffic", "open", 1, 105, data);
    db.exec(`INSERT INTO site_insight_changes
        (insight_id, site_id, kind, day, notifiable, data_json, created_at)
      VALUES
        ('a', 'site-1', 'new', 100, 1,
          '{"lead":{"value":9,"expected":2.5,"window":"day"}}', 1),
        ('a', 'site-1', 'recovered', 104, 1, '{}', 1)`);
  });

  it("pages from the newest on", async () => {
    const first = await listInsights(env, SITE, { limit: 2 });
    expect(first.items.map(({ id }) => id)).toEqual(["b", "a"]);
    expect(first.next).toEqual({ day: 105, id: "a" });
    const second = await listInsights(env, SITE, {
      limit: 2,
      cursor: first.next!,
    });
    expect(second.items.map(({ id }) => id)).toEqual(["c"]);
    expect(second.next).toBeNull();
    // Only what the page needs.
    expect(first.items[0]).toEqual({
      id: "b",
      siteId: SITE,
      updatedAt: 1,
      handling: null,
      handledAt: null,
      handledBy: null,
      family: "event",
      direction: "up",
      status: "recovered",
      important: false,
      startDay: 100,
      lastDay: 105,
      signals: [],
      automated: false,
      weekly: true,
      timeZone: "UTC",
      createdAt: 1,
    });
  });

  it("filters by kind, state and importance", async () => {
    const ids = async (
      filters: Omit<Parameters<typeof listInsights>[2], "limit">,
    ) =>
      (await listInsights(env, SITE, { limit: 9, ...filters })).items.map(
        ({ id }) => id,
      );
    expect(await ids({ category: "traffic" })).toEqual(["a"]);
    expect(await ids({ category: "data" })).toEqual(["c"]);
    // A new source is asked for on its own.
    const columns = db
      .prepare("SELECT name FROM pragma_table_info('site_insights')")
      .all()
      .map(({ name }) => String(name));
    const copied = columns.map((name) =>
      name === "id" ? "'r'" : name === "family" ? "'referrer'" : name,
    );
    db.exec(`INSERT INTO site_insights (${columns.join(", ")})
      SELECT ${copied.join(", ")} FROM site_insights WHERE id = 'a'`);
    expect(await ids({ category: "discovery" })).toEqual(["r"]);
    expect(await ids({})).not.toContain("r");
    expect(await ids({ status: "recovered" })).toEqual(["b"]);
    expect(await ids({ important: true })).toEqual(["a", "c"]);
    expect(
      await ids({ category: "traffic", status: "level", important: true }),
    ).toEqual([]);
  });

  it("reads one of the site with its course", async () => {
    expect(await readInsight(env, SITE, "a")).toMatchObject({
      id: "a",
      timeZone: "UTC",
    });
    expect(await readInsight(env, SITE, "x")).toBeNull();
    expect(await readInsightChanges(env, "a")).toEqual([
      {
        kind: "new",
        day: 100,
        lead: expect.objectContaining({
          value: 9,
          expected: 2.5,
          window: "day",
        }),
      },
      { kind: "recovered", day: 104, lead: null },
    ]);
  });
});

describe("insight days of the test", () => {
  it("are the calendar days of the site", () => {
    expect(insightDayAt(NOW, TIME_ZONE)).toBe(YESTERDAY + 1);
  });
});
