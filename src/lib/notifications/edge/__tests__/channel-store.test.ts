import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";
import { apiApp } from "@/lib/hono/app";
import {
  createNotificationChannel,
  deleteNotificationChannel,
  listNotificationChannels,
  testNotificationChannel,
  updateNotificationChannel,
} from "@/lib/notifications/edge/channel-store";
import { withLastDeliveries } from "@/lib/notifications/edge/last-delivery";
import {
  createNotificationRule,
  deleteNotificationRule,
  getNotificationRule,
  resolveNotificationRecipients,
  updateNotificationRule,
} from "@/lib/notifications/edge/rule-store";

const owner = { user: { id: "u" }, isAdmin: false } as never;
const other = { user: { id: "o" }, isAdmin: false } as never;
const systemAdmin = { user: { id: "root" }, isAdmin: true } as never;
const team = { teamId: "t" };
const token = `123456:${"a".repeat(35)}`;

let database: DatabaseSync;
let env: Env;

beforeEach(() => {
  database = createMigratedDatabase();
  env = {
    DB: createSqliteD1Database(database),
    MAIN_SECRET: "test-main-secret",
  } as unknown as Env;
  for (const id of ["u", "o", "root"]) {
    database.exec(
      `INSERT INTO users (id, username, email, password_hash, created_at, updated_at) VALUES ('${id}', '${id}', '${id}@example.com', 'x', 1, 1)`,
    );
  }
  database.exec(
    "INSERT INTO teams (id, name, slug, owner_user_id, created_at, updated_at) VALUES ('t', 'T', 't', 'u', 1, 1), ('t2', 'T2', 't2', 'o', 1, 1);" +
      "INSERT INTO sites (id, team_id, name, domain, created_at, updated_at) VALUES ('s1', 't', 'One', 'one.example', 1, 1), ('s2', 't', 'Two', 'two.example', 1, 1), ('x', 't2', 'X', 'x.example', 1, 1);",
  );
});

afterEach(() => database.close());

function webhook(extra: Record<string, unknown> = {}) {
  return createNotificationChannel(env, owner, team, {
    provider: "webhook",
    name: "Ops",
    config: {
      url: "https://hooks.example.com/secret-path?key=abc",
      signingSecret: "sign-me",
    },
    ...extra,
  });
}

function channelRecipient(
  channelIds: string[],
  members: unknown = { mode: "team_admins" },
) {
  return {
    version: 2,
    members,
    channels: channelIds.map((channelId) => ({ channelId })),
  } as never;
}

function ruleWith(channelIds: string[], extra: Record<string, unknown> = {}) {
  return createNotificationRule(env, owner, {
    teamId: "t",
    name: "Rule",
    recipient: channelRecipient(channelIds),
    ...extra,
  });
}

function stored(sql: string) {
  return database
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));
}

/** Saves a new target, giving back what the server asked to have. */
async function movedTarget(
  save: (confirmation?: string) => Promise<unknown>,
): Promise<string> {
  const refusal = await save().then(
    () => "",
    (error: Error) => error.message,
  );
  return /Confirm the new target \((\w+)\)/u.exec(refusal)?.[1] ?? "";
}

