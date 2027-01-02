import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { afterAll, describe, expect, it, vi } from "vitest";

import { startOfZonedInterval } from "@/lib/analytics/time-zone";
import { normalizeInvocationView } from "@/lib/edge/admin/observability/invocation-metrics-model";
import { buildInvocationStatements } from "@/lib/edge/admin/observability/invocation-metrics-sql";
import { handleRequestObservationAdmin } from "@/lib/edge/admin/observability/request-observation";
import { dimensionTabsFor } from "@/lib/edge/admin/observability/request-observation-model";
import {
  INVOCATION_V2_BLOBS,
  INVOCATION_V2_DOUBLES,
  setV2BooleanFlag,
  setV2CoverageFlag,
  V2_COVERAGE_SHIFT,
  V2_FLAG,
} from "@/lib/edge/analytics-engine/invocation-schema-v2";
import { QUERY_REGISTRY } from "@/lib/edge/analytics-engine/query-registry";
import {
  REQUEST_ANALYTICS_BLOBS,
  REQUEST_ANALYTICS_DOUBLES,
  REQUEST_ANALYTICS_FLAGS,
} from "@/lib/edge/analytics-engine/request-schema";

import {
  canRun,
  load,
  removeTemporaryDirectories,
  runtimeFile,
  temporaryDirectory,
  until as untilOr,
} from "./support";

vi.mock("@/lib/edge/admin/auth", () => ({
  requireActor: async () => ({ user: { id: "admin" }, isAdmin: true }),
}));

const MB = 2 ** 20;
const [QUERY_ID = ""] = QUERY_REGISTRY.keys();
const NOW = Date.UTC(2027, 0, 3, 12);
const DAY = 86_400_000;
const LEVEL = {
  name: "test",
  bytes: 64 * MB,
  days: { requests: 7, invocations: 14, runtime: 30 },
};

const until = (check: () => boolean | Promise<boolean>) =>
  untilOr(check, "the service is ready");

type Row = Record<string, any>;
type Point = { indexes?: string[]; blobs: string[]; doubles: number[] };

afterAll(removeTemporaryDirectories);

const schema = () => load("observability-schema.mjs") as Promise<Row>;
const service = () => load("observability.mjs") as Promise<Row>;
const queries = () => load("observability-queries.mjs") as Promise<Row>;

function invocation(values: Row = {}): Point {
  const flags = Object.entries(values.flags ?? { handlerPresent: true }).reduce(
    (all, [name, value]) =>
      name in V2_FLAG
        ? setV2BooleanFlag(all, name as keyof typeof V2_FLAG, Boolean(value))
        : setV2CoverageFlag(
            all,
            name as keyof typeof V2_COVERAGE_SHIFT,
            value as "complete",
          ),
    0,
  );
  const all: Row = {
    source: "worker",
    trigger: "request",
    routeKey: "api:/collect",
    resultClass: "ok",
    appVersion: "0.8.0",
    safeDetailsJson: "{}",
    validityCoverageFlags: flags,
    schemaVersion: 2,
    ...values,
  };
  return {
    indexes: ["x"],
    blobs: INVOCATION_V2_BLOBS.map((name) => all[name] ?? ""),
    doubles: INVOCATION_V2_DOUBLES.map((name) => all[name] ?? 0),
  };
}

function request(values: Row = {}): Point {
  const all: Row = {
    kind: "pageview",
    category: "normal",
    traceId: "trace",
    metadataJson: "{}",
    receivedAt: NOW,
    edgeLatencyMs: 5,
    flags: REQUEST_ANALYTICS_FLAGS.edgeLatencyPresent,
    schemaVersion: 2,
    ...values,
  };
  return {
    indexes: [all.siteId ?? "site"],
    blobs: REQUEST_ANALYTICS_BLOBS.map((name) => all[name] ?? ""),
    doubles: REQUEST_ANALYTICS_DOUBLES.map((name) => all[name] ?? 0),
  };
}

