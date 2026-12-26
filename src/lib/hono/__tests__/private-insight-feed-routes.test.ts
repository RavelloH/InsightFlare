import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { privateInsightFeedRoutes } from "@/lib/hono/routes/private/insight-feed";
import type { AppEnv } from "@/lib/hono/types";
import type { InsightFeed } from "@/lib/insights/api";

const TODAY = Math.floor(Date.now() / 86_400_000);
let db: DatabaseSync;
let userId = "owner";
let systemRole: "user" | "admin" = "user";
const app = new Hono<AppEnv>();
app.use("*", async (c, next) => {
  c.set("session", {
    userId,
    username: userId,
    displayName: userId,
    systemRole,
    exp: 9_999_999_999,
  });
  await next();
});
app.route("/feed", privateInsightFeedRoutes);

beforeEach(() => {
  userId = "owner";
  systemRole = "user";
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    INSERT INTO users (id, username, email) VALUES
      ('owner', 'owner', 'owner@example.test'),
      ('member', 'member', 'member@example.test'),
      ('stranger', 'stranger', 'stranger@example.test');
    INSERT INTO teams (id, name, slug, owner_user_id) VALUES
      ('team-1', 'One', 'one', 'owner'), ('team-2', 'Two', 'two', 'stranger');
    INSERT INTO sites (id, team_id, name, domain) VALUES
      ('a', 'team-1', 'A', 'a.example'), ('b', 'team-1', 'B', 'b.example'),
      ('c', 'team-2', 'C', 'c.example');
    INSERT INTO team_members (team_id, user_id, role, site_ids_json)
      VALUES ('team-1', 'member', 'member', '["b"]');
    INSERT INTO site_insight_settings (site_id, enabled, time_zone, run_slot,
      updated_at) VALUES ('a', 0, 'UTC', 5, 1);
  `);
  const insert = db.prepare(`INSERT INTO site_insights (id, site_id, family,
    direction, status, important, start_day, last_day, time_zone, data_json,
    created_at, updated_at, handling)
    VALUES (?, ?, 'traffic', 'up', ?, ?, 1, ?, 'UTC', '{"signals":[]}', 1, 1, ?)`);
  insert.run("a-old", "a", "recovered", 1, TODAY - 30, null);
  insert.run("a-open", "a", "open", 0, TODAY - 1, null);
  insert.run("b-ended", "b", "recovered", 1, TODAY - 3, null);
  insert.run("b-ignored", "b", "open", 1, TODAY - 1, "ignored");
  insert.run("c-open", "c", "open", 1, TODAY - 1, null);
});
afterEach(() => db.close());

async function read(query: string) {
  const response = await app.fetch(
    new Request(`https://app.test/feed?${query}`),
    { DB: createSqliteD1Database(db) } as never,
  );
  const body = (await response.json()) as InsightFeed;
  return {
    status: response.status,
    body,
    ids: body.items?.map(({ id }) => id),
  };
}

describe("insights of several sites", () => {
  it("contain the sites of a team, newest first and page by page", async () => {
    const { ids, body } = await read("teamIds=team-1");
    expect(ids).toEqual(["b-ignored", "a-open", "b-ended", "a-old"]);
    expect(body.items[0]).toMatchObject({ siteId: "b" });
    expect(body.sites).toEqual([
      { id: "a", enabled: false, timeZone: "UTC", runSlot: 5, lastDay: null },
      // Starts by itself.
      { id: "b", enabled: true, timeZone: null, runSlot: null, lastDay: null },
    ]);
    const first = await read("teamIds=team-1&limit=3");
    expect(first.body.next).toBe(`${TODAY - 3}.b-ended`);
    const second = await read(
      `teamIds=team-1&limit=3&cursor=${first.body.next}`,
    );
    expect(second.ids).toEqual(["a-old"]);
    expect((await read("teamIds=team-1&siteId=a")).ids).toEqual([
      "a-open",
      "a-old",
    ]);
  });

  it("show the current ones without a decision, important ones first", async () => {
    const { ids, body } = await read("teamIds=team-1&current=1&limit=1");
    expect(ids).toEqual(["b-ended"]);
    expect(body.next).toBeNull();
    expect((await read("teamIds=team-1&current=1")).ids).toEqual([
      "b-ended",
      "a-open",
    ]);
  });

  it("never leave the sites that a person may see", async () => {
    // Another team is left out, whatever else was asked for.
    expect((await read("teamIds=team-1,team-2")).ids).not.toContain("c-open");
    expect((await read("teamIds=team-1&siteId=c")).ids).toEqual([]);
    expect((await read("teamIds=team-2")).status).toBe(404);
    userId = "member";
    const { ids, body } = await read("teamIds=team-1,team-2");
    expect(ids).toEqual(["b-ignored", "b-ended"]);
    expect(body.sites.map(({ id }) => id)).toEqual(["b"]);
    expect((await read("teamIds=team-1&siteId=a")).ids).toEqual([]);
    systemRole = "admin";
    expect((await read("teamIds=team-1,team-2")).ids).toContain("c-open");
  });

  it.each([
    "",
    "teamIds=",
    "teamIds=team-1&limit=0",
    "teamIds=team-1&current=0",
  ])("reject %j", async (query) => {
    expect((await read(query)).status).toBe(400);
  });
});