describe("notification channels", () => {
  it("keeps credentials encrypted and out of every answer", async () => {
    const channel = await webhook();
    expect(channel).toMatchObject({
      hint: "https://hooks.example.com/…",
      scope: { teamIds: null, siteIds: null },
      disclosure: "summary",
    });
    const listed = await listNotificationChannels(env, owner, team);
    expect(JSON.stringify([channel, listed])).not.toMatch(
      /secret-path|sign-me/,
    );
    expect(
      JSON.stringify(stored("SELECT * FROM notification_channels")),
    ).not.toMatch(/secret-path|sign-me/);
  });

  it("needs a key to save", async () => {
    const input = {
      provider: "webhook",
      name: "Ops",
      config: { url: "https://hooks.example.com/" },
    };
    await expect(
      createNotificationChannel(
        { ...env, MAIN_SECRET: undefined },
        owner,
        team,
        input,
      ),
    ).rejects.toThrow("required to encrypt");
    expect(stored("SELECT id FROM notification_channels")).toEqual([]);
  });

  it("refuses targets that are not public https addresses", async () => {
    for (const url of [
      "http://hooks.example.com/",
      "https://localhost/",
      "https://127.0.0.1/",
      "https://[::1]/",
      "https://nas.local/",
      "https://user:pass@hooks.example.com/",
      "https://hooks.example.com:22/",
    ]) {
      await expect(webhook({ config: { url } })).rejects.toThrow("config.url");
    }
  });

  it("keeps team channels inside the team", async () => {
    const channel = await webhook();
    await expect(listNotificationChannels(env, other, team)).rejects.toThrow(
      "Forbidden",
    );
    await expect(
      updateNotificationChannel(env, other, channel.id, { name: "Mine" }),
    ).rejects.toThrow("Forbidden");
    await expect(
      deleteNotificationChannel(env, other, channel.id),
    ).rejects.toThrow("Forbidden");
    await expect(webhook({ scope: { siteIds: ["x"] } })).rejects.toThrow(
      "Forbidden",
    );
    await expect(
      createNotificationRule(env, other, {
        teamId: "t2",
        name: "Theirs",
        recipient: channelRecipient([channel.id]),
      }),
    ).rejects.toThrow("recipient.channels[0].channelId");
    expect(stored("SELECT id FROM notification_rules")).toEqual([]);
  });

  it("shows personal channels to nobody else, admins included", async () => {
    const mine = { userId: "u" };
    const input = {
      provider: "telegram",
      name: "Phone",
      config: { botToken: token, chatId: "987654321" },
      scope: { teamIds: ["t"] },
    };
    await expect(
      createNotificationChannel(env, owner, mine, {
        ...input,
        scope: undefined,
      }),
    ).rejects.toThrow("scope.teamIds");
    await expect(
      createNotificationChannel(env, owner, mine, {
        ...input,
        scope: { teamIds: ["t2"] },
      }),
    ).rejects.toThrow("Forbidden");
    const channel = await createNotificationChannel(env, owner, mine, input);
    expect(channel.hint).toBe("bot 123456 → …4321");
    await expect(
      listNotificationChannels(env, systemAdmin, mine),
    ).rejects.toThrow("Forbidden");
    await expect(
      updateNotificationChannel(env, systemAdmin, channel.id, { name: "n" }),
    ).rejects.toThrow("Not Found");
    // A rule cannot send to somebody's own channel.
    await expect(ruleWith([channel.id])).rejects.toThrow("Unknown");
  });

  it("rotates a credential in place and confirms a new target", async () => {
    const channel = await createNotificationChannel(env, owner, team, {
      provider: "telegram",
      name: "Chat",
      config: { botToken: token, chatId: "111111" },
    });
    await ruleWith([channel.id]);

    const rotated = await updateNotificationChannel(env, owner, channel.id, {
      config: { botToken: `123456:${"b".repeat(35)}` },
    });
    expect(rotated).toMatchObject({ configVersion: 2, targetVersion: 1 });

    await expect(
      updateNotificationChannel(env, owner, channel.id, {
        config: { chatId: "222222" },
      }),
    ).rejects.toThrow("Confirm the new target (");
    const move = (confirmTargetChange?: string | boolean) =>
      updateNotificationChannel(env, owner, channel.id, {
        config: { chatId: "222222" },
        confirmTargetChange,
      });
    const confirmation = await movedTarget(move);
    // Neither a bare yes nor one given for another target.
    await expect(move(true)).rejects.toThrow("Confirm the new target");
    await expect(
      updateNotificationChannel(env, owner, channel.id, {
        config: { chatId: "333333" },
        confirmTargetChange: confirmation,
      }),
    ).rejects.toThrow("Confirm the new target");
    const moved = await move(confirmation);
    expect(moved).toMatchObject({ configVersion: 3, targetVersion: 2 });
    await expect(
      updateNotificationChannel(env, owner, channel.id, {
        name: "Stale",
        configVersion: 2,
      }),
    ).rejects.toThrow("changed");
  });

  it("keeps a channel for as long as a rule refers to it", async () => {
    const channel = await webhook();
    const rule = await ruleWith([channel.id]);
    expect(
      (await listNotificationChannels(env, owner, team))[0]?.rules,
    ).toEqual([{ id: rule.id, name: "Rule" }]);
    await expect(
      deleteNotificationChannel(env, owner, channel.id),
    ).rejects.toThrow("used by rules: Rule");
    // The database refuses too, whatever was looked at before.
    expect(() => database.exec("DELETE FROM notification_channels")).toThrow(
      "FOREIGN KEY",
    );

    await deleteNotificationRule(env, owner, rule.id);
    await deleteNotificationChannel(env, owner, channel.id);
    await expect(ruleWith([channel.id])).rejects.toThrow("Unknown");
  });

  it("saves no rule when its channel went away while it was saved", async () => {
    const channel = await webhook();
    const inner = env.DB;
    env.DB = {
      prepare: inner.prepare.bind(inner),
      batch: (statements: D1PreparedStatement[]) => {
        database.exec("DELETE FROM notification_channels");
        return inner.batch(statements);
      },
    } as unknown as D1Database;
    await expect(ruleWith([channel.id])).rejects.toThrow("FOREIGN KEY");
    expect(stored("SELECT id FROM notification_rules")).toEqual([]);
  });

  it("tests a saved channel for its managers, once a minute", async () => {
    const channel = await webhook({ locale: "zh" });
    const kv = new Map<string, string>();
    env.SITE_SETTINGS_KV = {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => void kv.set(key, value),
    } as unknown as KVNamespace;
    const fetched = vi.fn(
      async (_url: string, _init: RequestInit) => new Response("ok"),
    );
    vi.stubGlobal("fetch", fetched);

    await expect(
      testNotificationChannel(env, other, channel.id),
    ).rejects.toThrow("Forbidden");
    await expect(
      testNotificationChannel(env, owner, channel.id),
    ).resolves.toEqual({ outcome: "accepted", status: 200 });
    await expect(
      testNotificationChannel(env, owner, channel.id),
    ).rejects.toThrow("Wait a minute");
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetched.mock.calls[0]![1].body as string)).toMatchObject({
      type: "test",
      title: "InsightFlare 测试消息",
    });
    vi.unstubAllGlobals();
  });

  it("never lets a rule refer to another team's channel", async () => {
    const channel = await webhook();
    const rule = await ruleWith([channel.id]);
    // As a write that read the rule before its channels were saved would.
    expect(() =>
      database.exec("UPDATE notification_rules SET team_id = 't2'"),
    ).toThrow("still refers to channels");
    database.exec("DELETE FROM notification_rule_channel_refs");
    database.exec("UPDATE notification_rules SET team_id = 't2'");
    expect(() =>
      database.exec(
        `INSERT INTO notification_rule_channel_refs VALUES ('${rule.id}', '${channel.id}')`,
      ),
    ).toThrow("another team");
  });

  it("does not widen a scope that an edit leaves unsaid", async () => {
    const channel = await webhook({ scope: { siteIds: ["s1"] } });
    for (const scope of [null, "all", {}]) {
      await expect(
        updateNotificationChannel(env, owner, channel.id, { scope }),
      ).rejects.toThrow("scope.siteIds");
    }
  });

  it("goes away with its team, rules and references included", async () => {
    const channel = await webhook();
    await ruleWith([channel.id]);
    database.exec("DELETE FROM teams WHERE id = 't'");
    expect(stored("SELECT id FROM notification_channels")).toEqual([]);
    expect(stored("SELECT * FROM notification_rule_channel_refs")).toEqual([]);
  });
});

