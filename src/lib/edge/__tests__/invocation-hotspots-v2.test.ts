import { readdirSync, readFileSync, statSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { safeFilterShape } from "@/lib/edge/analytics-engine/filter-shape";
import { HotspotCollector } from "@/lib/edge/analytics-engine/hotspot-collector";
import {
  v2BooleanFlag,
  v2CoverageFlag,
} from "@/lib/edge/analytics-engine/invocation-schema-v2";
import {
  encodeInvocationMetricsPointV2,
  registerInvocationMetrics,
} from "@/lib/edge/analytics-engine/invocation-writer";
import {
  preparedQueryIdentity,
  QUERY_REGISTRY,
  registeredProviderQuery,
  runWithQueryIdentity,
  setCurrentQueryFilterShape,
} from "@/lib/edge/analytics-engine/query-registry";
import { instrumentEnv } from "@/lib/edge/observability/bindings";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

afterEach(() => vi.restoreAllMocks());

function setup() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const points: Array<{
    indexes: string[];
    blobs: string[];
    doubles: number[];
  }> = [];
  const waiting: Promise<unknown>[] = [];
  const logger = createInvocationLogger({
    source: "worker",
    trigger: "request",
    waitUntil: (p) => waiting.push(p),
  });
  const env = {
    INVOCATION_METRICS: {
      writeDataPoint: (point: (typeof points)[number]) => points.push(point),
    },
    DB: {} as D1Database,
  } as unknown as Env;
  registerInvocationMetrics(env, logger);
  return {
    logger,
    env,
    points,
    waiting,
    emit: async () => {
      logger.emit();
      await Promise.all(waiting);
      expect(points).toHaveLength(1);
      return points[0];
    },
  };
}
function rows(read: number, duration: number) {
  return {
    results: [],
    meta: {
      rows_read: read,
      rows_written: 0,
      total_attempts: 1,
      timings: { sql_duration_ms: duration },
    },
  };
}

