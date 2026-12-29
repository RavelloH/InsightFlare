import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Actor } from "@/lib/edge/admin/auth";
import {
  listInsights,
  readInsight,
  readInsightChanges,
  saveInsightHandling,
  saveInsightSettings,
} from "@/lib/edge/insights/insight-store";
import { IS_LOCAL_HOST_SQL, LOCAL_HOST } from "@/lib/edge/insights/local-host";
import { runInsightTask } from "@/lib/edge/insights/task";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import {
  runNotificationTick,
  sendLiveInsights,
} from "@/lib/notifications/edge/notification-task";
import {
  createNotificationRule,
  type NotificationRecipientConfig,
} from "@/lib/notifications/edge/rule-store";
import { DEFAULT_RETENTION_CONFIG } from "@/lib/retention";

const SITE = "site-1";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Midnight at the start of the day that is looked at. */
const TODAY = Date.parse("2026-12-10T00:00:00Z");
const DAY_NUMBER = TODAY / DAY;
const actor = { user: { id: "owner" }, isAdmin: true } as unknown as Actor;

let db: DatabaseSync;
let env: Env;
const errors = vi.fn();

beforeEach(() => {
  vi.useFakeTimers({ now: TODAY + 4 * HOUR, toFake: ["Date"] });
  errors.mockReset();
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO users (id, username, email, system_role) VALUES
      ('owner', 'owner', 'owner@example.test', 'user'),
      ('other', 'other', 'other@example.test', 'user');
    INSERT INTO teams (id, name, slug, owner_user_id)
      VALUES ('team', 'Team', 'team', 'owner');
    INSERT INTO sites (id, team_id, name, domain) VALUES
      ('site-1', 'team', 'One', 'one.example'),
      ('site-2', 'team', 'Two', 'two.example');
    INSERT INTO team_members (team_id, user_id, role, site_ids_json) VALUES
      ('team', 'owner', 'owner', '[]'),
      ('team', 'other', 'member', '["site-2"]');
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
function visit(at: number, values: Record<string, string> = {}) {
  const id = `visit-${(visits += 1)}`;
  const row = {
    visit_id: id,
    site_id: SITE,
    visitor_id: id,
    session_id: id,
    status: "finalized",
    pathname: "/",
    hostname: "one.example",
    referrer_host: "",
    ...values,
  };
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO visits (site_pk, started_at, last_activity_at, ${columns.join(", ")})
     VALUES (1, ?, ?, ${columns.map(() => "?").join(", ")})`,
  ).run(at, at, ...Object.values(row));
}
/** A visitor every half hour. */
function ordinary(from: number, to: number) {
  for (let at = from + 5 * 60_000; at < to; at += HOUR / 2) visit(at);
}
function crowd(at: number, count: number, referrer = "reddit.com") {
  for (let index = 0; index < count; index += 1)
    visit(at + index * 1000, { referrer_host: referrer });
}

const context = () => {
  const log = vi.fn(async () => {});
  return {
    env,
    runId: null,
    startedAt: Date.now(),
    logger: { debug: log, info: log, warn: log, error: errors },
    externalFetch: vi.fn(),
    retention: DEFAULT_RETENTION_CONFIG,
  } as unknown as ScheduledTaskContext;
};
const run = (at: number) => {
  vi.setSystemTime(at);
  return runInsightTask(context());
};
/** Four weeks that were analyzed this morning. */
async function start(days = 45) {
  ordinary(TODAY - days * DAY, TODAY + 4 * HOUR);
  await saveInsightSettings(env, {
    siteId: SITE,
    enabled: true,
    timeZone: "UTC",
    runSlot: 6,
    userId: "owner",
  });
  await run(TODAY + 4 * HOUR);
}
const insights = async () =>
  (await listInsights(env, SITE, { limit: 50 })).items;
const kinds = async (id: string) =>
  (await readInsightChanges(env, id)).map(({ kind }) => kind);
const createRule = (
  moments: string[],
  recipient: NotificationRecipientConfig = { mode: "all_team_members" },
) =>
  createNotificationRule(env, actor, {
    teamId: "team",
    siteId: null,
    name: "Insights",
    type: "health",
    schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
    recipient,
    condition: {
      check: "insight",
      categories: ["traffic", "data"],
      direction: "both",
      importantOnly: false,
      moments,
    },
  });
const messages = () =>
  db
    .prepare(
      "SELECT user_id AS user, title, summary FROM notification_messages ORDER BY rowid",
    )
    .all()
    .map(({ user, title, summary }) => `${user}: ${title} | ${summary}`);

describe("the last hours of a site", () => {
  it("are told when they are a sudden rise, and followed by the analysis", async () => {
    await start();
    await createRule(["live", "new"]);
    ordinary(TODAY + 4 * HOUR, TODAY + 14 * HOUR);
    await expect(run(TODAY + 13.5 * HOUR)).resolves.toMatchObject({
      status: "skipped",
      summary: { live: 0, failed: 0 },
    });

    crowd(TODAY + 13.6 * HOUR, 60);
    // Nobody looks at what a developer does.
    for (let index = 0; index < 90; index += 1)
      visit(TODAY + 13.7 * HOUR, { hostname: "localhost" });
    await expect(run(TODAY + 14 * HOUR)).resolves.toMatchObject({
      status: "success",
      summary: { live: 1, sitesProcessed: 0 },
    });
    const [found] = await insights();
    expect(found).toMatchObject({
      family: "traffic",
      status: "open",
      important: true,
      startDay: DAY_NUMBER,
      signals: [
        { metric: "visitors", window: "hours", hours: 1, value: 62 },
        { metric: "source", name: "reddit.com", value: 60, expected: 0 },
      ],
      live: { active: true },
    });
    expect(found!.hourly!.values).toHaveLength(24);
    expect(found!.hourly!.values.at(-1)).toBe(62);
    // Sent at once, long after the time of the rule, to who may see the site.
    expect(messages()).toEqual([
      expect.stringMatching(
        /^owner: one\.example · Visitors: sudden rise \| Seen while it began · 62 in 1 h/u,
      ),
    ]);

    // It is the same one half an hour later.
    ordinary(TODAY + 14 * HOUR, TODAY + DAY + 4 * HOUR);
    await run(TODAY + 14.5 * HOUR);
    expect(messages()).toHaveLength(1);

    await run(TODAY + DAY + 4 * HOUR);
    const [after, ...others] = await insights();
    expect(others).toEqual([]);
    expect(after).toMatchObject({
      id: found!.id,
      startDay: DAY_NUMBER,
      signals: [{ metric: "visitors", window: "day", value: 108 }, {}, {}],
      live: { active: false },
    });
    expect(after!.hourly).toBeUndefined();
    expect(after!.series!.values.length).toBeGreaterThan(20);
    expect(await kinds(found!.id)).toEqual(["live", "ended", "new"]);

    // Whoever was told at once is not told again by the rule of the morning.
    vi.setSystemTime(TODAY + DAY + 9 * HOUR);
    await runNotificationTick(context());
    expect(messages()).toHaveLength(1);
  });

  it("are left to the analysis by rules that do not ask for them", async () => {
    await start();
    await createRule(["new", "recovered"]);
    ordinary(TODAY + 4 * HOUR, TODAY + DAY + 4 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    await run(TODAY + 14 * HOUR);
    expect(messages()).toEqual([]);
    await run(TODAY + DAY + 4 * HOUR);
    vi.setSystemTime(TODAY + DAY + 9 * HOUR);
    await runNotificationTick(context());
    expect(messages()).toEqual([
      expect.stringContaining("owner: one.example · Visitors: clearly up"),
    ]);
  });

  it("are told when nobody comes any more, and when somebody does", async () => {
    await start();
    await createRule(["live", "recovered"]);
    ordinary(TODAY + 4 * HOUR, TODAY + 10 * HOUR);
    await run(TODAY + 12 * HOUR);
    expect(await insights()).toEqual([]);

    await run(TODAY + 13 * HOUR);
    const [found] = await insights();
    expect(found).toMatchObject({
      family: "stopped",
      direction: "down",
      signals: [{ metric: "stopped", hours: 3, value: 0 }],
    });
    // It gets longer, without another message.
    await run(TODAY + 15 * HOUR);
    expect((await insights())[0]!.signals[0]!.hours).toBe(5);
    expect(messages()).toHaveLength(1);

    visit(TODAY + 15.2 * HOUR);
    await run(TODAY + 15.5 * HOUR);
    expect((await insights())[0]).toMatchObject({
      id: found!.id,
      status: "recovered",
      live: { active: false },
    });
    expect(messages()).toEqual([
      expect.stringContaining("No visits arriving"),
      expect.stringContaining("Ended"),
    ]);
  });

  it("are sent after a failure, but not twice and not much later", async () => {
    await start();
    ordinary(TODAY + 4 * HOUR, TODAY + 20 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    await createRule(["live"]);
    // Whoever is told does not depend on the run that found it.
    db.exec("ALTER TABLE notification_messages RENAME TO broken");
    await expect(run(TODAY + 14 * HOUR)).resolves.toMatchObject({
      status: "partial",
      summary: { live: 1, failed: 1 },
    });
    db.exec("ALTER TABLE broken RENAME TO notification_messages");
    await run(TODAY + 14.5 * HOUR);
    await run(TODAY + 15 * HOUR);
    expect(messages()).toHaveLength(1);

    db.exec("DELETE FROM notification_messages");
    await run(TODAY + 17 * HOUR);
    expect(messages()).toEqual([]);
  });

  it("are left to the analysis for whoever could not be told", async () => {
    await start();
    ordinary(TODAY + 4 * HOUR, TODAY + DAY + 4 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    await createRule(["live", "new"]);
    await run(TODAY + 14 * HOUR);
    expect(messages()).toHaveLength(1);
    // Somebody who joined the team after it was told.
    db.exec(`INSERT INTO users (id, username, email, system_role)
        VALUES ('late', 'late', 'late@example.test', 'user');
      INSERT INTO team_members (team_id, user_id, role, site_ids_json)
        VALUES ('team', 'late', 'member', '[]')`);
    await run(TODAY + DAY + 4 * HOUR);
    vi.setSystemTime(TODAY + DAY + 9 * HOUR);
    await runNotificationTick(context());
    expect(messages().slice(1)).toEqual([
      expect.stringContaining("late: one.example · Visitors: clearly up"),
    ]);
  });

  it("are left to the analysis when only an earlier message arrived", async () => {
    await start();
    ordinary(TODAY + 4 * HOUR, TODAY + 2 * DAY + 4 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    await createRule(["live", "bigger"]);
    await run(TODAY + 14 * HOUR);
    await run(TODAY + DAY + 4 * HOUR);
    expect(messages()).toHaveLength(1);
    // Much more on the next day, but nothing can be sent for some hours.
    crowd(TODAY + DAY + 14.6 * HOUR, 250);
    db.exec("ALTER TABLE notification_messages RENAME TO broken");
    await run(TODAY + DAY + 15 * HOUR);
    db.exec("ALTER TABLE broken RENAME TO notification_messages");
    await run(TODAY + 2 * DAY + 4 * HOUR);
    vi.setSystemTime(TODAY + 2 * DAY + 9 * HOUR);
    await runNotificationTick(context());
    expect(messages().slice(1)).toEqual([
      expect.stringContaining("Grew further"),
    ]);
  });

  it("have a source and a course of their own on top of older ones", async () => {
    await start();
    ordinary(TODAY + 4 * HOUR, TODAY + DAY + 15 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    await run(TODAY + DAY + 4 * HOUR);
    vi.setSystemTime(TODAY + DAY + 5 * HOUR);
    await createRule(["live"]);
    crowd(TODAY + DAY + 14.6 * HOUR, 250, "news.example");
    await run(TODAY + DAY + 15 * HOUR);
    const { data } = db
      .prepare("SELECT data_json AS data FROM notification_messages")
      .get() as { data: string };
    const [item, ...others] = JSON.parse(data).insights;
    expect(others).toEqual([]);
    expect(item).toMatchObject({
      kind: "live",
      source: "news.example",
      signal: { window: "hours", value: 252 },
      hourly: { timeZone: "UTC" },
    });
    expect(item.hourly.values.at(-1)).toBe(252);
    // Days say nothing about an hour.
    expect(item.series).toBeUndefined();
  });

  it("are sent late with what was seen last", async () => {
    await start();
    ordinary(TODAY + 4 * HOUR, TODAY + 14 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    await createRule(["live"]);
    db.exec("ALTER TABLE notification_messages RENAME TO broken");
    await run(TODAY + 14 * HOUR);
    db.exec("ALTER TABLE broken RENAME TO notification_messages");
    crowd(TODAY + 14.1 * HOUR, 90, "news.example");
    await run(TODAY + 14.5 * HOUR);
    const { data } = db
      .prepare("SELECT data_json AS data FROM notification_messages")
      .get() as { data: string };
    const [item] = JSON.parse(data).insights;
    expect(item.source).toBe("news.example");
    expect(item.hourly.values.at(-1)).toBe(item.signal.value);
  });

  it("are found among many others", async () => {
    await start();
    ordinary(TODAY + 4 * HOUR, TODAY + 14 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    vi.setSystemTime(TODAY + 13 * HOUR);
    for (let index = 0; index < 205; index += 1)
      db.prepare(
        `INSERT INTO notification_rules
           (id, team_id, name, type, condition_json, created_at)
         VALUES (?, 'team', 'Other', 'health', '{"check":"no_data"}', 0)`,
      ).run(`0-${String(index).padStart(4, "0")}`);
    await createRule(["live"]);
    await run(TODAY + 14 * HOUR);
    db.exec("DELETE FROM notification_messages");
    const { id } = (await insights())[0]!;
    const add = db.prepare(
      `INSERT INTO site_insight_changes
         (insight_id, site_id, kind, day, notifiable, data_json, created_at)
       VALUES (?, 'site-1', 'level', ?, 0, '{}', ?)`,
    );
    for (let index = 0; index < 450; index += 1)
      add.run(id, DAY_NUMBER, Date.now());
    await run(TODAY + 14.5 * HOUR);
    expect(messages()).toHaveLength(1);
  });

  it("are not counted when a decision came first", async () => {
    await start();
    ordinary(TODAY + 4 * HOUR, TODAY + 14 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    // Every write of the check is meant for the settings it has read.
    db.exec(`CREATE TRIGGER meanwhile AFTER INSERT ON site_insights BEGIN
      UPDATE site_insight_settings SET decisions = decisions + 1; END`);
    await expect(run(TODAY + 14 * HOUR)).resolves.toMatchObject({
      summary: { live: 0, failed: 0 },
    });
  });

  it("are not looked at before there are enough days", async () => {
    await start(20);
    crowd(TODAY + 13.6 * HOUR, 60);
    await run(TODAY + 14 * HOUR);
    expect(await insights()).toEqual([]);
  });

  it("keep what the team decided", async () => {
    await start();
    ordinary(TODAY + 4 * HOUR, TODAY + DAY + 4 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    await run(TODAY + 14 * HOUR);
    const [found] = await insights();
    await expect(
      saveInsightHandling(env, {
        siteId: SITE,
        id: found!.id,
        handling: "ignored",
        seenAt: found!.updatedAt,
        userId: "owner",
      }),
    ).resolves.toBe("saved");
    await run(TODAY + DAY + 4 * HOUR);
    const after = await readInsight(env, SITE, found!.id);
    expect(after).toMatchObject({
      handling: "ignored",
      signals: [{ window: "day" }, {}, {}],
    });
    expect(after!.handledPeak).toBe(after!.peak);
    // Much more than that is told again.
    crowd(TODAY + DAY + 13.6 * HOUR, 400);
    await run(TODAY + DAY + 14 * HOUR);
    expect((await insights())[0]).toMatchObject({
      id: found!.id,
      handling: null,
      handledAt: null,
    });
  });

  it("do not keep the other sites from being looked at", async () => {
    await start();
    ordinary(TODAY + 4 * HOUR, TODAY + 14 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    db.exec(`UPDATE site_insight_days SET data_json =
      json_set(data_json, '$.windows', json('{}'))`);
    await expect(run(TODAY + 14 * HOUR)).resolves.toMatchObject({
      status: "partial",
      summary: { live: 0, failed: 1 },
    });
    expect(errors).toHaveBeenCalledWith(
      "live_site_failed",
      expect.any(String),
      expect.objectContaining({ siteId: SITE }),
    );
  });

  it("are compared with days that were counted before there were any", async () => {
    await start();
    db.exec(`UPDATE site_insight_days SET data_json =
      json_remove(data_json, '$.windows')`);
    ordinary(TODAY + 4 * HOUR, TODAY + DAY + 14 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    await run(TODAY + 14 * HOUR);
    expect(await insights()).toEqual([]);
    // The next analysis counts those that are needed again.
    await run(TODAY + DAY + 4 * HOUR);
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS days FROM site_insight_days
           WHERE json_type(data_json, '$.windows') IS NOT NULL`,
        )
        .get()!.days,
    ).toBe(30);
  });

  it("stops sending live insight rules when shouldStop triggers", async () => {
    await start();
    await createRule(["live"]);
    await createRule(["live"]);
    ordinary(TODAY + 4 * HOUR, TODAY + 14 * HOUR);
    crowd(TODAY + 13.6 * HOUR, 60);
    vi.setSystemTime(TODAY + 14 * HOUR);
    // Run live detection once without sending notifications.
    const ctx = context();
    await runInsightTask({
      ...ctx,
      shouldStop: () => (messages().length >= 1 ? "subrequest_limit" : null),
    });
    expect(messages()).toHaveLength(1);

    // Calling sendLiveInsights directly when already stopped sends nothing.
    const sentBefore = messages().length;
    await expect(
      sendLiveInsights({
        ...context(),
        shouldStop: () => "subrequest_limit",
      }),
    ).resolves.toBe(0);
    expect(messages()).toHaveLength(sentBefore);
  });

  it("processes 2,000 enabled sites in bounded pages without prefetch starvation under default and low budgets", async () => {
    const { runLiveInsights } = await import("@/lib/edge/insights/live-task");
    const { createSubrequestBudget, withSubrequestBudget } =
      await import("@/lib/edge/scheduled-tasks/subrequest-budget");

    vi.setSystemTime(TODAY + 14 * HOUR);
    const now = Date.now();
    const allSettings = Array.from({ length: 2000 }, (_, index) => ({
      siteId: `site-${String(index + 1).padStart(4, "0")}`,
      enabled: 1,
      timeZone: "UTC",
      runSlot: 40,
      pending: null,
      firstDay: 50,
      lastDay: 100,
      lastRunAt: now - DAY,
      failedAt: null,
      levels: "[]",
      decisions: 0,
    }));

    const runScenario = async (
      limit: number,
      reserve: number,
      quietEvery?: number,
    ) => {
      let totalBatchCalls = 0;
      let totalBatchRecords = 0;
      const mockedDb = {
        prepare(sql: string) {
          const makeStmt = (bindings: unknown[] = []) => ({
            bind(...next: unknown[]) {
              return makeStmt(next);
            },
            async all() {
              if (sql.includes("FROM site_insight_settings")) {
                return { results: allSettings, meta: {} };
              }
              if (sql.includes("FROM site_insights")) {
                return { results: [], meta: {} };
              }
              if (sql.includes("FROM site_insight_days")) {
                return { results: [], meta: {} };
              }
              return { results: [], meta: {} };
            },
            async first() {
              return { last: null };
            },
            async run() {
              return { meta: { changes: 0 } };
            },
            _sql: sql,
            _bindings: bindings,
          });
          return makeStmt();
        },
        async batch(
          statements: Array<{ _bindings?: unknown[] }>,
        ): Promise<Array<{ results: unknown[]; meta: Record<string, never> }>> {
          totalBatchCalls += 1;
          totalBatchRecords += statements.length;
          return statements.map((stmt) => {
            const siteId = String(stmt._bindings?.[0] ?? "");
            const ordinal = Number(siteId.slice(5));
            const isQuiet =
              quietEvery !== undefined && ordinal % quietEvery === 0;
            return {
              results: [
                {
                  one: isQuiet ? 0 : 1,
                  three: isQuiet ? 0 : 3,
                  last: isQuiet ? null : now - 5 * 60_000,
                },
              ],
              meta: {},
            };
          });
        },
      } as unknown as D1Database;

      let afterSiteId: string | undefined;
      let invocations = 0;
      let done = false;
      while (!done && invocations < 60) {
        invocations += 1;
        const budget = createSubrequestBudget(limit, reserve);
        const trackedEnv = withSubrequestBudget(
          { DB: mockedDb } as unknown as Env,
          budget,
        );
        const previousCursor = afterSiteId;
        const result = await runLiveInsights(
          {
            env: trackedEnv,
            logger: { error: errors } as never,
            subrequestBudget: budget,
            shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
          },
          { afterSiteId },
        );
        expect(result.failed).toBe(0);
        // Every invocation must make strict forward cursor progress.
        expect(result.lastSiteId).toBeDefined();
        if (previousCursor) {
          expect(result.lastSiteId! > previousCursor).toBe(true);
        }
        expect(budget.used()).toBeLessThanOrEqual(limit - reserve + 2);
        afterSiteId = result.lastSiteId;
        done = result.done;
      }
      return {
        invocations,
        done,
        afterSiteId,
        totalBatchCalls,
        totalBatchRecords,
      };
    };

    // Default budget (50 limit, 14 reserve = 36 active): all 2,000 sites finish in
    // 3 invocations with exactly 40 page batches (2,000 / 50) and 0 wasted prefetches.
    const defaultRun = await runScenario(50, 14);
    expect(defaultRun.done).toBe(true);
    expect(defaultRun.afterSiteId).toBe("site-2000");
    expect(defaultRun.invocations).toBeLessThanOrEqual(5);
    expect(defaultRun.totalBatchCalls).toBe(40);
    expect(defaultRun.totalBatchRecords).toBe(2000);

    // Low active budget (20 limit, 14 reserve = 6 active) with periodic quiet sites:
    // still makes guaranteed forward progress on every invocation without starvation.
    const lowBudgetRun = await runScenario(20, 14, 100);
    expect(lowBudgetRun.done).toBe(true);
    expect(lowBudgetRun.afterSiteId).toBe("site-2000");
    expect(lowBudgetRun.invocations).toBeLessThanOrEqual(51);
  });
});

describe("the machines of developers", () => {
  it("are the same for a statement", () => {
    const hosts = [
      "localhost",
      "127.0.0.1",
      "[::1]",
      "::1",
      "mac.local",
      "app.localhost",
      "10.0.0.2",
      "10.example",
      "10.0.0.2.example",
      "192.168.1.4",
      "192.169.1.4",
      "172.16.0.1",
      "172.19.0.1",
      "172.15.0.1",
      "172.24.0.1",
      "172.31.0.1",
      "172.32.0.1",
      "example.com",
      "local.example",
      "",
    ];
    const isLocal = db.prepare(
      `SELECT ${IS_LOCAL_HOST_SQL} AS found FROM (SELECT ? AS hostname)`,
    );
    for (const host of hosts)
      expect([host, isLocal.get(host)!.found]).toEqual([
        host,
        Number(LOCAL_HOST.test(host)),
      ]);
  });
});
