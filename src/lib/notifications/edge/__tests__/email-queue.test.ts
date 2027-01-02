import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Actor } from "@/lib/edge/admin/auth";
import { encryptNotificationSecret } from "@/lib/edge/auth/secret-encryption";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import { upsertConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import {
  createNotificationChannel,
  updateNotificationChannel,
} from "@/lib/notifications/edge/channel-store";
import { sendDueDeliveries } from "@/lib/notifications/edge/delivery-sender";
import {
  runNotificationRuleManually,
  runNotificationTick,
} from "@/lib/notifications/edge/notification-task";
import {
  createNotificationRule,
  getNotificationRule,
} from "@/lib/notifications/edge/rule-store";
import { SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY } from "@/lib/notifications/email-config";
import { DEFAULT_RETENTION_CONFIG } from "@/lib/retention";

const HOUR = 3600;
const NOW = Date.parse("2026-12-10T09:00:00Z") / 1000;
const actor = { user: { id: "owner" }, isAdmin: true } as unknown as Actor;

let db: DatabaseSync;
let env: Env;
let context: ScheduledTaskContext;
/** Each request to Resend, with what the queues held while it was made. */
let requests: { body: string; key: string | null; frozen: string[] }[];
let answer: () => Response;

const at = (seconds: number) => vi.setSystemTime(seconds * 1000);

const resend = vi.fn(async (_url: unknown, init?: RequestInit) => {
  requests.push({
    body: String(init?.body),
    key: new Headers(init?.headers).get("idempotency-key"),
    frozen: [
      ...db
        .prepare("SELECT request_json AS r FROM notification_account_emails")
        .all(),
      ...db
        .prepare("SELECT request_json AS r FROM notification_deliveries")
        .all(),
    ].map((row) => String(row.r)),
  });
  return answer();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOW - 2 * HOUR);
  requests = [];
  answer = () => Response.json({ id: "email-1" });
  db = createMigratedDatabase();
  db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO users (id, username, email, password_hash, created_at, updated_at)
    VALUES ('owner', 'owner', 'owner@example.test', 'x', 1, 1);
    INSERT INTO teams (id, name, slug, owner_user_id, created_at, updated_at)
    VALUES ('team', 'Team', 'team', 'owner', 1, 1);
    INSERT INTO sites (id, team_id, name, domain, created_at, updated_at)
    VALUES ('site-1', 'team', 'One', 'one.example', 1, 1);
    INSERT INTO team_members (team_id, user_id, role, joined_at)
    VALUES ('team', 'owner', 'owner', 1);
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
    externalFetch: resend,
    retention: DEFAULT_RETENTION_CONFIG,
  } as unknown as ScheduledTaskContext;
  vi.stubGlobal("fetch", resend);
  resend.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  db.close();
});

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

const teamChannel = (to = "alerts@example.test") =>
  createNotificationChannel(
    env,
    actor,
    { teamId: "team" },
    { provider: "email", name: "Mail", config: { to } },
  );

/** A rule that finds its site without data and is due at NOW. */
const rule = (recipient: Record<string, unknown>) =>
  createNotificationRule(env, actor, {
    teamId: "team",
    siteId: "site-1",
    name: "Quiet",
    type: "health",
    schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
    condition: { check: "no_data", hours: 6 },
    recipient: recipient as never,
  });

const personal = () => rule({ mode: "creator" });
const teamOnly = (channelId: string) =>
  rule({ version: 2, members: null, channels: [{ channelId }] });
const mixed = (channelId: string) =>
  rule({
    version: 2,
    members: { mode: "creator" },
    channels: [{ channelId }],
  });

const tick = (seconds = NOW) => {
  at(seconds);
  return runNotificationTick(context);
};
const send = (seconds: number) => {
  at(seconds);
  return sendDueDeliveries(context);
};
/** Runs the rule and leaves its mail in the queue. */
const queue = async (seconds = NOW) => {
  context.shouldStop = () => "time_limit";
  await tick(seconds);
  context.shouldStop = undefined;
  expect(requests).toEqual([]);
};

