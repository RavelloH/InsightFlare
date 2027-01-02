import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Actor } from "@/lib/edge/admin/auth";
import { encryptNotificationSecret } from "@/lib/edge/auth/secret-encryption";
import { runDatabaseMaintenance } from "@/lib/edge/scheduled-tasks/database-maintenance";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import { upsertConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import { buildChannelContent } from "@/lib/notifications/channel-content";
import {
  createNotificationChannel,
  updateNotificationChannel,
} from "@/lib/notifications/edge/channel-store";
import {
  runNotificationRuleManually,
  runNotificationTick,
  sendLiveInsightsWithProgress,
} from "@/lib/notifications/edge/notification-task";
import {
  createNotificationRule,
  getNotificationRule,
} from "@/lib/notifications/edge/rule-store";
import { SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY } from "@/lib/notifications/email-config";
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
let posted: ReturnType<typeof vi.fn<typeof fetch>>;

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
  posted = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", posted);
});
afterEach(() => {
  vi.unstubAllGlobals();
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
      `SELECT channel_id AS channel, status, data_json AS data
       FROM notification_deliveries ORDER BY rowid`,
    )
    .all()
    .map((row) => {
      const data = JSON.parse(String(row.data)) as {
        insights?: { site: string }[];
      };
      const { title } = buildChannelContent({
        disclosure: "summary",
        type: "insight",
        severity: "info",
        data,
        locale: "en",
      });
      return {
        channel: String(row.channel),
        status: String(row.status),
        title,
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
        status: "accepted",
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

  it("is nothing for a disabled channel", async () => {
    const ops = await channel("Ops");
    await rule([ops.id]);
    found("a");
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

describe("sending what is queued", () => {
  const rows = () =>
    db
      .prepare(
        `SELECT status, attempts, next_attempt_at AS next
         FROM notification_deliveries ORDER BY rowid`,
      )
      .all()
      .map((row) => ({ ...row }));
  /** Queues one delivery without sending it. */
  const queued = async () => {
    const ops = await channel("Ops");
    const created = await rule([ops.id]);
    found("a");
    context.shouldStop = () => (rows().length > 0 ? "time_limit" : null);
    await tick();
    context.shouldStop = undefined;
    expect(rows()).toMatchObject([{ status: "pending", attempts: 0 }]);
    return { ops, created };
  };

  it("posts the summary once, under the id of the delivery", async () => {
    await queued();
    await tick(NOW + 60);
    await tick(NOW + 120);
    expect(posted).toHaveBeenCalledTimes(1);
    const [, init] = posted.mock.calls[0]!;
    const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      type: "insight",
      id: db.prepare("SELECT id FROM notification_deliveries").get()!.id,
    });
    expect(rows()).toMatchObject([{ status: "accepted", attempts: 1 }]);
  });

  it("says no more than the channel may be told by now", async () => {
    const { ops } = await queued();
    await updateNotificationChannel(env, actor, ops.id, {
      disclosure: "alert",
    });
    await tick(NOW + 60);

    const body = String(posted.mock.calls[0]![1]!.body);
    expect(JSON.parse(body)).toMatchObject({ title: "InsightFlare alert" });
    expect(body).not.toContain("one.example");
    expect(body).not.toContain("Visitors");
  });

  it("tries again later, four times in all", async () => {
    await queued();
    posted.mockImplementation(
      async () =>
        new Response(null, { status: 429, headers: { "retry-after": "7200" } }),
    );
    await tick(NOW + 60);
    expect(rows()).toEqual([
      { status: "pending", attempts: 1, next: NOW + 60 + 7200 },
    ]);
    await tick(NOW + 600);
    expect(posted).toHaveBeenCalledTimes(1);
    for (const hours of [3, 6, 9, 12]) await tick(NOW + hours * HOUR);
    expect(posted).toHaveBeenCalledTimes(4);
    expect(rows()).toMatchObject([{ status: "failed", attempts: 4 }]);
  });

  it("keeps what could not be checked for another attempt", async () => {
    await queued();
    const prepare = env.DB.prepare.bind(env.DB);
    const broken = vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      if (sql.includes('FROM "sites"') || sql.includes("FROM sites"))
        throw new Error("D1 is away");
      return prepare(sql);
    });
    await tick(NOW + 60);
    expect(rows()).toMatchObject([{ status: "pending", attempts: 1 }]);
    broken.mockRestore();
    await tick(NOW + 180);
    expect(rows()).toMatchObject([{ status: "accepted", attempts: 2 }]);
  });

  it("gives up at once when it is refused", async () => {
    await queued();
    posted.mockImplementation(async () => new Response(null, { status: 404 }));
    await tick(NOW + 60);
    expect(rows()).toMatchObject([{ status: "failed", attempts: 1 }]);
  });

  it.each([
    [
      "the channel is off",
      () => "UPDATE notification_channels SET enabled = 0",
    ],
    [
      "the target changed",
      () => "UPDATE notification_channels SET target_version = 9",
    ],
    ["the rule is off", () => "UPDATE notification_rules SET enabled = 0"],
    ["a site left the team", () => "DELETE FROM sites WHERE id = 'site-1'"],
    ["it is old", () => "UPDATE notification_deliveries SET created_at = 1"],
  ])("sends nothing when %s", async (_name, change) => {
    await queued();
    db.exec(change());
    await tick(NOW + 60);
    expect(posted).not.toHaveBeenCalled();
    expect(rows()).toMatchObject([{ status: "canceled" }]);
    expect(context.logger.info).toHaveBeenCalledWith(
      "notification_delivery",
      "Notification delivery canceled",
      expect.objectContaining({ reason: expect.any(String) }),
    );
  });

  it("names the channel and the rule in the task log", async () => {
    await queued();
    await tick(NOW + 60);
    expect(context.logger.info).toHaveBeenCalledWith(
      "notification_delivery",
      "Notification delivery tried",
      expect.objectContaining({
        rule: "Rule",
        channel: "Ops",
        owner: "team",
        provider: "webhook",
        outcome: "accepted",
      }),
    );
  });

  it("does not send again what a sender left unfinished", async () => {
    await queued();
    db.prepare(
      `UPDATE notification_deliveries
       SET status = 'sending', lease_token = 'gone', lease_until = ?`,
    ).run(NOW);
    await tick(NOW + 60);
    expect(posted).not.toHaveBeenCalled();
    expect(rows()).toMatchObject([{ status: "unknown" }]);
  });
});

describe("an email channel of a team", () => {
  const emailChannel = (to = "Alerts@Example.test") =>
    createNotificationChannel(
      env,
      actor,
      { teamId: "team" },
      { provider: "email", name: "Mail", config: { to } },
    );

  const configureEmail = async () =>
    upsertConfig(env, SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY, {
      enabled: true,
      provider: "resend",
      fromEmail: "from@example.test",
      resend: {
        apiKeyEncrypted: await encryptNotificationSecret(env, "re_key"),
        configured: true,
      },
    });

  it("is sent through the email settings of the instance", async () => {
    await configureEmail();
    const mail = await emailChannel();
    expect(mail.hint).toBe("Al***@Example.test");
    await rule([mail.id]);
    found("a");
    await tick();

    expect(posted).toHaveBeenCalledTimes(1);
    const [url, init] = posted.mock.calls[0]!;
    expect(url).toBe("https://api.resend.com/emails");
    expect(init!.headers).toMatchObject({
      authorization: "Bearer re_key",
      "idempotency-key": db
        .prepare("SELECT id FROM notification_deliveries")
        .get()!.id,
    });
    expect(JSON.parse(String(init!.body))).toMatchObject({
      to: ["Alerts@Example.test"],
      subject: "one.example · Visitors: clearly up",
    });
    expect(deliveries()).toMatchObject([{ status: "accepted" }]);
  });

  it("fails while the instance cannot send email", async () => {
    const mail = await emailChannel();
    await rule([mail.id]);
    found("a");
    await tick();

    expect(posted).not.toHaveBeenCalled();
    expect(deliveries()).toMatchObject([{ status: "failed" }]);
  });

  it("takes one address, and only for a team", async () => {
    await expect(emailChannel("a@b.test,c@d.test")).rejects.toThrow(
      "config.to",
    );
    await expect(
      createNotificationChannel(
        env,
        actor,
        { userId: "owner" },
        { provider: "email", name: "Mail", config: { to: "a@b.test" } },
      ),
    ).rejects.toThrow("provider");
  });
});

describe("the own channels of a member", () => {
  const person = { user: { id: "member" }, isAdmin: false } as unknown as Actor;

  beforeEach(() => {
    db.exec(`
      INSERT INTO users (id, username, email, password_hash, created_at,
        updated_at)
      VALUES ('member', 'member', 'member@example.test', 'x', 1, 1);
      INSERT INTO team_members (team_id, user_id, role, joined_at)
      VALUES ('team', 'member', 'member', 1);
    `);
  });

  const own = (scope: Record<string, unknown> = { teamIds: null }) =>
    createNotificationChannel(
      env,
      person,
      { userId: "member" },
      {
        provider: "webhook",
        name: "Mine",
        config: { url: "https://hooks.example.com/mine" },
        scope,
      },
    );

  const forMembers = () =>
    createNotificationRule(env, actor, {
      teamId: "team",
      siteId: null,
      name: "Rule",
      type: "health",
      schedule: DAILY,
      condition: INSIGHTS,
      recipient: { mode: "users", userIds: ["member"] } as never,
    });

  it("is told what their inbox is told, once", async () => {
    const mine = await own();
    await forMembers();
    found("a");
    const summary = await tick();

    expect(summary).toMatchObject({
      summary: { messagesCreated: 1, channelsQueued: 1 },
    });
    expect(deliveries()).toMatchObject([
      { channel: mine.id, status: "accepted", sites: ["one.example"] },
    ]);
    expect(posted).toHaveBeenCalledTimes(1);
    // The task log does not name somebody's own channel.
    const logged = vi
      .mocked(context.logger.info)
      .mock.calls.filter(([type]) => type === "notification_delivery");
    expect(logged).toHaveLength(1);
    expect(logged[0]![2]).toMatchObject({
      owner: "personal",
      provider: "webhook",
    });
    expect(logged[0]![2]).not.toHaveProperty("channel");
    expect(JSON.stringify(logged)).not.toContain("Mine");
  });

  it("fails without keeping anything else from being told", async () => {
    await own();
    await forMembers();
    found("a");
    db.exec(`CREATE TRIGGER broken BEFORE INSERT ON notification_deliveries
             BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    const summary = await tick();

    expect(summary).toMatchObject({
      summary: { messagesCreated: 1, channelsQueued: 0 },
    });
    expect(context.logger.error).toHaveBeenCalledWith(
      "notification_delivery_failed",
      "Personal channel deliveries could not be queued",
      expect.objectContaining({ userId: "member" }),
    );
  });

  it("takes only the sites and teams it was given", async () => {
    const two = await own({ teamIds: ["team"], siteIds: ["site-2"] });
    await forMembers();
    found("a");
    found("b", "site-2");
    await tick();

    expect(deliveries()).toMatchObject([
      { channel: two.id, sites: ["two.example"] },
    ]);
  });

  it.each([
    [
      "the site",
      `UPDATE team_members SET site_ids_json = '["site-2"]'
       WHERE user_id = 'member'`,
    ],
    ["the team", `DELETE FROM team_members WHERE user_id = 'member'`],
  ])("is not told after its owner lost %s", async (_, change) => {
    posted.mockResolvedValue(new Response(null, { status: 503 }));
    await own();
    await forMembers();
    found("a");
    await tick();
    expect(deliveries()).toMatchObject([{ status: "pending" }]);

    db.exec(change);
    posted.mockClear();
    await tick(NOW + HOUR);
    expect(posted).not.toHaveBeenCalled();
    expect(deliveries()[0]).toMatchObject({ status: "canceled" });
  });
});

describe("resuming personal channel deliveries across continuations", () => {
  const setupLiveFixture = async () => {
    at(NOW);
    db.exec(`
      INSERT INTO users (id, username, email, password_hash, created_at, updated_at) VALUES
        ('a', 'ua', 'a@example.test', 'x', 1, 1),
        ('b', 'ub', 'b@example.test', 'x', 1, 1),
        ('c', 'uc', 'c@example.test', 'x', 1, 1);
      INSERT INTO team_members (team_id, user_id, role, site_ids_json, joined_at) VALUES
        ('team', 'a', 'member', '["site-1","site-2"]', 1),
        ('team', 'b', 'member', '["site-1","site-2"]', 1),
        ('team', 'c', 'member', '["site-1","site-2"]', 1);
    `);
    await upsertConfig(env, SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY, {
      enabled: true,
      provider: "resend",
      fromEmail: "from@example.test",
      resend: {
        apiKeyEncrypted: await encryptNotificationSecret(env, "re_key"),
        configured: true,
      },
    });
    const bActor = { user: { id: "b" }, isAdmin: false } as unknown as Actor;
    const bChannel = await createNotificationChannel(
      env,
      bActor,
      { userId: "b" },
      {
        provider: "webhook",
        name: "B Webhook",
        config: { url: "https://hooks.example.com/b" },
        scope: { teamIds: null },
      },
    );
    await createNotificationRule(env, actor, {
      teamId: "team",
      siteId: null,
      name: "Team Live Insights",
      type: "insight",
      schedule: DAILY,
      condition: {
        check: "insight",
        categories: ["traffic"],
        direction: "both",
        importantOnly: false,
        moments: ["live"],
      },
      recipient: { mode: "users", userIds: ["a", "b", "c"] } as never,
    });

    const insightData = JSON.stringify({
      signals: [
        {
          metric: "visitors",
          name: "",
          window: "hours",
          value: 300,
          expected: 100,
          change: 2,
          strong: true,
          day: YESTERDAY,
        },
      ],
      live: {
        toldAt: NOW * 1000,
        hourly: { at: NOW * 1000, now: 300, usual: 100 },
      },
      peak: 200,
      automated: false,
    });
    const changeData = JSON.stringify({
      lead: {
        metric: "visitors",
        name: "",
        window: "hours",
        value: 300,
        expected: 100,
        change: 2,
        strong: true,
        day: YESTERDAY,
      },
      live: 1,
    });
    db.prepare(
      `INSERT INTO site_insights (
         id, site_id, family, direction, status, important,
         start_day, last_day, time_zone, data_json, created_at, updated_at
       ) VALUES
         ('ins-1', 'site-1', 'traffic', 'up', 'open', 1, ?, ?, 'UTC', ?, ?, ?),
         ('ins-2', 'site-2', 'traffic', 'up', 'open', 0, ?, ?, 'UTC', ?, ?, ?)`,
    ).run(
      YESTERDAY,
      YESTERDAY,
      insightData,
      NOW * 1000,
      NOW * 1000,
      YESTERDAY,
      YESTERDAY,
      insightData,
      NOW * 1000,
      NOW * 1000,
    );
    db.prepare(
      `INSERT INTO site_insight_changes (
         insight_id, site_id, kind, day, notifiable, data_json, created_at
       ) VALUES
         ('ins-1', 'site-1', 'live', ?, 1, ?, ?),
         ('ins-2', 'site-2', 'live', ?, 1, ?, ?)`,
    ).run(YESTERDAY, changeData, NOW * 1000, YESTERDAY, changeData, NOW * 1000);

    const directEmails: Array<{ to: string; subject: string; text: string }> =
      [];
    context.externalFetch = vi.fn(async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        to?: string[];
        subject?: string;
        text?: string;
      };
      const recipient = payload.to?.[0] ?? "";
      directEmails.push({
        to: recipient,
        subject: payload.subject ?? "",
        text: payload.text ?? "",
      });
      return new Response(JSON.stringify({ id: `re_${directEmails.length}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    // Interrupt right after b's personal channel row is enqueued and before b's direct email sends.
    let failBDirectEmailOnce = true;
    const baseInfo = context.logger.info;
    context.logger.info = vi.fn(async (event, message, meta) => {
      if (
        event === "notification_delivery_attempt" &&
        meta?.userId === "b" &&
        failBDirectEmailOnce
      ) {
        failBDirectEmailOnce = false;
        throw new Error("Too many subrequests");
      }
      return baseInfo(event, message, meta);
    });

    const first = await sendLiveInsightsWithProgress(context);
    expect(first.done).toBe(false);
    expect(first.failed).toBe(0);
    expect(first.lastUserId).toBe("a");
    expect(first.pendingDelivery?.userId).toBe("b");
    expect(posted).not.toHaveBeenCalled();

    const pendingDeliveryRow = db
      .prepare(
        `SELECT id, event_key, channel_id, status, attempts, content_json, data_json
         FROM notification_deliveries WHERE channel_id = ?`,
      )
      .get(bChannel.id) as {
      id: string;
      event_key: string;
      channel_id: string;
      status: string;
      attempts: number;
      content_json: string;
      data_json: string;
    };
    expect(pendingDeliveryRow).toMatchObject({
      channel_id: bChannel.id,
      status: "pending",
      attempts: 0,
    });
    expect(
      (JSON.parse(pendingDeliveryRow.content_json) as { siteIds: string[] })
        .siteIds,
    ).toEqual(["site-1", "site-2"]);

    const serialized = JSON.parse(JSON.stringify(first)) as typeof first;
    return { bChannel, directEmails, pendingDeliveryRow, serialized };
  };

  it("delivers one accepted webhook and one stable inbox + direct email per A/B/C with unchanged permissions", async () => {
    const { bChannel, directEmails, pendingDeliveryRow, serialized } =
      await setupLiveFixture();

    const resumed = await sendLiveInsightsWithProgress(context, {
      afterRuleId: serialized.lastRuleId,
      activeRuleId: serialized.activeRuleId,
      afterUserId: serialized.lastUserId,
      batchId: serialized.batchId,
      pendingDelivery: serialized.pendingDelivery,
    });
    expect(resumed).toMatchObject({ done: true, failed: 0 });

    expect(posted).toHaveBeenCalledTimes(1);
    const webhookBody = JSON.parse(
      String(posted.mock.calls[0]![1]!.body),
    ) as Record<string, unknown>;
    expect(webhookBody.id).toBe(pendingDeliveryRow.id);
    expect(webhookBody.eventId).toBe(pendingDeliveryRow.event_key);
    expect(deliveries()).toEqual([
      expect.objectContaining({
        channel: bChannel.id,
        status: "accepted",
        sites: ["one.example", "two.example"],
      }),
    ]);

    expect(directEmails.map((email) => email.to)).toEqual([
      "a@example.test",
      "b@example.test",
      "c@example.test",
    ]);
    const inboxRows = db
      .prepare(
        `SELECT id, user_id, delivery_status FROM notification_messages ORDER BY user_id`,
      )
      .all() as Array<{ id: string; user_id: string; delivery_status: string }>;
    expect(inboxRows).toEqual([
      expect.objectContaining({ user_id: "a", delivery_status: "sent" }),
      expect.objectContaining({
        id: serialized.pendingDelivery!.messageId,
        user_id: "b",
        delivery_status: "sent",
      }),
      expect.objectContaining({ user_id: "c", delivery_status: "sent" }),
    ]);

    // Subsequent live check in the same window does not replay webhook or email.
    const third = await sendLiveInsightsWithProgress(context);
    expect(third).toMatchObject({ done: true, failed: 0 });
    expect(posted).toHaveBeenCalledTimes(1);
    expect(directEmails).toHaveLength(3);
  });

  it("re-scopes a still-pending personal delivery to site-2 on partial revocation under the same event/channel identity", async () => {
    const { bChannel, directEmails, pendingDeliveryRow, serialized } =
      await setupLiveFixture();

    // Revoke site-1 while retaining site-2 for b before resume.
    db.exec(
      `UPDATE team_members SET site_ids_json = '["site-2"]'
       WHERE team_id = 'team' AND user_id = 'b'`,
    );

    const resumed = await sendLiveInsightsWithProgress(context, {
      afterRuleId: serialized.lastRuleId,
      activeRuleId: serialized.activeRuleId,
      afterUserId: serialized.lastUserId,
      batchId: serialized.batchId,
      pendingDelivery: serialized.pendingDelivery,
    });
    expect(resumed).toMatchObject({ done: true, failed: 0 });

    // Exactly one accepted webhook under the same delivery ID, scoped to site-2 only.
    expect(posted).toHaveBeenCalledTimes(1);
    const rawWebhookBody = String(posted.mock.calls[0]![1]!.body);
    const webhookBody = JSON.parse(rawWebhookBody) as Record<string, unknown>;
    expect(webhookBody.id).toBe(pendingDeliveryRow.id);
    expect(webhookBody.eventId).toBe(pendingDeliveryRow.event_key);
    expect(rawWebhookBody).toContain("two.example");
    expect(rawWebhookBody).not.toContain("one.example");

    const deliveryRowAfter = db
      .prepare(
        `SELECT id, event_key, channel_id, status, attempts, content_json
         FROM notification_deliveries WHERE channel_id = ?`,
      )
      .get(bChannel.id) as {
      id: string;
      event_key: string;
      channel_id: string;
      status: string;
      attempts: number;
      content_json: string;
    };
    expect(deliveryRowAfter).toMatchObject({
      id: pendingDeliveryRow.id,
      event_key: pendingDeliveryRow.event_key,
      channel_id: bChannel.id,
      status: "accepted",
      attempts: 1,
    });
    expect(
      (JSON.parse(deliveryRowAfter.content_json) as { siteIds: string[] })
        .siteIds,
    ).toEqual(["site-2"]);

    // Inbox and direct email for b are also re-scoped to site-2 only; a/c receive both.
    expect(directEmails.map((email) => email.to)).toEqual([
      "a@example.test",
      "b@example.test",
      "c@example.test",
    ]);
    const bEmail = directEmails.find((email) => email.to === "b@example.test")!;
    expect(bEmail.subject + " " + bEmail.text).toContain("two.example");
    expect(bEmail.subject + " " + bEmail.text).not.toContain("one.example");

    const bInbox = db
      .prepare(
        `SELECT id, delivery_status, data_json FROM notification_messages WHERE user_id = 'b'`,
      )
      .get() as { id: string; delivery_status: string; data_json: string };
    expect(bInbox.id).toBe(serialized.pendingDelivery!.messageId);
    expect(bInbox.delivery_status).toBe("sent");
    expect(bInbox.data_json).toContain("two.example");
    expect(bInbox.data_json).not.toContain("one.example");

    // Subsequent live check does not replay webhook or email.
    const third = await sendLiveInsightsWithProgress(context);
    expect(third).toMatchObject({ done: true, failed: 0 });
    expect(posted).toHaveBeenCalledTimes(1);
    expect(directEmails).toHaveLength(3);
  });

  it("cancels a pending personal delivery with zero webhook sends on full revocation", async () => {
    const { bChannel, directEmails, serialized } = await setupLiveFixture();

    // Fully revoke b's team membership before resume.
    db.exec(
      `DELETE FROM team_members WHERE team_id = 'team' AND user_id = 'b'`,
    );

    const resumed = await sendLiveInsightsWithProgress(context, {
      afterRuleId: serialized.lastRuleId,
      activeRuleId: serialized.activeRuleId,
      afterUserId: serialized.lastUserId,
      batchId: serialized.batchId,
      pendingDelivery: serialized.pendingDelivery,
    });
    expect(resumed).toMatchObject({ done: true, failed: 0 });
    expect(posted).not.toHaveBeenCalled();
    expect(directEmails.map((email) => email.to)).toEqual([
      "a@example.test",
      "c@example.test",
    ]);

    const deliveryRowAfter = db
      .prepare(
        `SELECT status, result_json FROM notification_deliveries WHERE channel_id = ?`,
      )
      .get(bChannel.id) as { status: string; result_json: string };
    expect(deliveryRowAfter.status).toBe("canceled");
    expect(JSON.parse(deliveryRowAfter.result_json)).toMatchObject({
      reason: "recipient_changed",
    });
  });

  it.each([
    [
      "already accepted",
      "UPDATE notification_deliveries SET status = 'accepted', attempts = 1",
      "accepted",
    ],
    [
      "ambiguous unknown",
      "UPDATE notification_deliveries SET status = 'unknown', attempts = 1",
      "unknown",
    ],
    [
      "already attempted retryable/ambiguous pending",
      "UPDATE notification_deliveries SET status = 'pending', attempts = 1",
      "canceled",
    ],
    [
      "in-flight leased sending",
      `UPDATE notification_deliveries SET status = 'sending', attempts = 1, lease_token = 'active-lease', lease_until = ${NOW + 60}`,
      "sending",
    ],
  ])(
    "never overwrites or replays a %s personal delivery on resume",
    async (_label, mutateSql, expectedStatus) => {
      const { bChannel, pendingDeliveryRow, serialized } =
        await setupLiveFixture();

      db.exec(mutateSql);
      // Partially revoke site-1 for b before resume.
      db.exec(
        `UPDATE team_members SET site_ids_json = '["site-2"]'
         WHERE team_id = 'team' AND user_id = 'b'`,
      );

      const resumed = await sendLiveInsightsWithProgress(context, {
        afterRuleId: serialized.lastRuleId,
        activeRuleId: serialized.activeRuleId,
        afterUserId: serialized.lastUserId,
        batchId: serialized.batchId,
        pendingDelivery: serialized.pendingDelivery,
      });
      expect(resumed).toMatchObject({ done: true, failed: 0 });
      expect(posted).not.toHaveBeenCalled();

      const deliveryRowAfter = db
        .prepare(
          `SELECT id, status, content_json FROM notification_deliveries WHERE channel_id = ?`,
        )
        .get(bChannel.id) as {
        id: string;
        status: string;
        content_json: string;
      };
      expect(deliveryRowAfter.id).toBe(pendingDeliveryRow.id);
      expect(deliveryRowAfter.status).toBe(expectedStatus);
      // Original content_json was never overwritten because the row was not unattempted pending.
      expect(
        (JSON.parse(deliveryRowAfter.content_json) as { siteIds: string[] })
          .siteIds,
      ).toEqual(["site-1", "site-2"]);
    },
  );

  it("team-channel-only two-tick control delivers one webhook and zero inboxes", async () => {
    const ops = await channel("Team Ops");
    await rule([ops.id]);
    found("a");

    // Tick 1 stops once the team channel delivery is queued (before sender runs).
    context.shouldStop = () => (deliveries().length > 0 ? "time_limit" : null);
    await tick();
    context.shouldStop = undefined;
    expect(posted).not.toHaveBeenCalled();
    expect(deliveries()).toMatchObject([
      { channel: ops.id, status: "pending", sites: ["one.example"] },
    ]);

    // Tick 2 sends the queued team webhook once; zero inbox messages exist.
    await tick(NOW + 60);
    expect(posted).toHaveBeenCalledTimes(1);
    expect(deliveries()).toMatchObject([
      { channel: ops.id, status: "accepted", sites: ["one.example"] },
    ]);
    const inboxCount = (
      db
        .prepare("SELECT COUNT(*) AS count FROM notification_messages")
        .get() as { count: number }
    ).count;
    expect(inboxCount).toBe(0);
  });
});
