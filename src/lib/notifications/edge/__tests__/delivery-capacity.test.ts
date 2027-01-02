import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadMigrations } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Actor } from "@/lib/edge/admin/auth";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import { createNotificationChannel } from "@/lib/notifications/edge/channel-store";
import { sendDueDeliveries } from "@/lib/notifications/edge/delivery-sender";
import { createNotificationRule } from "@/lib/notifications/edge/rule-store";
import { DEFAULT_RETENTION_CONFIG } from "@/lib/retention";

const NOW = Date.parse("2026-12-10T09:00:00Z") / 1000;
const actor = { user: { id: "owner" }, isAdmin: true } as unknown as Actor;

const SEED = `
  PRAGMA foreign_keys = ON;
  INSERT INTO users (id, username, email, password_hash, created_at, updated_at)
  VALUES ('owner', 'owner', 'owner@example.test', 'x', 1, 1);
  INSERT INTO teams (id, name, slug, owner_user_id, created_at, updated_at)
  VALUES ('team', 'Team', 'team', 'owner', 1, 1);
  INSERT INTO sites (id, team_id, name, domain, created_at, updated_at)
  VALUES ('site', 'team', 'One', 'one.example', 1, 1);
  INSERT INTO team_members (team_id, user_id, role, joined_at)
  VALUES ('team', 'owner', 'owner', 1);
`;

let db: DatabaseSync;
let env: Env;
let context: ScheduledTaskContext;
let posted: string[];
let queries: string[];
let onQuery: (sql: string) => void;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
  db = new DatabaseSync(":memory:");
  for (const { sql } of loadMigrations()) db.exec(sql);
  db.exec(SEED);
  const d1 = createSqliteD1Database(db);
  env = {
    DB: {
      ...d1,
      prepare: (sql: string) => {
        queries.push(sql);
        onQuery(sql);
        return d1.prepare(sql);
      },
    },
    MAIN_SECRET: "test-secret",
  } as unknown as Env;
  const log = vi.fn(async () => {});
  context = {
    env,
    logger: { debug: log, info: log, warn: log, error: log },
    retention: DEFAULT_RETENTION_CONFIG,
  } as unknown as ScheduledTaskContext;
  posted = [];
  queries = [];
  onQuery = () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      posted.push((JSON.parse(String(init.body)) as { id: string }).id);
      return new Response(null, { status: 204 });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  db.close();
});

async function channels(count: number) {
  const made: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const { id } = await createNotificationChannel(
      env,
      actor,
      { teamId: "team" },
      {
        provider: "webhook",
        name: `Channel ${index}`,
        config: { url: `https://hooks.example.com/${index}` },
      },
    );
    made.push(id);
  }
  const rule = await createNotificationRule(env, actor, {
    teamId: "team",
    siteId: "site",
    name: "Rule",
    type: "health",
    schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
    condition: { check: "no_data", hours: 6 },
    recipient: {
      version: 2,
      members: null,
      channels: made.map((channelId) => ({ channelId })),
    } as never,
  });
  return { ids: made, ruleId: rule.id };
}

/** Puts what waits for a channel straight into the queue. */
function waiting(
  ruleId: string,
  channelId: string,
  count: number,
  since = NOW,
) {
  const insert = db.prepare(
    `INSERT INTO notification_deliveries (id, event_key, team_id, rule_id,
       channel_id, target_version, next_attempt_at, type, content_json,
       data_json, created_at, updated_at, expires_at)
     VALUES (?, ?, 'team', ?, ?, 1, ?, 'health',
       '{"locale":"en","siteIds":["site"]}', '{}', ?, ?, ?)`,
  );
  for (let index = 0; index < count; index += 1) {
    const id = `${channelId}:${since}:${index}`;
    insert.run(id, id, ruleId, channelId, since, since, since, since + 86_400);
  }
}

const statuses = () =>
  Object.fromEntries(
    db
      .prepare(
        `SELECT status, COUNT(*) AS n FROM notification_deliveries
         GROUP BY status`,
      )
      .all()
      .map((row) => [String(row.status), Number(row.n)]),
  );

