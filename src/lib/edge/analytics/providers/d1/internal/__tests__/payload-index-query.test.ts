import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createD1SiteQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-site-runtime";
import {
  attachScopedFilterMetadata,
  createQueryTime,
  createScopedFilterPlan,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import type { ExploreEventQuery } from "@/lib/edge/analytics/contract/operations/explore";
import { queryEventRecordPageFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-records";
import { compileSmartIndexHits } from "@/lib/edge/analytics/providers/d1/internal/payload-index-query";
import { payloadIndexOwnership } from "@/lib/edge/events/payload-index-lifecycle";
import {
  allowReplicaReads,
  instrumentEnv,
} from "@/lib/edge/observability/bindings";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import type {
  CanonicalJsonPath,
  FilterCondition,
  FilterDocument,
} from "@/lib/filter-contract/filters";

const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});
const now = 50_000;
const window = { startMs: 1, endExclusiveMs: now, nowMs: now, timeZone: "UTC" };
const options = {
  eventName: "evt",
  limit: 20,
  sort: { key: "occurredAt", direction: "asc" },
} as const;
function setup(replica?: D1Database) {
  const db = createMigratedDatabase();
  databases.push(db);
  db.exec(`INSERT INTO site_identities(site_pk, site_id) VALUES(1,'one'),(2,'two');
    INSERT INTO event_names(id,site_pk,name) VALUES(11,1,'evt'),(12,2,'evt');`);
  const insert =
    db.prepare(`INSERT INTO events(site_pk,event_name_id,event_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
    VALUES(?,?,?,?,?,'server',?,3,?)`);
  const add = (
    site: number,
    event: number,
    id: string,
    value: string,
    time = 1000,
  ) => insert.run(site, event, id, time, time, value, value.length);
  add(1, 11, "plain", '{"plan":"rare"}', 1000);
  add(1, 11, "two-keys", '{"plan":"popular","plan":"rare"}', 2000);
  add(1, 11, "escaped", '{"pl\\u0061n":"rare"}', 3000);
  add(1, 11, "mixed-number", '{"plan":3}', 4000);
  add(1, 11, "mixed-null", '{"plan":null}', 5000);
  add(1, 11, "amount", '{"amount":{"value":1.5}}', 6000);
  add(
    1,
    11,
    "amount-duplicate",
    '{"amount":{"value":0},"amount":{"value":3}}',
    7000,
  );
  add(1, 11, "amount-text", '{"amount":{"value":"3"}}', 8000);
  add(1, 11, "amount-array", '{"amount":[{"value":3}]}', 9000);
  add(2, 12, "other", '{"plan":"rare"}', 10000);
  const trace: { preparedSql: string[]; bindings: never[][] } = {
    preparedSql: [],
    bindings: [],
  };
  const env = {
    DB: createSqliteD1Database(db, trace),
    INSIGHTFLARE_SMART_INDEX_MODE: "managed",
    MAIN_SECRET: "fixture-secret",
  } as Env;
  if (replica)
    env.DB.withSession = () => replica as unknown as D1DatabaseSession;
  const run = async <T>(action: (runtime: Env) => Promise<T>) => {
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
    });
    if (replica) allowReplicaReads(logger);
    return runWithInvocationLogger(logger, () =>
      action(instrumentEnv(env, logger)),
    );
  };
  return { db, add, run, trace };
}

async function index(
  db: DatabaseSync,
  path: string,
  valueType: 1 | 2,
  eventNameId = 11,
) {
  const definition = await payloadIndexOwnership(
    { sitePk: 1, eventNameId, path, valueType },
    now,
  );
  db.exec(definition.sqliteSchemaSql);
  db.prepare(
    `INSERT INTO event_payload_indexes(site_pk,event_name_id,path,value_type,
    physical_status, status, physical_index_name,definition_hash)
    VALUES(1,?,?,?,'ready','effective',?,?)`,
  ).run(eventNameId, path, valueType, definition.name, definition.hash);
  return definition;
}
function scalar(
  path: string,
  operator: FilterCondition["operator"],
  value: FilterCondition["value"],
): FilterCondition {
  return {
    kind: "condition",
    target: { kind: "event-payload", path: path as CanonicalJsonPath },
    operator,
    value,
  };
}
function filtersFor(
  condition: FilterCondition,
  scope: "event" | "session" = "event",
) {
  const document: FilterDocument = { version: 1, root: condition };
  return attachScopedFilterMetadata(document, {
    requestedScope: scope,
    resolvedScope: scope,
    plan: createScopedFilterPlan("event-records", document, scope)!,
    time: createQueryTime(
      window.startMs,
      window.endExclusiveMs,
      window.timeZone,
      window.nowMs,
    ),
    siteIds: ["one"],
  });
}

