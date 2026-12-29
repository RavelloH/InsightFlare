import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import type { QueryWindow } from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  querySessionPathDimensionPageFromD1,
  runWithDimensionPageBatch,
} from "@/lib/edge/analytics/providers/d1/internal/dimensions";
import type { Env } from "@/lib/edge/types";
import { waitForAllSharedReads } from "@/test/shared-reads";

const window: QueryWindow = {
  startMs: 1_000,
  endExclusiveMs: 100_000,
  nowMs: 100_000,
  timeZone: "UTC",
};

describe("entry and exit pages of sessions", () => {
  waitForAllSharedReads();
  let db: DatabaseSync;
  let env: Env;
  let sent: string[];
  let refuse: ((sql: string) => Error | undefined) | undefined;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(`
      INSERT INTO users(id,email,username,system_role)
        VALUES ('owner','owner@example.test','owner','user');
      INSERT INTO teams(id,name,slug,owner_user_id)
        VALUES ('team','Team','team','owner');
      INSERT INTO sites(id,team_id,name,domain)
        VALUES ('site','team','Website','example.test');
      INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site');
    `);
    const insert = db.prepare(`
      INSERT INTO visits(site_pk,site_id,visit_id,visitor_id,session_id,status,
        started_at,last_activity_at,pathname,hostname)
      VALUES (1,'site',?,?,?,'complete',?,?,?,'example.test')`);
    const visits: [string, string, string, number, string][] = [
      ["a1", "ann", "a", 2_000, "/home"],
      ["a2", "ann", "a", 3_000, " /shop "],
      ["a3", "someone-else", "a", 4_000, "/cart/000012000034"],
      // The same start: the visit ID decides, also where one begins another.
      ["b10", "bob", "b", 5_000, "/later"],
      ["b1", "bob", "b", 5_000, "/first/日本語😀"],
      ["b2", "bob", "b", 5_000, "/last"],
      // Visits without a page or a session do not count.
      ["c0", "cid", "c", 1_500, "  "],
      ["c1", "", "c", 6_000, "/home"],
      ["c2", "cid", "c", 7_000, ""],
      ["d1", "dan", "", 8_000, "/nowhere"],
      ["e1", "ann", "e", 90_000, "/home"],
      ["f1", "eve", "f", 200_000, "/too-late"],
    ];
    for (const [visit, visitor, session, at, path] of visits)
      insert.run(visit, visitor, session, at, at, path);
    sent = [];
    refuse = undefined;
    const d1 = createSqliteD1Database(db);
    env = {
      MAIN_SECRET: "test-secret",
      DB: {
        prepare(sql: string) {
          sent.push(sql);
          const error = refuse?.(sql);
          if (!error) return d1.prepare(sql);
          const failed = {
            bind: () => failed,
            all: () => Promise.reject(error),
          };
          return failed;
        },
      },
    } as unknown as Env;
  });
  afterEach(() => db.close());

  const read = (
    edge: "entry" | "exit",
    limit = 10,
    search?: string,
    sortBy?: "visitors",
  ) =>
    querySessionPathDimensionPageFromD1(
      env,
      "site",
      window,
      EMPTY_FILTER_DOCUMENT,
      limit,
      edge,
      undefined,
      search,
      null,
      "private-dashboard",
      sortBy,
    );
  const together = <T>(action: () => Promise<T>) =>
    runWithDimensionPageBatch(action, "private-dashboard");
  const entries = [
    { value: "/home", views: 3, sessions: 3, visitors: 1 },
    { value: "/first/日本語😀", views: 1, sessions: 1, visitors: 1 },
  ];
  const exits = [
    { value: "/home", views: 2, sessions: 2, visitors: 1 },
    { value: "/cart/000012000034", views: 1, sessions: 1, visitors: 1 },
    { value: "/last", views: 1, sessions: 1, visitors: 1 },
  ];

  it("ranks each on its own", async () => {
    expect((await read("entry")).items).toEqual(entries);
    expect((await read("exit")).items).toEqual(exits);
    expect(sent).toHaveLength(2);
  });

  it("reads both at once for one request", async () => {
    const [entry, exit] = await together(() =>
      Promise.all([read("entry", 1), read("exit", 2, "/", "visitors")]),
    );
    expect(sent).toHaveLength(1);
    expect(entry).toMatchObject({
      items: entries.slice(0, 1),
      pagination: { hasMore: true, nextCursor: expect.any(String) },
    });
    expect(exit).toMatchObject({
      items: exits.slice(0, 2),
      pagination: { hasMore: true, nextCursor: expect.any(String) },
    });
  });

  it("reads each alone when they cannot be read at once", async () => {
    refuse = (sql) =>
      sql.includes("edge_page_1") ? new Error("too big") : undefined;
    const [entry, exit] = await together(() =>
      Promise.all([read("entry"), read("exit")]),
    );
    expect(entry.items).toEqual(entries);
    expect(exit.items).toEqual(exits);
    expect(sent).toHaveLength(3);
  });

  it("keeps a page that holds a NUL character", async () => {
    db.prepare(
      "UPDATE visits SET pathname=? WHERE visit_id IN ('b1','b2')",
    ).run("/odd\u0000page");
    // Older SQLite clients show a text only up to that character.
    const stored = db
      .prepare("SELECT pathname FROM visits WHERE visit_id='b1'")
      .get()?.pathname;
    const value = expect.objectContaining({ value: stored, visitors: 1 });
    const [entry, exit] = await together(() =>
      Promise.all([read("entry"), read("exit")]),
    );
    expect(entry.items).toContainEqual(value);
    expect(exit.items).toContainEqual(value);
    expect((await read("entry")).items).toEqual(entry.items);
  });

  it("asks an overloaded database for nothing more", async () => {
    refuse = () => new Error("D1_ERROR: D1 DB is overloaded.");
    const results = await together(() =>
      Promise.allSettled([read("entry"), read("exit")]),
    );
    expect(results.map(({ status }) => status)).toEqual([
      "rejected",
      "rejected",
    ]);
    expect(sent).toHaveLength(1);
  });
});