async function open(options: Row = {}) {
  const { openStore } = await service();
  const { rowOf } = await schema();
  const directory = options.directory ?? temporaryDirectory();
  const clock = { now: NOW };
  const store = openStore({
    directory,
    level: LEVEL,
    minFree: 0,
    now: () => clock.now,
    ...options,
  });
  return {
    store,
    clock,
    directory,
    add(dataset: string, at: number, point: Point, kind = "ordinary") {
      store.push(dataset, at, rowOf(dataset, point), kind, 100);
    },
    async ask(dataset: string, name: string, input: unknown) {
      const { answer, planFor } = await queries();
      const damaged: string[] = [];
      const rows: Row[] = answer(
        planFor({ dataset, name, input }),
        store
          .files()
          .filter((file: Row) => file.dataset === dataset)
          .map((file: Row) => ({
            file: path.join(directory, file.name),
            day: file.day,
          })),
        (file: string) => damaged.push(path.basename(file)),
      );
      return { rows, damaged };
    },
  };
}
const commitAll = (store: Row) => {
  while (store.commit());
};

describe("names shared with the application", () => {
  it("are those of its data points, in the same order", async () => {
    const own = await schema();
    expect(own.REQUEST_BLOBS).toEqual([...REQUEST_ANALYTICS_BLOBS]);
    expect(own.REQUEST_DOUBLES).toEqual([...REQUEST_ANALYTICS_DOUBLES]);
    expect(own.INVOCATION_BLOBS).toEqual([...INVOCATION_V2_BLOBS]);
    expect(own.INVOCATION_DOUBLES).toEqual([...INVOCATION_V2_DOUBLES]);
  });

  it("have the flags at the places that the questions use", () => {
    expect(REQUEST_ANALYTICS_FLAGS).toMatchObject({
      dispositionBlocked: 128,
      botScorePresent: 8,
      coordinatePresent: 4,
      edgeLatencyPresent: 2,
    });
    expect(V2_FLAG).toMatchObject({
      handlerPresent: 0,
      hotQueryPresent: 4,
      scanQueryPresent: 5,
      hotQueryApiWallPresent: 9,
    });
    expect(V2_COVERAGE_SHIFT).toMatchObject({
      d1RowsRead: 10,
      d1RowsWritten: 12,
      d1SqlEngine: 14,
      d1ApiWall: 18,
      doSqlRowsRead: 20,
      hotQueryEngine: 22,
      scanQueryRowsRead: 26,
      doFetchWall: 28,
    });
  });

  it("leave out what a row must not keep", async () => {
    const { rowOf, TABLES } = await schema();
    const row = rowOf(
      "requests",
      request({
        origin: "https://me:secret@example.com/a?token=1",
        metadataJson: JSON.stringify({
          requestUrl: "https://stats.example/collect?d=private#x",
          referer: "https://example.com/page?session=1",
          requestMethod: "POST",
          unknown: "something new",
          tlsVersion: "",
          eventName: "signup",
        }),
      }),
    );
    const at = (name: string) =>
      row[Object.keys(TABLES.requests).indexOf(name)];
    expect(at("origin")).toBe("https://example.com/a");
    expect(JSON.parse(at("metadataJson"))).toEqual({
      requestUrl: "https://stats.example/collect",
      referer: "https://example.com/page",
      eventName: "signup",
    });
    expect(at("country")).toBeNull();
    const old = invocation({ schemaVersion: 1 });
    expect(rowOf("invocations", old)).toBeNull();
    expect(rowOf("requests", { blobs: "x" })).toBeNull();
  });
});

describe("details of an invocation", () => {
  it("are packed and come back as they were", async () => {
    const { pack, unpack } = await schema();
    const long = JSON.stringify({
      v: 2,
      phases: [{ id: "route.handler", count: 1, wallMs: 4, text: "统计" }],
      resources: { externalFetches: 0, kvOps: 0, doSqlRowsWritten: null },
      more: "x".repeat(300),
    });
    expect(pack(long).length).toBeLessThan(long.length / 2);
    expect(unpack(pack(long))).toBe(long);
    expect(unpack(pack("{}"))).toBe("{}");
    expect(unpack(null)).toBe("");
  });
});

describe("settings", () => {
  it("keep little unless something else is set, and off always wins", async () => {
    const { observabilityLevel } = await schema();
    expect(observabilityLevel({}).name).toBe("light");
    expect(
      observabilityLevel({ INSIGHTFLARE_OBSERVABILITY: "detailed" }).bytes,
    ).toBe(4_096 * MB);
    expect(
      observabilityLevel({ INSIGHTFLARE_OBSERVABILITY: "off" }),
    ).toBeNull();
    expect(
      observabilityLevel({
        INSIGHTFLARE_OBSERVABILITY: "standard",
        INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED: "1",
      }),
    ).toBeNull();
    expect(() =>
      observabilityLevel({ INSIGHTFLARE_OBSERVABILITY: "some" }),
    ).toThrow("must be off, light");
  });
});

