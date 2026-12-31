import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { payloadObservationMiddleware } from "@/lib/edge/analytics/composition/d1/payload-observation";
import { compileFilterDocument } from "@/lib/edge/analytics/providers/d1/internal/filter-compiler";
import {
  decodePayloadObservationBuckets,
  persistPayloadObservations,
  resetPayloadObservationThrottle,
} from "@/lib/edge/events/payload-index-observation";
import {
  allowReplicaReads,
  instrumentEnv,
  replicaDatabase,
} from "@/lib/edge/observability/bindings";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import type { FilterDocument } from "@/lib/filter-contract/filters";

const dbs: DatabaseSync[] = [];
beforeEach(() => resetPayloadObservationThrottle());
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const payload = (path: string, operator: string, value: unknown) => ({
  kind: "condition",
  target: { kind: "event-payload", path },
  operator,
  value,
});
const name = (value: string) => ({
  kind: "condition",
  target: { kind: "field", field: "event.name" },
  operator: "eq",
  value,
});
const context = {
  subject: { kind: "site", siteId: "one" },
  policy: { audience: "dashboard" },
};

function setup() {
  const db = createMigratedDatabase();
  dbs.push(db);
  db.exec(
    "INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'one'), (2, 'two');" +
      "INSERT INTO event_names(id, site_pk, name) VALUES (10, 1, 'checkout'), (11, 1, '@purchase'), (12, 2, 'checkout');",
  );
  const trace = { preparedSql: [], bindings: [] };
  const env = { DB: createSqliteD1Database(db, trace) } as unknown as Env;
  return { db, env, trace };
}

type TestQuery = {
  readonly filters?: unknown;
  readonly eventKey?: string;
  readonly eventName?: string;
  readonly eventTargets?: readonly unknown[];
};

async function run(
  env: Env,
  inputs: readonly TestQuery[],
  options: {
    cache?: boolean;
    sql?: boolean;
    fail?: boolean;
    outcome?: "error" | "canceled";
    abortAfterSql?: boolean;
  } = {},
) {
  const pending: Promise<unknown>[] = [];
  const logger = createInvocationLogger({
    source: "worker",
    trigger: "request",
    waitUntil: (work) => pending.push(work),
  });
  const instrumented = instrumentEnv(env, logger);
  const middleware = payloadObservationMiddleware(instrumented, "one");
  const abort = new AbortController();
  const results = await runWithInvocationLogger(logger, () =>
    Promise.all(
      inputs.map(async (input) => {
        try {
          const op = input.eventTargets ? "explore" : "event-summary";
          return await middleware(
            op,
            { ...input, context },
            async () => {
              if (options.sql !== false && input.filters) {
                const { clause, bindings } = compileFilterDocument(
                  input.filters as unknown as FilterDocument,
                  { alias: "e" },
                );
                const sql = [
                  "WITH events_for_test AS (SELECT *, 'checkout' AS event_name, 0 AS event_system FROM events)",
                  "SELECT count(*) FROM " +
                    (options.fail ? "bad_table" : "events_for_test") +
                    " e",
                  clause,
                ].join(" ");
                await instrumented.DB.prepare(sql)
                  .bind(...bindings)
                  .all();
                if (options.abortAfterSql) abort.abort();
              }
              return input;
            },
            { signal: abort.signal },
          );
        } catch (error) {
          if (!options.fail) throw error;
          return error;
        }
      }),
    ),
  );
  if (options.cache) logger.setPerformance({ cache: "HIT" });
  if (options.outcome)
    logger.setRequest({
      route: "test",
      method: "GET",
      status: options.outcome === "error" ? 500 : 499,
      outcome: options.outcome,
    });
  await logger.emitWhenComplete();
  await Promise.all(pending);
  return results;
}

const rows = (db: DatabaseSync) =>
  db
    .prepare(
      "SELECT site_pk AS site, event_name_id AS id, path, value_type AS type, observed_requests AS requests, observed_sql_statements AS statements, observed_sql_rows_read AS reads FROM event_payload_indexes ORDER BY event_name_id, path",
    )
    .all();

