// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";

const DAY = 86_400_000;
const FROM = Date.parse("2026-08-10T00:00:00Z");
const days = (from: number, to: number) => ({
  kind: "absolute",
  from: new Date(FROM + from * DAY).toISOString(),
  to: new Date(FROM + to * DAY).toISOString(),
  timeZone: "UTC",
});
const current = days(7, 14);
const reference = days(0, 7);
const METRICS = ["views", "sessions", "visitors"] as const;
type Row = Record<string, any>;

let db: DatabaseSync;
let statements = 0;
const read = async (input: object, resolveTeam = false) => {
  const DB = createSqliteD1Database(db);
  const execute = toolsFor(
    {
      DB: {
        ...DB,
        prepare: (sql: string) => {
          if (/\bvisits\b/u.test(sql)) statements++;
          return DB.prepare(sql);
        },
      },
      SITE_SETTINGS_KV: { get: async () => null },
      DAILY_SALT_SECRET: "test-secret",
    } as unknown as Env,
    {
      kind: "oauth",
      teamId: "t",
      siteIds: ["s"],
      scopes: ["analytics:read"],
      userId: "u",
      grantId: "g",
    },
    new AbortController().signal,
    FROM + 14 * DAY,
  );
  return (await execute("query", {
    type: "traffic",
    subject: resolveTeam
      ? { type: "team", id: "t" }
      : { type: "site", id: "s" },
    timeRange: current,
    ...input,
  })) as { data: Row; meta: Row };
};
/** Every page of a list. */
async function readAll(input: Record<string, unknown>, limit = 100) {
  const items: Row[] = [];
  let cursor: string | null | undefined;
  do {
    const { data } = await read({
      ...input,
      params: {
        ...(input.params as object),
        limit,
        ...(cursor ? { cursor } : {}),
      },
    });
    items.push(...data.items);
    cursor = data.pagination?.nextCursor;
  } while (cursor);
  return items;
}

