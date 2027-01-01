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
} from "@/lib/edge/insights/insight-store";
import { runInsightTask } from "@/lib/edge/insights/task";
import type {
  ScheduledTaskContext,
  ScheduledTaskStopReason,
} from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import { insightDayAt } from "@/lib/insights/calendar";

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
    let chunks = 3;
    await expect(
      run(() => ((chunks -= 1) < 0 ? "time_limit" : null)),
    ).resolves.toMatchObject({ stopped: "time_limit" });
    const counted = () =>
      Number(
        db.prepare("SELECT COUNT(*) AS n FROM site_insight_days").get()!.n,
      );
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