describe("managed payload indexes in canonical Event records", () => {
  it("preserves scoped, mixed, duplicate and escaped payloads, then falls back on rollback", async () => {
    const { db, run, trace } = setup();
    const definition = await index(db, "/plan", 1);
    const filters = filtersFor(scalar("/plan", "eq", "rare"));
    const read = (runtime: Env, enabled: boolean) =>
      queryEventRecordPageFromD1(runtime, "one", window, filters, {
        ...options,
        allowSmartIndex: enabled,
      });
    const base = await run((runtime) => read(runtime, false));
    expect(base.rows.map(({ eventId }) => eventId)).toEqual([
      "plain",
      "two-keys",
      "escaped",
    ]);
    const optimized = await run((runtime) => read(runtime, true));
    expect(optimized).toEqual(base);
    const membership = filtersFor(scalar("/plan", "in", ["rare", "missing"]));
    expect(
      await run((runtime) =>
        queryEventRecordPageFromD1(runtime, "one", window, membership, {
          ...options,
          allowSmartIndex: true,
        }),
      ),
    ).toEqual(base);
    expect(
      trace.preparedSql.some((sql) => sql.includes("smart_index_event_hits")),
    ).toBe(true);
    db.exec("DROP INDEX " + definition.name);
    expect(await run((runtime) => read(runtime, true))).toEqual(base);
    trace.preparedSql.length = 0;
    expect(
      await run((runtime) =>
        read({ ...runtime, INSIGHTFLARE_SMART_INDEX_MODE: undefined }, true),
      ),
    ).toEqual(base);
    expect(
      trace.preparedSql.every((sql) => !sql.includes("smart_index_event_hits")),
    ).toBe(true);
  });

  it("leaves session scope, ambiguous trimmed names and other sites on their existing authorization path", async () => {
    const { db, add, run, trace } = setup();
    await index(db, "/plan", 1);
    db.exec("INSERT INTO event_names(id,site_pk,name) VALUES(13,1,' evt ')");
    add(1, 13, "historic-spelling", '{"plan":"rare"}', 15_000);
    for (const scope of ["session", "event"] as const) {
      trace.preparedSql.length = 0;
      const filters = filtersFor(scalar("/plan", "in", ["rare"]), scope);
      const query = (runtime: Env, allowSmartIndex: boolean) =>
        queryEventRecordPageFromD1(runtime, "one", window, filters, {
          ...options,
          allowSmartIndex,
        });
      expect(await run((runtime) => query(runtime, true))).toEqual(
        await run((runtime) => query(runtime, false)),
      );
      expect(
        trace.preparedSql.every(
          (sql) => !sql.includes("smart_index_event_hits"),
        ),
      ).toBe(true);
    }
    const result = await run((runtime) =>
      queryEventRecordPageFromD1(
        runtime,
        "two",
        window,
        { version: 1, root: scalar("/plan", "eq", "rare") },
        { ...options, allowSmartIndex: true },
      ),
    );
    expect(result.rows.map(({ eventId }) => eventId)).toEqual(["other"]);
  });

  it("uses the same physical index in both numeric range branches without converting strings or traversing arrays", async () => {
    const { db } = setup();
    const definition = await index(db, "/amount/value", 2);
    const compiled = compileSmartIndexHits(
      { sitePk: 1, eventNameId: 11 },
      scalar("/amount/value", "between", [1, 4]),
      window,
    )!;
    const sql =
      "WITH " +
      compiled.sql +
      " SELECT event_id FROM events WHERE event_pk IN (SELECT event_pk FROM smart_index_event_hits) ORDER BY event_pk";
    expect(db.prepare(sql).all(...compiled.bindings)).toEqual([
      { event_id: "amount" },
      { event_id: "amount-duplicate" },
    ]);
    const plan = db
      .prepare("EXPLAIN QUERY PLAN " + sql)
      .all(...compiled.bindings);
    expect(
      plan.filter(({ detail }) => String(detail).includes(definition.name)),
    ).toHaveLength(2);
  });

  it.each([false, true])(
    "reads replica Records with exact identity and scoped TRIM rules after a name change (%s)",
    async (remapped) => {
      const replica = setup();
      if (remapped) {
        replica.db.exec(`UPDATE event_names SET name='old' WHERE id=11;
        INSERT INTO event_names(id,site_pk,name) VALUES(31,1,'evt');
        UPDATE events SET event_name_id=31 WHERE event_name_id=11`);
        replica.add(1, 11, "old-rare", '{"plan":"rare"}', 14_000);
      }
      replica.db.exec(
        "INSERT INTO event_names(id,site_pk,name) VALUES(32,1,' evt ')",
      );
      replica.add(1, 32, "historic-rare", '{"plan":"rare"}', 15_000);
      const primary = setup(createSqliteD1Database(replica.db, replica.trace));
      await index(primary.db, "/plan", 1);
      const condition = scalar("/plan", "eq", "rare");
      for (const [filters, expected] of [
        [
          filtersFor(condition),
          ["plain", "two-keys", "escaped", "historic-rare"],
        ],
        [{ version: 1, root: condition }, ["plain", "two-keys", "escaped"]],
      ] as const) {
        const read = (allowSmartIndex: boolean) =>
          primary.run((env) =>
            queryEventRecordPageFromD1(env, "one", window, filters, {
              ...options,
              allowSmartIndex,
            }),
          );
        const baseline = await read(false);
        expect(baseline.rows.map(({ eventId }) => eventId)).toEqual(expected);
        expect(await read(true)).toEqual(baseline);
        expect(
          replica.trace.preparedSql.some((sql) =>
            sql.includes("smart_index_target"),
          ),
        ).toBe(true);
        expect(
          replica.trace.preparedSql.some((sql) =>
            sql.includes("i.status='effective'"),
          ),
        ).toBe(false);
      }
    },
  );

  it("keeps the system name separate from a custom homonym on a stale replica", async () => {
    const replica = setup();
    replica.db
      .exec(`UPDATE event_names SET name='@historical_purchase' WHERE id=-1;
      INSERT INTO event_names(id,site_pk,name) VALUES(-150,NULL,'@purchase'),(15,1,'@purchase');`);
    replica.add(1, -150, "system-match", '{"plan":"rare"}', 12_000);
    replica.add(
      1,
      -1,
      "historical",
      '{"plan":"rare","orderId":"old","amountMinor":100,"currency":"USD"}',
      13_000,
    );
    replica.add(1, 15, "custom-homonym", '{"plan":"rare"}', 14_000);
    const primary = setup(createSqliteD1Database(replica.db, replica.trace));
    await index(primary.db, "/plan", 1, -1);
    const read = (allowSmartIndex: boolean) =>
      primary.run((env) =>
        queryEventRecordPageFromD1(
          env,
          "one",
          window,
          filtersFor(scalar("/plan", "eq", "rare")),
          {
            ...options,
            eventName: { name: "@purchase", system: true },
            allowSmartIndex,
          },
        ),
      );
    const baseline = await read(false);
    expect(
      baseline.rows.map(({ eventId, system }) => [eventId, Boolean(system)]),
    ).toEqual([["system-match", true]]);
    expect(await read(true)).toEqual(baseline);
    expect(
      replica.trace.preparedSql.some((sql) =>
        sql.includes("smart_index_target"),
      ),
    ).toBe(true);
  });
});