describe("payload index observation middleware", () => {
  it("merges actual statements into one demand per candidate and resolves event identities per site", async () => {
    const { db, env, trace } = setup();
    const ordinary = {
      filters: {
        version: 1,
        root: {
          kind: "and",
          children: [payload("/plan", "eq", "pro"), name("checkout")],
        },
      },
    };
    const system = {
      filters: { version: 1, root: payload("/amount", "gt", 5) },
      eventTargets: [{ name: "@purchase", system: true }],
    };
    const inputs = [ordinary, ordinary, system];
    expect(await run(env, inputs)).toEqual(inputs);
    expect(rows(db)).toEqual([
      {
        site: 1,
        id: -1,
        path: "/amount",
        type: 2,
        requests: 1,
        statements: 1,
        reads: 0,
      },
      {
        site: 1,
        id: 10,
        path: "/plan",
        type: 1,
        requests: 1,
        statements: 2,
        reads: 0,
      },
    ]);
    expect(trace.preparedSql).toHaveLength(5);
    const businessStatements: string[] = trace.preparedSql.slice(0, 3);
    for (const sql of businessStatements) {
      expect(sql).not.toContain("/plan");
      expect(sql).not.toContain("/amount");
    }
    // Values occur only in business query bindings.
    expect(
      trace.bindings.filter((bindings: unknown[]) => bindings.includes("pro")),
    ).toHaveLength(2);
  });

  it("skips unscoped, unknown, cached and failed work", async () => {
    const { db, env, trace } = setup();
    const filters = { version: 1, root: payload("/plan", "eq", "pro") };
    const input = { filters, eventName: "checkout" };
    await run(env, [{ filters }]);
    await run(env, [{ filters, eventName: "missing" }]);
    const afterUnknown = trace.preparedSql.length;
    await run(env, [input], { sql: false });
    expect(trace.preparedSql).toHaveLength(afterUnknown);
    await run(env, [input], { cache: true });
    await run(env, [input], { fail: true });
    expect(rows(db)).toEqual([]);
    const middleware = payloadObservationMiddleware(env, "one");
    expect(await middleware("event-summary", input, async (v) => v)).toBe(
      input,
    );
  });

  it.each([
    { outcome: "error" },
    { outcome: "canceled" },
    { abortAfterSql: true },
  ] as const)(
    "excludes successful D1 reads from unsuccessful work (%j)",
    async (options) => {
      const { db, env, trace } = setup();
      await run(
        env,
        [
          {
            filters: { version: 1, root: payload("/plan", "eq", "pro") },
            eventName: "checkout",
          },
        ],
        options,
      );
      expect(trace.preparedSql).toContainEqual(
        expect.stringContaining("events_for_test"),
      );
      expect(rows(db)).toEqual([]);
    },
  );

  it("observes DatabaseRuntime statements and every predicate of an AND", async () => {
    const { db, env } = setup();
    const pending: Promise<unknown>[] = [];
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
      waitUntil: (work) => pending.push(work),
    });
    const instrumented = instrumentEnv(env, logger);
    const filters = {
      version: 1,
      root: {
        kind: "and",
        children: [payload("/plan", "eq", "pro"), payload("/size", "gt", 1)],
      },
    };
    const { clause, bindings } = compileFilterDocument(
      filters as unknown as FilterDocument,
      { alias: "e" },
    );
    await runWithInvocationLogger(logger, () =>
      payloadObservationMiddleware(instrumented, "one")(
        "event-summary",
        { context, eventName: "checkout", filters },
        () =>
          createDatabaseRuntime(instrumented.DB).all({
            sql: "SELECT count(*) FROM events e " + clause,
            bindings,
            tag: "test.payload",
          }),
      ),
    );
    await logger.emitWhenComplete();
    await Promise.all(pending);
    expect(rows(db)).toMatchObject([
      { id: 10, path: "/plan", statements: 1 },
      { id: 10, path: "/size", statements: 1 },
    ]);
  });

  it("keeps sampled demand under the day it was observed", async () => {
    const { db, env } = setup();
    const runtime = createDatabaseRuntime(env.DB);
    const candidate = {
      site: "one",
      event: "checkout",
      path: "/plan",
      valueType: 1 as const,
      statements: 1,
      rowsRead: 0,
      costedStatements: 0,
    };
    const midnight = 20_000 * 86_400_000;
    const observe = (at: number, managedEligible: boolean) =>
      persistPayloadObservations(
        runtime,
        [{ ...candidate, managedEligible }],
        at,
      );
    for (let n = 0; n < 8; n += 1) await observe(midnight - 300_000 + n, true);
    await observe(midnight + 360_000, false);
    await observe(midnight + 960_000, false);
    const [row] = db
      .prepare(
        "SELECT observation_buckets_json AS json FROM event_payload_indexes",
      )
      .all() as { json: string }[];
    expect(decodePayloadObservationBuckets(row!.json)).toMatchObject({
      19999: { requests: 8, managedRequests: 8 },
      20000: { requests: 2, managedRequests: 0 },
    });
  });

  it("handles several candidate statements in one D1 batch", async () => {
    const { db, env } = setup();
    const pending: Promise<unknown>[] = [];
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
      waitUntil: (work) => pending.push(work),
    });
    const instrumented = instrumentEnv(env, logger);
    const middleware = payloadObservationMiddleware(instrumented, "one");
    const filters = { version: 1, root: payload("/test", "eq", "example") };
    const { clause, bindings } = compileFilterDocument(
      filters as unknown as FilterDocument,
      { alias: "e" },
    );
    await runWithInvocationLogger(logger, () =>
      middleware(
        "event-summary",
        { context, eventName: "checkout", filters },
        () =>
          instrumented.DB.batch([
            instrumented.DB.prepare(
              "SELECT count(*) FROM events e " + clause,
            ).bind(...bindings),
            instrumented.DB.prepare(
              "SELECT count(*) FROM events e " + clause,
            ).bind(...bindings),
            instrumented.DB.prepare("SELECT count(*) FROM events"),
          ]),
      ),
    );
    await logger.emitWhenComplete();
    await Promise.all(pending);
    expect(rows(db)).toEqual([
      {
        site: 1,
        id: 10,
        path: "/test",
        type: 1,
        requests: 1,
        statements: 2,
        reads: 0,
      },
    ]);
  });

  it("attributes wrapped replica statements and persists only to the primary", async () => {
    const { db, env } = setup();
    const pending: Promise<unknown>[] = [];
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
      waitUntil: (work) => pending.push(work),
    });
    allowReplicaReads(logger);
    let sessions = 0;
    const replica = {
      prepare() {
        const result = {
          bind: () => result,
          all: async () => ({
            success: true,
            results: [{ source: "replica" }],
            meta: { rows_read: 17, served_by: "replica" },
          }),
        };
        return result;
      },
    };
    const instrumented = instrumentEnv(
      {
        ...env,
        DB: {
          ...env.DB,
          withSession: () => {
            sessions += 1;
            return replica;
          },
        } as unknown as D1Database,
      },
      logger,
    );
    const middle = payloadObservationMiddleware(instrumented, "one");
    const filters = { version: 1, root: payload("/plan", "eq", "pro") };
    const { clause, bindings } = compileFilterDocument(
      filters as unknown as FilterDocument,
      { alias: "e" },
    );
    await runWithInvocationLogger(logger, () =>
      middle("event-records", { context, eventName: "checkout", filters }, () =>
        replicaDatabase(instrumented)
          .prepare("SELECT count(*) FROM events e " + clause)
          .bind(...bindings)
          .all(),
      ),
    );
    await logger.emitWhenComplete();
    await Promise.all(pending);
    expect(sessions).toBe(1);
    const bucket = db
      .prepare(
        "SELECT observation_buckets_json AS buckets FROM event_payload_indexes",
      )
      .get();
    expect(
      Object.values(decodePayloadObservationBuckets(String(bucket?.buckets))),
    ).toEqual([
      {
        requests: 1,
        statements: 1,
        rowsRead: 17,
        costedStatements: 1,
        managedRequests: 1,
        rewrittenStatements: 0,
      },
    ]);
    expect(rows(db)).toEqual([
      {
        site: 1,
        id: 10,
        path: "/plan",
        type: 1,
        requests: 1,
        statements: 1,
        reads: 17,
      },
    ]);
  });
});