describe("percentiles and times", () => {
  it("take a value that is there, like quantileExactWeighted", async () => {
    const { percentile } = await queries();
    const upTo = (n: number) =>
      Float64Array.from({ length: n }, (_, i) => i + 1);
    expect(percentile(upTo(0), 0.95)).toBeNull();
    expect(percentile(upTo(1), 0.99)).toBe(1);
    expect(percentile(upTo(2), 0.5)).toBe(1);
    expect(percentile(upTo(3), 0.5)).toBe(2);
    expect(percentile(upTo(20), 0.95)).toBe(19);
    expect(percentile(upTo(21), 0.95)).toBe(20);
    expect(percentile(upTo(100), 0.99)).toBe(99);
    expect(percentile(Float64Array.of(1, 1, 1, 9), 0.75)).toBe(1);
  });

  it("start days and weeks where the application does", async () => {
    const { bucketStart } = await queries();
    for (const zone of [
      "UTC",
      "Asia/Singapore",
      "Asia/Kathmandu",
      "America/New_York",
      "Europe/Berlin",
      "Australia/Lord_Howe",
      "America/Havana",
    ])
      for (const interval of ["hour", "day", "week"] as const)
        for (const start of [
          Date.UTC(2026, 2, 7),
          Date.UTC(2026, 2, 28),
          Date.UTC(2026, 9, 3),
          Date.UTC(2026, 9, 24),
          Date.UTC(2026, 9, 31),
        ])
          for (let at = start; at < start + 3 * DAY; at += 2_700_000)
            expect([
              zone,
              interval,
              at,
              bucketStart(at, interval, zone),
            ]).toEqual([
              zone,
              interval,
              at,
              startOfZonedInterval(at, interval, zone),
            ]);
    // The hour that the clock shows twice is one there, and two with "apart".
    const twice = [5, 6].map((hour) => Date.UTC(2026, 10, 1, hour, 15));
    const starts = (apart: boolean) =>
      twice.map((at) => bucketStart(at, "hour", "America/New_York", apart));
    expect(new Set(starts(false)).size).toBe(1);
    expect(starts(true)).toEqual(twice.map((at) => at - 900_000));
  });
});