function exploreInput(
  root: FilterDocument["root"],
  overrides: Partial<ExploreEventQuery> = {},
): ExploreEventQuery {
  return {
    source: "event",
    context: siteQueryContext("one", "private-dashboard"),
    authorizationFingerprint: "fixture-authorized-principal",
    time: createQueryTime(1, 7_200_000, "Asia/Hong_Kong", 10_000_000),
    filters: { version: 1, root },
    scopePreference: "event",
    grain: "event",
    eventTargets: ["evt"],
    measures: [{ id: "events", operation: "count", entity: "event" }],
    ...overrides,
  };
}

function readExplore(runtime: Env, input: ExploreEventQuery, managed: boolean) {
  const env = managed
    ? runtime
    : { ...runtime, INSIGHTFLARE_SMART_INDEX_MODE: undefined };
  return createD1SiteQueryRuntime({ env, siteId: "one" }).execute(
    "explore",
    input,
  );
}

function addLongExploreRange(db: DatabaseSync) {
  db.exec(`WITH RECURSIVE sample(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sample WHERE n<8192)
    INSERT INTO events(site_pk,event_name_id,event_id,occurred_at,received_at,source,node_count,payload_bytes)
    SELECT 1,11,'filler-'||n,5000000,5000000,'server',1,2 FROM sample`);
}

