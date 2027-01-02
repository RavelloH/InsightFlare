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
import type * as ImageEndpoint from "@/lib/notifications/edge/chart-image-endpoint";
import { sendDueDeliveries } from "@/lib/notifications/edge/delivery-sender";
import type * as Renderer from "@/lib/notifications/edge/email-renderer";
import {
  createManualTestNotification,
  runNotificationRuleManually,
  runNotificationTick,
} from "@/lib/notifications/edge/notification-task";
import {
  createNotificationRule,
  getNotificationRule,
} from "@/lib/notifications/edge/rule-store";
import { SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY } from "@/lib/notifications/email-config";
import { NOTIFICATION_EMAIL_MESSAGES } from "@/lib/notifications/email-i18n";
import { notificationEmailPreviewMessages } from "@/lib/notifications/preview-data";
import { DEFAULT_RETENTION_CONFIG } from "@/lib/retention";

/** Set to make pictures or the layout of a team mail fail. */
const broken = vi.hoisted(() => ({ images: false, layout: false }));
vi.mock(
  "@/lib/notifications/edge/chart-image-endpoint",
  async (importOriginal) => {
    const actual = await importOriginal<typeof ImageEndpoint>();
    return {
      ...actual,
      notificationImageUrl: (
        ...args: Parameters<typeof actual.notificationImageUrl>
      ) => {
        if (broken.images) throw new Error("no picture");
        return actual.notificationImageUrl(...args);
      },
    };
  },
);
vi.mock("@/lib/notifications/edge/email-renderer", async (importOriginal) => {
  const actual = await importOriginal<typeof Renderer>();
  return {
    ...actual,
    renderChannelEmail: (
      ...args: Parameters<typeof actual.renderChannelEmail>
    ) => {
      if (broken.layout) throw new Error("no layout");
      return actual.renderChannelEmail(...args);
    },
  };
});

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