describe("the latest delivery of a channel", () => {
  function delivery(
    id: string,
    teamId: string,
    channelId: string,
    status: string,
    at: number,
  ) {
    database
      .prepare(
        "INSERT INTO notification_deliveries (id, event_key, team_id, rule_id, channel_id, target_version, status, next_attempt_at, result_json, type, content_json, data_json, created_at, updated_at, expires_at) VALUES (?, ?, ?, 'gone', ?, 1, ?, 0, '{}', 'report', '{}', '{\"body\":\"private\"}', ?, ?, 9999999999)",
      )
      .run(id, id, teamId, channelId, status, at, at);
  }
  const latest = async (of: Parameters<typeof withLastDeliveries>[1]) =>
    withLastDeliveries(env, of, await listNotificationChannels(env, owner, of));

  it("is the newest one that was tried, never what it said", async () => {
    const channel = await webhook();
    await expect(latest(team)).resolves.toMatchObject([{ lastDelivery: null }]);
    delivery("d1", "t", channel.id, "accepted", 1);
    delivery("d2", "t", channel.id, "failed", 2);
    // Neither has been tried.
    delivery("d3", "t", channel.id, "pending", 3);
    delivery("d4", "t", channel.id, "canceled", 4);

    const channels = await latest(team);
    expect(channels[0].lastDelivery).toEqual({ status: "failed", at: 2 });
    expect(JSON.stringify(channels)).not.toContain("private");

    // Tried, and waiting to be tried again.
    database.exec(
      "UPDATE notification_deliveries SET attempts = 1 WHERE id = 'd3'",
    );
    await expect(latest(team)).resolves.toMatchObject([
      { lastDelivery: { status: "failed", at: 3 } },
    ]);
  });

  it("is only from teams one is still in, for one's own", async () => {
    database.exec(
      "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ('t', 'u', 'owner', 1)",
    );
    const own = await createNotificationChannel(
      env,
      owner,
      { userId: "u" },
      {
        provider: "webhook",
        name: "Mine",
        config: { url: "https://hooks.example.com/mine" },
        scope: { teamIds: null },
      },
    );
    delivery("mine", "t", own.id, "accepted", 1);
    delivery("left", "t2", own.id, "failed", 2);

    await expect(latest({ userId: "u" })).resolves.toMatchObject([
      { lastDelivery: { status: "accepted", at: 1 } },
    ]);
    await expect(latest(team)).resolves.toEqual([]);
  });
});

