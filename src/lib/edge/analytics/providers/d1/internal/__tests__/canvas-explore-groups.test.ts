import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { createD1SiteQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-site-runtime";
import {
  createQueryTime,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import type { ExploreQuery } from "@/lib/edge/analytics/contract/operations/explore";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

const day = 86_400_000;
const start = Date.UTC(2026, 10, 2);
const end = start + 3 * day;

/** Dashboards take groups in fewer reads than the API, which reads the same
 * visits, sessions and visitors fact by fact. The numbers are the same. */
describe("groups for dashboards", () => {
  let db: DatabaseSync;
  let env: Env;
  const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };

  beforeAll(() => {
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
        started_at,last_activity_at,pathname,country,hostname,duration_ms)
      VALUES (1,'site',?1,?2,?3,'complete',?4,?4,?5,?6,'example.test',?7)`);
    const durations = [null, 0, 40, 40, 1_500, 90_000, 7, 2 ** 40];
    for (let i = 0; i < 400; i++) {
      const session = (i * 7) % 90;
      insert.run(
        `visit-${(i * 37) % 400}`,
        i % 23 === 0 ? "" : `visitor-${session % 40}`,
        i % 29 === 0 ? " " : `session-${session}`,
        // Many visits start in the same millisecond.
        start + ((i * 11) % 60) * 4_000_000,
        ["/", "/a", "/b", "/日本語"][i % 4]!,
        ["US", "JP", ""][(i >> 2) % 3]!,
        durations[i % 97 === 0 ? 7 : i % 7]!,
      );
    }
    env = { DB: createSqliteD1Database(db, trace) } as Env;
  });
  afterAll(() => db.close());

  const explore = (
    query: object,
    canvasGroups: boolean,
    from = start,
    audience:
      "private-dashboard" | "api-v1" | "public-share" = "private-dashboard",
  ) =>
    createD1SiteQueryRuntime({ env, siteId: "site" }).execute("explore", {
      ...query,
      canvasGroups,
      context: siteQueryContext("site", audience),
      time: createQueryTime(from, from + 3 * day, "UTC", from + 3 * day),
      authorizationFingerprint: "test",
      page: { limit: 100 },
    } as unknown as ExploreQuery);

  const visit = (field: string) => ({ kind: "visit", field });
  const metrics = (...names: string[]) =>
    names.map((metric) => ({ id: metric, operation: "metric", metric }));
  const country = { id: "country", field: visit("country") };
  const path = { id: "path", field: visit("pathname") };
  const time = { id: "time", field: visit("visitedAt") };
  const visits = { source: "visit", grain: "visit" };
  const entity = (kind: "session" | "visitor", field: string) => ({
    source: kind,
    grain: kind,
    measures: [],
    dimensions: [{ id: "country", field: { kind, field: "country" } }],
    statistics: [{ id: "median", field: { kind, field }, operation: "median" }],
  });
  const duration = { id: "median", field: visit("durationMs") };

  it.each<[string, object]>([
    ["totals", { measures: metrics("views", "visitors", "sessions") }],
    ["bounces of the site", { measures: metrics("bounces", "bounceRate") }],
    [
      "bounces of each country",
      {
        measures: metrics("visitors", "bounceRate", "views", "avgDurationMs"),
        dimensions: [country],
      },
    ],
    [
      "bounces over time",
      { measures: metrics("bounces"), dimensions: [time, path] },
    ],
    [
      "medians beside totals of the same durations",
      {
        measures: metrics("views", "durationViews"),
        dimensions: [path],
        statistics: [{ ...duration, operation: "median" }],
      },
    ],
    [
      "medians beside totals of the site",
      {
        measures: metrics("views", "totalDurationMs", "durationViews"),
        statistics: [{ ...duration, operation: "median" }],
      },
    ],
    [
      "medians beside visitors",
      {
        measures: metrics("visitors", "sessions", "bounces"),
        dimensions: [country],
        statistics: [{ ...duration, operation: "median" }],
      },
    ],
    [
      "a histogram",
      {
        measures: [],
        statistics: [{ ...duration, operation: "histogram", bins: 5 }],
      },
    ],
  ])("agree about visits: %s", async (_, query) => {
    const input = {
      ...visits,
      ...query,
      ...(JSON.stringify(query).includes("visitedAt")
        ? { interval: "day" }
        : {}),
    };
    const plain = await explore(input, false);
    expect(plain).toMatchObject({ ok: true });
    expect(await explore(input, true)).toEqual(plain);
    // Before the first visit.
    const empty = await explore(input, false, start - 10 * day);
    expect(empty).toMatchObject({ ok: true });
    expect(await explore(input, true, start - 10 * day)).toEqual(empty);
  });

  it.each([
    entity("session", "views"),
    entity("session", "durationMs"),
    entity("visitor", "sessions"),
    { ...entity("visitor", "activeSpanMs"), dimensions: [] },
    ...["entryPage", "exitPage"].map((field) => ({
      ...entity("session", "views"),
      dimensions: [{ id: "page", field: { kind: "session", field } }],
    })),
  ])(
    "agree about entities: $source $statistics.0.field.field",
    async (query) => {
      const plain = await explore(query, false);
      expect(plain).toMatchObject({ ok: true });
      expect(await explore(query, true)).toEqual(plain);
      const empty = await explore(query, false, start - 10 * day);
      expect(empty).toMatchObject({ ok: true });
      expect(await explore(query, true, start - 10 * day)).toEqual(empty);
    },
  );

  it.each([
    { ...visits, measures: metrics("views", "bounces"), dimensions: [path] },
    entity("session", "views"),
  ])(
    "serve the dashboards of a connected app, not public links: $source",
    async (query) => {
      const read = async (...args: Parameters<typeof explore>) => {
        trace.preparedSql.length = 0;
        const result = await explore(...args);
        return { result, sql: [...trace.preparedSql] };
      };
      const page = await read(query, true);
      expect(page.result).toMatchObject({ ok: true });
      expect(await read(query, true, start, "api-v1")).toEqual(page);
      const shared = await read(query, true, start, "public-share");
      expect(shared).toEqual(await read(query, false, start, "public-share"));
      expect(shared.sql).not.toEqual(page.sql);
    },
  );

  it("reads the visits once for all pages of a request", async () => {
    const input = {
      ...visits,
      measures: metrics("views"),
      dimensions: [time, path],
      interval: "hour",
    };
    const all = await explore(input, true);
    const runtime = createD1SiteQueryRuntime({
      env: { ...env, MAIN_SECRET: "test-secret" },
      siteId: "site",
    });
    trace.preparedSql.length = 0;
    const rows = await runWithInvocationLogger(
      createInvocationLogger({ source: "worker", trigger: "request" }),
      async () => {
        const read: unknown[] = [];
        let cursor: string | null | undefined;
        do {
          const page = await runtime.execute("explore", {
            ...input,
            canvasGroups: true,
            context: siteQueryContext("site", "private-dashboard"),
            time: createQueryTime(start, end, "UTC", end),
            authorizationFingerprint: "test",
            page: { limit: 25, ...(cursor ? { cursor } : {}) },
          } as unknown as ExploreQuery);
          if (!page.ok) throw new Error(JSON.stringify(page.error));
          read.push(...page.data.rows);
          cursor = page.data.pagination.nextCursor;
        } while (cursor);
        return read;
      },
    );
    expect(all).toMatchObject({ ok: true, data: { rows } });
    expect(rows.length).toBeGreaterThan(50);
    // One count and one read.
    expect(trace.preparedSql).toHaveLength(2);
  });
});