describe.runIf(canRun)("answers", () => {
  const window = (view: string, more: Row = {}) =>
    buildInvocationStatements(
      new URLSearchParams({
        view,
        from: String(NOW - 10 * DAY),
        to: String(NOW),
        ...more,
      }),
      NOW,
    )!;

  it("give the views of the system performance page over several days", async () => {
    const { store, add, ask } = await open();
    const walls: number[] = [];
    for (let i = 0; i < 300; i += 1) {
      const wall = (i * 7_919) % 1_000;
      walls.push(wall);
      add(
        "invocations",
        NOW - 1 - i * 1_800_000,
        invocation({
          routeKey: i % 3 === 0 ? "api:/collect" : "api:/query",
          handlerWallMs: wall,
          invocationWallMs: wall + 1,
          d1Statements: 2,
          d1SqlEngineMs: 1.5,
          hotQueryId: QUERY_ID,
          hotQueryApiWallMs: i,
          resultClass: i % 50 === 0 ? "failure" : "ok",
          primaryErrorCode: i % 50 === 0 ? "d1_operation_failed" : "",
          flags: {
            handlerPresent: true,
            hotQueryPresent: true,
            hotQueryApiWallPresent: true,
            d1SqlEngine: "complete",
          },
        }),
      );
    }
    commitAll(store);
    expect(store.files().length).toBeGreaterThan(5);

    const views: Row = {};
    for (const view of [
      "overview",
      "routes",
      "errors",
      "samples",
      "hotspots",
    ]) {
      const { query, statements } = window(view);
      const results: Row = {};
      for (const { name, limit } of statements)
        results[name] = (await ask("invocations", name, { query, limit })).rows;
      views[view] = normalizeInvocationView(view as "overview", results);
    }
    const sorted = [...walls].sort((a, b) => a - b);
    expect(views.overview.status).toBe("ready");
    expect(views.overview.data.summary).toMatchObject({
      retainedSamples: 300,
      estimatedInvocations: 300,
      maxSampleInterval: 1,
      handlerWeight: 300,
      p50: sorted[149],
      p95: sorted[284],
      p99: sorted[296],
      workerD1Statements: 600,
      weighted: {
        d1SqlEngineMs: { value: 450, coverage: "complete" },
        // SQLite does not count them: that is not the same as none.
        d1RowsRead: { value: null, coverage: "unavailable" },
      },
    });
    expect(
      views.overview.data.trend.reduce(
        (sum: number, { retainedSamples }: Row) => sum + retainedSamples,
        0,
      ),
    ).toBe(300);
    expect(
      views.routes.data.routes.map((row: Row) => [
        row.routeKey,
        row.estimatedInvocations,
      ]),
    ).toEqual([
      ["api:/query", 200],
      ["api:/collect", 100],
    ]);
    expect(
      views.errors.data.errors.reduce(
        (sum: number, { retainedSamples }: Row) => sum + retainedSamples,
        0,
      ),
    ).toBe(6);
    expect(views.samples.data.samples).toHaveLength(100);
    expect(views.samples.data.samples[0].timestamp ?? NOW).toBeGreaterThan(0);
    expect(views.hotspots.data.hotspots["api-hot"][0].weightedValue).toBe(
      walls.reduce((sum, _, i) => sum + (i % 3 === 0 ? 0 : i), 0),
    );
  });

  it("say that there is no data instead of zero", async () => {
    const { ask } = await open();
    const { query, statements } = window("overview");
    const results: Row = {};
    for (const { name, limit } of statements)
      results[name] = (await ask("invocations", name, { query, limit })).rows;
    expect(normalizeInvocationView("overview", results).status).toBe("no_data");
  });

  it("give the questions of the request page", async () => {
    const { store, add, ask } = await open();
    const { dispositionBlocked, coordinatePresent, edgeLatencyPresent } =
      REQUEST_ANALYTICS_FLAGS;
    for (let i = 0; i < 100; i += 1)
      add(
        "requests",
        NOW - 1_000 * i - (i < 50 ? 0 : 3 * DAY),
        request({
          siteId: `site-${i % 4}`,
          traceId: `trace-${String(i).padStart(3, "0")}`,
          country: i % 2 ? "SG" : "DE",
          asn: 64_500 + (i % 3),
          category: i % 10 === 0 ? "bot" : "normal",
          reasons: i % 10 === 0 ? "rule,ua" : "",
          edgeLatencyMs: i,
          latitude: 1.23456,
          flags:
            i % 10 === 0
              ? dispositionBlocked
              : edgeLatencyPresent | coordinatePresent,
        }),
      );
    commitAll(store);
    const range = { from: NOW - 5 * DAY, to: NOW };
    const included = { ...range, source: "included" };
    const [summary] = (await ask("requests", "sourceSummary", included)).rows;
    expect(summary).toMatchObject({
      total: 90,
      normalRequests: 90,
      botRequests: 0,
      affectedSites: 4,
      uniqueAsns: 3,
      uniqueCountries: 2,
      latencySampleWeight: 90,
      p50LatencyMs: 49,
      p99LatencyMs: 99,
    });
    const trend = await ask("requests", "countByBucket", {
      ...included,
      interval: "day",
      timeZone: "Asia/Singapore",
      includeLatency: true,
    });
    expect(
      trend.rows.map(({ timestampMs, count }) => [timestampMs, count]),
    ).toEqual([
      [Date.UTC(2026, 11, 30, 16), 45],
      [Date.UTC(2027, 0, 2, 16), 45],
    ]);
    const place = { ...included, dimension: "country" };
    expect((await ask("requests", "networkDimension", place)).rows).toEqual([
      { label: "SG", count: 50, botCount: 0, maxSampleInterval: 1 },
      { label: "DE", count: 40, botCount: 0, maxSampleInterval: 1 },
    ]);
    expect((await ask("requests", "reasonSummary", range)).rows).toEqual([
      { reasons: "rule,ua", weight: 10, maxSampleInterval: 1 },
    ]);
    const points = { ...included, limit: 500 };
    expect((await ask("requests", "mapPoints", points)).rows[0].latitude).toBe(
      1.235,
    );

    // Pages, one after the other, across the two days.
    const seen: string[] = [];
    let cursor: unknown = null;
    for (let page = 0; page < 10; page += 1) {
      const { rows } = await ask("requests", "list", {
        ...included,
        limit: 20,
        cursor,
      });
      if (rows.length === 0) break;
      seen.push(...rows.map(({ traceId }) => traceId));
      cursor = rows.at(-1);
    }
    expect(seen).toHaveLength(90);
    expect(new Set(seen).size).toBe(90);
    const detail = await ask("requests", "detail", {
      since: range.from,
      traceId: "trace-051",
      rayId: "",
    });
    expect(detail.rows).toHaveLength(1);
    expect(detail.rows[0]).toMatchObject({
      traceId: "trace-051",
      timestamp: "2026-12-31 11:59:09",
      disposition: "included",
    });
  });

  it("put the parts of one day together before they end a page", async () => {
    const { add, ask, store } = await open({
      level: { ...LEVEL, bytes: MB / 2 },
    });
    // Random and long, so that each round fills a part. All in two seconds.
    const all: string[] = [];
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 60; i += 1) {
        const traceId = randomBytes(8).toString("hex");
        all.push(traceId);
        add(
          "requests",
          NOW - (i % 2) * 1_000,
          request({ traceId, userAgent: randomBytes(250).toString("hex") }),
        );
      }
      commitAll(store);
    }
    expect(store.files().length).toBeGreaterThan(1);
    const seen: string[] = [];
    let cursor: unknown = null;
    for (;;) {
      const { rows } = await ask("requests", "list", {
        from: NOW - DAY,
        to: NOW + 1_000,
        source: "included",
        limit: 25,
        cursor,
      });
      if (rows.length === 0) break;
      expect(Object.keys(rows[0]!).filter((n) => n.startsWith("sort"))).toEqual(
        [],
      );
      seen.push(...rows.map(({ traceId }) => traceId));
      cursor = rows.at(-1);
    }
    expect([...seen].sort()).toEqual([...all].sort());
  });

  it("give the worst minute of the server, also in longer steps", async () => {
    const { ask, store } = await open();
    const { RUNTIME_COLUMNS } = await schema();
    const minute = (at: number, values: Row) =>
      store.push(
        "runtime",
        at,
        Object.keys(RUNTIME_COLUMNS).map((name) => values[name] ?? null),
        "ordinary",
        100,
      );
    minute(NOW - 180_000, {
      intervalMs: 60_000,
      processors: 2,
      workerdCpuMs: 90_000,
      databaseCpuMs: 30_000,
      workerdMemoryBytes: 900,
      databaseMemoryBytes: 100,
    });
    minute(NOW - 120_000, {
      intervalMs: 60_000,
      processors: 2,
      workerdCpuMs: 0,
      workerdMemoryBytes: 100,
      databaseMemoryBytes: 900,
    });
    minute(NOW - 60_000, { intervalMs: 60_000 });
    minute(NOW - 240_000, {
      intervalMs: 60_000,
      processors: 0.5,
      observabilityCpuMs: 15_000,
    });
    commitAll(store);
    const series = async (limit: number) =>
      (
        await ask("runtime", "series", {
          from: NOW - 3_600_000,
          to: NOW,
          limit,
        })
      ).rows.map((row) => [row.cpuShareMax, row.processesMemoryBytes]);
    expect(await series(1)).toEqual([[1, 1_000]]);
    expect(await series(60)).toEqual([
      [0.5, null],
      [1, 1_000],
      [0, 1_000],
      [null, null],
    ]);
  });

  it("answer everything that the request page asks for", async () => {
    vi.stubEnv("VITE_LOCAL_OBSERVABILITY", "1");
    vi.useFakeTimers({ now: NOW + 1_000, toFake: ["Date"] });
    try {
      const { add, ask, store } = await open();
      for (let i = 0; i < 30; i += 1)
        add(
          "requests",
          NOW - 1_000 * i,
          request({
            siteId: "site-1",
            traceId: `trace-${String(i).padStart(3, "0")}`,
            hostname: "example.test",
            country: "SG",
            flags: i % 3 ? 0 : REQUEST_ANALYTICS_FLAGS.dispositionBlocked,
          }),
        );
      commitAll(store);
      const failures: string[] = [];
      const statement = {
        bind: () => statement,
        first: async () => null,
        all: async () => ({ results: [] }),
      };
      const env = {
        MAIN_SECRET: "secret",
        DB: { prepare: () => statement },
        INVOCATION_METRICS: {
          async readLocalStore(_path: string, init: RequestInit) {
            try {
              const { dataset, name, input } = JSON.parse(String(init.body));
              const { rows } = await ask(dataset, name, input);
              return new Response(
                rows.map((row) => JSON.stringify(row)).join("\n"),
              );
            } catch (error) {
              failures.push(String(error));
              return new Response("", { status: 400 });
            }
          },
        },
      };
      const get = async (search: Record<string, string>) => {
        const url = new URL("https://app.test/request-observation");
        url.search = String(
          new URLSearchParams({
            from: String(NOW - DAY),
            to: String(NOW + 1_000),
            ...search,
          }),
        );
        const response = await handleRequestObservationAdmin(
          new Request(url),
          env as never,
          url,
        );
        expect([search, response.status]).toEqual([search, 200]);
        return (await response.json()) as Row;
      };
      const page = await get({});
      expect(page.overview).toMatchObject({
        includedRequests: 20,
        blockedRequests: 10,
      });
      for (const source of ["included", "blocked"] as const)
        for (const group of [
          "detection",
          "target",
          "network",
          "client",
        ] as const)
          for (const tab of dimensionTabsFor(source, group)) {
            const { dimension } = await get({
              dimensionGroup: group,
              dimensionTab: tab,
              dimensionSource: source,
            });
            expect(dimension.tab).toBe(tab);
            if (tab === "site")
              expect(dimension.rows[0].count).toBe(
                source === "included" ? 20 : 10,
              );
          }
      expect(failures).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  it("refuse what they do not know", async () => {
    const { ask } = await open();
    const range = { from: 0, to: NOW, source: "included" };
    for (const [dataset, name, input] of [
      ["requests", "toString", {}],
      ["constructor", "list", {}],
      ["requests", "dimension", { ...range, tab: "1) --" }],
      ["requests", "sourceSummary", { ...range, source: "x' OR 1" }],
      ["requests", "mapPoints", { ...range, limit: "5; DROP" }],
      ["invocations", "summary", {}],
    ] as const)
      await expect(ask(dataset, name, input)).rejects.toThrow(
        /no such question|not valid|missing/,
      );
  });
});

describe.runIf(canRun)("files", () => {
  it("drop ordinary data points before errors, and count them", async () => {
    const { store, add } = await open();
    for (let i = 0; i < 20_010; i += 1) add("invocations", NOW, invocation());
    for (let i = 0; i < 5; i += 1)
      add("invocations", NOW, invocation(), "errors");
    expect(store.dropped).toEqual({ ordinary: 10, errors: 0 });
    commitAll(store);
    expect(store.state.stored).toBe(20_005);
  });

  it("begin another part when one is full, and delete the oldest first", async () => {
    const level = { ...LEVEL, bytes: 2 * MB };
    const { store, clock, add, ask } = await open({ level });
    // Random, because anything else would be packed into almost nothing.
    const long = { safeDetailsJson: randomBytes(2_000).toString("hex") };
    for (let day = 3; day >= 0; day -= 1) {
      clock.now = NOW - day * DAY;
      for (let round = 0; round < 3; round += 1) {
        for (let i = 0; i < 80; i += 1)
          add("invocations", clock.now, invocation(long));
        commitAll(store);
      }
      store.tidy();
    }
    const files = store.files();
    expect(store.state.bytes).toBeLessThanOrEqual(2 * MB);
    expect(files.at(-1).day).toBe("2027-01-03");
    expect(files.at(-1).part).toBeGreaterThan(1);
    expect(files[0].day > "2026-12-31").toBe(true);
    const { query, statements } = buildInvocationStatements(
      new URLSearchParams({
        view: "overview",
        from: String(NOW - 3_600_000),
        to: String(NOW + 1_000),
      }),
      NOW + 1_000,
    )!;
    const input = { query, limit: statements[0]!.limit };
    const { rows } = await ask("invocations", "summary", input);
    expect(rows[0]!.retainedSamples).toBe(240);
  });

  it("measure yesterday without the log that is about to go", async () => {
    const { store, clock, add } = await open({
      level: { ...LEVEL, bytes: 2 * MB },
    });
    for (let i = 0; i < 500; i += 1) {
      add("invocations", clock.now, invocation());
      store.commit();
    }
    clock.now += DAY;
    store.tidy();
    expect(store.files()).toHaveLength(1);
    expect(store.state.bytes).toBeLessThan(MB);
  });

  it("say that they are paused when only a part could be written", async () => {
    const { store, clock, add, directory } = await open();
    // A directory in the place of the file for the first table.
    mkdirSync(path.join(directory, "requests-2027-01-03-1.sqlite"));
    add("requests", NOW, request());
    add("invocations", NOW, invocation());
    store.commit();
    expect(store.state).toMatchObject({ stored: 1, pause: "write_failed" });
    add("invocations", NOW, invocation());
    expect(store.commit()).toBe(false);
    clock.now += 61_000;
    store.commit();
    expect(store.state).toMatchObject({ stored: 2, pause: null });
  });

  it("keep each table for its own time", async () => {
    const { store, clock, add } = await open();
    clock.now = NOW - 10 * DAY;
    add("invocations", clock.now, invocation());
    add("requests", clock.now, request());
    commitAll(store);
    clock.now = NOW;
    store.tidy();
    expect(store.files().map(({ dataset }: Row) => dataset)).toEqual([
      "invocations",
    ]);
  });

  it("set a damaged day aside and go on with the others", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const directory = temporaryDirectory();
    const before = await open({ directory });
    for (let i = 0; i < 200; i += 1) {
      before.add("invocations", NOW - DAY, invocation());
      before.add("invocations", NOW, invocation());
    }
    commitAll(before.store);
    before.store.close();
    const old = path.join(directory, "invocations-2027-01-02-1.sqlite");
    writeFileSync(old, Buffer.alloc(20_000, 7));
    const now = path.join(directory, "invocations-2027-01-03-1.sqlite");
    truncateSync(now, 9_000);

    const { store, add, ask } = await open({ directory });
    const input = {
      query: {
        window: { effectiveFrom: NOW - 2 * DAY, effectiveTo: NOW + 1 },
        source: "all",
      },
      limit: 1,
    };
    const first = await ask("invocations", "summary", input);
    expect([...first.damaged].sort()).toEqual([
      path.basename(old),
      path.basename(now),
    ]);
    first.damaged.forEach(store.setAside);
    expect(store.damaged()).toHaveLength(2);
    add("invocations", NOW, invocation());
    commitAll(store);
    expect(store.files().map(({ name }: Row) => name)).toEqual([
      "invocations-2027-01-03-2.sqlite",
    ]);
    const second = await ask("invocations", "summary", input);
    expect(second.damaged).toEqual([]);
    expect(second.rows[0]!.retainedSamples).toBe(1);
  });

  it("pause while the volume has little room, and then go on", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { store, clock, add } = await open({ minFree: 2 ** 60 });
    add("invocations", NOW, invocation());
    expect(store.commit()).toBe(false);
    expect(store.state.pause).toBe("low_space");
    expect(store.queued()).toBe(1);
    expect(store.files()).toEqual([]);
    clock.now += 30_000;
    expect(store.commit()).toBe(false);
  });
});