describe("rules that send to channels", () => {
  it("saves version 2 and keeps members-only rules in the old form", async () => {
    const channel = await webhook();
    const rule = await ruleWith([channel.id, channel.id]);
    expect(rule.recipient).toEqual({
      mode: "team_admins",
      channels: [channel.id],
    });
    const json = () =>
      stored("SELECT recipient_json FROM notification_rules")[0]
        ?.recipient_json;
    expect(JSON.parse(String(json()))).toEqual(channelRecipient([channel.id]));

    await updateNotificationRule(env, owner, {
      ruleId: rule.id,
      recipient: channelRecipient([]),
    });
    expect(json()).toBe('{"mode":"team_admins"}');
    expect(stored("SELECT * FROM notification_rule_channel_refs")).toEqual([]);
  });

  it("tells no member when only channels are chosen", async () => {
    const channel = await webhook();
    const rule = await ruleWith([channel.id], {
      recipient: channelRecipient([channel.id], null),
    });
    expect(rule.recipient).toEqual({ mode: "none", channels: [channel.id] });
    expect(await resolveNotificationRecipients(env, rule)).toEqual([]);
    await expect(
      ruleWith([], { recipient: channelRecipient([], null) }),
    ).rejects.toThrow("Invalid notification recipient");
  });

  it("is not overwritten by an editor that knows no channels", async () => {
    const channel = await webhook();
    const rule = await ruleWith([channel.id]);
    await expect(
      updateNotificationRule(env, owner, {
        ruleId: rule.id,
        recipient: { mode: "team_admins" },
      }),
    ).rejects.toThrow("Reload the page");
    await updateNotificationRule(env, owner, { ruleId: rule.id, name: "New" });
    expect(
      (await getNotificationRule(env, rule.id))?.recipient.channels,
    ).toEqual([channel.id]);
  });

  it("checks that a channel may see the site of the rule", async () => {
    const channel = await webhook({ scope: { siteIds: ["s1"] } });
    const rule = await ruleWith([channel.id], { siteId: "s1" });
    await expect(ruleWith([channel.id], { siteId: "s2" })).rejects.toThrow(
      "cannot see the site",
    );
    await expect(
      updateNotificationRule(env, owner, { ruleId: rule.id, siteId: "s2" }),
    ).rejects.toThrow("cannot see the site");
  });
});

