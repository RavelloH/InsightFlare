// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { createD1SiteQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-site-runtime";
import { createD1TeamQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-team-runtime";
import {
  createQueryTime,
  prepareScopedQuery,
  siteQueryContext,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import type {
  EntityExploreQuery,
  SessionExploreQuery,
  VisitorExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";
import { queryEntityExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/entity-explore";
import type { Env } from "@/lib/edge/types";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

const day = 86_400_000;
const hour = 3_600_000;
const from = Date.parse("2026-10-05T00:00:00Z");
const to = from + 2 * day;
const time = createQueryTime(from, to, "UTC", to + day);

type Visit = {
  readonly site: number;
  readonly id: string;
  readonly session: string;
  readonly visitor: string;
  readonly at: number;
  readonly path: string;
  readonly duration: number | null;
  readonly country?: string;
};

function fixture(visits: readonly Visit[], events: readonly string[] = []) {
  const db = createMigratedDatabase();
  const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
  const ids = Array.from({ length: 99 }, (_, i) => `site-${i + 1}`);
  db.exec(`
    INSERT INTO users(id,email,username,system_role)
      VALUES ('owner','owner@example.test','owner','user');
    INSERT INTO teams(id,name,slug,owner_user_id)
      VALUES ('team','Team','team','owner');
  `);
  for (const [index, id] of ids.entries()) {
    db.prepare(
      "INSERT INTO sites(id,team_id,name,domain,created_at) VALUES (?,'team',?,?,1)",
    ).run(id, id, id + ".test");
    db.prepare("INSERT INTO site_identities(site_pk,site_id) VALUES (?,?)").run(
      index + 1,
      id,
    );
  }
  const add = db.prepare(`INSERT INTO visits(
    site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,
    last_activity_at,pathname,hostname,duration_ms,country
  ) VALUES (?,?,?,?,?,'complete',?,?,?,'fixture.test',?,?)`);
  for (const v of visits)
    add.run(
      v.site,
      `site-${v.site}`,
      v.id,
      v.session,
      v.visitor,
      v.at,
      v.at,
      v.path,
      v.duration,
      v.country ?? "",
    );
  const names = new Map<number, number>();
  for (const [index, visitId] of events.entries()) {
    const visit = visits.find(({ id }) => id === visitId)!;
    if (!names.has(visit.site))
      names.set(
        visit.site,
        Number(
          db
            .prepare("INSERT INTO event_names(site_pk,name) VALUES (?,'click')")
            .run(visit.site).lastInsertRowid,
        ),
      );
    db.prepare(
      `INSERT INTO events(
      site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,
      properties_json,node_count,payload_bytes
    ) VALUES (?,?,?,?,?,'browser',?,'{}',1,2)`,
    ).run(
      visit.site,
      `event-${index}`,
      names.get(visit.site)!,
      visit.at + 1,
      visit.at + 1,
      visitId,
    );
  }
  return {
    db,
    ids,
    trace,
    env: {
      DB: createSqliteD1Database(db, trace),
      MAIN_SECRET: "vitest-entity-fixture-not-a-real-secret",
    } as Env,
  };
}

const at = (hours: number, minutes = 0) =>
  from + hours * hour + minutes * 60_000;
// The session ID "one" and the visitor ID "ann" exist on both sites.
const VISITS: readonly Visit[] = [
  {
    site: 1,
    id: "a1",
    session: "one",
    visitor: "ann",
    at: at(10),
    path: "/a",
    duration: 1000,
    country: "US",
  },
  {
    site: 1,
    id: "a2",
    session: "one",
    visitor: "ann",
    at: at(10, 5),
    path: "/b",
    duration: null,
    country: "CA",
  },
  {
    site: 1,
    id: "a3",
    session: "one",
    visitor: "ann",
    at: at(10, 10),
    path: "/c",
    duration: 3000,
    country: "CA",
  },
  {
    site: 1,
    id: "a4",
    session: "two",
    visitor: "ann",
    at: at(33),
    path: "/b",
    duration: 500,
    country: "US",
  },
  {
    site: 1,
    id: "b1",
    session: "three",
    visitor: "bob",
    at: at(11),
    path: "/a",
    duration: null,
    country: "CA",
  },
  // Started before the window: only its second page is known to the report.
  {
    site: 1,
    id: "e0",
    session: "early",
    visitor: "eve",
    at: at(0, -5),
    path: "/early",
    duration: 9000,
    country: "US",
  },
  {
    site: 1,
    id: "e1",
    session: "early",
    visitor: "eve",
    at: at(0, 5),
    path: "/late",
    duration: 100,
    country: "US",
  },
  // No session identity, so no Session row; the Visitor still counts.
  {
    site: 1,
    id: "z1",
    session: "",
    visitor: "zed",
    at: at(12),
    path: "/a",
    duration: 700,
    country: "US",
  },
  {
    site: 1,
    id: "end",
    session: "after",
    visitor: "ann",
    at: to,
    path: "/a",
    duration: 1,
    country: "US",
  },
  {
    site: 99,
    id: "z99",
    session: "one",
    visitor: "ann",
    at: at(10),
    path: "/z",
    duration: 2000,
    country: "US",
  },
];
const EVENTS = ["a2", "a2", "z99", "e0"];
const pair = ["site-1", "site-99"];

const cell = (value: string | number) => ({ kind: "value", value });

describe("Session and Visitor Explore (migrated SQLite)", () => {
  let f: ReturnType<typeof fixture>;
  beforeAll(() => {
    f = fixture(VISITS, EVENTS);
  });
  afterAll(() => {
    f?.db.close();
  });

  const query = <Q extends EntityExploreQuery>(
    siteIds: readonly string[],
    source: Q["source"],
    override: Partial<Q>,
  ) =>
    prepareScopedQuery("explore", {
      source,
      grain: source,
      context: teamQueryContext("team", "private-dashboard", siteIds),
      time,
      authorizationFingerprint: "fixture-team-access",
      dimensions: [],
      measures: [],
      ...override,
    } as unknown as EntityExploreQuery) as EntityExploreQuery;
  const sessions = (
    override: Partial<SessionExploreQuery>,
    siteIds: readonly string[] = pair,
  ) => query<SessionExploreQuery>(siteIds, "session", override);
  const visitors = (
    override: Partial<VisitorExploreQuery>,
    siteIds: readonly string[] = pair,
  ) => query<VisitorExploreQuery>(siteIds, "visitor", override);
  const read = async (input: EntityExploreQuery) =>
    (await queryEntityExploreFromD1(f.env, input, {})).value;
  const where = (expression: string) =>
    parseFilterDsl(expression, analyticsFilterRegistry);

  const sessionMeasures = [
    { id: "sessions", operation: "metric", metric: "sessions" },
    { id: "views", operation: "metric", metric: "views" },
    { id: "bounces", operation: "metric", metric: "bounces" },
    { id: "bounceRate", operation: "metric", metric: "bounceRate" },
    { id: "depth", operation: "metric", metric: "viewsPerSession" },
  ] satisfies SessionExploreQuery["measures"];
  const duration = { kind: "session", field: "durationMs" } as const;
  const durations = [
    { id: "sum", operation: "sum", field: duration },
    { id: "mean", operation: "avg", field: duration },
    { id: "min", operation: "min", field: duration },
    { id: "max", operation: "max", field: duration },
    {
      id: "events",
      operation: "avg",
      field: { kind: "session", field: "events" },
    },
  ] satisfies SessionExploreQuery["measures"];

  it("assembles one row per site-local Session, over one shard or several", async () => {
    for (const siteIds of [pair, f.ids]) {
      expect(
        (await read(sessions({ measures: sessionMeasures }, siteIds))).rows,
      ).toMatchObject([
        {
          measures: {
            sessions: 5,
            views: 7,
            bounces: 4,
            bounceRate: 0.8,
            depth: 1.4,
          },
        },
      ]);
      // Session totals are 4000, 500, unknown, 100 and 2000 ms.
      expect(
        (await read(sessions({ measures: durations }, siteIds))).rows,
      ).toMatchObject([
        {
          measures: { sum: 6600, mean: 1650, min: 100, max: 4000, events: 0.6 },
        },
      ]);
    }
  });

  it("groups by first and last pages inside the window, each Session once", async () => {
    const by = async (
      field: "entryPage" | "exitPage" | "country" | "site",
      siteIds?: readonly string[],
    ) =>
      (
        await read(
          sessions(
            {
              dimensions: [{ id: "key", field: { kind: "session", field } }],
              measures: [sessionMeasures[0]!, sessionMeasures[1]!],
              sort: { id: "key", direction: "asc" },
            },
            siteIds,
          ),
        )
      ).rows.map(({ dimensions, measures }) => [
        dimensions.key?.kind === "value" ? dimensions.key.value : null,
        measures.sessions,
        measures.views,
      ]);
    for (const siteIds of [pair, f.ids]) {
      expect(await by("entryPage", siteIds)).toEqual([
        ["/a", 2, 4],
        ["/b", 1, 1],
        ["/late", 1, 1],
        ["/z", 1, 1],
      ]);
      expect(await by("exitPage", siteIds)).toEqual([
        ["/a", 1, 1],
        ["/b", 1, 1],
        ["/c", 1, 3],
        ["/late", 1, 1],
        ["/z", 1, 1],
      ]);
    }
    // Session "one" moved from US to CA; it stays one Session, in US.
    expect(await by("country")).toEqual([
      ["CA", 1, 1],
      ["US", 4, 6],
    ]);
    expect(await by("site")).toEqual([
      ["site-1", 4, 6],
      ["site-99", 1, 1],
    ]);
  });

  it("assembles Visitors with their sessions, active span and unknown time", async () => {
    const number = (field: "sessions" | "activeSpanMs" | "durationMs") =>
      ({ kind: "visitor", field }) as const;
    expect(
      (
        await read(
          visitors({
            measures: [
              { id: "visitors", operation: "metric", metric: "visitors" },
              { id: "sessions", operation: "metric", metric: "sessions" },
              { id: "views", operation: "metric", metric: "views" },
              { id: "most", operation: "max", field: number("sessions") },
              { id: "span", operation: "max", field: number("activeSpanMs") },
            ],
          }),
        )
      ).rows,
    ).toMatchObject([
      {
        measures: {
          visitors: 5,
          sessions: 5,
          views: 8,
          most: 2,
          span: at(33) - at(10),
        },
      },
    ]);
    const perDay = await read(
      visitors({
        dimensions: [
          { id: "first", field: { kind: "visitor", field: "firstSeenAt" } },
        ],
        interval: "day",
        measures: [
          { id: "visitors", operation: "metric", metric: "visitors" },
          { id: "time", operation: "avg", field: number("durationMs") },
        ],
      }),
    );
    // Everyone first appears on day one; Bob's time is unknown, not zero.
    expect(perDay.rows).toMatchObject([
      {
        dimensions: { first: cell(from) },
        measures: { visitors: 5, time: (4500 + 100 + 700 + 2000) / 4 },
      },
    ]);
    expect(
      (
        await read(
          visitors(
            {
              measures: [
                { id: "none", operation: "avg", field: number("durationMs") },
              ],
            },
            ["site-2"],
          ),
        )
      ).rows,
    ).toMatchObject([{ measures: { none: null } }]);
  });

  it("groups Visitors by the day they were last seen", async () => {
    const lastSeen = {
      measures: [{ id: "n", operation: "metric", metric: "visitors" }],
      dimensions: [
        { id: "at", field: { kind: "visitor", field: "lastSeenAt" } },
      ],
    } satisfies Partial<VisitorExploreQuery>;
    // Only the first site's Ann came back on the second day.
    const { rows } = await read(visitors({ ...lastSeen, interval: "day" }));
    expect(
      Object.fromEntries(
        rows.map(({ dimensions, measures }) => [
          dimensions.at?.kind === "value" ? dimensions.at.value : null,
          measures.n,
        ]),
      ),
    ).toEqual({ [from]: 4, [from + day]: 1 });
    // More periods than one result can hold are refused before any read.
    const before = f.trace.preparedSql.length;
    await expect(
      read(
        visitors({
          ...lastSeen,
          interval: "hour",
          time: createQueryTime(to - 50 * day, to, "UTC", to + day),
        }),
      ),
    ).rejects.toMatchObject({
      domainError: { kind: "query-cost-exceeded" },
    });
    expect(f.trace.preparedSql).toHaveLength(before);
  });

  it("runs statistics across Sessions, not across their pages", async () => {
    const statistics = [
      {
        id: "median",
        operation: "median",
        field: { kind: "session", field: "views" },
      },
      { id: "spread", operation: "stddev_population", field: duration },
      { id: "first", operation: "first", field: duration },
    ] satisfies SessionExploreQuery["statistics"];
    const { rows } = await read(sessions({ statistics }));
    const values = [4000, 500, 100, 2000];
    const mean = values.reduce((a, b) => a + b) / values.length;
    const spread = Math.sqrt(
      values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length,
    );
    const result = rows[0]!.statistics!;
    expect(result.median).toMatchObject({ value: "1" });
    expect(Number((result.spread as { value: string }).value)).toBeCloseTo(
      spread,
      6,
    );
    // The earliest Session of the window is the one that began before it.
    expect(result.first).toMatchObject({ value: "100" });
    const histogram = await read(
      sessions({
        statistics: [
          {
            id: "depth",
            operation: "histogram",
            field: { kind: "session", field: "views" },
            edges: [1, 2, 3, 4],
          },
        ],
      }),
    );
    expect(histogram.rows[0]!.statistics!.depth).toMatchObject({
      bins: [{ count: 4 }, { count: 0 }, { count: 1 }],
    });
    f.trace.preparedSql.length = 0;
    await expect(read(sessions({ statistics }, f.ids))).rejects.toMatchObject({
      domainError: {
        issues: [
          { path: "statistics", code: "unsupported_sharded_visit_statistic" },
        ],
      },
    });
    expect(f.trace.preparedSql).toHaveLength(0);
  });

  it("keeps whole Sessions under a filter and refuses a narrower one", async () => {
    const filtered = (scopePreference: "session" | "visitor") =>
      read(
        sessions({
          filters: where('page.path eq "/b"'),
          scopePreference,
          measures: sessionMeasures,
        }),
      );
    // Sessions "one" and "two" saw /b; "one" keeps all three of its pages.
    expect((await filtered("session")).rows).toMatchObject([
      { measures: { sessions: 2, views: 4, bounces: 1 } },
    ]);
    expect((await filtered("visitor")).rows).toMatchObject([
      { measures: { sessions: 2, views: 4 } },
    ]);
    await expect(
      read(
        sessions({
          filters: where('page.path eq "/b"'),
          scopePreference: "event",
          measures: sessionMeasures,
        }),
      ),
    ).rejects.toMatchObject({
      domainError: {
        issues: [{ path: "scope", code: "scope_narrower_than_rows" }],
      },
    });
    await expect(
      read(
        visitors({
          filters: where('page.path eq "/b"'),
          scopePreference: "session",
          measures: [{ id: "n", operation: "metric", metric: "visitors" }],
        }),
      ),
    ).rejects.toMatchObject({
      domainError: { issues: [{ code: "scope_narrower_than_rows" }] },
    });
  });

  it("compares a second window and pages in a stable order", async () => {
    const measures = [sessionMeasures[0]!];
    const compared = await read(
      sessions({
        measures,
        comparison: {
          referenceTime: createQueryTime(from - 2 * day, from, "UTC", to + day),
        },
      }),
    );
    expect(compared.rows[0]!.measures).toEqual({ sessions: 5 });
    // Before the window only "early" exists, with its first page.
    expect(compared.comparison?.rows[0]!.measures).toEqual({ sessions: 1 });

    const page = (cursor?: string) =>
      read(
        sessions({
          measures,
          dimensions: [
            { id: "entry", field: { kind: "session", field: "entryPage" } },
          ],
          sort: { id: "entry", direction: "asc" },
          page: { limit: 3, ...(cursor ? { cursor } : {}) },
        }),
      );
    const first = await page();
    expect(first.pagination).toMatchObject({ returned: 3, hasMore: true });
    const rest = await page(first.pagination.nextCursor!);
    expect(rest.pagination.hasMore).toBe(false);
    expect(
      [...first.rows, ...rest.rows].map(({ dimensions }) => dimensions.entry),
    ).toEqual(["/a", "/b", "/late", "/z"].map(cell));
  });

  it("counts a compared window into the current one's bins", async () => {
    const statistics = [
      { id: "spent", operation: "histogram", field: duration, bins: 3 },
    ] satisfies SessionExploreQuery["statistics"];
    const input = sessions({
      statistics,
      comparison: {
        referenceTime: createQueryTime(from - 2 * day, from, "UTC", to + day),
      },
    });
    const runtime = createD1TeamQueryRuntime({ env: f.env });
    const served = await runtime.execute("explore", input);
    if (!served.ok) throw new Error(served.error.kind);
    const direct = await read(input);
    for (const { rows, comparison } of [served.data, direct]) {
      const intervals = (row: (typeof rows)[number] | undefined) => {
        const value = row?.statistics?.spent;
        if (!value || !("bins" in value)) throw new Error("Expected bins");
        return value.bins.map((bin) =>
          "interval" in bin ? bin.interval : undefined,
        );
      };
      expect(rows[0]!.statistics!.spent).toMatchObject({
        sample: { valid: 4 },
      });
      // Only "early" was seen before, for 9000 ms: above every current bin.
      expect(intervals(comparison?.rows[0])).toEqual(intervals(rows[0]));
      expect(comparison?.rows[0]!.statistics!.spent).toMatchObject({
        overflow: 1,
      });
    }
  });

  it("keeps both repeated local hours apart", async () => {
    const fold = Date.parse("2026-11-01T05:30:00Z");
    const local = fixture(
      [0, 1].map((n) => ({
        site: 1,
        id: `fold-${n}`,
        session: `fold-${n}`,
        visitor: "ann",
        at: fold + n * hour,
        path: "/",
        duration: 1,
      })),
    );
    try {
      const start = fold - hour / 2;
      const { value } = await queryEntityExploreFromD1(
        local.env,
        sessions({
          time: createQueryTime(
            start,
            start + 2 * hour,
            "America/New_York",
            start + day,
          ),
          dimensions: [
            { id: "at", field: { kind: "session", field: "startedAt" } },
          ],
          interval: "hour",
          measures: [sessionMeasures[0]!],
          sort: { id: "at", direction: "asc" },
        }),
        {},
      );
      expect(value.rows).toMatchObject([
        { dimensions: { at: cell(start) }, measures: { sessions: 1 } },
        { dimensions: { at: cell(start + hour) }, measures: { sessions: 1 } },
      ]);
    } finally {
      local.db.close();
    }
  });

  it("serves one site and a private team, and denies a team API audience", async () => {
    const input = sessions({ measures: [sessionMeasures[0]!] });
    const site = await createD1SiteQueryRuntime({
      env: f.env,
      siteId: "site-1",
    }).execute("explore", {
      ...input,
      context: siteQueryContext("site-1", "private-dashboard"),
    });
    expect(site).toMatchObject({
      ok: true,
      data: { source: "session", rows: [{ measures: { sessions: 4 } }] },
    });
    const runtime = createD1TeamQueryRuntime({ env: f.env });
    expect(await runtime.execute("explore", input)).toMatchObject({
      ok: true,
      data: { source: "session", rows: [{ measures: { sessions: 5 } }] },
    });
    expect(
      await runtime.execute("explore", {
        ...input,
        context: teamQueryContext("team", "api-v1", pair),
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: "capability-denied", capability: "explore" },
    });
  });

  it("matches an independent assembly of random visits", async () => {
    let seed = 20261223;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return Math.floor((seed / 2 ** 31) * n);
    };
    const visits = Array.from({ length: 600 }, (_, i): Visit => {
      const visitor = `u${random(40)}`;
      return {
        site: random(2) ? 1 : 99,
        id: `r${i}`,
        session: random(20) ? `${visitor}-${random(4)}` : "",
        visitor,
        // Few distinct instants, so ties fall to the visit ID.
        at: from - day / 4 + random(50) * hour,
        path: `/p${random(5)}`,
        duration: random(4) ? random(5000) : null,
      };
    });
    const events = visits.filter(() => random(3) === 0).map(({ id }) => id);
    const local = fixture(visits, events);
    try {
      for (const source of ["session", "visitor"] as const) {
        const entities = new Map<string, Visit[]>();
        for (const v of visits) {
          if (v.at < from || v.at >= to || !v[source]) continue;
          const key = `${v.site} ${v[source]}`;
          entities.set(key, [...(entities.get(key) ?? []), v]);
        }
        const expected = new Map<string, number[]>();
        for (const own of entities.values()) {
          own.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
          const known = own.flatMap(({ duration }) =>
            duration === null ? [] : [duration],
          );
          const group =
            source === "session" ? own[0]!.path : `site-${own[0]!.site}`;
          const row = expected.get(group) ?? [0, 0, 0, 0, 0];
          row[0]! += 1;
          row[1]! += own.length;
          row[2]! += known.reduce((a, b) => a + b, 0);
          row[3]! += known.length ? 1 : 0;
          row[4]! += own.filter(({ id }) => events.includes(id)).length;
          expected.set(group, row);
        }
        for (const siteIds of [pair, local.ids]) {
          const { value } = await queryEntityExploreFromD1(
            local.env,
            query(siteIds, source, {
              dimensions: [
                {
                  id: "group",
                  field: {
                    kind: source,
                    field: source === "session" ? "entryPage" : "site",
                  },
                },
              ],
              measures: [
                {
                  id: "n",
                  operation: "metric",
                  metric: source === "session" ? "sessions" : "visitors",
                },
                { id: "views", operation: "metric", metric: "views" },
                {
                  id: "sum",
                  operation: "sum",
                  field: { kind: source, field: "durationMs" },
                },
                {
                  id: "mean",
                  operation: "avg",
                  field: { kind: source, field: "durationMs" },
                },
                {
                  id: "events",
                  operation: "sum",
                  field: { kind: source, field: "events" },
                },
              ],
            } as never),
            {},
          );
          expect(
            Object.fromEntries(
              value.rows.map(({ dimensions, measures }) => [
                dimensions.group?.kind === "value"
                  ? dimensions.group.value
                  : "",
                measures,
              ]),
            ),
          ).toEqual(
            Object.fromEntries(
              [...expected].map(([group, [n, views, sum, known, hits]]) => [
                group,
                {
                  n,
                  views,
                  sum,
                  mean: known ? sum! / known : null,
                  events: hits,
                },
              ]),
            ),
          );
          const { value: overall } = await queryEntityExploreFromD1(
            local.env,
            query(siteIds, source, {
              measures: [
                {
                  id: "known",
                  operation: "count_present",
                  field: { kind: source, field: "durationMs" },
                },
              ],
            } as never),
            {},
          );
          expect(overall.rows.map(({ measures }) => measures)).toEqual([
            {
              known: [...expected.values()].reduce(
                (sum, [, , , known]) => sum + known!,
                0,
              ),
            },
          ]);
        }
      }
    } finally {
      local.db.close();
    }
  });
});
