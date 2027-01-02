import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  createPayloadObservationHook,
  decodePayloadObservationBuckets,
  extractPayloadFilterShapes,
  listPayloadIndexCandidates,
  OBSERVATION_LIMITS,
  observePayloadFilterShapes,
  resetPayloadObservationThrottle,
  resolveObservedEventNameIds,
  schedulePayloadObservation,
} from "@/lib/edge/events/payload-index-observation";
import type {
  CanonicalJsonPath,
  FilterDocument,
  FilterExpression,
} from "@/lib/filter-contract/filters";

const dbs: DatabaseSync[] = [];
beforeEach(() => resetPayloadObservationThrottle());
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const cond = (
  path: string,
  operator: string,
  value?: unknown,
): FilterExpression =>
  ({
    kind: "condition",
    target: { kind: "event-payload", path: path as CanonicalJsonPath },
    operator,
    value,
  }) as FilterExpression;
const doc = (root: FilterExpression): FilterDocument => ({ version: 1, root });
const DAY = 86_400_000;

function setup() {
  const db = createMigratedDatabase();
  dbs.push(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const site of [1, 2])
    db.prepare(
      "INSERT INTO site_identities(site_pk, site_id) VALUES (?, ?)",
    ).run(site, `s${site}`);
  const name = (site: number, n: string) =>
    Number(
      db
        .prepare("INSERT INTO event_names(site_pk, name) VALUES (?, ?)")
        .run(site, n).lastInsertRowid,
    );
  return {
    db,
    runtime: createDatabaseRuntime(createSqliteD1Database(db)),
    name,
  };
}

const rows = (db: DatabaseSync) =>
  db.prepare("SELECT * FROM event_payload_indexes ORDER BY id").all() as Record<
    string,
    unknown
  >[];

describe("extractPayloadFilterShapes", () => {
  it("extracts equality/range shapes and skips non-indexable ones", () => {
    const shapes = extractPayloadFilterShapes(
      doc({
        kind: "and",
        children: [
          cond("/plan", "eq", "pro"),
          cond("/plan", "in", ["a", "b"]),
          cond("/amount", "gte", 10),
          cond("/amount", "between", [1, 5]),
          cond("/flag", "eq", true),
          cond("/mixed", "in", ["a", 1]),
          cond("/items/~2/sku", "eq", "x"),
          cond("/items/*/sku", "eq", "x"),
          cond("/items/*", "eq", "x"),
          cond("/*", "eq", "x"),
          cond("/items/sku*1", "eq", "x"),
          cond("/name", "contains", "x"),
          cond("/n", "eq", null),
          cond("no-slash", "eq", "x"),
          { kind: "not", child: cond("/hidden", "eq", "x") },
          { kind: "or", children: [cond("/country", "eq", "DE")] },
          {
            kind: "condition",
            target: { kind: "field", field: "page.path" },
            operator: "eq",
            value: "x",
          },
        ] as FilterExpression[],
      }),
    );
    expect(shapes).toEqual([
      { path: "/plan", valueType: 1, operatorClass: "equality" },
      { path: "/amount", valueType: 2, operatorClass: "range" },
    ]);
    expect(extractPayloadFilterShapes(null)).toEqual([]);
  });

  it("accepts homogeneous numeric membership and rejects empty or mixed lists", () => {
    expect(
      extractPayloadFilterShapes(
        doc({
          kind: "and",
          children: [
            cond("/empty", "in", []),
            cond("/bad", "in", ["x", false]),
            cond("/short", "between", [1]),
            cond("/null", "between", [null, 2]),
            cond("/string", "gt", "b"),
            cond("/numeric_in", "in", [1, 2]),
            cond("/broken~3", "eq", 1),
            cond("/0", "eq", "array"),
          ],
        }),
      ),
    ).toEqual([
      { path: "/numeric_in", valueType: 2, operatorClass: "equality" },
    ]);
  });

  it("is bounded per query", () => {
    const children = Array.from({ length: 40 }, (_, i) =>
      cond(`/p${i}`, "eq", "x"),
    );
    expect(
      extractPayloadFilterShapes(doc({ kind: "and", children })),
    ).toHaveLength(OBSERVATION_LIMITS.maxShapesPerQuery);
  });
});

