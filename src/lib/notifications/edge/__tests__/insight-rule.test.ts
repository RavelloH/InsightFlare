import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Actor } from "@/lib/edge/admin/auth";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import type { InsightSignal } from "@/lib/insights/detect";
import {
  createNotificationRulePreview,
  runNotificationRuleManually,
  runNotificationTick,
} from "@/lib/notifications/edge/notification-task";
import {
  advanceNotificationRuleSchedule,
  createNotificationRule,
  getNotificationRule,
  type NotificationRecipientConfig,
  resolveNotificationRecipients,
  updateNotificationRule,
} from "@/lib/notifications/edge/rule-store";
import { DEFAULT_RETENTION_CONFIG } from "@/lib/retention";

const HOUR = 3600;
/** 09:00 UTC. */
const NOW = Date.parse("2026-12-10T09:00:00Z") / 1000;
const YESTERDAY = Date.parse("2026-12-09") / 86_400_000;
const actor = { user: { id: "owner" }, isAdmin: true } as unknown as Actor;
const DAILY = { kind: "daily", time: "09:00", timezone: "UTC" };
const SOON = { kind: "interval", everyMinutes: 30 };
const CONDITION = {
  check: "insight",
  categories: ["traffic", "event", "goal", "quality", "trend", "data"],
  direction: "both",
  importantOnly: false,
  moments: ["new"],
};

let db: DatabaseSync;
let env: Env;
let context: ScheduledTaskContext;