describe("v2 D1 Query ID attribution", () => {
  it("tags executed known provider SQL but never copies SQL strings or bind values", async () => {
    const f = setup();
    const secret = "CANARY_SQL_private@example.com_TOKEN123";
    const statement = { all: vi.fn(async () => rows(17, 3.5)), bind: vi.fn() };
    f.env.DB = { prepare: vi.fn(() => statement) } as unknown as D1Database;
    const wrapped = instrumentEnv(f.env, f.logger);
    await runWithInvocationLogger(f.logger, () =>
      runWithQueryIdentity(
        { id: registeredProviderQuery("overview"), variant: "raw.filtered" },
        () =>
          wrapped.DB.prepare(
            `SELECT * FROM private_ledger WHERE token='${secret}'`,
          ).all(),
      ),
    );
    const point = await f.emit();
    expect(point.doubles[19]).toBe(2);
    expect(point.blobs[13]).toBe("analytics.overview");
    expect(point.blobs[14]).toBe("raw.filtered");
    expect(point.blobs[16]).toBe("analytics.overview");
    expect(point.doubles[3]).toBe(1);
    expect(point.doubles[5]).toBe(17);
    expect(point.doubles[7]).toBe(3.5);
    expect(point.doubles[15]).toBe(17);
    expect(v2CoverageFlag(point.doubles[18], "d1RowsRead")).toBe("complete");
    expect(v2BooleanFlag(point.doubles[18], "queryAttributionComplete")).toBe(
      false,
    );
    // A provider-family ID is not evidence of a concrete SQL template.
    expect(JSON.parse(point.blobs[18]).coverage.queryGranularity).toBe(
      "provider-family",
    );
    expect(JSON.stringify(point)).not.toContain(secret);
  });
  it("does not double-charge shared batch wall and retains per-SQL meta", async () => {
    const f = setup();
    const db = {
      prepare: vi.fn((sql: string) => ({
        sql,
        bind() {
          return this;
        },
      })),
      batch: vi.fn(async () => [rows(10, 2), rows(300, 7)]),
    };
    f.env.DB = db as unknown as D1Database;
    const w = instrumentEnv(f.env, f.logger);
    const a = runWithQueryIdentity(
      { id: registeredProviderQuery("overview"), variant: "raw.filtered" },
      () => w.DB.prepare("SELECT 1"),
    );
    const b = runWithQueryIdentity(
      { id: registeredProviderQuery("pages"), variant: "raw.unfiltered" },
      () => w.DB.prepare("SELECT 2"),
    );
    await runWithInvocationLogger(f.logger, () => w.DB.batch([a, b]));
    const point = await f.emit();
    const details = JSON.parse(point.blobs[18]);
    expect(details.queries).toHaveLength(2);
    expect(
      details.queries.every(
        (q: { coverage: { api: string } }) => q.coverage.api === "unavailable",
      ),
    ).toBe(true);
    expect(point.blobs[13]).toBe("analytics.pages");
    expect(point.blobs[16]).toBe("analytics.pages");
    expect(point.doubles[3]).toBe(2);
    expect(point.doubles[5]).toBe(310);
    expect(point.doubles[8]).toBeGreaterThanOrEqual(0);
    expect(details.resources.d1Settled).toBe(1);
    expect(v2CoverageFlag(point.doubles[18], "d1ApiWall")).toBe("complete");
  });
  it("preserves failed and unavailable meta instead of interpreting zero as measured", async () => {
    const f = setup();
    const statement = {
      all: vi
        .fn()
        .mockResolvedValueOnce(rows(0, 0.25))
        .mockResolvedValueOnce({ results: [], meta: {} })
        .mockRejectedValueOnce(new Error("CANARY_secret_SQL_error")),
    };
    f.env.DB = { prepare: vi.fn(() => statement) } as unknown as D1Database;
    const w = instrumentEnv(f.env, f.logger);
    const action = async () => {
      await w.DB.prepare("SELECT 1").all();
      await w.DB.prepare("SELECT 2").all();
      await expect(w.DB.prepare("SELECT 3").all()).rejects.toThrow();
    };
    await runWithInvocationLogger(f.logger, () =>
      runWithQueryIdentity(
        { id: registeredProviderQuery("overview"), variant: "unknown" },
        action,
      ),
    );
    const point = await f.emit();
    expect(point.blobs[5]).toBe("failure");
    expect(v2CoverageFlag(point.doubles[18], "d1RowsRead")).toBe("partial");
    expect(v2CoverageFlag(point.doubles[18], "d1SqlEngine")).toBe("partial");
    expect(JSON.parse(point.blobs[18]).queries[0].failed).toBe(1);
    expect(JSON.stringify(point)).not.toContain("CANARY");
  });
  it("keeps unregistered dynamic tag in unknown_d1 and does not persist it", async () => {
    const f = setup();
    const statement = { run: vi.fn(async () => rows(4, 0.2)) };
    f.env.DB = { prepare: vi.fn(() => statement) } as unknown as D1Database;
    const w = instrumentEnv(f.env, f.logger);
    await runWithInvocationLogger(f.logger, () =>
      runWithQueryIdentity(
        { id: "CANARY_UNTRUSTED_QUERY_ID", variant: "rollup" as const },
        () => w.DB.prepare("SELECT 1").run(),
      ),
    );
    const point = await f.emit();
    expect(point.blobs[13]).toBe("unknown_d1");
    expect(v2BooleanFlag(point.doubles[18], "queryAttributionComplete")).toBe(
      false,
    );
    expect(JSON.stringify(point)).not.toContain("CANARY");
  });
});