describe("managed payload indexes in site Event Explore", () => {
  it.each([
    ["/plan", 1, "eq", "rare", 3],
    ["/plan", 1, "in", ["rare", "absent"], 3],
    ["/amount/value", 2, "eq", 1.5, 1],
    ["/amount/value", 2, "between", [1.5, 3], 2],
    ["/amount/value", 2, "gte", 1.5, 2],
    ["/amount/value", 2, "in", [1.5, 3], 2],
    [
      "/amount/value",
      2,
      "in",
      [1.5, ...Array.from({ length: 60 }, (_, i) => 3 + i)],
      2,
    ],
  ] as const)(
    "matches the complete dataset for %s type %s %s %j",
    async (path, type, op, value, count) => {
      const { db, add, run, trace } = setup();
      addLongExploreRange(db);
      const definition = await index(db, path, type);
      add(1, 11, "missing", "{}", 3_700_000);
      add(1, 11, "array", '{"plan":["rare"]}', 3_700_000);
      const input = exploreInput(scalar(path, op, value));
      const baseline = await run((env) => readExplore(env, input, false));
      expect(baseline).toMatchObject({
        ok: true,
        data: { rows: [{ measures: { events: count } }] },
      });
      trace.preparedSql.length = 0;
      trace.bindings.length = 0;
      expect(await run((env) => readExplore(env, input, true))).toEqual(
        baseline,
      );
      const stmt = trace.preparedSql.findIndex((sql) =>
        sql.includes("smart_index_event_hits"),
      );
      expect(stmt).toBeGreaterThan(-1);
      const plan = db
        .prepare("EXPLAIN QUERY PLAN " + trace.preparedSql[stmt]!)
        .all(...trace.bindings[stmt]!);
      const planUses = plan.filter(({ detail }) =>
        String(detail).includes(definition.name),
      ).length;
      expect(planUses).toBeGreaterThanOrEqual(
        op === "eq" || op === "between" ? 2 : 1,
      );
    },
  );

  it("preserves typed groups, distinct, null, missing, pagination and shared reads", async () => {
    const { db, add, run, trace } = setup();
    addLongExploreRange(db);
    await index(db, "/plan", 1);
    add(1, 11, "first", '{"plan":"rare","rate":null}', 3_700_000);
    add(1, 11, "second", '{"plan":"rare","rate":1.5}', 3_700_001);
    add(1, 11, "third", '{"plan":"rare","rate":1.5}', 3_700_002);
    const field = {
      kind: "property",
      path: "/rate",
      valueType: "number",
    } as const;
    const input = exploreInput(scalar("/plan", "eq", "rare"), {
      dimensions: [
        { id: "hour", field: { kind: "event", field: "occurredAt" } },
        { id: "rate", field },
      ],
      interval: "hour",
      measures: [
        { id: "events", operation: "count", entity: "event" },
        { id: "values", operation: "count_present", field },
        { id: "distinct", operation: "count_distinct", field },
      ],
      page: { limit: 2 },
    });
    const pages = (managed: boolean) =>
      run(async (env) => {
        const first = await readExplore(env, input, managed);
        if (!first.ok || !first.data.pagination.nextCursor)
          throw new Error("Fixture must span two pages");
        const second = await readExplore(
          env,
          {
            ...input,
            page: { limit: 2, cursor: first.data.pagination.nextCursor },
          },
          managed,
        );
        return [first, second];
      });
    const base = await pages(false);
    trace.preparedSql.length = 0;
    expect(await pages(true)).toEqual(base);
    expect(
      trace.preparedSql.filter((sql) => sql.includes("smart_index_event_hits")),
    ).toHaveLength(1);
    expect(
      trace.preparedSql.filter((sql) => sql.includes("i.status='effective'")),
    ).toHaveLength(1);
    const groups = base.flatMap((result) =>
      result.ok ? result.data.rows : [],
    );
    expect(
      groups.map(({ dimensions, measures }) => [
        dimensions.rate.kind,
        measures.events,
        measures.values,
        measures.distinct,
      ]),
    ).toEqual([
      ["missing", 3, 0, 0],
      ["null", 1, 0, 0],
      ["value", 2, 2, 1],
    ]);
  });

  it("uses exact facts on a stale replica and when the physical index is missing or disabled", async () => {
    const replica = setup();
    addLongExploreRange(replica.db);
    replica.db.exec(`UPDATE event_names SET name='old' WHERE id=11;
      INSERT INTO event_names(id,site_pk,name) VALUES(31,1,'evt');
      UPDATE events SET event_name_id=31 WHERE event_name_id=11`);
    replica.add(1, 11, "old-rare", '{"plan":"rare"}');
    const primary = setup(createSqliteD1Database(replica.db, replica.trace));
    const definition = await index(primary.db, "/plan", 1);
    const input = exploreInput(scalar("/plan", "eq", "rare"));
    const baseline = await primary.run((env) => readExplore(env, input, false));
    expect(baseline).toMatchObject({
      ok: true,
      data: { rows: [{ measures: { events: 3 } }] },
    });
    expect(await primary.run((env) => readExplore(env, input, true))).toEqual(
      baseline,
    );
    expect(
      replica.trace.preparedSql.some((sql) =>
        sql.includes("smart_index_event_hits"),
      ),
    ).toBe(true);
    expect(
      replica.trace.preparedSql.some((sql) =>
        sql.includes("i.status='effective'"),
      ),
    ).toBe(false);
    primary.db.exec("DROP INDEX " + definition.name);
    expect(await primary.run((env) => readExplore(env, input, true))).toEqual(
      baseline,
    );
    replica.trace.preparedSql.length = 0;
    primary.db.exec("UPDATE event_payload_indexes SET policy='disabled'");
    // The registry answer is reused for a minute, which only costs speed.
    const later = Date.now() + 60_001;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await primary.run((env) => readExplore(env, input, true))).toEqual(
      baseline,
    );
    expect(
      replica.trace.preparedSql.some((sql) =>
        sql.includes("smart_index_event_hits"),
      ),
    ).toBe(false);
  });

  it("skips the primary lookup for short windows and unsupported predicates", async () => {
    const { db, run, trace } = setup();
    addLongExploreRange(db);
    await index(db, "/plan", 1);
    const rare = scalar("/plan", "eq", "rare");
    const present = scalar("/plan", "neq", "other");
    const combined = [
      exploreInput(rare, { time: createQueryTime(1, 30_000, "UTC", now) }),
      exploreInput(rare, { eventTargets: ["evt", "alternate"] }),
      exploreInput(rare, { scopePreference: "session" }),
      exploreInput(scalar("/plan", "in", ["rare", 3])),
      exploreInput(scalar("/payload~1key", "eq", "rare")),
      exploreInput({ kind: "and", children: [present, present] }),
      exploreInput({ kind: "or", children: [rare, present] }),
      exploreInput({ kind: "not", child: rare }),
    ];
    for (const input of combined) {
      trace.preparedSql.length = 0;
      const baseline = await run((env) => readExplore(env, input, false));
      expect(await run((env) => readExplore(env, input, true))).toEqual(
        baseline,
      );
      expect(
        trace.preparedSql.some((sql) => sql.includes("i.status='effective'")),
      ).toBe(false);
    }
  });

  it("keeps comparisons, rollback and raw range and authorization checks", async () => {
    const { db, run, trace } = setup();
    addLongExploreRange(db);
    const definition = await index(db, "/plan", 1);
    const input = exploreInput(scalar("/plan", "eq", "rare"), {
      comparison: {
        referenceTime: createQueryTime(
          2500,
          3001,
          "Asia/Hong_Kong",
          10_000_000,
        ),
      },
    });
    const baseline = await run((env) => readExplore(env, input, false));
    expect(baseline).toMatchObject({
      ok: true,
      data: {
        rows: [{ measures: { events: 3 } }],
        comparison: { rows: [{ measures: { events: 1 } }] },
      },
    });
    expect(await run((env) => readExplore(env, input, true))).toEqual(baseline);
    db.exec("DROP INDEX " + definition.name);
    expect(await run((env) => readExplore(env, input, true))).toEqual(baseline);
    trace.preparedSql.length = 0;
    const denied = await run((env) =>
      readExplore(
        env,
        { ...input, context: siteQueryContext("two", "private-dashboard") },
        true,
      ),
    );
    expect(denied).toMatchObject({
      ok: false,
      error: { kind: "capability-denied" },
    });
    db.exec(
      "UPDATE events SET payload_bytes=4096 WHERE event_id LIKE 'filler-%'",
    );
    expect(await run((env) => readExplore(env, input, true))).toMatchObject({
      ok: false,
      error: { kind: "query-cost-exceeded" },
    });
    expect(
      trace.preparedSql.some((sql) => sql.includes("i.status='effective'")),
    ).toBe(false);
  });
});