const at = (seconds: number) => vi.setSystemTime(seconds * 1000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOW - 2 * HOUR);
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO users (id, username, email, system_role) VALUES
      ('owner', 'owner', 'owner@example.test', 'user'),
      ('admin', 'admin', 'admin@example.test', 'user'),
      ('first', 'first', 'first@example.test', 'user'),
      ('second', 'second', 'second@example.test', 'user'),
      ('system', 'system', 'system@example.test', 'admin');
    INSERT INTO teams (id, name, slug, owner_user_id) VALUES
      ('team', 'Team', 'team', 'owner'),
      ('other', 'Other', 'other', 'owner');
    INSERT INTO sites (id, team_id, name, domain) VALUES
      ('site-1', 'team', 'One', 'one.example'),
      ('site-2', 'team', 'Two', 'two.example'),
      ('site-3', 'other', 'Three', 'three.example');
    INSERT INTO team_members (team_id, user_id, role, site_ids_json) VALUES
      ('team', 'owner', 'owner', '["site-2"]'),
      ('team', 'admin', 'admin', '["site-2"]'),
      ('team', 'first', 'member', '["site-1"]'),
      ('team', 'second', 'member', '["site-2"]'),
      ('team', 'system', 'member', '["site-2"]');
    INSERT INTO site_insight_settings (site_id, enabled, time_zone, run_slot,
        first_day, last_day, updated_at) VALUES
      ('site-1', 1, 'UTC', 6, 0, ${YESTERDAY}, 0),
      ('site-2', 1, 'UTC', 6, 0, ${YESTERDAY}, 0);
  `);
  env = {
    DB: createSqliteD1Database(db),
    MAIN_SECRET: "test-secret",
  } as unknown as Env;
  const log = vi.fn(async () => {});
  context = {
    env,
    runId: null,
    startedAt: Date.now(),
    logger: { debug: log, info: log, warn: log, error: log },
    externalFetch: vi.fn(),
    retention: DEFAULT_RETENTION_CONFIG,
  } as unknown as ScheduledTaskContext;
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
});

const signal = (values: Partial<InsightSignal> = {}): InsightSignal => ({
  metric: "visitors",
  name: "",
  window: "day",
  value: 300,
  expected: 100,
  change: 2,
  strong: true,
  ...values,
});

function insight(
  id: string,
  {
    site = "site-1",
    family = "traffic",
    direction = "up",
    important = 0,
    signals = [signal()],
    cause = undefined as object | undefined,
  } = {},
) {
  db.prepare(
    `INSERT INTO site_insights (id, site_id, family, direction, status,
       important, start_day, last_day, time_zone, data_json, created_at,
       updated_at)
     VALUES (?, ?, ?, ?, 'open', ?, ?, ?, 'UTC', ?, 0, 0)`,
  ).run(
    id,
    site,
    family,
    direction,
    important,
    YESTERDAY,
    YESTERDAY,
    JSON.stringify({ signals, peak: 200, automated: false, cause }),
  );
}
function change(
  id: string,
  kind = "new",
  { notifiable = 1, lead }: { notifiable?: number; lead?: InsightSignal } = {},
) {
  db.prepare(
    `INSERT INTO site_insight_changes (insight_id, site_id, kind, day,
       notifiable, data_json, created_at)
     SELECT id, site_id, ?, ?, ?, ?, 0 FROM site_insights WHERE id = ?`,
  ).run(kind, YESTERDAY, notifiable, JSON.stringify(lead ? { lead } : {}), id);
}
const found = (
  id: string,
  options?: Parameters<typeof insight>[1],
  kind?: string,
) => {
  insight(id, options);
  change(id, kind);
};

const create = (
  values: {
    siteId?: string | null;
    schedule?: object;
    condition?: object;
    recipient?: NotificationRecipientConfig;
  } = {},
) =>
  createNotificationRule(env, actor, {
    teamId: "team",
    siteId: null,
    name: "Insights",
    type: "health",
    schedule: DAILY,
    recipient: { mode: "all_team_members" },
    ...values,
    condition: { ...CONDITION, ...values.condition },
  });
const tick = (seconds = NOW) => {
  at(seconds);
  return runNotificationTick(context);
};
const messages = () =>
  db
    .prepare(
      `SELECT user_id AS user, title, data_json AS data
       FROM notification_messages ORDER BY rowid`,
    )
    .all()
    .map(({ user, title, data }) => ({
      user: String(user),
      title: String(title),
      sites: [
        ...new Set(
          (
            JSON.parse(String(data)) as { insights: { site: string }[] }
          ).insights.map(({ site }) => site),
        ),
      ].sort(),
    }));
const titles = () => messages().map(({ title }) => title);

describe("a rule about insights", () => {
  it("tells everybody once about the sites they may see", async () => {
    found("old");
    const rule = await create();
    expect(rule.state).toEqual({ insight: { cursor: 1 } });
    found("a", { important: 1 });
    found("b", { site: "site-2", direction: "down" });
    found("elsewhere", { site: "site-3" });

    await tick();
    expect(
      messages().sort((left, right) => left.user.localeCompare(right.user)),
    ).toEqual([
      {
        user: "admin",
        title: "2 insights from 2 sites",
        sites: ["one.example", "two.example"],
      },
      {
        user: "first",
        title: "one.example · Visitors: clearly up",
        sites: ["one.example"],
      },
      {
        user: "owner",
        title: "2 insights from 2 sites",
        sites: ["one.example", "two.example"],
      },
      {
        user: "second",
        title: "two.example · Visitors: clearly up",
        sites: ["two.example"],
      },
      {
        user: "system",
        title: "2 insights from 2 sites",
        sites: ["one.example", "two.example"],
      },
    ]);
    const after = await getNotificationRule(env, rule.id);
    expect(after!.state).toEqual({ insight: { cursor: 4 } });
    expect(after!.nextRunAt).toBe(NOW + 24 * HOUR);

    db.exec(`UPDATE site_insight_settings SET last_day = ${YESTERDAY + 1}`);
    await tick(NOW + 24 * HOUR);
    expect(messages()).toHaveLength(5);
  });

  it("goes on when nobody may hear about the news", async () => {
    const rule = await create({
      recipient: { mode: "users", userIds: ["second"] },
    });
    found("a");
    await tick();
    expect(messages()).toEqual([]);
    const after = await getNotificationRule(env, rule.id);
    expect(after).toMatchObject({
      state: { insight: { cursor: 1 } },
      lastTriggeredAt: null,
    });

    found("b");
    const run = await runNotificationRuleManually({
      env,
      context,
      rule: after!,
    });
    expect(run.messageCount).toBe(0);
    expect((await getNotificationRule(env, rule.id))!.state).toEqual({
      insight: { cursor: 2 },
    });
  });

  it("waits for analyses that are late, but not for ever", async () => {
    const rule = await create({ siteId: "site-1" });
    found("a");
    db.exec(`UPDATE site_insight_settings SET last_day = ${YESTERDAY - 1}`);
    await tick();
    expect(messages()).toEqual([]);
    expect(await getNotificationRule(env, rule.id)).toMatchObject({
      nextRunAt: NOW + HOUR / 2,
      state: { insight: { cursor: 0, waitingSince: NOW } },
    });
    await tick(NOW + 2.5 * HOUR);
    expect(messages()).toEqual([]);
    await tick(NOW + 3 * HOUR);
    expect(messages()).toHaveLength(4);
    expect(await getNotificationRule(env, rule.id)).toMatchObject({
      nextRunAt: NOW + 24 * HOUR,
      state: { insight: { cursor: 1 } },
    });

    // A wait that nobody finished does not shorten the next one.
    db.prepare("UPDATE notification_rules SET state_json = ?").run(
      JSON.stringify({ insight: { cursor: 1, waitingSince: NOW } }),
    );
    await tick(NOW + 24 * HOUR);
    expect((await getNotificationRule(env, rule.id))!.state).toEqual({
      insight: { cursor: 1, waitingSince: NOW + 24 * HOUR },
    });
  });

  it.each([
    ["is analyzed", "last_day = 0, failed_at = 1"],
    ["is off", "last_day = 0, enabled = 0"],
    ["has not started", "last_day = NULL"],
    ["is not due", `last_day = ${YESTERDAY - 1}, run_slot = 20`],
  ])("does not wait for a site that never %s", async (_name, values) => {
    await create();
    found("a");
    db.exec(`UPDATE site_insight_settings SET ${values}
      WHERE site_id = 'site-2'`);
    await tick();
    expect(messages()).toHaveLength(4);
  });

  it("sends what is there when it is asked to or has no fixed time", async () => {
    const rule = await create({ schedule: SOON, siteId: "site-1" });
    db.exec("UPDATE site_insight_settings SET last_day = 0");
    found("a");
    await tick(NOW - 1.5 * HOUR);
    expect(messages()).toHaveLength(4);

    await updateNotificationRule(env, actor, {
      ruleId: rule.id,
      schedule: DAILY,
    });
    found("b");
    const current = (await getNotificationRule(env, rule.id))!;
    const preview = await createNotificationRulePreview(env, current);
    expect(preview).toMatchObject({
      status: "triggered",
      message: { type: "insight", title: "one.example · Visitors: clearly up" },
    });
    expect(preview).not.toHaveProperty("insights");
    expect(messages()).toHaveLength(4);
    const run = await runNotificationRuleManually({
      env,
      context,
      rule: current,
    });
    expect(run.messageCount).toBe(4);
  });

  it("does not repeat itself after a run that broke off", async () => {
    const rule = await create({
      recipient: { mode: "users", userIds: ["owner", "admin"] },
    });
    found("a");
    await tick();
    expect(messages()).toHaveLength(2);
    // As if it had stopped after the first of the two.
    db.exec("DELETE FROM notification_messages WHERE user_id = 'admin'");
    db.prepare(
      `UPDATE notification_rules
       SET state_json = ?, last_triggered_at = NULL, next_run_at = ?`,
    ).run(JSON.stringify({ insight: { cursor: 0 } }), NOW + HOUR);
    change("a", "bigger");
    found("b", { site: "site-2" });
    await tick(NOW + HOUR);
    expect(
      messages()
        .map(({ user, sites }) => `${user}: ${sites.join(", ")}`)
        .sort(),
    ).toEqual([
      "admin: one.example, two.example",
      "owner: one.example",
      "owner: two.example",
    ]);
    expect((await getNotificationRule(env, rule.id))!.state).toEqual({
      insight: { cursor: 3 },
    });
  });

  it("starts over when it is changed or turned on again", async () => {
    const rule = await create();
    const cursor = async () =>
      (
        (await getNotificationRule(env, rule.id))!.state.insight as {
          cursor: number;
        }
      ).cursor;
    const update = (values: object) =>
      updateNotificationRule(env, actor, { ruleId: rule.id, ...values });
    found("a");
    await update({ name: "Renamed", condition: { ...CONDITION } });
    expect(await cursor()).toBe(0);
    await update({ condition: { ...CONDITION, importantOnly: true } });
    expect(await cursor()).toBe(1);
    found("b");
    await update({ enabled: false });
    expect(await cursor()).toBe(1);
    await update({ enabled: true });
    expect(await cursor()).toBe(2);
    found("c");
    await update({ enabled: true });
    expect(await cursor()).toBe(2);
    await update({ siteId: "site-1" });
    expect(await cursor()).toBe(3);
    found("d");
    await update({ teamId: "other", siteId: null });
    expect(await cursor()).toBe(4);
  });

  it("is not set back by a check from before it was turned on", async () => {
    const { id } = await create();
    const before = (await getNotificationRule(env, id))!;
    await updateNotificationRule(env, actor, { ruleId: id, enabled: false });
    found("a");
    await updateNotificationRule(env, actor, { ruleId: id, enabled: true });
    at(NOW);
    await advanceNotificationRuleSchedule(env, {
      rule: before,
      checkedAt: NOW,
      state: before.state,
    });
    expect((await getNotificationRule(env, id))!.state).toEqual({
      insight: { cursor: 1 },
    });
  });

  it("tells what an analysis found that ended just now", async () => {
    await create();
    let isDone = false;
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM site_insight_settings") && !isDone) {
        isDone = true;
        found("a");
      }
      return prepare(sql);
    });
    await tick();
    expect(messages()).toHaveLength(4);
  });

  it("starts now when it is not known what was told", async () => {
    const rule = await create();
    found("a");
    db.exec("UPDATE notification_rules SET state_json = '{}'");
    await tick();
    expect(messages()).toEqual([]);
    expect((await getNotificationRule(env, rule.id))!.state).toEqual({
      insight: { cursor: 1 },
    });
  });
});

describe("what a rule about insights tells", () => {
  const run = async (condition: object) => {
    await create({
      schedule: SOON,
      condition,
      recipient: { mode: "creator" },
    });
    return () => tick(NOW - 1.5 * HOUR);
  };

  it("is only what was chosen", async () => {
    const send = await run({
      categories: ["event", "data"],
      direction: "down",
    });
    const signals = [signal({ metric: "event", name: "signup", value: 5 })];
    found("up", { family: "event", signals });
    found("traffic", { direction: "down" });
    found("event", { family: "event", direction: "down", signals });
    found("recovered", { family: "event", direction: "down" }, "recovered");
    found("past", { family: "event", direction: "down" }, "level");
    insight("late", { family: "event", direction: "down" });
    change("late", "new", { notifiable: 0 });
    found("handled", { family: "event", direction: "down" });
    db.exec(
      "UPDATE site_insights SET handling = 'ignored' WHERE id = 'handled'",
    );
    await send();
    expect(titles()).toEqual([
      "one.example · Count of event signup: clearly down",
    ]);
  });

  it("starts with the moment something becomes important", async () => {
    const send = await run({ importantOnly: true });
    found("small");
    found("grown", { important: 1 }, "important");
    await send();
    expect(titles()).toEqual(["one.example · Visitors: clearly up"]);
  });

  it("is one item for all changes of an insight", async () => {
    const send = await run({ moments: ["new", "bigger", "recovered"] });
    insight("a", {
      signals: [signal({ value: 900 })],
      cause: {
        metric: "visitors",
        name: "",
        day: YESTERDAY,
        window: "day",
        items: [{ metric: "source", name: "", value: 850, expected: 20 }],
      },
    });
    change("a", "new", { lead: signal({ value: 200 }) });
    change("a", "bigger", { lead: signal({ value: 900 }) });
    insight("goal", {
      family: "goal",
      direction: "down",
      signals: [signal({ metric: "goal", name: "g1", value: 1, expected: 4 })],
    });
    db.exec(`INSERT INTO analysis_definitions (id, site_id, kind, name)
      VALUES ('g1', 'site-1', 'goal', 'Signup')`);
    change("goal", "new");
    change("goal", "recovered");
    await send();
    const [message] = db
      .prepare(
        "SELECT title, body_text AS body, severity FROM notification_messages",
      )
      .all();
    expect(message).toMatchObject({
      title: "2 insights for one.example",
      severity: "success",
    });
    expect(String(message!.body).split("\n")).toEqual([
      "2 insights for one.example",
      "",
      "one.example",
      "- Conversion rate of goal Signup: clearly down [Back to usual]",
      "  When found: 1%, usually about 4% (-75%)",
      "  Dec 9",
      "- Visitors: clearly up [First seen]",
      "  900, usually about 100 (+800%)",
      "  Dec 9 · Main source: No referrer",
      "",
      "Rule: Insights",
    ]);
  });

  it("leaves what does not fit for the next time", async () => {
    const send = await run({});
    db.exec("BEGIN");
    for (let index = 0; index < 310; index += 1) found(`i${index}`);
    db.exec("COMMIT");
    await send();
    await tick(NOW - HOUR);
    expect(titles()).toEqual([
      "300 insights for one.example",
      "10 insights for one.example",
    ]);
  });
});

describe("the condition of a rule about insights", () => {
  it("is refused when nothing would match", async () => {
    await expect(create({ condition: { categories: [] } })).rejects.toThrow(
      "Invalid notification condition: invalid_insight",
    );
    await expect(create({ condition: { moments: ["never"] } })).rejects.toThrow(
      "invalid_insight",
    );
    const rule = await create();
    db.exec(
      'UPDATE notification_rules SET condition_json = \'{"check":"insight"}\'',
    );
    const evaluation = await createNotificationRulePreview(
      env,
      (await getNotificationRule(env, rule.id))!,
    );
    expect(evaluation).toEqual({
      status: "skipped",
      reason: "invalid_insight",
    });
  });

  it("is always saved in the same way", async () => {
    const rule = await create({
      condition: {
        moments: ["recovered", "new"],
        categories: ["data", "traffic", "future"],
        extra: true,
      },
    });
    expect(rule.condition).toEqual({
      ...CONDITION,
      categories: ["traffic", "data"],
      moments: ["new", "recovered"],
    });
  });
});

describe("recipients of any rule", () => {
  it("are only those who may see its site", async () => {
    const rule = await createNotificationRule(env, actor, {
      teamId: "team",
      siteId: "site-1",
      name: "No data",
      type: "health",
      condition: { check: "no_data", hours: 6 },
      recipient: { mode: "all_team_members" },
    });
    const ids = async (siteId: string | null) =>
      (await resolveNotificationRecipients(env, { ...rule, siteId }))
        .map(({ id }) => id)
        .sort();
    expect(await ids("site-1")).toEqual(["admin", "first", "owner", "system"]);
    expect(await ids("site-2")).toEqual(["admin", "owner", "second", "system"]);
    expect(await ids(null)).toHaveLength(5);
  });
});