beforeAll(() => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    INSERT INTO users(id,email,username,name) VALUES('u','u@example.org','u','U');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
    INSERT INTO sites(id,team_id,name,domain,created_at)
      VALUES('s','t','Shop','shop.test',${FROM / 1000 - 30_000_000});
    INSERT OR IGNORE INTO site_identities(site_pk, site_id) VALUES (1, 's');
    INSERT INTO event_names(id, site_pk, name) VALUES (7, 1, 'signup');
  `);
  const insert = db.prepare(
    `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
      last_activity_at, pathname, hostname, country, referrer_host, utm_source, utm_medium)
     VALUES (?, 's', 1, ?, ?, 'finalized', ?, ?, ?, 'shop.test', ?, ?, ?, ?)`,
  );
  const event = db.prepare(
    `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
      visit_id, properties_json, node_count, payload_bytes)
     VALUES (1, ?, 7, ?, ?, 'server', ?, '{}', 1, 2)`,
  );
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return Math.floor((seed / 2_147_483_647) * below);
  };
  const hosts = ["", "www.google.com", "t.co", "news.test", "a_b.test"];
  for (let session = 0; session < 400; session++) {
    const start = FROM + random(14 * DAY);
    const week = Number(start >= FROM + 7 * DAY);
    const host = hosts[random(hosts.length)]!;
    const paid = random(9) === 0;
    for (let page = 0; page <= random(4); page++) {
      const id = `${session}-${page}`;
      const at = start + page * 1000;
      // Some pages exist in one week only.
      const kind = random(4);
      const path =
        kind === 0 ? `/week-${week}/${random(12)}` : `/page/${random(20)}`;
      insert.run(
        id,
        `visitor-${random(150)}`,
        random(40) ? `session-${session}` : "",
        at,
        at + 500,
        path,
        ["JP", "US", "DE"][session % 3]!,
        page ? "shop.test" : host,
        paid && !page ? "ads" : "",
        paid && !page ? "cpc" : "",
      );
      if (random(5) === 0) event.run(id, at + 100, at + 100, id);
    }
  }
});
afterAll(() => db.close());

describe.each([
  { view: "pages", name: "pathname" },
  { view: "referrers", name: "referrer" },
  { view: "channels", name: "channel" },
])("comparing the $view of two ranges", ({ view, name }) => {
  const counts = (row: Row | undefined) =>
    Object.fromEntries(METRICS.map((metric) => [metric, row?.[metric] ?? 0]));
  /** The two queries that one comparison replaces. */
  async function separately(options: object = {}) {
    const lists = await Promise.all(
      [current, reference].map((timeRange) =>
        readAll({ view, ...options, timeRange }),
      ),
    );
    return [...new Set(lists.flat().map((row) => row[name] as string))].map(
      (key) => ({
        [name]: key,
        current: counts(lists[0]!.find((row) => row[name] === key)),
        reference: counts(lists[1]!.find((row) => row[name] === key)),
      }),
    );
  }
  const byName = (rows: Row[]) =>
    rows
      .map(({ change: _change, ...row }) => {
        // The pages view does not count visitors.
        if (view === "pages")
          for (const side of [row.current, row.reference]) side.visitors = 0;
        return row;
      })
      .sort((a, b) => (a[name] < b[name] ? -1 : 1));

  it.each([
    {},
    { filter: 'geo.country eq "JP"' },
    { filter: 'page.path startsWith "/page/1"' },
    { filter: 'event.name eq "signup"' },
    { filter: 'event.name eq "signup"', scope: "session" },
    { filter: "session.views gte 2", scope: "visitor" },
    { filter: 'traffic.channel eq "organic_search" OR geo.country eq "US"' },
  ])("has the counts of a query for each range: %o", async (options) => {
    const { filter: expression, ...rest } = options as Record<string, string>;
    const input = {
      ...rest,
      ...(expression ? { filter: { type: "dsl", expression } } : {}),
    };
    const compared = await readAll({
      view,
      ...input,
      compareTo: { timeRange: reference },
    });
    expect(compared.length).toBeGreaterThan(1);
    expect(byName(compared)).toEqual(byName(await separately(input)));
  });

  it("reads the ranges separately when a filter does not fit twice", async () => {
    const paths = Array.from({ length: 30 }, (_, index) => index);
    const input = {
      filter: {
        type: "dsl",
        expression: paths
          .map((index) => `NOT (page.path contains "/none-${index}")`)
          .join(" AND "),
      },
      compareTo: { timeRange: reference },
    };
    const whole = { view, compareTo: { timeRange: reference } };
    statements = 0;
    const rows = await readAll({ view, ...input });
    expect(statements).toBe(2);
    expect(rows).toEqual(await readAll(whole));
    expect(await readAll({ view, ...input }, 3)).toEqual(rows);
  });

  it("applies another filter or none to the reference", async () => {
    const filter = { type: "dsl", expression: 'geo.country eq "JP"' };
    const compared = await readAll({
      view,
      filter,
      compareTo: { timeRange: reference, filter: null },
    });
    const [some, all] = [await separately({ filter }), await separately()];
    const side = (rows: Row[], key: string, of: string) =>
      rows.find((row) => row[name] === key)?.[of] ?? counts(undefined);
    for (const row of byName(compared)) {
      expect(row.current).toEqual(side(some, row[name], "current"));
      expect(row.reference).toEqual(side(all, row[name], "reference"));
    }
  });

  it("starts with the largest gain and pages through every order", async () => {
    const rows = await readAll({ view, compareTo: { timeRange: reference } });
    const gains = rows.map((row) => row.change.views.absolute as number);
    expect(gains).toEqual([...gains].sort((a, b) => b - a));
    for (const by of [
      "change.views.relative",
      "change.visitors.absolute",
      "reference.sessions",
      "current.views",
      "key",
    ])
      for (const direction of ["asc", "desc"]) {
        const paged = await readAll(
          {
            view,
            compareTo: { timeRange: reference },
            params: { sort: { by, direction } },
          },
          3,
        );
        const value = (row: Row) =>
          by === "key"
            ? row[name]
            : by.split(".").reduce((part, key) => part[key], row);
        const sign = direction === "asc" ? 1 : -1;
        const sorted = [...rows].sort((a, b) => {
          const [x, y] = [value(a), value(b)];
          if ((x === null) !== (y === null)) return x === null ? 1 : -1;
          if (x !== y) return x < y ? -sign : sign;
          return a[name] < b[name] ? -1 : 1;
        });
        expect(paged, `${by} ${direction}`).toEqual(sorted);
      }
  });

  it("reads both ranges in one statement", async () => {
    statements = 0;
    const { data, meta } = await read({
      view,
      compareTo: { timeRange: { kind: "previous" } },
      params: { limit: 2, metrics: ["sessions"] },
    });
    expect(statements).toBe(1);
    expect(Object.keys(data.items[0])).toEqual([
      name,
      "current",
      "reference",
      "change",
    ]);
    expect(Object.keys(data.items[0].current)).toEqual(["sessions"]);
    expect(meta).toMatchObject({
      queryType: `traffic.${view}`,
      operation: "comparison-breakdown",
      referenceRange: { from: reference.from, to: reference.to },
    });
  });
});

describe("comparing lists", () => {
  it("keeps a page that only one range has", async () => {
    const rows = await readAll({
      view: "pages",
      compareTo: { timeRange: reference },
    });
    const added = rows.find((row) => row.pathname === "/week-1/0")!;
    expect(added.reference.views).toBe(0);
    expect(added.change.views).toEqual({
      absolute: added.current.views,
      relative: null,
    });
    const gone = rows.find((row) => row.pathname === "/week-0/0")!;
    expect(gone.current.views).toBe(0);
    expect(gone.change.views.relative).toBe(-1);
  });

  it("searches referrers literally and lists direct traffic", async () => {
    const compareTo = { timeRange: reference };
    const found = async (search?: string) =>
      (
        await readAll({
          view: "referrers",
          compareTo,
          params: search ? { search } : {},
        })
      ).map((row) => row.referrer);
    expect(await found("A_B")).toEqual(["a_b.test"]);
    expect(await found("google")).toEqual(["www.google.com"]);
    expect(await found()).toContain("");
    // A cursor belongs to its search.
    const { data } = await read({
      view: "referrers",
      compareTo,
      params: { limit: 1 },
    });
    await expect(
      read({
        view: "referrers",
        compareTo,
        params: {
          limit: 1,
          search: "t",
          cursor: data.pagination.nextCursor,
        },
      }),
    ).rejects.toThrow();
  });

  it("takes the same length before the range as the previous one", async () => {
    const compareTo = { timeRange: { kind: "previous" } };
    // For a comparison with a reader of its own, and one of two queries.
    const summary = await read({ compareTo });
    expect(summary.data).toEqual(
      (await read({ compareTo: { timeRange: reference } })).data,
    );
    const goal = {
      type: "goal",
      params: { expression: 'event.name eq "signup"' },
      timeRange: {
        kind: "preset",
        preset: "yesterday",
        timeZone: "Asia/Tokyo",
      },
      compareTo,
    };
    const { meta } = await read(goal);
    expect(meta.referenceRange).toEqual({
      from: "2026-08-21T15:00:00.000Z",
      to: "2026-08-22T15:00:00.000Z",
      timeZone: "Asia/Tokyo",
    });
    await expect(
      read({ ...goal, timeRange: { ...goal.timeRange, timeZone: "Nowhere" } }),
    ).rejects.toThrow("invalid_time_zone");
  });

  it("returns parameters that can be sent again", async () => {
    const input = {
      view: "channels",
      compareTo: { timeRange: { kind: "previous" } },
    };
    const { params } = (await read({
      ...input,
      mode: "validate",
    })) as unknown as { params: object };
    expect(params).toMatchObject({
      sort: { by: "change.views.absolute", direction: "desc" },
    });
    expect((await read({ ...input, params })).data).toEqual(
      (await read(input)).data,
    );
  });

  it("needs a site", async () => {
    await expect(
      read({ view: "pages", compareTo: { timeRange: reference } }, true),
    ).rejects.toThrow("unsupported_subject");
  });
});