describe.runIf(canRun)("the binding", () => {
  async function bind(answers: () => Promise<Response>) {
    // workerd has these two; the rest is the file as it is.
    const waited: Promise<unknown>[] = [];
    vi.stubGlobal("workersForTest", {
      waitUntil: (promise: Promise<unknown>) => void waited.push(promise),
    });
    vi.stubGlobal("scheduler", { wait: (ms: number) => sleep(ms) });
    const file = path.join(temporaryDirectory(), "binding.mjs");
    writeFileSync(
      file,
      readFileSync(runtimeFile("observability-binding.mjs"), "utf8").replace(
        /^import workers .*$/m,
        "const workers = globalThis.workersForTest;",
      ),
    );
    const sent: string[][] = [];
    const { default: makeBinding } = await import(
      /* @vite-ignore */ pathToFileURL(file).href
    );
    const binding = makeBinding({
      dataset: "requests",
      service: {
        fetch: (_url: string, init: RequestInit) => {
          sent.push(
            String(init.body)
              .split("\n")
              .map((line) => JSON.parse(line)[2].blobs[0]),
          );
          return answers();
        },
      },
    });
    const write = (name: string) =>
      binding.writeDataPoint({ blobs: [name], doubles: [] });
    return { sent, waited, write };
  }

  it("also sends what comes while it is sending, one request at a time", async () => {
    let running = 0;
    let most = 0;
    const { sent, waited, write } = await bind(async () => {
      running += 1;
      most = Math.max(most, running);
      await sleep(600);
      running -= 1;
      return new Response("");
    });
    write("a");
    write("b");
    expect(waited).toHaveLength(1);
    await until(() => sent.length === 1);
    write("c");
    write("d");
    expect(waited).toHaveLength(2);
    await Promise.all(waited);
    expect(sent).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(most).toBe(1);
    vi.unstubAllGlobals();
  });
});