const configureEmail = async (more: Record<string, unknown> = {}) =>
  upsertConfig(env, SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY, {
    enabled: true,
    provider: "resend",
    fromEmail: "from@example.test",
    resend: {
      apiKeyEncrypted: await encryptNotificationSecret(env, "re_key"),
      configured: true,
    },
    ...more,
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
  beforeEach(() => configureEmail());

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

  const message = () => ({
    ...db
      .prepare(
        `SELECT delivery_status AS status, sent_at AS sent
         FROM notification_messages`,
      )
      .get(),
  });

  it("does not show a mail as sent before it is", async () => {
    await personal();
    await queue();
    expect(message()).toEqual({ status: "created", sent: null });
    await send(NOW + 60);
    expect(message()).toEqual({ status: "sent", sent: NOW + 60 });
  });

  it("does not show a mail as sent when nobody answered", async () => {
    await personal();
    await queue();
    answer = () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    for (const hours of [1, 2, 3, 4]) await send(NOW + hours * HOUR);

    expect(requests).toHaveLength(4);
    expect(accounts()).toMatchObject([{ status: "unknown", attempts: 4 }]);
    expect(message()).toEqual({ status: "failed", sent: null });
    expect(inbox().email).toMatchObject({
      status: "failed",
      reason: "network_failed",
    });
  });

  it("does not show a mail as sent when its sender stopped", async () => {
    await personal();
    await queue();
    db.exec(
      "UPDATE notification_account_emails SET status = 'sending', lease_until = 0",
    );
    await send(NOW + 60);

    expect(accounts()).toMatchObject([{ status: "unknown" }]);
    expect(message()).toEqual({ status: "failed", sent: null });
    expect(inbox().email.status).toBe("failed");
  });

  it("does not call a mail skipped that may have arrived", async () => {
    await mixed((await teamChannel()).id);
    answer = () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    await tick();
    // What follows says for certain that nothing left, but not about before.
    answer = () => new Response("{}", { status: 429 });
    await send(NOW + HOUR);
    requests = [];
    await send(NOW + 25 * HOUR);

    expect(requests).toEqual([]);
    const result = JSON.stringify({ reason: "stale", uncertain: true });
    expect(accounts()).toMatchObject([{ status: "unknown", result }]);
    expect(channels()).toMatchObject([{ status: "unknown", result }]);
    expect(message()).toEqual({ status: "failed", sent: null });
    expect(inbox().email).toEqual({
      status: "failed",
      reason: "network_failed",
    });
  });

  it("does not leave a mail waiting that could not be queued", async () => {
    await personal();
    db.exec(
      `CREATE TRIGGER no_queue BEFORE INSERT ON notification_account_emails
       BEGIN SELECT RAISE(ABORT, 'no room'); END`,
    );
    await tick();
    expect(inbox().email).toEqual({ status: "failed", reason: "not_queued" });
    expect(message()).toEqual({ status: "failed", sent: null });

    // The schedule kept its time, so the next run queues it.
    db.exec("DROP TRIGGER no_queue");
    await tick(NOW + 60);
    expect(accounts()).toMatchObject([{ status: "accepted" }]);
    expect(inbox().email.status).toBe("sent");
  });

  it.each([
    [
      "user_filter_excluded",
      `UPDATE users SET notification_preferences_json = '{"emailScope":{"types":["report"]}}'`,
    ],
    [
      "user_filter_excluded",
      `UPDATE users SET notification_preferences_json = '{"emailScope":{"severities":[]}}'`,
    ],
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

  it.each([
    ["the member takes it", ["health"], ["report"], 1, 0],
    ["the channel takes it", ["report"], ["health"], 0, 1],
  ])(
    "sorts a member and a channel apart when only %s",
    async (_who, member, team, mailed, posted) => {
      const mail = await teamChannel();
      await updateNotificationChannel(env, actor, mail.id, {
        scope: { siteIds: null, types: team },
      });
      prefer({ emailScope: { types: member } });
      await mixed(mail.id);
      await tick();

      expect(accounts()).toHaveLength(mailed);
      expect(channels()).toHaveLength(posted);
      expect(requests).toHaveLength(1);
    },
  );

  it.each([
    ["critical", 2],
    ["warning", 0],
  ])("sends what is critical to who takes %s", async (severity, sent) => {
    const mail = await teamChannel();
    await updateNotificationChannel(env, actor, mail.id, {
      scope: { siteIds: null, severities: [severity] },
    });
    prefer({ emailScope: { severities: [severity] } });
    await mixed(mail.id);
    await tick();

    expect(requests).toHaveLength(sent);
  });

  it("does not send what a team channel stopped taking", async () => {
    const mail = await teamChannel();
    await teamOnly(mail.id);
    await queue();
    await updateNotificationChannel(env, actor, mail.id, {
      scope: { siteIds: null, types: ["report"] },
    });

    await send(NOW + 60);
    expect(requests).toEqual([]);
    expect(channels()).toMatchObject([{ status: "canceled" }]);
  });

  it.each([
    ["types", { types: ["report"] }],
    ["severities", { severities: [] }],
  ])("queues nothing its %s leave out, then or later", async (_by, scope) => {
    const mail = await teamChannel();
    await updateNotificationChannel(env, actor, mail.id, {
      scope: { siteIds: null, ...scope },
    });
    prefer({ emailScope: scope });
    await mixed(mail.id);
    await tick();

    expect(accounts()).toEqual([]);
    expect(channels()).toEqual([]);
    expect(inbox().email).toEqual({
      status: "skipped",
      reason: "user_filter_excluded",
    });

    // Loosening is for what happens from now on.
    await updateNotificationChannel(env, actor, mail.id, {
      scope: { siteIds: null, types: null, severities: null },
    });
    prefer({});
    await send(NOW + 60);
    expect(requests).toEqual([]);
  });

  it("does not send a changed team address the old mail", async () => {
    const mail = await teamChannel();
    await teamOnly(mail.id);
    await queue();
    const move = (confirmTargetChange?: string) =>
      updateNotificationChannel(env, actor, mail.id, {
        config: { to: "other@example.test" },
        confirmTargetChange,
      });
    const refusal = await move().then(
      () => "",
      (error: Error) => error.message,
    );
    await move(/\((\w+)\)/u.exec(refusal)?.[1]);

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

describe("what the mail of a team channel may show", () => {
  const BASE = "https://analytics.example.test";
  const report = notificationEmailPreviewMessages.report;
  /** What only the whole message tells. */
  const DETAILS = ["/pricing", "Google", "notification-image"];

  beforeEach(async () => {
    broken.images = false;
    broken.layout = false;
    await configureEmail({ baseUrl: BASE });
  });

  /** Sends a report to a team channel and returns the request for it. */
  const mailed = async (
    disclosure: "alert" | "summary" | "full",
    locale = "en",
  ) => {
    const mail = await teamChannel();
    await updateNotificationChannel(env, actor, mail.id, { disclosure });
    await mixed(mail.id);
    await queue();
    db.prepare(
      `UPDATE notification_deliveries SET type = 'report', data_json = ?,
         content_json = json_set(content_json, '$.locale', ?)`,
    ).run(JSON.stringify(report.data), locale);
    await send(NOW + 60);
    const request = requests
      .map(
        ({ body }) =>
          JSON.parse(body) as {
            to: string[];
            subject: string;
            text: string;
            html?: string;
          },
      )
      .find(({ to }) => to[0] === "alerts@example.test")!;
    const whole = JSON.stringify(request);
    // Nothing of the member, whatever the level.
    expect(whole).not.toContain(
      String(db.prepare("SELECT id FROM notification_messages").get()!.id),
    );
    expect(whole).not.toContain("owner@example.test");
    expect(whole).not.toContain("Daily traffic report");
    return { ...request, whole };
  };

  it("shows everything to a channel that may see it", async () => {
    const { html, whole } = await mailed("full");
    expect(html).toBeDefined();
    for (const detail of DETAILS) expect(whole).toContain(detail);
  });

  it.each(["summary", "alert"] as const)(
    "shows no rankings, pictures or site links at %s",
    async (level) => {
      const { html, whole } = await mailed(level);
      expect(html).toContain(`${BASE}/en/app/team/notifications`);
      expect(html).not.toContain("<img");
      expect(whole).not.toContain("/app/team/one");
      for (const detail of DETAILS) expect(whole).not.toContain(detail);
      if (level === "alert") {
        expect(whole).not.toContain("example.com");
        expect(whole).not.toMatch(/1,240|3,820/);
      }
    },
  );

  it("does without pictures that cannot be made", async () => {
    broken.images = true;
    const { html, whole } = await mailed("full");
    expect(html).toContain("/pricing");
    expect(whole).not.toContain("notification-image");
  });

  it.each(["alert", "summary", "full"] as const)(
    "falls back to plain text of the same level at %s",
    async (level) => {
      broken.layout = true;
      const { html, text } = await mailed(level);
      expect(html).toBeUndefined();
      expect(text).not.toContain("notification-image");
      expect(text.includes("/pricing")).toBe(level === "full");
      expect(/1,240|3,820/.test(text)).toBe(level !== "alert");
    },
  );

  it.each(["en", "zh", "zh-tw", "ja"] as const)(
    "is laid out in %s",
    async (locale) => {
      const { html, subject } = await mailed("alert", locale);
      expect(html).toContain(`lang="${locale}`);
      expect(subject).toBe(
        NOTIFICATION_EMAIL_MESSAGES[locale].channelAlert.title,
      );
    },
  );
});

describe("the manual test notification", () => {
  it("mails made up content only, and leaves the queues alone", async () => {
    await configureEmail();
    await createManualTestNotification({
      env,
      context,
      teamId: "team",
      siteId: "site-1",
      userId: "owner",
    });
    expect(requests).toHaveLength(1);
    const body = JSON.parse(requests[0]!.body) as Record<string, string>;
    expect(body.subject).toBe("InsightFlare notification test");
    expect(body.text).toContain("This is a test notification");
    expect(body.text).not.toContain("one.example");
    expect(accounts()).toEqual([]);
    expect(channels()).toEqual([]);
  });
});