describe("observePayloadFilterShapes", () => {
  it("upserts a candidate and samples at most one write per window", async () => {
    const { db, runtime, name } = setup();
    const nameId = name(1, "buy");
    const base = {
      db: runtime,
      sitePk: 1,
      eventNameIds: [nameId],
      filter: doc(cond("/plan", "eq", "pro")),
    };
    const t0 = 5 * DAY + 1000;
    await observePayloadFilterShapes({
      ...base,
      now: t0,
      sqlStatements: 2,
      sqlRowsRead: 30,
    });
    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0]).toMatchObject({
      site_pk: 1,
      event_name_id: nameId,
      path: "/plan",
      value_type: 1,
      status: "candidate",
      physical_status: "absent",
      observed_requests: 1,
      observed_sql_statements: 2,
      observed_sql_rows_read: 30,
    });
    // Inside the window: only memory accumulates, no D1 write.
    for (let i = 1; i <= 3; i += 1)
      await observePayloadFilterShapes({ ...base, now: t0 + i * 1000 });
    expect(rows(db)[0]).toMatchObject({ observed_requests: 1 });
    // After the window: the pending 3 requests flush in one write.
    await observePayloadFilterShapes({
      ...base,
      now: t0 + OBSERVATION_LIMITS.observationWindowMs + 1,
    });
    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0]).toMatchObject({ observed_requests: 5 });
    expect(JSON.parse(String(rows(db)[0].observation_buckets_json))).toEqual({
      "5": {
        requests: 5,
        statements: 2,
        rowsRead: 30,
        costedStatements: 2,
        managedRequests: 0,
        rewrittenStatements: 0,
      },
    });
  });

  it("bounds writes across the name/shape product and gives deferred candidates a turn", async () => {
    const { db, runtime, name } = setup();
    const ids = Array.from({ length: 8 }, (_, i) => name(1, "name-" + i));
    const filter = doc({
      kind: "and",
      children: Array.from({ length: 16 }, (_, i) =>
        cond("/field-" + i, "eq", "x"),
      ),
    });
    let attempts = 0;
    const metered = {
      ...runtime,
      run: (statement: Parameters<typeof runtime.run>[0]) => {
        attempts++;
        return runtime.run(statement);
      },
    };
    const input = { db: metered, sitePk: 1, eventNameIds: ids, filter };
    const now = 1000;
    await observePayloadFilterShapes({ ...input, now });
    expect(attempts).toBe(8);
    expect(rows(db)).toHaveLength(8);
    // Even when the original candidates become eligible again, the
    // never-attempted shapes must get priority.
    await observePayloadFilterShapes({
      ...input,
      now: now + OBSERVATION_LIMITS.observationWindowMs,
    });
    expect(attempts).toBe(16);
    expect(rows(db)).toHaveLength(16);
    expect(rows(db).filter((row) => row.observed_requests === 2)).toHaveLength(
      8,
    );
    for (let i = 2; i < 16; i++) {
      const previous = attempts;
      await observePayloadFilterShapes({
        ...input,
        now: now + OBSERVATION_LIMITS.observationWindowMs + i,
      });
      expect(attempts - previous).toBeLessThanOrEqual(8);
    }
    expect(rows(db)).toHaveLength(64);
  });

  it("counts equality and range on the same candidate once per query", async () => {
    const { db, runtime, name } = setup();
    const id = name(1, "buy");
    await observePayloadFilterShapes({
      db: runtime,
      sitePk: 1,
      eventNameIds: [id],
      now: 1000,
      filter: doc({
        kind: "and",
        children: [cond("/amount", "eq", 1), cond("/amount", "gt", 0)],
      }),
    });
    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0]?.observed_requests).toBe(1);
  });

  it("evicts old throttle entries while retaining recent samples", async () => {
    const { runtime, name } = setup();
    const id = name(1, "buy");
    const attempts: string[] = [];
    const metered = {
      ...runtime,
      run: async (statement: Parameters<typeof runtime.run>[0]) => {
        attempts.push(String(statement.bindings?.[2]));
        return { success: true } as Awaited<ReturnType<typeof runtime.run>>;
      },
    };
    const observe = (path: string) =>
      observePayloadFilterShapes({
        db: metered,
        sitePk: 1,
        eventNameIds: [id],
        filter: doc(cond(path, "eq", "x")),
        now: 1000,
      });
    for (let i = 0; i <= OBSERVATION_LIMITS.maxTrackedShapes; i++)
      await observe("/p" + i);
    const n = attempts.length;
    await observe("/p" + OBSERVATION_LIMITS.maxTrackedShapes);
    expect(attempts).toHaveLength(n);
    await observe("/p0");
    expect(attempts).toHaveLength(n + 1);
    expect(attempts.at(-1)).toBe("/p0");
  });

  it("refuses a second write inside the window from another isolate", async () => {
    const { db, runtime, name } = setup();
    const input = {
      db: runtime,
      sitePk: 1,
      eventNameIds: [name(1, "buy")],
      filter: doc(cond("/plan", "eq", "pro")),
      now: DAY,
    };
    await observePayloadFilterShapes(input);
    resetPayloadObservationThrottle(); // a different isolate
    await observePayloadFilterShapes({ ...input, now: input.now + 1000 });
    expect(rows(db)[0]).toMatchObject({ observed_requests: 1 });
  });

  it("keeps a bounded number of day buckets", async () => {
    const { db, runtime, name } = setup();
    const nameId = name(1, "buy");
    for (let day = 100; day < 120; day += 1) {
      await observePayloadFilterShapes({
        db: runtime,
        sitePk: 1,
        eventNameIds: [nameId],
        filter: doc(cond("/plan", "eq", "pro")),
        now: day * DAY + 5,
      });
    }
    const buckets = JSON.parse(String(rows(db)[0].observation_buckets_json));
    const keys = Object.keys(buckets).map(Number);
    expect(keys).toHaveLength(OBSERVATION_LIMITS.bucketDays);
    expect(Math.max(...keys)).toBe(119);
    expect(Math.min(...keys)).toBe(119 - OBSERVATION_LIMITS.bucketDays + 1);
    expect(rows(db)[0]).toMatchObject({ observed_requests: 20 });
  });

  it("preserves legacy demand when adding cost coverage to an existing day", async () => {
    const { db, runtime, name } = setup();
    const nameId = name(1, "buy");
    db.prepare(
      `INSERT INTO event_payload_indexes(site_pk, event_name_id, path, value_type,
        observed_requests, observation_buckets_json)
      VALUES (1, ?, '/plan', 1, 3, '{"5":3}')`,
    ).run(nameId);
    await observePayloadFilterShapes({
      db: runtime,
      sitePk: 1,
      eventNameIds: [nameId],
      filter: doc(cond("/plan", "eq", "pro")),
      now: 5 * DAY,
      sqlStatements: 1,
      sqlRowsRead: 47,
    });
    expect(
      decodePayloadObservationBuckets(
        String(rows(db)[0].observation_buckets_json),
      ),
    ).toEqual({
      "5": {
        requests: 4,
        statements: 1,
        rowsRead: 47,
        costedStatements: 1,
        managedRequests: 0,
        rewrittenStatements: 0,
      },
    });
  });

  it("enforces the database cap across sites while retaining existing observations", async () => {
    const { db, runtime, name } = setup();
    const addSite = db.prepare(
      "INSERT INTO site_identities(site_pk, site_id) VALUES (?, ?)",
    );
    const addCandidate = db.prepare(
      "INSERT INTO event_payload_indexes(site_pk, event_name_id, path, value_type) VALUES (?, ?, ?, 1)",
    );
    const { maxCandidatesPerDatabase, maxCandidatesPerSite } =
      OBSERVATION_LIMITS;
    for (
      let sitePk = 3;
      sitePk < 3 + maxCandidatesPerDatabase / maxCandidatesPerSite;
      sitePk++
    ) {
      addSite.run(sitePk, `s${sitePk}`);
      const id = name(sitePk, "buy");
      for (let index = 0; index < maxCandidatesPerSite; index++) {
        addCandidate.run(sitePk, id, `/field${index}`);
      }
    }
    const outsideId = name(1, "buy");
    await observePayloadFilterShapes({
      db: runtime,
      sitePk: 1,
      eventNameIds: [outsideId],
      filter: doc(cond("/outside", "eq", "pro")),
      now: DAY,
    });
    expect(rows(db)).toHaveLength(maxCandidatesPerDatabase);
    expect(rows(db).some((row) => row.path === "/outside")).toBe(false);
  });

  it("caps candidates per site but still counts existing shapes", async () => {
    const { db, runtime, name } = setup();
    const nameId = name(1, "buy");
    const other = name(2, "buy");
    const run = (path: string, now: number, site = 1, id = nameId) =>
      observePayloadFilterShapes({
        db: runtime,
        sitePk: site,
        eventNameIds: [id],
        filter: doc(cond(path, "eq", "x")),
        now,
      });
    for (let i = 0; i < OBSERVATION_LIMITS.maxCandidatesPerSite + 5; i += 1)
      await run(`/p${i}`, 1000 + i);
    const count = (site: number) =>
      (
        db
          .prepare(
            "SELECT count(*) AS c FROM event_payload_indexes WHERE site_pk = ?",
          )
          .get(site) as { c: number }
      ).c;
    expect(count(1)).toBe(OBSERVATION_LIMITS.maxCandidatesPerSite);
    await run("/p0", 1000 + OBSERVATION_LIMITS.observationWindowMs + 10);
    expect(
      db
        .prepare(
          "SELECT observed_requests AS r FROM event_payload_indexes WHERE path = '/p0' AND site_pk = 1",
        )
        .get(),
    ).toEqual({ r: 2 });
    await run("/p0", 1000, 2, other);
    expect(count(2)).toBe(1);
  });

  it("swallows failures such as a foreign site's event name", async () => {
    const { db, runtime, name } = setup();
    const foreign = name(2, "buy");
    await expect(
      observePayloadFilterShapes({
        db: runtime,
        sitePk: 1,
        eventNameIds: [foreign, 0, 1.5],
        filter: doc(cond("/plan", "eq", "pro")),
        now: 1000,
      }),
    ).resolves.toBeUndefined();
    expect(rows(db)).toHaveLength(0);
    await expect(
      observePayloadFilterShapes({
        db: { ...runtime, run: () => Promise.reject(new Error("d1 down")) },
        sitePk: 1,
        eventNameIds: [foreign],
        filter: doc(cond("/plan", "eq", "pro")),
        now: 1,
      }),
    ).resolves.toBeUndefined();
    await expect(
      observePayloadFilterShapes({
        db: runtime,
        sitePk: 1,
        eventNameIds: [foreign],
        filter: {
          get root(): never {
            throw new Error("bad");
          },
        } as never,
        now: 1,
      }),
    ).resolves.toBeUndefined();
  });

  it("ignores queries without name scope, shapes or a valid site", async () => {
    const { db, runtime, name } = setup();
    const nameId = name(1, "buy");
    const filter = doc(cond("/plan", "eq", "pro"));
    const base = { db: runtime, now: 1 };
    await observePayloadFilterShapes({
      ...base,
      sitePk: 1,
      eventNameIds: [],
      filter,
    });
    await observePayloadFilterShapes({
      ...base,
      sitePk: 0,
      eventNameIds: [nameId],
      filter,
    });
    await observePayloadFilterShapes({
      ...base,
      sitePk: 1,
      eventNameIds: [nameId],
      filter: null,
    });
    expect(rows(db)).toHaveLength(0);
  });

  it("schedules through waitUntil and never throws", async () => {
    const { db, runtime, name } = setup();
    const pending: Promise<unknown>[] = [];
    schedulePayloadObservation((p) => pending.push(p), {
      db: runtime,
      sitePk: 1,
      eventNameIds: [name(1, "buy")],
      filter: doc(cond("/plan", "eq", "pro")),
      now: 1000,
    });
    await Promise.all(pending);
    expect(rows(db)).toHaveLength(1);
    expect(() =>
      schedulePayloadObservation(
        () => {
          throw new Error("closed");
        },
        { db: runtime, sitePk: 1, eventNameIds: [], filter: null, now: 1 },
      ),
    ).not.toThrow();
  });

  it("lists candidates read-only, scoped to the site", async () => {
    const { runtime, name } = setup();
    const a = name(1, "buy");
    const b = name(2, "buy");
    for (const [site, id, path, now] of [
      [1, a, "/plan", 1000],
      [1, a, "/tier", 2000],
      [2, b, "/other", 3000],
    ] as const)
      await observePayloadFilterShapes({
        db: runtime,
        sitePk: site,
        eventNameIds: [id],
        filter: doc(cond(path, "eq", "x")),
        now,
      });
    const list = await listPayloadIndexCandidates(runtime, 1);
    expect(list.map((row) => row.path)).toEqual(["/tier", "/plan"]);
    expect(list[0]).toMatchObject({
      status: "candidate",
      physicalStatus: "absent",
      observedRequests: 1,
    });
    expect(
      await listPayloadIndexCandidates(runtime, 1, { status: "effective" }),
    ).toEqual([]);
    expect(
      await listPayloadIndexCandidates(runtime, 1, { limit: 1 }),
    ).toHaveLength(1);
  });
});