describe.runIf(canRun)("the service", () => {
  const children: ChildProcess[] = [];
  afterAll(() => children.forEach((child) => child.kill("SIGKILL")));

  function run(data: string): { child: ChildProcess; socket: string } {
    const socket = path.join(data, "o.sock");
    const child = spawn(
      process.execPath,
      [
        runtimeFile("observability.mjs"),
        JSON.stringify({
          data,
          database: path.join(data, "main.sqlite"),
          databaseSocket: path.join(data, "none.sock"),
          directory: path.join(data, "observability"),
          level: LEVEL,
          socket,
        }),
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    children.push(child);
    return { child, socket };
  }
  const send = (socketPath: string, url: string, body?: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const outgoing = http.request(
        { socketPath, path: url, method: body === undefined ? "GET" : "POST" },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () =>
            resolve({ status: response.statusCode!, text }),
          );
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  const lines = (count: number) =>
    Array.from({ length: count }, () =>
      JSON.stringify(["invocations", Date.now(), invocation()]),
    ).join("\n");
  const total = async (socket: string) => {
    const { status, text } = await send(
      socket,
      "/questions",
      JSON.stringify({
        dataset: "invocations",
        name: "summary",
        input: {
          query: {
            window: {
              effectiveFrom: Date.now() - DAY,
              effectiveTo: Date.now() + 1_000,
            },
          },
        },
      }),
    );
    expect(status).toBe(200);
    return text ? JSON.parse(text).retainedSamples : 0;
  };

  it("gives each of several questions at once its own answer", async () => {
    const { socket } = run(temporaryDirectory());
    await until(() => existsSync(socket));
    await send(socket, "/points", lines(30));
    // The process that reads starts with the first of them.
    const legacy = JSON.stringify({
      dataset: "invocations",
      name: "legacy",
      input: {},
    });
    const answers = await Promise.all([
      send(socket, "/questions", legacy),
      send(socket, "/questions", "{}"),
      send(socket, "/questions", legacy),
      send(socket, "/questions", "{}"),
      send(socket, "/questions", legacy),
    ]);
    expect(answers.map(({ status }) => status)).toEqual([
      200, 400, 200, 400, 200,
    ]);
    await until(async () => (await total(socket)) === 30);
  }, 20_000);

  it("keeps what is stored when it is killed, and the rest when it is stopped", async () => {
    const data = temporaryDirectory();
    const first = run(data);
    await until(() => existsSync(first.socket));
    await send(
      first.socket,
      "/points",
      `${lines(1_500)}\nnot json\n["x",1,{}]`,
    );
    await until(async () => (await total(first.socket)) === 1_500);
    first.child.kill("SIGKILL");
    await until(() => first.child.signalCode !== null);

    const second = run(data);
    await until(async () =>
      send(second.socket, "/status").then(
        ({ status }) => status === 200,
        () => false,
      ),
    );
    expect(await total(second.socket)).toBe(1_500);
    await send(second.socket, "/points", lines(700));
    second.child.kill("SIGTERM");
    await until(() => second.child.exitCode !== null);
    // Closed in order: nothing is left of the log of SQLite.
    expect(
      readdirSync(path.join(data, "observability")).filter((name) =>
        name.endsWith("-wal"),
      ),
    ).toEqual([]);

    const third = run(data);
    await until(async () =>
      send(third.socket, "/status").then(
        ({ status }) => status === 200,
        () => false,
      ),
    );
    expect(await total(third.socket)).toBe(2_200);
    expect((await send(third.socket, "/questions", "{}")).status).toBe(400);
  }, 30_000);
});