describe("v2 statements named by their tag", () => {
  const database = () => {
    const statement = {
      bind: () => statement,
      first: vi.fn(async () => null),
      all: vi.fn(async () => rows(4, 0.2)),
    };
    return {
      prepare: vi.fn(() => statement),
      batch: vi.fn(async (statements: unknown[]) =>
        statements.map(() => rows(1, 0.1)),
      ),
    } as unknown as D1Database;
  };
  const names = (point: { blobs: string[] }) =>
    JSON.parse(point.blobs[18]!).queries.map((q: { id: string }) => q.id);

  it("takes a listed tag, in a batch too, and no other", async () => {
    const f = setup();
    f.env.DB = database();
    const db = createDatabaseRuntime(instrumentEnv(f.env, f.logger).DB);
    await runWithInvocationLogger(f.logger, async () => {
      await db.first({ sql: "SELECT 1", tag: "mcp.sites.first" });
      await db.batch([{ sql: "SELECT 2", tag: "dashboards.insert" }]);
      await db.first({ sql: "SELECT 3", tag: "CANARY_TAG" });
      await db.first({ sql: "SELECT 4", tag: "analytics.pages" });
      await db.first({ sql: "SELECT 5" });
    });
    const point = await f.emit();
    expect(names(point).sort()).toEqual([
      "dashboards.insert",
      "mcp.sites.first",
      "unknown_d1",
    ]);
    expect(JSON.parse(point.blobs[18]!).coverage.unknownStatements).toBe(3);
    expect(JSON.stringify(point)).not.toContain("CANARY");
  });

  it("keeps the name of the report that a statement belongs to", async () => {
    const f = setup();
    f.env.DB = database();
    const db = createDatabaseRuntime(instrumentEnv(f.env, f.logger).DB);
    await runWithInvocationLogger(f.logger, () =>
      runWithQueryIdentity(
        { id: registeredProviderQuery("pages"), variant: "raw.filtered" },
        () => db.all({ sql: "SELECT 1", tag: "mcp.sites.first" }),
      ),
    );
    expect(names(await f.emit())).toEqual(["analytics.pages"]);
  });

  it("lists only tags that exist in the named source", () => {
    const sources = (path: string): string =>
      statSync(path).isDirectory()
        ? readdirSync(path)
            .filter((name) => !name.includes("test"))
            .map((name) => sources(`${path}/${name}`))
            .join("\n")
        : readFileSync(path, "utf8");
    const missing = [...QUERY_REGISTRY.values()].filter(
      ({ id, ownerModule }) =>
        preparedQueryIdentity(id).id === id &&
        !sources(ownerModule).includes(`"${id}"`),
    );
    expect(missing.map(({ id }) => id)).toEqual([]);
  });
});