describe("the queue under load", () => {
  it("drains a backlog over several ticks, sending each once", async () => {
    const { ids, ruleId } = await channels(3);
    for (const id of ids) waiting(ruleId, id, 40);
    for (const total of [20, 40, 60, 80, 100, 120]) {
      const { more } = await sendDueDeliveries(context);
      expect(posted).toHaveLength(total);
      expect(more).toBe(total < 120);
    }
    expect(new Set(posted).size).toBe(120);
    expect(statuses()).toEqual({ accepted: 120 });
  });

  it("does not let one channel hold back the others", async () => {
    const { ids, ruleId } = await channels(2);
    waiting(ruleId, ids[0]!, 120, NOW - 600);
    waiting(ruleId, ids[1]!, 3);
    await sendDueDeliveries(context);
    expect(posted.filter((id) => id.startsWith(ids[1]!))).toHaveLength(3);
    // The oldest of the busy one go first; sends in one pair may race.
    expect(posted.slice(0, 2)).toContain(`${ids[0]}:${NOW - 600}:0`);
  });

  it("sends nothing twice when two ticks overlap", async () => {
    const { ids, ruleId } = await channels(2);
    for (const id of ids) waiting(ruleId, id, 10);
    await Promise.all([sendDueDeliveries(context), sendDueDeliveries(context)]);
    expect(posted).toHaveLength(20);
    expect(new Set(posted).size).toBe(20);
  });

  it("leaves what was put off while the tick was reading", async () => {
    const { ids, ruleId } = await channels(1);
    waiting(ruleId, ids[0]!, 2);
    onQuery = (sql) => {
      if (!/^\s*SELECT.*notification_deliveries.* IN /is.test(sql)) return;
      db.prepare(
        `UPDATE notification_deliveries SET next_attempt_at = ?, attempts = 1
         WHERE id = ?`,
      ).run(NOW + 3600, `${ids[0]}:${NOW}:0`);
    };
    await sendDueDeliveries(context);
    expect(posted).toEqual([`${ids[0]}:${NOW}:1`]);
  });

  it("reads what it takes by its key", async () => {
    const { ids, ruleId } = await channels(1);
    waiting(ruleId, ids[0]!, 2);
    await sendDueDeliveries(context);
    const take = queries.find((sql) =>
      /^\s*SELECT.*notification_deliveries.* IN /is.test(sql),
    )!;
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${take}`)
      .all("a", "b")
      .map((row) => String(row.detail))
      .join();
    expect(plan).toContain("sqlite_autoindex_notification_deliveries_1");
  });

  it("finds what is due through its index", async () => {
    await sendDueDeliveries(context);
    const due = queries.find(
      (sql) => /notification_deliveries/.test(sql) && /^\s*SELECT/i.test(sql),
    )!;
    const mail = queries.find(
      (sql) =>
        /notification_account_emails/.test(sql) && /next_attempt_at/.test(sql),
    )!;
    expect(
      db
        .prepare(`EXPLAIN QUERY PLAN ${mail}`)
        .all("pending", NOW, 500)
        .map((row) => String(row.detail))
        .join("\n"),
    ).toContain("idx_notification_account_emails_due");
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${due}`)
      .all("pending", NOW, 500)
      .map((row) => String(row.detail))
      .join("\n");
    expect(plan).toContain("idx_notification_deliveries_due");
    expect(plan).not.toContain("TEMP B-TREE");
    // An empty queue costs nothing more.
    // Left behind mail, and what is due in each of the two queues.
    expect(queries.filter((sql) => /^\s*SELECT/i.test(sql))).toHaveLength(3);
  });
});

describe("a database with data from before the channels", () => {
  it("is upgraded without touching what is there", () => {
    const old = new DatabaseSync(":memory:");
    const migrations = loadMigrations();
    const first = migrations.findIndex(({ file }) => file.startsWith("0072"));
    for (const { sql } of migrations.slice(0, first)) old.exec(sql);
    old.exec(SEED);
    old.exec(`
      INSERT INTO notification_rules (id, team_id, site_id, name, type,
        condition_json, created_at, updated_at)
      VALUES ('old', 'team', 'site', 'Old', 'health',
        '{"check":"no_data","hours":6}', 1, 1);
    `);
    const tables = ["users", "teams", "sites", "notification_rules"];
    const read = () =>
      tables.map((table) => old.prepare(`SELECT * FROM ${table}`).all());
    const before = read();
    for (const { sql } of migrations.slice(first)) old.exec(sql);
    expect(read()).toEqual(before);
    expect(old.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    old.close();
  });
});
