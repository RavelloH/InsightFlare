import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Actor } from "@/lib/edge/admin/auth";
import { runDatabaseMaintenance } from "@/lib/edge/scheduled-tasks/database-maintenance";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import {
  createNotificationChannel,
  updateNotificationChannel,
} from "@/lib/notifications/edge/channel-store";
import {
  runNotificationRuleManually,
  runNotificationTick,
} from "@/lib/notifications/edge/notification-task";
import {
  createNotificationRule,
  getNotificationRule,
} from "@/lib/notifications/edge/rule-store";
import { DEFAULT_RETENTION_CONFIG } from "@/lib/retention";

const HOUR = 3600;
const NOW = Date.parse("2026-12-10T09:00:00Z") / 1000;
const YESTERDAY = Date.parse("2026-12-09") / 86_400_000;
const actor = { user: { id: "owner" }, isAdmin: true } as unknown as Actor;
const DAILY = { kind: "daily", time: "09:00", timezone: "UTC" };
const INSIGHTS = {
  check: "insight",
  categories: ["traffic"],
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
  db = createMigratedDatabase();
  db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO users (id, username, email, password_hash, created_at, updated_at)
    VALUES ('owner', 'owner', 'owner@example.test', 'x', 1, 1);
    INSERT INTO teams (id, name, slug, owner_user_id, created_at, updated_at)
    VALUES ('team', 'Team', 'team', 'owner', 1, 1);
    INSERT INTO sites (id, team_id, name, domain, created_at, updated_at) VALUES
      ('site-1', 'team', 'One', 'one.example', 1, 1),
      ('site-2', 'team', 'Two', 'two.example', 1, 1);
    INSERT INTO team_members (team_id, user_id, role, joined_at)
    VALUES ('team', 'owner', 'owner', 1);
    INSERT INTO site_insight_settings (site_id, enabled, time_zone, run_slot,
        first_day, last_day, updated_at) VALUES
      ('site-1', 1, 'UTC', 6, 0, ${YESTERDAY}, 0),
      ('site-2', 1, 'UTC', 6, 0, ${YESTERDAY}, 0);
  `);
  env = {
    DB: createSqliteD1Database(db),
    MAIN_SECRET: "test-secret",
    INSIGHTFLARE_NOTIFICATION_CHANNELS: "1",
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

function found(id: string, site = "site-1") {
  db.prepare(
    `INSERT INTO site_insights (id, site_id, family, direction, status,
       important, start_day, last_day, time_zone, data_json, created_at,
       updated_at)
     VALUES (?, ?, 'traffic', 'up', 'open', 0, ?, ?, 'UTC', ?, 0, 0)`,
  ).run(
    id,
    site,
    YESTERDAY,
    YESTERDAY,
    JSON.stringify({
      signals: [
        {
          metric: "visitors",
          name: "",
          window: "day",
          value: 300,
          expected: 100,
          change: 2,
          strong: true,
        },
      ],
      peak: 200,
      automated: false,
    }),
  );
  db.prepare(
    `INSERT INTO site_insight_changes (insight_id, site_id, kind, day,
       notifiable, data_json, created_at)
     VALUES (?, ?, 'new', ?, 1, '{}', 0)`,
  ).run(id, site, YESTERDAY);
}

const channel = (name: string, siteIds: string[] | null = null) =>
  createNotificationChannel(
    env,
    actor,
    { teamId: "team" },
    {
      provider: "webhook",
      name,
      config: { url: "https://hooks.example.com/in" },
      ...(siteIds ? { scope: { siteIds } } : {}),
    },
  );

const rule = (
  channelIds: string[],
  values: {
    siteId?: string | null;
    condition?: Record<string, unknown>;
  } = {},
) =>
  createNotificationRule(env, actor, {
    teamId: "team",
    siteId: null,
    name: "Rule",
    type: "health",
    schedule: DAILY,
    condition: INSIGHTS,
    recipient: {
      version: 2,
      members: null,
      channels: channelIds.map((channelId) => ({ channelId })),
    } as never,
    ...values,
  });

const tick = (seconds = NOW) => {
  at(seconds);
  return runNotificationTick(context);
};

const deliveries = () =>
  db
    .prepare(
      `SELECT channel_id AS channel, status, content_json AS content,
         data_json AS data
       FROM notification_deliveries ORDER BY rowid`,
    )
    .all()
    .map((row) => {
      const data = JSON.parse(String(row.data)) as {
        insights?: { site: string }[];
      };
      return {
        channel: String(row.channel),
        status: String(row.status),
        title: (JSON.parse(String(row.content)) as { title: string }).title,
        sites: (data.insights ?? []).map(({ site }) => site).sort(),
      };
    });

describe("what is queued for the channels of a rule", () => {
  it("is queued without any member, once, and moves the rule on", async () => {
    const ops = await channel("Ops");
    const created = await rule([ops.id]);
    found("a");
    const summary = await tick();

    expect(summary).toMatchObject({
      summary: { channelsQueued: 1, messagesCreated: 0 },
    });
    expect(deliveries()).toEqual([
      {
        channel: ops.id,
        status: "pending",
        title: "one.example · Visitors: clearly up",
        sites: ["one.example"],
      },
    ]);
    expect(await getNotificationRule(env, created.id)).toMatchObject({
      lastTriggeredAt: NOW,
      state: { insight: { cursor: 1 } },
    });

    // A run that broke off before the rule moved on.
    db.prepare(
      `UPDATE notification_rules
       SET state_json = ?, last_triggered_at = NULL, next_run_at = ?`,
    ).run(JSON.stringify({ insight: { cursor: 0 } }), NOW);
    await tick(NOW + 60);
    expect(deliveries()).toHaveLength(1);
  });

  it("holds only the sites a channel may see", async () => {
    const all = await channel("All");
    const two = await channel("Two", ["site-2"]);
    await rule([all.id, two.id]);
    found("a");
    await tick();
    expect(deliveries().map(({ channel }) => channel)).toEqual([all.id]);

    db.exec(`UPDATE site_insight_settings SET last_day = ${YESTERDAY + 1}`);
    found("b");
    found("c", "site-2");
    await tick(NOW + 24 * HOUR);
    expect(
      deliveries()
        .slice(1)
        .map(({ channel, sites }) => [channel, sites]),
    ).toEqual(
      expect.arrayContaining([
        [all.id, ["one.example", "two.example"]],
        [two.id, ["two.example"]],
      ]),
    );
  });

  it("drops a site that a channel has lost since the rule was saved", async () => {
    const all = await channel("All");
    const narrowed = await channel("Narrowed");
    const created = await rule([all.id, narrowed.id], {
      siteId: "site-1",
      condition: { check: "no_data", hours: 6 },
    });
    await updateNotificationChannel(env, actor, narrowed.id, {
      scope: { siteIds: ["site-2"] },
    });
    await runNotificationRuleManually({
      env,
      context,
      rule: (await getNotificationRule(env, created.id))!,
    });
    expect(deliveries().map(({ channel }) => channel)).toEqual([all.id]);
  });

  it("repeats nothing a channel was told by a run that broke off", async () => {
    const ops = await channel("Ops");
    await rule([ops.id]);
    found("a");
    await tick();
    db.prepare(
      `UPDATE notification_rules
       SET state_json = ?, last_triggered_at = NULL, next_run_at = ?`,
    ).run(JSON.stringify({ insight: { cursor: 0 } }), NOW);
    found("b", "site-2");
    await tick(NOW + 60);
    expect(deliveries().map(({ sites }) => sites)).toEqual([
      ["one.example"],
      ["two.example"],
    ]);
  });

  it("is nothing for a disabled channel or while switched off", async () => {
    const ops = await channel("Ops");
    await rule([ops.id]);
    found("a");
    env.INSIGHTFLARE_NOTIFICATION_CHANNELS = undefined;
    await tick();
    expect(deliveries()).toEqual([]);

    env.INSIGHTFLARE_NOTIFICATION_CHANNELS = "1";
    await updateNotificationChannel(env, actor, ops.id, { enabled: false });
    db.exec(`UPDATE site_insight_settings SET last_day = ${YESTERDAY + 1}`);
    found("b");
    await tick(NOW + 24 * HOUR);
    expect(deliveries()).toEqual([]);
  });

  it("is removed when it has expired", async () => {
    const ops = await channel("Ops");
    await rule([ops.id]);
    found("a");
    await tick();
    await runDatabaseMaintenance(context);
    expect(deliveries()).toHaveLength(1);
    db.exec("UPDATE notification_deliveries SET expires_at = 1");
    await runDatabaseMaintenance(context);
    expect(deliveries()).toEqual([]);
  });
});