describe("v2 concurrent and batch attribution", () => {
  it("isolates overlapping asynchronous query identities and loggers", async () => {
    const a = setup();
    const b = setup();
    a.env.DB = {
      prepare: () => ({
        all: async () => {
          await new Promise((done) => setTimeout(done, 8));
          return rows(15, 1.5);
        },
      }),
    } as unknown as D1Database;
    b.env.DB = {
      prepare: () => ({ all: async () => rows(200, 4.5) }),
    } as unknown as D1Database;
    const aw = instrumentEnv(a.env, a.logger);
    const bw = instrumentEnv(b.env, b.logger);
    await Promise.all([
      runWithInvocationLogger(a.logger, () =>
        runWithQueryIdentity(
          { id: registeredProviderQuery("overview"), variant: "raw.filtered" },
          () => aw.DB.prepare("SELECT secret FROM a").all(),
        ),
      ),
      runWithInvocationLogger(b.logger, () =>
        runWithQueryIdentity(
          { id: registeredProviderQuery("pages"), variant: "raw.unfiltered" },
          () => bw.DB.prepare("SELECT secret FROM b").all(),
        ),
      ),
    ]);
    const ap = await a.emit();
    const bp = await b.emit();
    expect(ap.blobs[13]).toBe("analytics.overview");
    expect(bp.blobs[13]).toBe("analytics.pages");
    expect(ap.doubles[5]).toBe(15);
    expect(bp.doubles[5]).toBe(200);
  });

  it("retains static query identity when prepared in one scope and executed in another", async () => {
    const f = setup();
    f.env.DB = {
      prepare: vi.fn(() => ({ all: vi.fn(async () => rows(31, 2.5)) })),
    } as unknown as D1Database;
    const w = instrumentEnv(f.env, f.logger);
    const prepared = runWithInvocationLogger(f.logger, () =>
      runWithQueryIdentity(
        { id: registeredProviderQuery("pages"), variant: "raw.unfiltered" },
        () => w.DB.prepare("SELECT safe_template WHERE secret_key = ?"),
      ),
    );
    await prepared.all();
    const point = await f.emit();
    expect(point.blobs[13]).toBe("analytics.pages");
    expect(point.blobs[14]).toBe("raw.unfiltered");
    expect(point.doubles[5]).toBe(31);
    expect(v2BooleanFlag(point.doubles[18], "queryAttributionComplete")).toBe(
      false,
    );
    // A provider-family ID is not evidence of a concrete SQL template.
    expect(JSON.parse(point.blobs[18]).coverage.queryGranularity).toBe(
      "provider-family",
    );
  });

  it("counts missing Batch slots as attempted but not as measured success", async () => {
    const f = setup();
    const db = {
      prepare: vi.fn(() => ({
        bind() {
          return this;
        },
      })),
      // D1 can return a malformed/missing batch slot; null is not a measured result.
      batch: vi.fn(async () => [rows(11, 0.4), null]),
    };
    f.env.DB = db as unknown as D1Database;
    const w = instrumentEnv(f.env, f.logger);
    await runWithInvocationLogger(f.logger, () =>
      runWithQueryIdentity(
        { id: registeredProviderQuery("overview"), variant: "unknown" },
        () => w.DB.batch([w.DB.prepare("SELECT 1"), w.DB.prepare("SELECT 2")]),
      ),
    );
    const p = await f.emit();
    expect(p.doubles[3]).toBe(2);
    expect(p.doubles[5]).toBe(11);
    expect(v2CoverageFlag(p.doubles[18], "d1RowsRead")).toBe("partial");
    expect(JSON.parse(p.blobs[18]).queries[0].count).toBe(2);
    expect(JSON.parse(p.blobs[18]).queries[0].coverage.rowsRead).toBe(
      "partial",
    );
  });
});

