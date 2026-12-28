import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  attachScopedFilterMetadata,
  createQueryTime,
  createScopedFilterPlan,
} from "@/lib/edge/analytics/contract";
import { queryEventRecordPageFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-records";
import { compileSmartIndexHits } from "@/lib/edge/analytics/providers/d1/internal/payload-index-query";
import { payloadIndexOwnership } from "@/lib/edge/events/payload-index-lifecycle";
import { instrumentEnv } from "@/lib/edge/observability/bindings";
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
  for (const db of databases.splice(0)) db.close();
});
const now = 50_000;
const window = { startMs: 1, endExclusiveMs: now, nowMs: now, timeZone: "UTC" };
const options = {
  eventName: "evt",
  limit: 20,
  sort: { key: "occurredAt", direction: "asc" },
} as const;
function setup() {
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
  } as Env;
  const run = async <T>(action: (runtime: Env) => Promise<T>) => {
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
    });
    return runWithInvocationLogger(logger, () =>
      action(instrumentEnv(env, logger)),
    );
  };
  return { db, add, run, trace };
}

async function index(db: DatabaseSync, path: string, valueType: 1 | 2) {
  const definition = await payloadIndexOwnership(
    { sitePk: 1, eventNameId: 11, path, valueType },
    now,
  );
  db.exec(definition.sqliteSchemaSql);
  db.prepare(
    `INSERT INTO event_payload_indexes(site_pk,event_name_id,path,value_type,
    physical_status, status, physical_index_name,definition_hash)
    VALUES(1,11,?,?,'ready','effective',?,?)`,
  ).run(path, valueType, definition.name, definition.hash);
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
});