describe("one indexed condition inside an AND", () => {
  const rare = scalar("/plan", "eq", "rare");
  const big = scalar("/amount/value", "gte", 1);
  const paid: FilterCondition = scalar("/paid", "eq", "yes");
  const combined: FilterDocument["root"] = {
    kind: "and",
    children: [big, { kind: "and", children: [paid, rare] }],
  };

  function fixture() {
    const context = setup();
    addLongExploreRange(context.db);
    const add = (id: string, value: string) =>
      context.add(1, 11, id, value, 3_700_000);
    add("all", '{"plan":"rare","paid":"yes","amount":{"value":2}}');
    add("unpaid", '{"plan":"rare","paid":"no","amount":{"value":2}}');
    add("small", '{"plan":"rare","paid":"yes","amount":{"value":0}}');
    add("common", '{"plan":"popular","paid":"yes","amount":{"value":2}}');
    add(
      "duplicate",
      '{"plan":"x","plan":"rare","paid":"yes","amount":{"value":2}}',
    );
    return context;
  }

  it("narrows Event Explore and still applies the whole filter", async () => {
    const { db, run, trace } = fixture();
    const definition = await index(db, "/plan", 1);
    const input = exploreInput(combined);
    const baseline = await run((env) => readExplore(env, input, false));
    expect(baseline).toMatchObject({
      ok: true,
      data: { rows: [{ measures: { events: 2 } }] },
    });
    trace.preparedSql.length = 0;
    trace.bindings.length = 0;
    expect(await run((env) => readExplore(env, input, true))).toEqual(baseline);
    const stmt = trace.preparedSql.findIndex((sql) =>
      sql.includes("smart_index_event_hits"),
    );
    expect(stmt).toBeGreaterThan(-1);
    expect(
      db
        .prepare("EXPLAIN QUERY PLAN " + trace.preparedSql[stmt]!)
        .all(...trace.bindings[stmt]!)
        .some(({ detail }) => String(detail).includes(definition.name)),
    ).toBe(true);
  });

  it("narrows Records and leaves other scopes and branches alone", async () => {
    const { db, run, trace } = fixture();
    await index(db, "/amount/value", 2);
    const range = { startMs: 1, endExclusiveMs: 7_200_000 };
    const wide = { ...window, ...range };
    const read = (filters: FilterDocument, allowSmartIndex: boolean) =>
      run((env) =>
        queryEventRecordPageFromD1(env, "one", wide, filters, {
          ...options,
          allowSmartIndex,
        }),
      );
    const prepared = (
      root: NonNullable<FilterDocument["root"]>,
      scope: "event" | "session" = "event",
    ) => {
      const document: FilterDocument = { version: 1, root };
      return attachScopedFilterMetadata(document, {
        requestedScope: scope,
        resolvedScope: scope,
        plan: createScopedFilterPlan("event-records", document, scope)!,
        time: createQueryTime(1, range.endExclusiveMs, "UTC", 10_000_000),
        siteIds: ["one"],
      });
    };
    const rewritten = () =>
      trace.preparedSql.some((sql) => sql.includes("smart_index_event_hits"));
    for (const [filters, uses] of [
      [prepared(combined!), true],
      [prepared(combined!, "session"), false],
      [prepared({ kind: "or", children: [big, rare] }), false],
      [prepared({ kind: "not", child: big }), false],
    ] as const) {
      const baseline = await read(filters, false);
      if (uses)
        expect(baseline.rows.map(({ eventId }) => eventId)).toEqual([
          "all",
          "duplicate",
        ]);
      trace.preparedSql.length = 0;
      expect(await read(filters, true)).toEqual(baseline);
      expect(rewritten()).toBe(uses);
    }
  });
});