describe("review R1 F1: real D1 proxy preserves each statement's Filter Shape", () => {
  const shape = (kind: "and" | "or") =>
    safeFilterShape({
      version: 1,
      root: {
        kind,
        children: [
          {
            kind: "condition",
            target: { kind: "field", field: "geo.country" as never },
            operator: "eq",
            value: "CANARY_PRIVATE_A",
          },
          {
            kind: "condition",
            target: { kind: "field", field: "session.durationMS" as never },
            operator: "gte",
            value: 1,
          },
        ],
      },
    });

  it("keeps prepared Batch statements with the same ID/Variant but distinct shapes separate", async () => {
    const f = setup();
    const and = shape("and"),
      or = shape("or");
    f.env.DB = {
      prepare: vi.fn(() => ({
        bind() {
          return this;
        },
      })),
      batch: vi.fn(async () => [rows(2, 1), rows(99_000, 70)]),
    } as unknown as D1Database;
    const w = instrumentEnv(f.env, f.logger);
    const prepare = (filter: typeof and) =>
      runWithQueryIdentity(
        { id: registeredProviderQuery("overview"), variant: "raw.filtered" },
        () => {
          setCurrentQueryFilterShape(filter);
          return w.DB.prepare("SELECT 1 WHERE key = ?").bind(
            "CANARY_PRIVATE_TOKEN",
          );
        },
      );
    const a = prepare(and);
    const b = prepare(or);
    await runWithInvocationLogger(f.logger, () => w.DB.batch([a, b]));
    const point = await f.emit();
    const details = JSON.parse(point.blobs[18]);
    expect(details.queries).toHaveLength(2);
    expect(details.queries).toContainEqual(
      expect.objectContaining({
        filterShape: and.code,
        rowsRead: 2,
        sqlEngineMs: 1,
      }),
    );
    expect(details.queries).toContainEqual(
      expect.objectContaining({
        filterShape: or.code,
        rowsRead: 99_000,
        sqlEngineMs: 70,
      }),
    );
    expect(point.blobs[15]).toBe(or.code);
    expect(point.blobs[13]).toBe("analytics.overview");
    expect(point.doubles[15]).toBe(99_000);
    expect(JSON.stringify(point)).not.toContain("CANARY_PRIVATE");
  });

  it("isolates overlapping query scopes with the same ID and different safe shapes", async () => {
    const f = setup();
    const and = shape("and"),
      or = shape("or");
    f.env.DB = {
      prepare: vi.fn((sql: string) => ({
        all: async () => {
          if (sql === "SLOW") await new Promise((done) => setTimeout(done, 7));
          return sql === "SLOW" ? rows(9000, 30) : rows(3, 1);
        },
      })),
    } as unknown as D1Database;
    const w = instrumentEnv(f.env, f.logger);
    const execute = (sql: string, filter: typeof and) =>
      runWithInvocationLogger(f.logger, () =>
        runWithQueryIdentity(
          { id: registeredProviderQuery("overview"), variant: "raw.filtered" },
          () => {
            setCurrentQueryFilterShape(filter);
            return w.DB.prepare(sql).all();
          },
        ),
      );
    await Promise.all([execute("SLOW", or), execute("FAST", and)]);
    const point = await f.emit();
    const details = JSON.parse(point.blobs[18]);
    expect(details.queries).toHaveLength(2);
    expect(details.queries).toContainEqual(
      expect.objectContaining({
        filterShape: or.code,
        rowsRead: 9000,
      }),
    );
    expect(details.queries).toContainEqual(
      expect.objectContaining({
        filterShape: and.code,
        rowsRead: 3,
      }),
    );
    expect(point.blobs[15]).toBe(or.code);
  });
});