describe("analytics boundary hook", () => {
  it("observes off the critical path and never throws", async () => {
    const { db, runtime, name } = setup();
    name(1, "buy");
    const pending: Promise<unknown>[] = [];
    const hook = createPayloadObservationHook({
      db: runtime,
      waitUntil: (p) => pending.push(p),
      sitePk: 1,
      resolveEventNameIds: () =>
        resolveObservedEventNameIds(runtime, 1, ["buy", "buy", "nope"]),
      now: () => 1000,
    });
    hook({ filters: doc(cond("/plan", "eq", "pro")) });
    hook({ filters: undefined });
    expect(pending).toHaveLength(1);
    expect(rows(db)).toHaveLength(0);
    await Promise.all(pending);
    expect(rows(db)).toHaveLength(1);
    expect(await resolveObservedEventNameIds(runtime, 1, [])).toEqual([]);
    const failing = createPayloadObservationHook({
      db: runtime,
      waitUntil: (p) => pending.push(p),
      sitePk: 1,
      resolveEventNameIds: () => Promise.reject(new Error("x")),
    });
    failing({ filters: doc(cond("/other", "eq", "x")) });
    await expect(Promise.all(pending)).resolves.toBeDefined();
    const closed = createPayloadObservationHook({
      db: runtime,
      waitUntil: () => {
        throw new Error("closed");
      },
      sitePk: 1,
      resolveEventNameIds: () => [],
    });
    expect(() => closed({ filters: doc(cond("/p", "eq", "x")) })).not.toThrow();
  });
});
