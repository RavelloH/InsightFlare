import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { buildTrafficChannelSqlExpression } from "@/lib/analytics/traffic-channel-rules";
import { browserEngineCaseSql } from "@/lib/browser-engine";
import type { FilterDocument } from "@/lib/edge/analytics/contract";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { installLegacyEventWriteThrough } from "@/lib/edge/analytics/providers/d1/internal/__tests__/m3-event-fixture";
import type { QueryWindow } from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  BROWSER_VERSION_UNKNOWN_TOKEN,
  buildTimeBuckets,
  clientDimensionDefinition,
  referrerDomainDimensionDefinition,
  SHARE_TREND_OTHER_KEY,
  SHARE_TREND_OTHER_LABEL,
  SHARE_TREND_OTHER_TOKEN,
  timeBucketCase,
  utmDimensionDefinition,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import { queryDimensionPageFromD1 } from "@/lib/edge/analytics/providers/d1/internal/dimensions";
import { sqlTrimExpression } from "@/lib/edge/analytics/providers/d1/internal/filter-sql-scalar-compare";
import {
  queryReferrersPageFromD1,
  queryReferrerSummaryFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/referrers";
import {
  queryBrowserCrossBreakdownFromD1,
  queryBrowserEngineTrendFromD1,
  queryBrowserTrendFromD1,
  queryBrowserVersionBreakdownFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/technology/browser";
import { queryCrossDimensionFromD1 } from "@/lib/edge/analytics/providers/d1/internal/technology/client-cross";
import {
  parseClientDimensionKey,
  parseUtmDimensionKey,
} from "@/lib/edge/analytics/providers/d1/internal/technology/parsers";
import {
  queryBrowserRadarFromD1,
  queryReferrerRadarFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/technology/radar";
import {
  queryClientDimensionTrendFromD1,
  queryReferrerAndChannelTrendFromD1,
  queryReferrerTrendFromD1,
  queryUtmDimensionTrendFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/technology/share-trend";
import { runWithVisitReportBatch } from "@/lib/edge/analytics/providers/d1/internal/technology/visit-reports";
import type { Env } from "@/lib/edge/types";

import { filterFixture } from "./filter-fixtures";
import { shareTrendReference } from "./share-trend-reference";
import { installVisitSiteIdentityFixture } from "./site-identity-fixture";

type D1Row = Record<string, unknown>;

interface QueryCall {
  sql: string;
  bindings: Array<string | number | null>;
}

function queryWindow(): QueryWindow {
  return {
    startMs: Date.UTC(2026, 0, 1, 0, 10),
    endExclusiveMs: Date.UTC(2026, 0, 1, 1, 10),
    nowMs: Date.UTC(2026, 0, 1, 2),
    timeZone: "UTC",
  };
}

function createD1Env(resultSets: D1Row[][]): {
  env: Env;
  calls: QueryCall[];
} {
  const calls: QueryCall[] = [];
  const pendingResults = [...resultSets];
  const taggedShareResults =
    resultSets.length >= 3
      ? [
          ...resultSets[0].map((row) => ({ ...row, rowType: "top" })),
          ...resultSets[1].map((row) => ({ ...row, rowType: "series" })),
          ...resultSets[2].map((row) => ({ ...row, rowType: "bucket" })),
        ]
      : [];
  let taggedShareResultsConsumed = false;
  const prepare = vi.fn((sql: string) => ({
    bind: vi.fn((...bindings: Array<string | number | null>) => ({
      all: vi.fn(async () => {
        calls.push({ sql, bindings });
        if (sql.includes("tagged_rows") && !taggedShareResultsConsumed) {
          taggedShareResultsConsumed = true;
          return { results: taggedShareResults };
        }
        return { results: pendingResults.shift() ?? [] };
      }),
    })),
  }));

  return {
    env: {
      DB: { prepare },
      DAILY_SALT_SECRET: "test-secret",
      INGEST_DO: {},
    } as unknown as Env,
    calls,
  };
}

function visitBindings(siteId: string, window: QueryWindow) {
  return [siteId, window.startMs, window.endExclusiveMs];
}

type Binding = string | number | null;

class SqliteStatement {
  constructor(
    private readonly database: DatabaseSync,
    private readonly sql: string,
    private readonly bindings: Binding[],
  ) {}

  async all<T extends D1Row>(): Promise<{ results: T[] }> {
    return {
      results: this.database
        .prepare(this.sql)
        .all(...this.bindings)
        .map((row) => ({ ...row }) as T),
    };
  }
}

class SqliteD1Database {
  readonly database = new DatabaseSync(":memory:");
  readonly calls: QueryCall[] = [];

  prepare(sql: string) {
    return {
      bind: (...bindings: Binding[]) => {
        this.calls.push({ sql, bindings });
        return new SqliteStatement(this.database, sql, bindings);
      },
    };
  }

  close(): void {
    this.database.close();
  }
}

function createSqliteTrendEnv(): { env: Env; d1: SqliteD1Database } {
  const d1 = new SqliteD1Database();
  d1.database.exec(`
    CREATE TABLE visits (
      visit_id TEXT PRIMARY KEY,
      site_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'closed',
      started_at INTEGER NOT NULL,
      last_activity_at INTEGER NOT NULL DEFAULT 0,
      ended_at INTEGER,
      finalized_at INTEGER,
      duration_ms INTEGER,
      duration_source TEXT,
      exit_reason TEXT,
      pathname TEXT NOT NULL DEFAULT '',
      query_string TEXT NOT NULL DEFAULT '',
      hash_fragment TEXT NOT NULL DEFAULT '',
      hostname TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      referrer_url TEXT NOT NULL DEFAULT '',
      referrer_host TEXT NOT NULL DEFAULT '',
      utm_source TEXT NOT NULL DEFAULT '',
      utm_medium TEXT NOT NULL DEFAULT '',
      utm_campaign TEXT NOT NULL DEFAULT '',
      utm_term TEXT NOT NULL DEFAULT '',
      utm_content TEXT NOT NULL DEFAULT '',
      is_eu INTEGER NOT NULL DEFAULT 0,
      country TEXT NOT NULL DEFAULT '',
      region TEXT NOT NULL DEFAULT '',
      region_code TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      continent TEXT NOT NULL DEFAULT '',
      latitude REAL,
      longitude REAL,
      postal_code TEXT NOT NULL DEFAULT '',
      metro_code TEXT NOT NULL DEFAULT '',
      timezone TEXT NOT NULL DEFAULT '',
      as_organization TEXT NOT NULL DEFAULT '',
      ua_raw TEXT NOT NULL DEFAULT '',
      browser TEXT NOT NULL DEFAULT '',
      browser_version TEXT NOT NULL DEFAULT '',
      os TEXT NOT NULL DEFAULT '',
      os_version TEXT NOT NULL DEFAULT '',
      device_type TEXT NOT NULL DEFAULT '',
      screen_width INTEGER,
      screen_height INTEGER,
      language TEXT NOT NULL DEFAULT '',
      user_id TEXT,
      user_name TEXT,
      perf_ttfb_ms REAL,
      perf_fcp_ms REAL,
      perf_lcp_ms REAL,
      perf_cls REAL,
      perf_inp_ms REAL,
      ae_synced_at INTEGER
    );
    CREATE INDEX idx_visits_site_started_at
      ON visits(site_id, started_at);
  `);
  installVisitSiteIdentityFixture(d1.database);
  d1.database.exec(`
    CREATE TABLE custom_event_names (
      id INTEGER PRIMARY KEY,
      site_id TEXT NOT NULL,
      name TEXT NOT NULL
    );
    CREATE TABLE custom_events (
      event_pk INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      site_pk INTEGER NOT NULL DEFAULT 1,
      visit_id TEXT NOT NULL,
      event_name_id INTEGER NOT NULL,
      occurred_at INTEGER NOT NULL,
      received_at INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      node_count INTEGER NOT NULL,
      value_count INTEGER NOT NULL,
      ae_synced_at INTEGER
    );
  `);
  installLegacyEventWriteThrough(d1.database);
  return {
    env: {
      DB: d1 as unknown as D1Database,
      DAILY_SALT_SECRET: "test-secret",
      INGEST_DO: {},
    } as unknown as Env,
    d1,
  };
}

describe("edge query technology dimension parsers", () => {
  it("parses client dimension keys exactly after trimming", () => {
    expect(parseClientDimensionKey(" browser ")).toBe("browser");
    expect(parseClientDimensionKey("operatingSystem")).toBe("operatingSystem");
    expect(parseClientDimensionKey("osVersion")).toBe("osVersion");
    expect(parseClientDimensionKey("deviceType")).toBe("deviceType");
    expect(parseClientDimensionKey("language")).toBe("language");
    expect(parseClientDimensionKey("screenSize")).toBe("screenSize");

    expect(parseClientDimensionKey("Browser")).toBeNull();
    expect(parseClientDimensionKey("country")).toBeNull();
    expect(parseClientDimensionKey("")).toBeNull();
    expect(parseClientDimensionKey(null)).toBeNull();
  });

  it("parses UTM dimension keys exactly after trimming", () => {
    expect(parseUtmDimensionKey(" source ")).toBe("source");
    expect(parseUtmDimensionKey("medium")).toBe("medium");
    expect(parseUtmDimensionKey("campaign")).toBe("campaign");
    expect(parseUtmDimensionKey("term")).toBe("term");
    expect(parseUtmDimensionKey("content")).toBe("content");

    expect(parseUtmDimensionKey("utm_source")).toBeNull();
    expect(parseUtmDimensionKey("Source")).toBeNull();
    expect(parseUtmDimensionKey("")).toBeNull();
    expect(parseUtmDimensionKey(null)).toBeNull();
  });
});

describe("edge query technology D1 mapping", () => {
  it("shares one indexed historical scan for independent browser and engine trends", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);
    const insert = d1.database.prepare(
      "INSERT INTO visits(visit_id,site_id,visitor_id,session_id,started_at,browser,os,country) VALUES(?,'site-1',?,?,?,?,?,?)",
    );
    try {
      insert.run("a0", "a", "s1", at(15), "Firefox", "Windows", "US");
      insert.run("a1", "a", "s1", at(65), "Safari", "iOS", "US");
      insert.run("a2", "a", "s2", at(65), "Chrome", "iOS", "US");
      insert.run("b1", "b", "s2", at(66), "Firefox", "Linux", "US");
      insert.run("c1", "c", "s3", at(67), "Chrome", "Windows", "CA");
      insert.run("d1", "d", "s3", at(68), "Unknown", "Windows", "CA");
      insert.run("anon", "", "s4", at(68), "Chrome", "Windows", "US");
      insert.run("future", "a", "s5", at(70), "Firefox", "Linux", "US");
      for (const filters of [
        EMPTY_FILTER_DOCUMENT,
        filterFixture({ country: "US" }),
      ]) {
        const args = [env, "site-1", window, "hour", filters, 2] as const;
        const before = d1.calls.length;
        const paired = await runWithVisitReportBatch(
          [
            () => queryBrowserTrendFromD1(...args),
            () => queryBrowserEngineTrendFromD1(...args),
          ],
          (read) => read(),
        );
        expect(d1.calls).toHaveLength(before + 1);
        const call = d1.calls.at(-1)!;
        const plan = d1.database
          .prepare("EXPLAIN QUERY PLAN " + call.sql)
          .all(...call.bindings) as Array<{ detail: string }>;
        expect(
          plan.filter((row) =>
            row.detail.includes("SEARCH visits USING INDEX"),
          ),
        ).toHaveLength(1);
        expect(paired).toEqual([
          await shareTrendReference(
            ...args,
            clientDimensionDefinition("browser").labelExpr,
            "browser",
          ),
          await shareTrendReference(
            ...args,
            browserEngineCaseSql("browser", "os"),
            "engine",
          ),
        ]);
      }
    } finally {
      d1.close();
    }
  });

  it("reads all reports of a page with one scan and keeps other periods apart", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const insert = d1.database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, started_at, browser,
        browser_version, os, device_type, screen_width, screen_height,
        duration_ms, country
      ) VALUES (?, 'site-1', ?, ?, ?, ?, ?, ?, ?, ?, 900, ?, ?)
    `);
    let seed = 7;
    const pick = <T>(values: readonly T[]): T => {
      seed = (seed * 16_807) % 2_147_483_647;
      return values[seed % values.length]!;
    };
    const minutes = Array.from({ length: 60 }, (_, minute) => minute + 10);
    for (let id = 0; id < 400; id++)
      insert.run(
        `visit-${id}`,
        pick(["", "a", "b", "c", "d", "e", "f"]),
        pick(["", "s1", "s2", "s3", "s4", "s5"]),
        Date.UTC(2026, 0, 1, 0, pick(minutes)),
        pick(["Chrome", "Safari", "Edge", "Firefox", ""]),
        pick(["124.0", "123.1", "17", "17.4.1", ""]),
        pick(["Windows", "macOS", "iOS", "Linux", ""]),
        pick(["desktop", "mobile", "tablet", ""]),
        pick([390, 1440, 1920, null]),
        pick([null, 0, 500, 90_000]),
        pick(["US", "CA"]),
      );
    const browsers = (of: QueryWindow, filters: FilterDocument) => {
      const read = [env, "site-1", of] as const;
      return [
        () => queryBrowserTrendFromD1(...read, "hour", filters, 2),
        () => queryBrowserEngineTrendFromD1(...read, "hour", filters, 2),
        () => queryBrowserRadarFromD1(...read, filters),
        () => queryBrowserVersionBreakdownFromD1(...read, filters, 0, 2),
        () => queryBrowserVersionBreakdownFromD1(...read, filters, 0, 0, true),
        () => queryBrowserCrossBreakdownFromD1(...read, filters, 2, 2, 1),
      ];
    };
    const devices = (of: QueryWindow, filters: FilterDocument) => {
      const read = [env, "site-1", of] as const;
      return [
        ...(["deviceType", "operatingSystem", "screenSize"] as const).map(
          (dimension) => () =>
            queryClientDimensionTrendFromD1(
              ...read,
              "hour",
              filters,
              dimension,
              2,
            ),
        ),
        ...(["browser", "operatingSystem"] as const).map(
          (dimension) => () =>
            queryCrossDimensionFromD1(
              ...read,
              filters,
              2,
              2,
              clientDimensionDefinition("deviceType"),
              clientDimensionDefinition(dimension),
            ),
        ),
      ];
    };
    const later = {
      ...window,
      startMs: window.startMs + 30 * 60_000,
    };
    try {
      for (const page of [browsers, devices])
        for (const filters of [
          EMPTY_FILTER_DOCUMENT,
          filterFixture({ country: "US" }),
        ]) {
          const reads: (() => Promise<unknown>)[] = [
            ...page(window, filters),
            ...page(later, filters),
          ];
          const alone: unknown[] = [];
          for (const read of reads) alone.push(await read());
          const before = d1.calls.length;
          expect(
            await runWithVisitReportBatch(reads, (read) => read()),
          ).toEqual(alone);
          const calls = d1.calls.slice(before);
          expect(calls).toHaveLength(2);
          for (const call of calls) {
            const plan = d1.database
              .prepare("EXPLAIN QUERY PLAN " + call.sql)
              .all(...call.bindings) as Array<{ detail: string }>;
            expect(
              plan.filter((row) =>
                row.detail.includes("SEARCH visits USING INDEX"),
              ),
            ).toHaveLength(1);
          }
        }
    } finally {
      d1.close();
    }
  });

  it("reads the sources and the UTM page with one scan each", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const insert = d1.database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, started_at, referrer_host,
        referrer_url, utm_source, utm_medium, utm_campaign, utm_term,
        utm_content, query_string, duration_ms, country
      ) VALUES (?, 'site-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let seed = 11;
    const pick = <T>(values: readonly T[]): T => {
      seed = (seed * 16_807) % 2_147_483_647;
      return values[seed % values.length]!;
    };
    // Some sessions begin before the report, or have no id.
    for (let id = 0; id < 400; id++)
      insert.run(
        `visit-${(id * 7919) % 1000}`,
        pick(["", "a", "b", "c", "d", "e", "f"]),
        pick(["", ...Array.from({ length: 40 }, (_, n) => `s${n}`)]),
        Date.UTC(2026, 0, 1, 0, Math.floor((id * 70) / 400)),
        pick(["", "", "google.com", " t.co", "news.example"]),
        pick(["", "https://news.example/a", "https://t.co/b"]),
        pick(["", "", "newsletter", "x "]),
        pick(["", "", "cpc", "email"]),
        pick(["", "launch", "sale"]),
        pick(["", "shoes"]),
        pick(["", "top", "bottom"]),
        pick(["", "?gclid=1"]),
        pick([null, 0, 500, 90_000]),
        pick(["US", "CA"]),
      );
    const table =
      (selectExpr: string, excludeEmpty: boolean, filters: FilterDocument) =>
      () =>
        queryDimensionPageFromD1(
          env,
          "site-1",
          window,
          filters,
          3,
          selectExpr,
          { excludeEmpty },
          null,
          undefined,
          "private-dashboard",
          {},
        );
    const utm = (filters: FilterDocument) => [
      ...(["source", "medium", "campaign", "term", "content"] as const).map(
        (dimension) => () =>
          queryUtmDimensionTrendFromD1(
            env,
            "site-1",
            window,
            "hour",
            filters,
            dimension,
            2,
          ),
      ),
      table(utmDimensionDefinition("source").labelExpr, false, filters),
      table(utmDimensionDefinition("term").labelExpr, false, filters),
    ];
    const channel = buildTrafficChannelSqlExpression();
    const sources = (filters: FilterDocument) => [
      () => queryReferrerSummaryFromD1(env, "site-1", window, filters, 1),
      () =>
        queryReferrerAndChannelTrendFromD1(
          env,
          "site-1",
          window,
          "hour",
          filters,
          2,
        ),
      () => queryReferrerRadarFromD1(env, "site-1", window, filters, 3),
      () =>
        queryReferrersPageFromD1(
          env,
          "site-1",
          window,
          filters,
          3,
          false,
          undefined,
          null,
          undefined,
          "private-dashboard",
          "views",
          "desc",
          {},
        ),
      table(channel, true, filters),
    ];
    try {
      for (const filters of [
        EMPTY_FILTER_DOCUMENT,
        filterFixture({ country: "US" }),
      ]) {
        for (const page of [utm, sources]) {
          const reads: (() => Promise<unknown>)[] = page(filters);
          const alone: unknown[] = [];
          // Alone, the tables still have a statement of their own.
          for (const read of reads) alone.push(await read());
          const before = d1.calls.length;
          expect(
            await runWithVisitReportBatch(reads, (read) => read()),
          ).toEqual(alone);
          expect(d1.calls).toHaveLength(before + 1);
          const call = d1.calls.at(-1)!;
          const plan = d1.database
            .prepare("EXPLAIN QUERY PLAN " + call.sql)
            .all(...call.bindings) as Array<{ detail: string }>;
          expect(
            plan.filter((row) =>
              row.detail.includes("SEARCH visits USING INDEX"),
            ),
          ).toHaveLength(1);
        }
        const args = [env, "site-1", window, "hour", filters, 2] as const;
        const host = referrerDomainDimensionDefinition();
        expect(await queryReferrerAndChannelTrendFromD1(...args)).toEqual({
          source: await shareTrendReference(
            ...args,
            host.labelExpr,
            host.fallbackKeyBase,
          ),
          channel: await shareTrendReference(...args, channel, "channel"),
        });
        for (const dimension of ["source", "campaign"] as const) {
          const { labelExpr, fallbackKeyBase } =
            utmDimensionDefinition(dimension);
          expect(
            await queryUtmDimensionTrendFromD1(
              env,
              "site-1",
              window,
              "hour",
              filters,
              dimension,
              2,
            ),
          ).toEqual(
            await shareTrendReference(...args, labelExpr, fallbackKeyBase),
          );
        }
      }
    } finally {
      d1.close();
    }
  });

  it("executes the consolidated share trend SQL against a SQLite fixture", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const insert = d1.database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, started_at, country,
        device_type, browser
      ) VALUES (?, 'site-1', ?, ?, ?, ?, ?, ?)
    `);
    const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);

    insert.run(
      "alpha-first",
      "alpha",
      "alpha-session",
      at(15),
      "US",
      "desktop",
      "Chrome",
    );
    insert.run(
      "alpha-last",
      "alpha",
      "alpha-session",
      at(65),
      "US",
      "desktop",
      "Firefox",
    );
    insert.run(
      "bravo",
      "bravo",
      "bravo-session",
      at(55),
      "US",
      "desktop",
      "Chrome",
    );
    insert.run(
      "charlie",
      "charlie",
      "charlie-session",
      at(20),
      "US",
      "desktop",
      "Safari",
    );
    insert.run(
      "excluded-country",
      "delta",
      "delta-session",
      at(30),
      "CA",
      "desktop",
      "Edge",
    );
    insert.run(
      "empty-visitor",
      "",
      "anonymous-session",
      at(45),
      "US",
      "desktop",
      "Opera",
    );

    try {
      await expect(
        queryBrowserTrendFromD1(
          env,
          "site-1",
          window,
          "hour",
          filterFixture({ country: "US", clientDeviceType: "desktop" }),
          2,
        ),
      ).resolves.toEqual({
        series: [
          {
            key: "firefox",
            label: "Firefox",
            views: 2,
            visitors: 1,
            sessions: 1,
          },
          {
            key: "chrome",
            label: "Chrome",
            views: 1,
            visitors: 1,
            sessions: 1,
          },
          {
            key: "other",
            label: SHARE_TREND_OTHER_LABEL,
            views: 1,
            visitors: 1,
            sessions: 1,
            isOther: true,
          },
        ],
        data: [
          {
            bucket: 0,
            timestampMs: Date.UTC(2026, 0, 1, 0),
            totalVisitors: 3,
            visitorsBySeries: { firefox: 0, chrome: 2, other: 1 },
          },
          {
            bucket: 1,
            timestampMs: Date.UTC(2026, 0, 1, 1),
            totalVisitors: 1,
            visitorsBySeries: { firefox: 1, chrome: 0, other: 0 },
          },
        ],
      });

      expect(d1.calls).toHaveLength(1);
      const plan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${d1.calls[0].sql}`)
        .all(...d1.calls[0].bindings) as Array<{ detail: string }>;
      expect(
        plan.some((row) =>
          row.detail.includes("idx_visits_site_pk_started_at"),
        ),
      ).toBe(true);
      expect(
        plan.filter((row) => row.detail.includes("SEARCH visits USING INDEX")),
      ).toHaveLength(1);
    } finally {
      d1.close();
    }
  });

  it("preserves compact long-bucket label assignments and Other counts", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const start = Date.UTC(2026, 0, 1);
    const window = {
      ...queryWindow(),
      startMs: start,
      endExclusiveMs: start + 48 * 3600000,
      nowMs: start + 49 * 3600000,
    };
    const buckets = buildTimeBuckets(window, "hour");
    const compact = timeBucketCase(buckets, "started_at", {
      compactUniform: true,
    }).sql;
    const original = timeBucketCase(buckets, "started_at").sql;
    const baseline = {
      ...env,
      DB: {
        prepare(sql: string) {
          return d1.prepare(sql.replaceAll(compact, original));
        },
      } as unknown as D1Database,
    };
    try {
      const insert = d1.database.prepare(
        "INSERT INTO visits(visit_id,site_id,visitor_id,session_id,started_at,browser,referrer_host,country) VALUES(?,'site-1',?,?,?,?,?,?)",
      );
      for (let i = 0; i < 100; i++) {
        insert.run(
          "compact-" + i,
          i % 11 === 0 ? "" : "u" + (i % 9),
          "s" + Math.floor(i / 3),
          start + i * 1800000,
          ["Chrome", "Safari", "Firefox", ""][i % 4]!,
          ["google.com", "news.example.com", ""][i % 3]!,
          i % 2 ? "US" : "CA",
        );
      }
      for (const filters of [
        EMPTY_FILTER_DOCUMENT,
        filterFixture({ country: "US" }),
      ]) {
        const result = await queryBrowserTrendFromD1(
          env,
          "site-1",
          window,
          "hour",
          filters,
          2,
        );
        expect(d1.calls.at(-1)?.sql).toContain(compact);
        expect(result).toEqual(
          await queryBrowserTrendFromD1(
            baseline,
            "site-1",
            window,
            "hour",
            filters,
            2,
          ),
        );
        const combined = await queryReferrerAndChannelTrendFromD1(
          env,
          "site-1",
          window,
          "hour",
          filters,
          2,
        );
        expect(d1.calls.at(-1)?.sql).toContain(compact);
        expect(combined).toEqual(
          await queryReferrerAndChannelTrendFromD1(
            baseline,
            "site-1",
            window,
            "hour",
            filters,
            2,
          ),
        );
      }
    } finally {
      d1.close();
    }
  });

  it("reuses top counts while deduplicating Other sessions across distinct labels", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const insert = d1.database.prepare(
      "INSERT INTO visits (visit_id, site_id, visitor_id, session_id, started_at, browser) VALUES (?, 'site-1', ?, ?, ?, ?)",
    );
    const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);
    try {
      insert.run("top-a", "a", "a", at(11), "Chrome");
      insert.run("top-b", "b", "b", at(12), "Chrome");
      insert.run("other-c", "c", "shared-session", at(13), "Safari");
      insert.run("other-d", "d", "shared-session", at(14), "Firefox");
      insert.run("other-empty", "e", "", at(15), "");
      const result = await queryBrowserTrendFromD1(
        env,
        "site-1",
        window,
        "hour",
        EMPTY_FILTER_DOCUMENT,
        1,
      );
      expect(result.series).toEqual([
        { key: "chrome", label: "Chrome", views: 2, visitors: 2, sessions: 2 },
        {
          key: SHARE_TREND_OTHER_KEY,
          label: SHARE_TREND_OTHER_LABEL,
          views: 3,
          visitors: 3,
          sessions: 1,
          isOther: true,
        },
      ]);
      expect(result.data[0]?.visitorsBySeries).toEqual({ chrome: 2, other: 3 });
      expect(d1.calls).toHaveLength(1);
    } finally {
      d1.close();
    }
  });

  it("preserves acquisition PV and sessions while assigning chart visitors once", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const insert = d1.database.prepare(
      "INSERT INTO visits(visit_id,site_id,visitor_id,session_id,started_at,referrer_host) VALUES(?,'site-1',?,?,?,?)",
    );
    const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);
    try {
      insert.run("entry-a", "a", "a-google", at(5), "www.google.com");
      insert.run("inside-a", "a", "a-google", at(15), "");
      insert.run("return-a", "a", "a-bing", at(20), "www.bing.com");
      insert.run("entry-b", "b", "b-google", at(25), "www.google.com");
      insert.run("other-a", "a", "a-other", at(30), "news.example.com");
      insert.run("other-b", "a", "a-other2", at(35), "other.example.com");
      const { source, channel } = await queryReferrerAndChannelTrendFromD1(
        env,
        "site-1",
        window,
        "hour",
        EMPTY_FILTER_DOCUMENT,
        2,
      );
      expect(source.series).toEqual([
        expect.objectContaining({
          label: "www.google.com",
          views: 2,
          sessions: 2,
          visitors: 2,
        }),
        expect.objectContaining({
          label: "news.example.com",
          views: 1,
          sessions: 1,
          visitors: 1,
        }),
        expect.objectContaining({
          isOther: true,
          views: 2,
          sessions: 2,
          visitors: 1,
        }),
      ]);
      expect(source.data.reduce((n, p) => n + p.totalVisitors, 0)).toBe(2);
      expect(
        channel.series.find((s) => s.label === "organic_search"),
      ).toMatchObject({ views: 3, sessions: 3, visitors: 2 });
      expect(channel.series.find((s) => s.label === "referral")).toMatchObject({
        views: 2,
        sessions: 2,
        visitors: 1,
      });
    } finally {
      d1.close();
    }
  });

  it("executes source and channel trends from one SQLite visit scan", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const insert = d1.database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, started_at,
        referrer_host
      ) VALUES (?, 'site-1', ?, ?, ?, ?)
    `);
    const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);

    insert.run(
      "google-first",
      "google-visitor",
      "google-session",
      at(15),
      "www.google.com",
    );
    insert.run(
      "google-last",
      "google-visitor",
      "google-session",
      at(65),
      "www.google.com",
    );
    insert.run(
      "referral",
      "referral-visitor",
      "referral-session",
      at(20),
      "news.example.com",
    );

    try {
      await expect(
        queryReferrerAndChannelTrendFromD1(
          env,
          "site-1",
          window,
          "hour",
          EMPTY_FILTER_DOCUMENT,
          1,
        ),
      ).resolves.toEqual({
        source: {
          series: [
            {
              key: "www-google-com",
              label: "www.google.com",
              views: 2,
              visitors: 1,
              sessions: 1,
            },
            {
              key: "other",
              label: SHARE_TREND_OTHER_LABEL,
              views: 1,
              visitors: 1,
              sessions: 1,
              isOther: true,
            },
          ],
          data: [
            {
              bucket: 0,
              timestampMs: Date.UTC(2026, 0, 1, 0),
              totalVisitors: 2,
              visitorsBySeries: { "www-google-com": 1, other: 1 },
            },
            {
              bucket: 1,
              timestampMs: Date.UTC(2026, 0, 1, 1),
              totalVisitors: 1,
              visitorsBySeries: { "www-google-com": 1, other: 0 },
            },
          ],
        },
        channel: {
          series: [
            {
              key: "organic-search",
              label: "organic_search",
              views: 2,
              visitors: 1,
              sessions: 1,
            },
            {
              key: "other",
              label: SHARE_TREND_OTHER_LABEL,
              views: 1,
              visitors: 1,
              sessions: 1,
              isOther: true,
            },
          ],
          data: [
            {
              bucket: 0,
              timestampMs: Date.UTC(2026, 0, 1, 0),
              totalVisitors: 2,
              visitorsBySeries: { "organic-search": 1, other: 1 },
            },
            {
              bucket: 1,
              timestampMs: Date.UTC(2026, 0, 1, 1),
              totalVisitors: 1,
              visitorsBySeries: { "organic-search": 1, other: 0 },
            },
          ],
        },
      });

      expect(d1.calls).toHaveLength(1);
      expect(d1.calls[0].bindings).toEqual([
        "site-1",
        window.startMs,
        window.endExclusiveMs,
        1,
        1,
      ]);
      const plan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${d1.calls[0].sql}`)
        .all(...d1.calls[0].bindings) as Array<{ detail: string }>;
      expect(
        plan.filter((row) => row.detail.includes("SEARCH visits USING INDEX")),
      ).toHaveLength(1);
    } finally {
      d1.close();
    }
  });

  it("compresses repeated combined trend observations without changing independent trends", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const definition = referrerDomainDimensionDefinition();
    try {
      const insert = d1.database.prepare(
        "INSERT INTO visits(visit_id,site_id,visitor_id,session_id,started_at,referrer_host,country) VALUES(?,'site-1',?,?,?,?,?)",
      );
      const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);
      for (const [id, visitor, session, minute, host, country] of [
        ["a-1", "a", "shared", 15, "news.example.com", "US"],
        ["a-2", "a", "shared", 16, "www.google.com", "US"],
        ["a-3", "a", "shared", 16, "www.google.com", "US"],
        ["a-4", "a", "next", 65, "news.example.com", "US"],
        ["a-5", "a", "next", 66, "news.example.com", "US"],
        ["b-1", "b", "shared", 20, "www.google.com", "US"],
        ["b-2", "b", "shared", 20, "other.example.com", "US"],
        ["c-1", "c", "", 25, "", "CA"],
        ["c-2", "c", "", 26, "", "CA"],
        ["empty", "", "anonymous", 25, "www.google.com", "US"],
        ["right-bound", "a", "outside", 70, "www.google.com", "US"],
      ] as const) {
        insert.run(id, visitor, session, at(minute), host, country);
      }
      for (const filters of [
        EMPTY_FILTER_DOCUMENT,
        filterFixture({ country: "US" }),
      ]) {
        for (const limit of [1, 3, 12]) {
          const combined = await queryReferrerAndChannelTrendFromD1(
            env,
            "site-1",
            window,
            "hour",
            filters,
            limit,
          );
          expect(combined).toEqual({
            source: await shareTrendReference(
              env,
              "site-1",
              window,
              "hour",
              filters,
              limit,
              definition.labelExpr,
              definition.fallbackKeyBase,
            ),
            channel: await shareTrendReference(
              env,
              "site-1",
              window,
              "hour",
              filters,
              limit,
              buildTrafficChannelSqlExpression(),
              "channel",
            ),
          });
        }
      }
    } finally {
      d1.close();
    }
  });

  it("keeps acquisition labels independent of calendar coverage", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const definition = referrerDomainDimensionDefinition();
    try {
      const insert = d1.database.prepare(
        "INSERT INTO visits(visit_id,site_id,visitor_id,session_id,started_at,referrer_host) VALUES(?,'site-1',?,?,?,?)",
      );
      const start = Date.UTC(2026, 10, 1, 4);
      const hour = 3600000;
      const dstWindow = {
        ...queryWindow(),
        startMs: start,
        endExclusiveMs: start + 49 * hour,
        nowMs: start + 50 * hour,
        timeZone: "America/New_York",
      };
      const truncatedWindow = {
        ...queryWindow(),
        startMs: start,
        endExclusiveMs: start + 2001 * 60000,
        nowMs: start + 2002 * 60000,
      };
      insert.run("early", "a", "shared", start + 1000, "www.google.com");
      insert.run("repeat", "a", "shared", start + 2000, "www.google.com");
      insert.run(
        "fall-back",
        "a",
        "shared",
        start + 2 * hour,
        "news.example.com",
      );
      insert.run("later", "b", "", start + 26 * hour, "www.google.com");
      insert.run(
        "truncated-latest",
        "a",
        "shared",
        start + 2000 * 60000 + 1000,
        "outside.example.com",
      );
      for (const [window, interval] of [
        [dstWindow, "day", true],
        [truncatedWindow, "minute", false],
      ] as const) {
        const actual = await queryReferrerAndChannelTrendFromD1(
          env,
          "site-1",
          window,
          interval,
          EMPTY_FILTER_DOCUMENT,
          3,
        );
        const standalone = await queryReferrerTrendFromD1(
          env,
          "site-1",
          window,
          interval,
          EMPTY_FILTER_DOCUMENT,
          3,
        );
        expect(standalone).toEqual(
          await shareTrendReference(
            env,
            "site-1",
            window,
            interval,
            EMPTY_FILTER_DOCUMENT,
            3,
            definition.labelExpr,
            definition.fallbackKeyBase,
          ),
        );
        expect(actual).toEqual({
          source: await shareTrendReference(
            env,
            "site-1",
            window,
            interval,
            EMPTY_FILTER_DOCUMENT,
            3,
            definition.labelExpr,
            definition.fallbackKeyBase,
          ),
          channel: await shareTrendReference(
            env,
            "site-1",
            window,
            interval,
            EMPTY_FILTER_DOCUMENT,
            3,
            buildTrafficChannelSqlExpression(),
            "channel",
          ),
        });
      }
    } finally {
      d1.close();
    }
  });

  it("groups the visits of the client trends and preserves the original results", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    try {
      const insert = d1.database.prepare(
        "INSERT INTO visits(visit_id,site_id,visitor_id,session_id,started_at,browser,referrer_host,country) VALUES(?,'site-1',?,?,?,?,?,?)",
      );
      const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);
      for (const [id, visitor, session, minute, browser, host, country] of [
        ["a-1", "a", "shared", 15, "Safari", "news.example.com", "US"],
        ["a-2", "a", "shared", 16, "Chrome", "www.google.com", "US"],
        ["a-3", "a", "shared", 16, "Chrome", "www.google.com", "US"],
        ["a-4", "a", "next", 65, "Firefox", "news.example.com", "US"],
        ["a-5", "a", "next", 66, "Firefox", "news.example.com", "US"],
        ["b-1", "b", "shared", 20, "Chrome", "www.google.com", "US"],
        ["b-2", "b", "shared", 20, "Safari", "other.example.com", "US"],
        ["c-1", "c", "", 25, "", "", "CA"],
        ["c-2", "c", "", 26, "", "", "CA"],
        ["empty", "", "anonymous", 25, "Chrome", "www.google.com", "US"],
        ["right-bound", "a", "outside", 70, "Chrome", "www.google.com", "US"],
      ] as const) {
        insert.run(id, visitor, session, at(minute), browser, host, country);
      }
      for (const filters of [
        EMPTY_FILTER_DOCUMENT,
        filterFixture({ country: "US" }),
      ]) {
        for (const limit of [1, 3, 12]) {
          const definition = clientDimensionDefinition("browser");
          const baseline = await shareTrendReference(
            env,
            "site-1",
            window,
            "hour",
            filters,
            limit,
            definition.labelExpr,
            definition.fallbackKeyBase,
          );
          expect(
            await queryBrowserTrendFromD1(
              env,
              "site-1",
              window,
              "hour",
              filters,
              limit,
            ),
          ).toEqual(baseline);
          expect(d1.calls.at(-1)?.sql).toContain(
            "visit_groups AS MATERIALIZED",
          );
          expect(
            await queryClientDimensionTrendFromD1(
              env,
              "site-1",
              window,
              "hour",
              filters,
              "browser",
              limit,
            ),
          ).toEqual(baseline);
          expect(d1.calls.at(-1)?.sql).toContain(
            "visit_groups AS MATERIALIZED",
          );
          const referrer = referrerDomainDimensionDefinition();
          const oldReferrer = await shareTrendReference(
            env,
            "site-1",
            window,
            "hour",
            filters,
            limit,
            referrer.labelExpr,
            referrer.fallbackKeyBase,
          );
          expect(
            await queryReferrerTrendFromD1(
              env,
              "site-1",
              window,
              "hour",
              filters,
              limit,
            ),
          ).toEqual(oldReferrer);
        }
      }
      await queryClientDimensionTrendFromD1(
        env,
        "site-1",
        window,
        "hour",
        EMPTY_FILTER_DOCUMENT,
        "operatingSystem",
        3,
      );
      expect(d1.calls.at(-1)?.sql).toContain("visit_groups AS MATERIALIZED");
      await queryUtmDimensionTrendFromD1(
        env,
        "site-1",
        window,
        "hour",
        EMPTY_FILTER_DOCUMENT,
        "source",
        3,
      );
    } finally {
      d1.close();
    }
  });

  it("executes the consolidated client cross SQL against a SQLite fixture", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const insert = d1.database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, started_at, browser, device_type
      ) VALUES (?, 'site-1', ?, ?, ?, ?, ?)
    `);
    const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);

    insert.run(
      "chrome-desktop-1",
      "chrome-1",
      "session-1",
      at(15),
      "Chrome",
      "desktop",
    );
    insert.run(
      "chrome-desktop-2",
      "chrome-2",
      "session-2",
      at(20),
      "Chrome",
      "desktop",
    );
    insert.run(
      "chrome-mobile",
      "chrome-3",
      "session-3",
      at(25),
      "Chrome",
      "mobile",
    );
    insert.run("edge-desktop", "edge", "session-4", at(30), "Edge", "desktop");
    insert.run(
      "safari-mobile",
      "safari",
      "session-5",
      at(35),
      "Safari",
      "mobile",
    );
    insert.run(
      "outside-window",
      "outside",
      "session-6",
      at(5),
      "Chrome",
      "desktop",
    );

    // Empty primary labels must not contribute to secondary top-N or pair totals.
    insert.run("blank-primary-1", "blank-1", "blank-1", at(36), "", "mobile");
    insert.run(
      "blank-primary-2",
      "blank-2",
      "blank-2",
      at(37),
      "   ",
      "mobile",
    );
    insert.run("blank-primary-3", "blank-3", "blank-3", at(38), "", "mobile");

    try {
      await expect(
        queryCrossDimensionFromD1(
          env,
          "site-1",
          window,
          EMPTY_FILTER_DOCUMENT,
          2,
          1,
          clientDimensionDefinition("browser"),
          clientDimensionDefinition("deviceType"),
        ),
      ).resolves.toEqual({
        columns: [
          {
            key: "desktop",
            label: "desktop",
            views: 3,
            visitors: 3,
            sessions: 3,
          },
          {
            key: "other",
            label: SHARE_TREND_OTHER_LABEL,
            views: 2,
            visitors: 2,
            sessions: 2,
            isOther: true,
          },
        ],
        rows: [
          {
            key: "chrome",
            label: "Chrome",
            views: 3,
            visitors: 3,
            sessions: 3,
            cells: [
              {
                key: "desktop",
                label: "desktop",
                views: 2,
                visitors: 2,
                sessions: 2,
              },
              {
                key: "other",
                label: SHARE_TREND_OTHER_LABEL,
                views: 1,
                visitors: 1,
                sessions: 1,
                isOther: true,
              },
            ],
          },
          {
            key: "edge",
            label: "Edge",
            views: 1,
            visitors: 1,
            sessions: 1,
            cells: [
              {
                key: "desktop",
                label: "desktop",
                views: 1,
                visitors: 1,
                sessions: 1,
              },
              {
                key: "other",
                label: SHARE_TREND_OTHER_LABEL,
                views: 0,
                visitors: 0,
                sessions: 0,
                isOther: true,
              },
            ],
          },
          {
            key: "other",
            label: SHARE_TREND_OTHER_LABEL,
            views: 1,
            visitors: 1,
            sessions: 1,
            isOther: true,
            cells: [
              {
                key: "desktop",
                label: "desktop",
                views: 0,
                visitors: 0,
                sessions: 0,
              },
              {
                key: "other",
                label: SHARE_TREND_OTHER_LABEL,
                views: 1,
                visitors: 1,
                sessions: 1,
                isOther: true,
              },
            ],
          },
        ],
        totalVisitors: 5,
      });

      // One visitor/session appears in multiple cells and primary groups.
      insert.run(
        "chrome-shared-mobile",
        "chrome-1",
        "session-1",
        at(39),
        "Chrome",
        "mobile",
      );
      insert.run(
        "edge-shared-desktop",
        "chrome-1",
        "session-1",
        at(40),
        "Edge",
        "desktop",
      );
      insert.run(
        "safari-shared-mobile",
        "chrome-1",
        "session-1",
        at(41),
        "Safari",
        "mobile",
      );
      const deduped = await queryCrossDimensionFromD1(
        env,
        "site-1",
        window,
        EMPTY_FILTER_DOCUMENT,
        1,
        1,
        clientDimensionDefinition("browser"),
        clientDimensionDefinition("deviceType"),
      );
      expect(deduped.totalVisitors).toBe(5);
      expect(deduped.rows.find((row) => row.label === "Chrome")).toMatchObject({
        views: 4,
        visitors: 3,
        sessions: 3,
      });
      expect(deduped.rows.find((row) => row.isOther)).toMatchObject({
        views: 4,
        visitors: 3,
        sessions: 3,
      });
      expect(
        deduped.columns.find((col) => col.label === "desktop"),
      ).toMatchObject({ views: 4, visitors: 3, sessions: 3 });
      expect(d1.calls).toHaveLength(2);
      const plan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${d1.calls[0].sql}`)
        .all(...d1.calls[0].bindings) as Array<{ detail: string }>;
      expect(
        plan.filter((row) => row.detail.includes("SEARCH visits USING INDEX")),
      ).toHaveLength(1);
    } finally {
      d1.close();
    }
  });

  it("executes the consolidated browser cross SQL against a SQLite fixture", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const insert = d1.database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, started_at, browser, os
      ) VALUES (?, 'site-1', ?, ?, ?, ?, ?)
    `);
    const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);

    insert.run(
      "chrome-windows-1",
      "chrome-1",
      "session-1",
      at(15),
      "Chrome",
      "Windows",
    );
    insert.run(
      "chrome-windows-2",
      "chrome-2",
      "session-2",
      at(20),
      "Chrome",
      "Windows",
    );
    insert.run(
      "chrome-mac",
      "chrome-3",
      "session-3",
      at(25),
      "Chrome",
      "macOS",
    );
    insert.run("edge-windows", "edge", "session-4", at(30), "Edge", "Windows");
    insert.run("safari-mac", "safari", "session-5", at(35), "Safari", "macOS");
    insert.run(
      "outside-window",
      "outside",
      "session-6",
      at(5),
      "Chrome",
      "Windows",
    );

    try {
      const { operatingSystem: result } =
        await queryBrowserCrossBreakdownFromD1(
          env,
          "site-1",
          window,
          EMPTY_FILTER_DOCUMENT,
          2,
          1,
          1,
        );

      expect(result.columns).toEqual([
        {
          key: "windows",
          label: "Windows",
          views: 3,
          visitors: 3,
          sessions: 3,
        },
        {
          key: "other",
          label: SHARE_TREND_OTHER_LABEL,
          views: 2,
          visitors: 2,
          sessions: 2,
          isOther: true,
        },
      ]);
      expect(result.rows).toMatchObject([
        {
          key: "chrome",
          views: 3,
          visitors: 3,
          cells: [
            { key: "windows", views: 2, visitors: 2 },
            { key: "other", views: 1, visitors: 1, isOther: true },
          ],
        },
        {
          key: "edge",
          views: 1,
          visitors: 1,
          cells: [
            { key: "windows", views: 1, visitors: 1 },
            { key: "other", views: 0, visitors: 0, isOther: true },
          ],
        },
        {
          key: "other",
          views: 1,
          visitors: 1,
          isOther: true,
          cells: [
            { key: "windows", views: 0, visitors: 0 },
            { key: "other", views: 1, visitors: 1, isOther: true },
          ],
        },
      ]);
      expect(result.totalVisitors).toBe(5);
      expect(d1.calls).toHaveLength(1);
      const plan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${d1.calls[0].sql}`)
        .all(...d1.calls[0].bindings) as Array<{ detail: string }>;
      expect(
        plan.filter((row) => row.detail.includes("SEARCH visits USING INDEX")),
      ).toHaveLength(1);
    } finally {
      d1.close();
    }
  });

  it("materializes shared radar sources against a SQLite fixture", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const window = queryWindow();
    const insert = d1.database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, started_at, browser,
        referrer_host, duration_ms
      ) VALUES (?, 'site-1', ?, ?, ?, ?, ?, ?)
    `);
    const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);

    insert.run(
      "chrome-first",
      "chrome-a",
      "session-1",
      at(15),
      "Chrome",
      "news.example",
      100,
    );
    insert.run(
      "chrome-last",
      "chrome-a",
      "session-1",
      at(20),
      "Chrome",
      "news.example",
      200,
    );
    insert.run(
      "chrome-bounce",
      "chrome-b",
      "session-2",
      at(25),
      "Chrome",
      "news.example",
      400,
    );
    insert.run("firefox", "firefox", "session-3", at(30), "Firefox", "", 50);
    insert.run(
      "outside-window",
      "outside",
      "session-4",
      at(5),
      "Chrome",
      "news.example",
      1,
    );

    try {
      await expect(
        queryBrowserRadarFromD1(env, "site-1", window, EMPTY_FILTER_DOCUMENT),
      ).resolves.toEqual([
        {
          browser: "Chrome",
          sessions: 2,
          bounces: 1,
          avgDurationMs: 350,
          avgDepth: 1.5,
          visitors: 2,
          returningVisitors: 0,
          avgFrequency: 1,
          trafficShare: 2 / 3,
        },
        {
          browser: "Firefox",
          sessions: 1,
          bounces: 1,
          avgDurationMs: 50,
          avgDepth: 1,
          visitors: 1,
          returningVisitors: 0,
          avgFrequency: 1,
          trafficShare: 1 / 3,
        },
      ]);
      await expect(
        queryReferrerRadarFromD1(
          env,
          "site-1",
          window,
          EMPTY_FILTER_DOCUMENT,
          2,
        ),
      ).resolves.toEqual([
        {
          referrer: "news.example",
          sessions: 2,
          bounces: 1,
          avgDurationMs: 350,
          avgDepth: 1.5,
          visitors: 2,
          returningVisitors: 0,
          avgFrequency: 1,
          trafficShare: 2 / 3,
        },
        {
          referrer: "",
          sessions: 1,
          bounces: 1,
          avgDurationMs: 50,
          avgDepth: 1,
          visitors: 1,
          returningVisitors: 0,
          avgFrequency: 1,
          trafficShare: 1 / 3,
        },
      ]);

      expect(d1.calls).toHaveLength(2);
      for (const call of d1.calls) {
        expect(call.sql).toContain("visit_groups AS MATERIALIZED");
        const plan = d1.database
          .prepare(`EXPLAIN QUERY PLAN ${call.sql}`)
          .all(...call.bindings) as Array<{ detail: string }>;
        expect(
          plan.filter((row) =>
            row.detail.includes("SEARCH visits USING INDEX"),
          ),
        ).toHaveLength(1);
      }
    } finally {
      d1.close();
    }
  });

  it("maps browser version breakdown rows and captures SQL bindings", async () => {
    const siteId = "site-1";
    const window = queryWindow();
    const { env, calls } = createD1Env([
      [
        {
          browser: "Chrome",
          views: 50,
          visitors: 25,
          sessions: 20,
          version: "124",
          versionViews: 30,
          versionVisitors: 20,
          versionSessions: 18,
        },
        {
          browser: "Chrome",
          views: 50,
          visitors: 25,
          sessions: 20,
          version: BROWSER_VERSION_UNKNOWN_TOKEN,
          versionViews: 8,
          versionVisitors: 3,
          versionSessions: 2,
        },
        {
          browser: "Chrome",
          views: 50,
          visitors: 25,
          sessions: 20,
          version: "123",
          versionViews: 4,
          versionVisitors: 2,
          versionSessions: 2,
        },
        {
          browser: "Chrome",
          views: 50,
          visitors: 25,
          sessions: 20,
          version: "122",
          versionViews: 1,
          versionVisitors: 1,
          versionSessions: 1,
        },
        {
          browser: "Safari",
          views: 10,
          visitors: 5,
          sessions: 4,
          version: "17",
          versionViews: 9,
          versionVisitors: 5,
          versionSessions: 4,
        },
        {
          browser: "NoVisitors",
          views: 99,
          visitors: 0,
          sessions: 0,
          version: "",
          versionViews: 0,
          versionVisitors: 0,
          versionSessions: 0,
        },
      ],
    ]);

    const result = await queryBrowserVersionBreakdownFromD1(
      env,
      siteId,
      window,
      EMPTY_FILTER_DOCUMENT,
      2,
      2,
    );

    expect(result).toEqual([
      {
        browser: "Chrome",
        views: 50,
        visitors: 25,
        sessions: 20,
        versions: [
          { key: "124", label: "124", views: 30, visitors: 20, sessions: 18 },
          {
            key: "unknown",
            label: "Unknown",
            views: 8,
            visitors: 3,
            sessions: 2,
            isUnknown: true,
          },
          {
            key: "other",
            label: SHARE_TREND_OTHER_LABEL,
            views: 5,
            visitors: 3,
            sessions: 3,
            isOther: true,
          },
        ],
      },
      {
        browser: "Safari",
        views: 10,
        visitors: 5,
        sessions: 4,
        versions: [
          { key: "17", label: "17", views: 9, visitors: 5, sessions: 4 },
        ],
      },
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0].bindings).toEqual([...visitBindings(siteId, window), 2]);
    expect(calls[0].sql).toContain(BROWSER_VERSION_UNKNOWN_TOKEN);
  });

  it("splits only the versions of Safari into minors when asked to", async () => {
    const { env, d1 } = createSqliteTrendEnv();
    const insert = d1.database.prepare(
      "INSERT INTO visits(visit_id,site_id,visitor_id,session_id,started_at,browser,browser_version) VALUES(?,'site-1',?,?,?,?,?)",
    );
    const visits: [string, string][] = [
      ["Safari", "17.4.1"],
      ["Safari", "17.4"],
      ["Safari", "17.10"],
      ["Safari", "17"],
      ["Safari", ""],
      ["Mobile Safari", "18.5"],
      ["Mobile Safari", "18.6.2"],
      ["Chrome", "140.0.0.0"],
      ["Chrome", "140.1.0.0"],
    ];
    visits.forEach(([browser, version], id) =>
      insert.run(
        `visit-${id}`,
        `visitor-${id}`,
        `session-${id}`,
        Date.UTC(2026, 0, 1, 0, 10),
        browser,
        version,
      ),
    );
    const versions = async (minorVersions?: boolean) =>
      Object.fromEntries(
        (
          await queryBrowserVersionBreakdownFromD1(
            env,
            "site-1",
            queryWindow(),
            EMPTY_FILTER_DOCUMENT,
            0,
            0,
            minorVersions,
          )
        ).map((row) => [
          row.browser,
          Object.fromEntries(
            row.versions.map((version) => [version.label, version.visitors]),
          ),
        ]),
      );
    try {
      expect(await versions()).toEqual({
        Safari: { "17": 4, Unknown: 1 },
        "Mobile Safari": { "18": 2 },
        Chrome: { "140": 2 },
      });
      expect(await versions(true)).toEqual({
        Safari: { "17": 1, "17.4": 2, "17.10": 1, Unknown: 1 },
        "Mobile Safari": { "18.5": 1, "18.6": 1 },
        Chrome: { "140": 2 },
      });
    } finally {
      d1.close();
    }
  });

  it("lists all versions of a browser with a limit of 0", async () => {
    const row = { browser: "Chrome", views: 90, visitors: 45, sessions: 45 };
    const { env } = createD1Env([
      Array.from({ length: 9 }, (_, index) => ({
        ...row,
        version: String(120 + index),
        versionViews: 10,
        versionVisitors: 5,
        versionSessions: 5,
      })),
    ]);
    const [chrome] = await queryBrowserVersionBreakdownFromD1(
      env,
      "site-1",
      queryWindow(),
      EMPTY_FILTER_DOCUMENT,
      0,
      0,
    );
    expect(chrome!.versions).toHaveLength(9);
    expect(chrome!.versions.some((version) => version.isOther)).toBe(false);
  });

  it("maps shared trend rows with top labels, other bucket, filters, and time buckets", async () => {
    const siteId = "site-1";
    const window = queryWindow();
    const filters: FilterDocument = filterFixture({
      country: "US",
      clientDeviceType: "desktop",
    });
    const { env, calls } = createD1Env([
      [
        { label: "Chrome", views: "12", visitors: "7", sessions: "5" },
        { label: "Firefox", views: 4, visitors: 2, sessions: 2 },
        { label: "", views: 10, visitors: 4, sessions: 4 },
      ],
      [
        { label: "Chrome", views: 13, visitors: 8, sessions: 6 },
        { label: "Firefox", views: 4, visitors: 2, sessions: 2 },
        {
          label: SHARE_TREND_OTHER_TOKEN,
          views: 3,
          visitors: 1,
          sessions: 1,
        },
        { label: "NoVisitors", views: 99, visitors: 0, sessions: 0 },
      ],
      [
        { bucket: 0, label: "Chrome", views: 6, visitors: 4, sessions: 3 },
        {
          bucket: 0,
          label: SHARE_TREND_OTHER_TOKEN,
          views: 1,
          visitors: 1,
          sessions: 1,
        },
        { bucket: 1, label: "Firefox", views: 4, visitors: 2, sessions: 2 },
        { bucket: 1, label: "Ignored", views: 2, visitors: 1, sessions: 1 },
      ],
    ]);

    const result = await queryBrowserTrendFromD1(
      env,
      siteId,
      window,
      "hour",
      filters,
      99,
    );

    expect(result.series).toEqual([
      { key: "chrome", label: "Chrome", views: 13, visitors: 8, sessions: 6 },
      { key: "firefox", label: "Firefox", views: 4, visitors: 2, sessions: 2 },
      {
        key: "other",
        label: SHARE_TREND_OTHER_LABEL,
        views: 3,
        visitors: 1,
        sessions: 1,
        isOther: true,
      },
    ]);
    expect(result.data).toEqual([
      {
        bucket: 0,
        timestampMs: Date.UTC(2026, 0, 1, 0),
        totalVisitors: 5,
        visitorsBySeries: { chrome: 4, firefox: 0, other: 1 },
      },
      {
        bucket: 1,
        timestampMs: Date.UTC(2026, 0, 1, 1),
        totalVisitors: 2,
        visitorsBySeries: { chrome: 0, firefox: 2, other: 0 },
      },
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("TRIM(COALESCE(browser, '')) AS value_0");
    expect(calls[0].sql).toContain(
      `LOWER(${sqlTrimExpression("visit_source.country")}) = ?`,
    );
    expect(calls[0].bindings).toEqual([
      ...visitBindings(siteId, window),
      "desktop",
      "us",
      window.startMs,
      window.endExclusiveMs,
      "desktop",
      "us",
      12,
    ]);
  });
});