describe("v2 dimension batch decisions", () => {
  it("preserves batch outcomes without adding fictitious SQL costs", () => {
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
    });
    const collector = new HotspotCollector();
    const invocation = logger.snapshot();
    const before = encodeInvocationMetricsPointV2(
      invocation,
      collector.snapshot(),
    );
    expect(JSON.parse(before.blobs[18]).dimensionBatch).toBeUndefined();
    collector.recordDimensionBatch("merged2", 2);
    collector.recordDimensionBatch("merged3", 3);
    collector.recordDimensionBatch("merged4", 4);
    collector.recordDimensionBatch("queryFallback", 3);
    collector.recordDimensionBatch("singleton");
    collector.recordDimensionBatch("unfiltered");
    collector.recordDimensionBatch("pageLimit", 0);
    collector.recordDimensionBatch("CANARY_private_filter" as never);
    const snapshot = collector.snapshot();
    collector.recordDimensionBatch("merged2", 2);
    const after = encodeInvocationMetricsPointV2(invocation, snapshot);
    expect(after.doubles.slice(0, 18)).toEqual(before.doubles.slice(0, 18));
    expect(JSON.parse(after.blobs[18]).dimensionBatch).toEqual({
      merged2: { events: 1, items: 2 },
      merged3: { events: 1, items: 3 },
      merged4: { events: 1, items: 4 },
      queryFallback: { events: 1, items: 3 },
      singleton: { events: 1, items: 1 },
      unfiltered: { events: 1, items: 1 },
    });
    expect(JSON.stringify(after)).not.toContain("CANARY");
    expect(
      new TextEncoder().encode(after.blobs[18]).byteLength,
    ).toBeLessThanOrEqual(4096);
  });
});
describe("v2 conversion batch decisions", () => {
  it("records group sizes, fallback reasons and funnel sizes only", () => {
    const invocation = createInvocationLogger({
      source: "worker",
      trigger: "request",
    }).snapshot();
    const collector = new HotspotCollector();
    const before = encodeInvocationMetricsPointV2(
      invocation,
      collector.snapshot(),
    );
    expect(JSON.parse(before.blobs[18])).not.toHaveProperty("conversionBatch");
    expect(JSON.parse(before.blobs[18])).not.toHaveProperty("funnelSteps");
    collector.recordConversionBatch("merged3", 3);
    collector.recordConversionBatch("budgetFallback", 2);
    collector.recordConversionBatch("stepLimit");
    collector.recordConversionBatch("merged4", 5);
    collector.recordConversionBatch("CANARY_goal" as never);
    for (const steps of [3, 7, 0, 2.5]) collector.recordFunnelSteps(steps);
    const after = encodeInvocationMetricsPointV2(
      invocation,
      collector.snapshot(),
    );
    expect(after.doubles).toEqual(before.doubles);
    expect(after.blobs).toHaveLength(20);
    expect(JSON.parse(after.blobs[18])).toMatchObject({
      conversionBatch: {
        merged3: { events: 1, items: 3 },
        budgetFallback: { events: 1, items: 2 },
        stepLimit: { events: 1, items: 1 },
      },
      funnelSteps: { funnels: 2, steps: 10, maxSteps: 7 },
    });
    expect(JSON.stringify(after)).not.toContain("CANARY");
  });
});
describe("v2 site metadata outcomes", () => {
  it("records a closed reason and whether it came from the cache", () => {
    const invocation = createInvocationLogger({
      source: "worker",
      trigger: "request",
    }).snapshot();
    const collector = new HotspotCollector();
    collector.recordSiteMeta("CANARY.example.com" as never, false);
    expect(collector.snapshot()).not.toHaveProperty("siteMeta");
    collector.recordSiteMeta("blocked", true);
    const point = encodeInvocationMetricsPointV2(
      invocation,
      collector.snapshot(),
    );
    expect(point.blobs).toHaveLength(20);
    expect(JSON.parse(point.blobs[18])).toMatchObject({
      siteMeta: { outcome: "blocked", cached: true },
    });
  });
});
describe("v2 answering D1 databases", () => {
  it("sums the calls by region and by primary or replica", () => {
    const collector = new HotspotCollector();
    const call = { statements: 1, apiWallMs: 20, sqlEngineMs: 5 };
    // A local D1 reports neither.
    collector.recordServedBy(undefined, undefined, call);
    expect(collector.snapshot()).not.toHaveProperty("d1Served");
    collector.recordServedBy("APAC", false, call);
    collector.recordServedBy("APAC", false, { ...call, statements: 2 });
    collector.recordServedBy("WNAM", true, { ...call, apiWallMs: 180 });
    collector.recordServedBy("CANARY", false, call);
    const point = encodeInvocationMetricsPointV2(
      createInvocationLogger({
        source: "worker",
        trigger: "request",
      }).snapshot(),
      collector.snapshot(),
    );
    const once = { replica: true, calls: 1, ...call };
    expect(JSON.parse(point.blobs[18]).d1Served).toEqual([
      {
        region: "APAC",
        replica: true,
        calls: 2,
        statements: 3,
        apiWallMs: 40,
        sqlEngineMs: 10,
      },
      { ...once, region: "WNAM", replica: false, apiWallMs: 180 },
      { ...once, region: "other" },
    ]);
  });
});
describe("v2 bounded Hot/Scan Query ranking", () => {
  it("retains a different slowest and largest-scan ID", () => {
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
    });
    logger.setPerformance({
      d1Statements: 2,
      d1RowsRead: 510,
      d1RowsReadCoverage: "complete",
      d1SqlDurationMs: 14,
      d1SqlDurationCoverage: "complete",
    });
    const c = new HotspotCollector();
    c.record({
      identity: { id: "analytics.overview", variant: "raw.filtered" },
      apiWallMs: 90,
      rowsRead: 10,
      sqlEngineMs: 12,
    });
    c.record({
      identity: { id: "analytics.pages", variant: "raw.unfiltered" },
      apiWallMs: 5,
      rowsRead: 500,
      sqlEngineMs: 2,
    });
    const point = encodeInvocationMetricsPointV2(
      logger.snapshot(),
      c.snapshot(),
    );
    expect(point.blobs[13]).toBe("analytics.overview");
    expect(point.blobs[16]).toBe("analytics.pages");
    expect(point.doubles[13]).toBe(90);
    expect(point.doubles[15]).toBe(10);
    expect(point.doubles[16]).toBe(500);
    expect(point.doubles[18]).toBeLessThan(2 ** 30);
  });

  /** The name, the largest scan and all queries of a call that sent these. */
  function ranked(
    sent: readonly {
      id: string;
      wall?: number;
      rows?: number;
      engine?: number;
    }[],
  ) {
    const collector = new HotspotCollector();
    for (const { id, wall, rows, engine } of sent)
      collector.record({
        identity: {
          id,
          variant: id === "unknown_d1" ? "unknown" : "raw.unfiltered",
        },
        ...(wall === undefined ? { batchSharedWall: true } : {}),
        apiWallMs: wall,
        rowsRead: rows,
        sqlEngineMs: engine,
      });
    const { blobs } = encodeInvocationMetricsPointV2(
      createInvocationLogger({
        source: "worker",
        trigger: "request",
      }).snapshot(),
      collector.snapshot(),
    );
    const details = JSON.parse(blobs[18]!);
    return {
      hot: blobs[13],
      scan: blobs[16],
      basis: details.hotBasis,
      names: details.queries.map((query: { id: string }) => query.id),
    };
  }
  const access = [
    { id: "auth.api_keys.lookup_by_prefix", wall: 60, rows: 1 },
    { id: "oauth.v2.resolve", wall: 70, rows: 40 },
    // A single row comes without a count of the rows read.
    { id: "mcp.sites.first", wall: 80 },
  ];

  it("names a call after its report, then what it reads, then its checks", () => {
    const saved = { id: "api-v1.saved_filters.first", wall: 55 };
    const report = { id: "analytics.pages", wall: 40, rows: 20 };
    expect(ranked([...access, saved, report])).toEqual({
      hot: "analytics.pages",
      scan: "analytics.pages",
      basis: "apiWall",
      names: [
        "analytics.pages",
        "api-v1.saved_filters.first",
        "mcp.sites.first",
        "oauth.v2.resolve",
        "auth.api_keys.lookup_by_prefix",
      ],
    });
    expect(ranked([...access, saved]).hot).toBe("api-v1.saved_filters.first");
    expect(ranked(access)).toMatchObject({ hot: "mcp.sites.first", scan: "" });
  });

  it("never hides an unnamed query behind a report", () => {
    expect(
      ranked([
        { id: "analytics.pages", wall: 40, rows: 20 },
        { id: "unknown_d1", wall: 90, rows: 900 },
      ]),
    ).toMatchObject({ hot: "unknown_d1", scan: "unknown_d1" });
  });

  it("compares the reports of a batch beside checks that were timed", () => {
    expect(
      ranked([
        ...access,
        { id: "analytics.pages", rows: 20, engine: 2 },
        { id: "analytics.referrers", rows: 10, engine: 5 },
      ]),
    ).toMatchObject({
      hot: "analytics.referrers",
      scan: "analytics.pages",
      basis: "sqlEngine",
    });
  });
});