describe("notification channel admin route", () => {
  async function call(
    userId: string,
    method: string,
    query = "",
    body?: object,
  ) {
    const session = await createSessionToken(env, {
      id: userId,
      name: userId,
      username: userId,
      systemRole: "user",
      passwordHash: "x",
    });
    const response = await apiApp.fetch(
      new Request(
        `https://app.test/api/private/admin/notification-channels${query}`,
        {
          method,
          headers: {
            "content-type": "application/json",
            cookie: `if_session=${session}`,
          },
          body: body ? JSON.stringify(body) : undefined,
        },
      ),
      env,
      {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as unknown as ExecutionContext,
    );
    const json = (await response.json()) as { data?: unknown };
    return { status: response.status, data: json.data };
  }

  it("creates, lists, updates and removes a team channel", async () => {
    const created = await call("u", "POST", "", {
      teamId: "t",
      provider: "webhook",
      name: "Ops",
      config: { url: "https://hooks.example.com/" },
    });
    expect(created.status).toBe(200);
    const { id } = created.data as { id: string };

    expect((await call("u", "GET", "?teamId=t")).data).toMatchObject({
      channels: [{ id }],
    });
    expect((await call("u", "GET", "?owner=personal")).data).toMatchObject({
      channels: [],
    });
    expect((await call("u", "GET")).status).toBe(400);
    expect((await call("o", "GET", "?teamId=t")).status).toBe(403);
    expect(
      (await call("u", "PATCH", "", { channelId: id, enabled: false })).data,
    ).toMatchObject({ enabled: false });
    expect((await call("u", "PATCH", "", {})).status).toBe(400);
    expect((await call("u", "PUT")).status).toBe(405);
    expect((await call("u", "DELETE")).status).toBe(400);
    expect((await call("u", "DELETE", `?id=${id}`)).status).toBe(200);
    expect((await call("u", "DELETE", `?id=${id}`)).status).toBe(404);
  });

  const scopes = () =>
    stored("SELECT scope_json AS s FROM notification_channels").map((row) =>
      JSON.parse(String(row.s)),
    );

  it("saves only known types and severities", async () => {
    for (const scope of [
      { types: ["system"] },
      { types: "report" },
      { severities: ["fatal"] },
    ]) {
      await expect(webhook({ scope })).rejects.toThrow("scope.");
    }
    expect(scopes()).toEqual([]);

    await webhook();
    await webhook({ scope: { types: [], severities: ["info", "info"] } });
    expect(scopes()).toMatchObject([
      { types: null, severities: null },
      { types: [], severities: ["info"] },
    ]);
  });

  it("keeps the filters of a client that only sends sites", async () => {
    const channel = await webhook({
      scope: { types: ["report"], severities: ["warning"] },
    });
    const save = (scope: Record<string, unknown>) =>
      updateNotificationChannel(env, owner, channel.id, { scope });

    expect((await save({ siteIds: ["s1"] })).scope).toMatchObject({
      siteIds: ["s1"],
      types: ["report"],
      severities: ["warning"],
    });
    expect((await save({ siteIds: null, types: null })).scope).toMatchObject({
      types: null,
      severities: ["warning"],
    });
    await expect(save({ siteIds: null, types: ["later"] })).rejects.toThrow(
      "scope.types",
    );
  });

  it("reads filters nobody can understand as nothing", async () => {
    await webhook();
    database.exec(
      `UPDATE notification_channels SET scope_json =
       '{"teamIds":null,"siteIds":null,"types":"report","severities":[1]}'`,
    );
    const [read] = await listNotificationChannels(env, owner, team);
    expect(read!.scope).toMatchObject({ types: [], severities: [] });
  });

  it("keeps to the quota however many ask at once", async () => {
    const asked = await Promise.allSettled(
      Array.from({ length: 104 }, () => webhook()),
    );
    expect(asked.filter(({ status }) => status === "rejected")).toHaveLength(4);
    expect(scopes()).toHaveLength(100);
  });
});
