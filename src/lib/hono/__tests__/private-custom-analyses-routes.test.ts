// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Env } from "@/lib/edge/types";
import { privateCustomAnalysisRoutes } from "@/lib/hono/routes/private/custom-analyses";
import type { AppEnv } from "@/lib/hono/types";

const origin = "https://project.test";
const empty = {
  version: 2,
  defaults: {},
  layout: { baseColumns: 6, items: [] },
  cards: [],
};
let db: DatabaseSync;
let env: Env;
let app: Hono<AppEnv>;

beforeEach(() => {
  db = createMigratedDatabase();
  db.exec(`
    INSERT INTO users(id,email,username,system_role) VALUES
      ('owner','owner@example.test','owner','user'),
      ('viewer','viewer@example.test','viewer','user');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('team-a','A','a','owner');
    INSERT INTO team_members(team_id,user_id,role,site_ids_json) VALUES
      ('team-a','viewer','member','["site-a"]');
    INSERT INTO sites(id,team_id,name,domain) VALUES
      ('site-a','team-a','A','a.test'),('site-b','team-a','B','b.test');
    INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site-a'),(2,'site-b');
    INSERT INTO event_names(id,site_pk,name) VALUES (1,1,'checkout'),(2,2,'checkout');
  `);
  env = {
    DB: createSqliteD1Database(db),
    MAIN_SECRET: "project-analysis-test-key",
  } as Env;
  app = new Hono<AppEnv>();
  app.use("*", async (context, next) => {
    const id = context.req.header("x-fixture-user") ?? "owner";
    context.set("session", {
      userId: id,
      username: id,
      displayName: id,
      systemRole: "user",
      exp: 9_999_999_999,
    });
    await next();
  });
  app.route("/analyses", privateCustomAnalysisRoutes);
});
afterEach(() => db.close());

function call(
  path: string,
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.fetch(
    new Request(origin + "/analyses" + path, {
      method,
      headers: {
        origin,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );
}

describe("private project analysis transport over migrated SQLite", () => {
  it(
    "checks origins, exact sites, live permissions and snapshot preconditions",
    { timeout: 15_000 },
    async () => {
      const start = { name: "Draft", config: empty };
      expect(
        (
          await call("?siteId=site-a", "POST", start, {
            origin: "https://elsewhere.test",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call("?siteId=site-a", "POST", start, {
            "x-fixture-user": "viewer",
          })
        ).status,
      ).toBe(403);
      expect((await call("?siteId=site-a&siteId=site-b")).status).toBe(400);
      expect((await call("?siteId=public:site-a")).status).toBe(400);
      expect(
        (
          await call("?siteId=site-a", "POST", start, {
            "content-type": "text/plain",
          })
        ).status,
      ).toBe(415);
      const created = await call("?siteId=site-a", "POST", start);
      expect(created.status).toBe(201);
      const { data } = (await created.json()) as {
        data: { id: string; version: string };
      };
      const path = "/" + data.id;
      expect(created.headers.get("etag")).toBe('"' + data.version + '"');
      expect((await call(path + "?siteId=site-b")).status).toBe(404);
      const viewer = await call(path + "?siteId=site-a", "GET", undefined, {
        "x-fixture-user": "viewer",
      });
      expect(await viewer.json()).toMatchObject({
        ok: true,
        data: { canEdit: false },
      });
      expect(
        (
          await call(path + "?siteId=site-a", "PATCH", {
            name: "Unconditional",
          })
        ).status,
      ).toBe(428);
      const updated = await call(
        path + "?siteId=site-a",
        "PATCH",
        { name: "Changed" },
        { "if-match": created.headers.get("etag")! },
      );
      expect(updated.status).toBe(200);
      expect(
        (
          await call(path + "?siteId=site-a", "DELETE", undefined, {
            "if-match": created.headers.get("etag")!,
          })
        ).status,
      ).toBe(409);
      db.exec("DELETE FROM team_members WHERE user_id = 'viewer'");
      expect(
        (
          await call(path + "?siteId=site-a", "GET", undefined, {
            "x-fixture-user": "viewer",
          })
        ).status,
      ).toBe(404);
    },
  );

  it("returns metadata from only the requested site and keeps previews read-only", async () => {
    const clock = Date.now() - 60_000;
    const event = db.prepare(`INSERT INTO events
      (site_pk,event_id,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
      VALUES (?,?,?,?,?,'browser',?,2,64)`);
    event.run(1, "a", 1, clock, clock, '{"plan":"basic"}');
    event.run(2, "b", 2, clock, clock, '{"privateField":"other_site_value"}');
    const catalog = await call("/catalog?siteId=site-a", "POST", {
      kind: "events",
      eventKeys: ["custom:checkout"],
    });
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({
      data: [
        {
          entry: {
            eventKey: "custom:checkout",
            status: "available",
            fields: 1,
          },
          fields: [{ path: "/plan", valueType: "string", events: 1 }],
        },
      ],
    });
    expect(
      (
        await call("/catalog?siteId=site-a", "POST", {
          kind: "events",
          eventKeys: [],
        })
      ).status,
    ).toBe(400);
    const range = {
      kind: "absolute",
      from: new Date(clock - 1000).toISOString(),
      to: new Date(clock + 1000).toISOString(),
      timeZone: "UTC",
    };
    const eventKey = "custom:checkout";
    const read = (body: object, headers?: Record<string, string>) =>
      call("/fields?siteId=site-a", "POST", body, headers);
    const fields = await read({ eventKey, timeRange: range });
    expect(fields.status).toBe(200);
    expect(await fields.json()).toEqual({
      data: {
        fields: [
          {
            path: "/plan",
            valueType: "string",
            events: 1,
            values: [{ value: "basic", events: 1 }],
            moreValues: false,
            distinct: 1,
          },
        ],
        context: {
          visitors: "none",
          sessions: "none",
          pages: false,
          records: 1,
          twins: [],
        },
        // The record of its own site only.
        examples: [{ value: { plan: "basic" }, masked: false, cut: false }],
        open: false,
      },
    });
    const wide = { ...range, from: "2020-01-01T00:00:00.000Z" };
    expect((await read({ eventKey: "", timeRange: range })).status).toBe(400);
    expect((await read({ eventKey, timeRange: wide })).status).toBe(400);
    const viewer = { "x-fixture-user": "viewer" };
    expect((await read({ eventKey, timeRange: range }, viewer)).status).toBe(
      403,
    );
    db.exec("DROP TABLE visits");
    expect((await read({ eventKey, timeRange: range })).status).toBe(503);
    expect(
      (
        await call("/preview?siteId=site-a&cardId=missing", "POST", {
          config: empty,
        })
      ).status,
    ).toBe(400);
    expect((await call("/official/unknown?siteId=site-a")).status).toBe(404);
    const state = await call("/official/links?siteId=site-a");
    expect(state.status).toBe(200);
    expect(
      (
        db
          .prepare("SELECT COUNT(*) AS count FROM analysis_definitions")
          .get() as { count: number }
      ).count,
    ).toBe(0);
  });
});