const prefer = (preferences: Record<string, unknown>) =>
  db
    .prepare(
      "UPDATE users SET notification_preferences_json = ? WHERE id = 'owner'",
    )
    .run(JSON.stringify(preferences));

const accounts = () =>
  db
    .prepare(
      `SELECT status, attempts, result_json AS result
       FROM notification_account_emails ORDER BY rowid`,
    )
    .all()
    .map((row) => ({ ...row }));
const channels = () =>
  db
    .prepare(
      `SELECT status, attempts, result_json AS result
       FROM notification_deliveries ORDER BY rowid`,
    )
    .all()
    .map((row) => ({ ...row }));
const inbox = () =>
  JSON.parse(
    String(
      db
        .prepare(
          "SELECT delivery_results_json AS r FROM notification_messages LIMIT 1",
        )
        .get()!.r,
    ),
  ) as { email: { status: string; reason?: string } };

describe("mail of rules goes through the queue", () => {
  beforeEach(configureEmail);

  it("keeps the request before it asks, once for a member", async () => {
    await personal();
    await queue();
    expect(accounts()).toMatchObject([{ status: "pending", attempts: 0 }]);
    expect(inbox().email.status).toBe("pending");

    await send(NOW + 60);
    await send(NOW + 120);
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0]!.frozen[0]!).request).toEqual(
      JSON.parse(requests[0]!.body),
    );
    expect(accounts()).toMatchObject([{ status: "accepted", attempts: 1 }]);
    expect(inbox().email.status).toBe("sent");
  });

  it("sends a team channel its own mail and no member any", async () => {
    await teamOnly((await teamChannel()).id);
    await tick();
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0]!.body).to).toEqual(["alerts@example.test"]);
    expect(accounts()).toEqual([]);
    expect(channels()).toMatchObject([{ status: "accepted" }]);
  });

  it("mails both identities of one address, each under its own key", async () => {
    await mixed((await teamChannel("owner@example.test")).id);
    await tick();
    expect(requests).toHaveLength(2);
    expect(new Set(requests.map(({ key }) => key)).size).toBe(2);
    const memberMessage = String(
      db.prepare("SELECT id FROM notification_messages").get()!.id,
    );
    const channelBody = requests.find(({ key }) =>
      db.prepare("SELECT 1 FROM notification_deliveries WHERE id = ?").get(key),
    )!.body;
    expect(channelBody).not.toContain(memberMessage);
  });

  it("queues a manual run as well", async () => {
    const created = await personal();
    await queue();
    db.exec("DELETE FROM notification_account_emails");
    db.exec("DELETE FROM notification_messages");
    at(NOW + 60);
    await runNotificationRuleManually({
      env,
      context,
      rule: (await getNotificationRule(env, created.id))!,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.frozen[0]).toContain('"request"');
  });

  it("repeats the very same request under the same key", async () => {
    await mixed((await teamChannel()).id);
    answer = () => new Response("{}", { status: 500 });
    await tick();
    expect(requests).toHaveLength(2);
    expect(inbox().email.status).toBe("pending");

    answer = () => Response.json({ id: "email-2" });
    await send(NOW + 300);
    expect(requests).toHaveLength(4);
    for (const { key, body } of requests.slice(2)) {
      expect(requests.slice(0, 2)).toContainEqual(
        expect.objectContaining({ key, body }),
      );
    }
    expect(accounts()).toMatchObject([{ status: "accepted", attempts: 2 }]);
    expect(channels()).toMatchObject([{ status: "accepted", attempts: 2 }]);
  });

  it("does not ask again once the key may be forgotten", async () => {
    await mixed((await teamChannel()).id);
    answer = () => new Response("{}", { status: 500 });
    await tick();
    requests = [];

    await send(NOW + 25 * HOUR);
    expect(requests).toEqual([]);
    expect(accounts()).toMatchObject([{ status: "canceled" }]);
    expect(channels()).toMatchObject([{ status: "canceled" }]);
    expect(inbox().email).toEqual({ status: "skipped", reason: "stale" });
  });

  it.each([
    [
      "address_changed",
      "UPDATE users SET email = 'new@example.test' WHERE id = 'owner'",
    ],
    ["rule_changed", "UPDATE notification_rules SET enabled = 0"],
    [
      "user_preference_disabled",
      `UPDATE users SET notification_preferences_json = '{"email":false}'`,
    ],
    [
      "user_scope_excluded",
      `UPDATE users SET notification_preferences_json = '{"emailScope":{"teamIds":[]}}'`,
    ],
    [
      "recipient_changed",
      "UPDATE users SET system_role = 'user'; DELETE FROM team_members; " +
        "UPDATE teams SET owner_user_id = 'someone-else'",
    ],
  ])("does not send when %s since it was queued", async (reason, change) => {
    await personal();
    await queue();
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(change);

    await send(NOW + 60);
    expect(requests).toEqual([]);
    expect(accounts()).toMatchObject([
      { status: "canceled", result: JSON.stringify({ reason }) },
    ]);
    expect(inbox().email).toEqual({ status: "skipped", reason });
  });

  it("does not send a changed team address the old mail", async () => {
    const mail = await teamChannel();
    await teamOnly(mail.id);
    await queue();
    await updateNotificationChannel(env, actor, mail.id, {
      config: { to: "other@example.test" },
      confirmTargetChange: true,
    });

    await send(NOW + 60);
    expect(requests).toEqual([]);
    expect(channels()).toMatchObject([{ status: "canceled" }]);
  });

  it("does not repeat a team mail that now says too much", async () => {
    const mail = await teamChannel();
    await teamOnly(mail.id);
    answer = () => new Response("{}", { status: 500 });
    await tick();
    await updateNotificationChannel(env, actor, mail.id, {
      disclosure: "alert",
    });

    await send(NOW + 300);
    expect(requests).toHaveLength(1);
    expect(channels()).toMatchObject([
      {
        status: "canceled",
        result: JSON.stringify({ reason: "disclosure_changed" }),
      },
    ]);
  });

  it("keeps a mail tried by the old sender as plain text", async () => {
    await teamOnly((await teamChannel()).id);
    await queue();
    db.exec("UPDATE notification_deliveries SET attempts = 1");

    await send(NOW + 60);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.key).toBe(
      db.prepare("SELECT id FROM notification_deliveries").get()!.id,
    );
    expect(JSON.parse(requests[0]!.body).html).toBeUndefined();
  });

  it.each([
    ["turned mail off", { email: false }],
    ["left the team out", { emailScope: { teamIds: [] } }],
  ])("queues nothing for someone who %s", async (_, preferences) => {
    prefer(preferences);
    await personal();
    await tick();
    expect(requests).toEqual([]);
    expect(accounts()).toEqual([]);
    expect(inbox().email.status).toBe("skipped");
  });

  it("queues nothing for an address that cannot be mailed", async () => {
    db.exec("UPDATE users SET email = 'nobody' WHERE id = 'owner'");
    await personal();
    await tick();
    expect(requests).toEqual([]);
    expect(accounts()).toEqual([]);
    expect(inbox().email.status).toBe("skipped");
  });

  it("mails preferences saved before there was a scope", async () => {
    prefer({ inApp: true, email: true });
    await personal();
    await tick();
    expect(requests).toHaveLength(1);
  });

  it.each(["en", "zh", "zh-tw", "ja"])(
    "lays out the mail in %s",
    async (locale) => {
      prefer({ emailLocale: locale });
      await personal();
      await tick();
      expect(requests).toHaveLength(1);
      expect(JSON.parse(requests[0]!.body).html).toContain(`lang="${locale}`);
    },
  );
});

describe("mail of rules without system email", () => {
  it("queues no member mail and asks nothing", async () => {
    await mixed((await teamChannel()).id);
    await tick();
    expect(requests).toEqual([]);
    expect(accounts()).toEqual([]);
    expect(channels()).toMatchObject([{ status: "failed" }]);
    expect(inbox().email.status).toBe("skipped");
  });
});
