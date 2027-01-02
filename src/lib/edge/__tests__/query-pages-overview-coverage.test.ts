import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  analyticsFilterRegistry,
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
  type FilterDocument,
  prepareScopedQuery,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { handleFilterValuesContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/filter-values";
import {
  handleOverviewContract as handleOverview,
  handleTrendContract as handleTrend,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/overview";
import { handleOverviewGeoPointsContract as handleOverviewGeoPoints } from "@/lib/edge/analytics/interfaces/dashboard/protocol/overview-extras";
import { handleOverviewTabContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/overview-tabs";
import {
  handlePagesContract as handlePages,
  handlePagesDashboardContract as handlePagesDashboard,
  handleReferrersContract as handleReferrers,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/pages";
import { installLegacyEventWriteThrough } from "@/lib/edge/analytics/providers/d1/internal/__tests__/m3-event-fixture";
import {
  buildTimeBuckets,
  mapDimensionRows,
  type QueryWindow,
  timeBucketCase,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  querySessionPathDimensionFromD1,
  querySessionPathDimensionPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/dimensions";
import { queryVisitorListPageFromD1 } from "@/lib/edge/analytics/providers/d1/internal/journey-list-queries";
import { onOrAfterRetention } from "@/lib/edge/analytics/providers/d1/internal/journey-retention";
import { queryRetentionFromD1 } from "@/lib/edge/analytics/providers/d1/internal/journey-retention";
import {
  queryLatestSiteActivity,
  queryOverviewAggregate,
  queryOverviewFromD1,
  queryTrendFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/overview";
import {
  decodePagesCursor,
  queryDimensionAggregate,
  queryPageCardDetailsFromD1,
  queryPageCardMetricsAndDetailsFromD1,
  queryPageCardMetricsFromD1,
  queryPageCardTitlesFromD1,
  queryPageCardTrendFromD1,
  queryPagesAggregate,
  queryPagesFromD1,
  queryPagesPageFromD1,
  queryPagesWithTabsFromD1,
  queryPageTabsAggregate,
  queryTopPagesFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/pages";
import { queryPagesDashboard } from "@/lib/edge/analytics/providers/d1/internal/pages-dashboard";
import {
  decodeReferrersCursor,
  queryReferrerAggregate,
  queryReferrersPageFromD1,
  queryReferrerSummaryFromD1,
  queryTopReferrersFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/referrers";
import type { Env } from "@/lib/edge/types";
import { parseFilterDsl, serializeFilterParams } from "@/lib/filter-contract";

import { filterFixture } from "./filter-fixtures";
import { installVisitSiteIdentityFixture } from "./site-identity-fixture";
type D1Row = Record<string, unknown>;
type QueryBinding = string | number | null;
interface QueryCall {
  sql: string;
  bindings: QueryBinding[];
}
const siteId = "site-pages";
const baseMs = Date.UTC(2026, 0, 2, 1);
const window: QueryWindow = {
  startMs: baseMs,
  endExclusiveMs: baseMs + 2 * 60 * 60 * 1000,
  nowMs: baseMs + 3 * 60 * 60 * 1000,
  timeZone: "UTC",
};
function createD1Env(
  resultSets: D1Row[][],
  rowsRead?: number,
): {
  env: Env;
  calls: QueryCall[];
  prepare: ReturnType<typeof vi.fn>;
} {
  const calls: QueryCall[] = [];
  const pendingResults = [...resultSets];
  const prepare = vi.fn((sql: string) => ({
    bind: vi.fn((...bindings: QueryBinding[]) => ({
      all: vi.fn(async () => {
        calls.push({ sql, bindings });
        return {
          results: pendingResults.shift() ?? [],
          ...(rowsRead === undefined ? {} : { meta: { rows_read: rowsRead } }),
        };
      }),
    })),
  }));
  const batch = (statements: { all: () => Promise<unknown> }[]) =>
    Promise.all(statements.map((statement) => statement.all()));

  return {
    env: {
      DB: { prepare, batch } as unknown as D1Database,
      DAILY_SALT_SECRET: "test-secret",
      INGEST_DO: {} as DurableObjectNamespace,
    },
    calls,
    prepare,
  };
}
function installDirectEventFilterTables(database: DatabaseSync): void {
  const columns = database
    .prepare("PRAGMA table_info(custom_events)")
    .all() as Array<{ name?: string }>;
  if (columns.some((column) => column.name === "event_pk")) return;
  database.exec(`
    DROP TABLE IF EXISTS custom_events;
    DROP TABLE IF EXISTS custom_event_names;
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
      occurred_at INTEGER NOT NULL
    );
  `);
  installLegacyEventWriteThrough(database);
}
function createScopedOverviewSqliteEnv(): {
  env: Env;
  database: DatabaseSync;
  close: () => void;
} {
  const database = new DatabaseSync(":memory:");
  for (const migration of [
    "migrations/0008_rebuild_analytics.sql",
    "migrations/0013_add_visit_performance_metrics.sql",
    "migrations/0017_structured_custom_events.sql",
    "migrations/0019_add_user_identity.sql",
  ]) {
    database.exec(readFileSync(migration, "utf8"));
  }
  installVisitSiteIdentityFixture(database);
  database.exec(`
    ALTER TABLE custom_event_names ADD COLUMN site_pk INTEGER;
    ALTER TABLE custom_events ADD COLUMN site_pk INTEGER;

    CREATE TRIGGER test_custom_event_names_site_pk
    AFTER INSERT ON custom_event_names
    WHEN NEW.site_pk IS NULL
    BEGIN
      UPDATE custom_event_names
      SET site_pk = (SELECT site_pk FROM site_identities WHERE site_id = NEW.site_id)
      WHERE id = NEW.id;
    END;

    CREATE TRIGGER test_custom_events_site_pk
    AFTER INSERT ON custom_events
    WHEN NEW.site_pk IS NULL
    BEGIN
      UPDATE custom_events
      SET site_pk = (SELECT site_pk FROM site_identities WHERE site_id = NEW.site_id)
      WHERE event_pk = NEW.event_pk;
    END;
  `);
  installLegacyEventWriteThrough(database);
  const env = {
    DB: {
      prepare: (sql: string) => ({
        bind: (...bindings: QueryBinding[]) => ({
          all: async () => ({
            results: database.prepare(sql).all(...bindings) as D1Row[],
          }),
        }),
      }),
    },
  } as unknown as Env;
  return { env, database, close: () => database.close() };
}
function visitBindings(targetWindow = window): QueryBinding[] {
  return [siteId, targetWindow.startMs, targetWindow.endExclusiveMs];
}
function url(path: string, params: Record<string, string | number | boolean>) {
  const parsed = new URL(`https://edge.test${path}`);
  for (const [key, value] of Object.entries(params)) {
    parsed.searchParams.set(key, String(value));
  }
  return parsed;
}
describe("edge pages D1 queries", () => {
  it("queries top pages with details, filters, numeric mapping, and limit binding", async () => {
    const { env, calls } = createD1Env([
      [
        {
          pathname: "/pricing",
          queryValue: "plan=pro",
          hashValue: "faq",
          views: "12",
          sessions: "5",
        },
      ],
    ]);

    await expect(
      queryTopPagesFromD1(
        env,
        siteId,
        window,
        15,
        true,
        filterFixture({
          country: "US",
          hostname: "Example.COM",
          path: "/pricing",
        }),
      ),
    ).resolves.toEqual([
      {
        pathname: "/pricing",
        query: "plan=pro",
        hash: "faq",
        views: 12,
        sessions: 5,
      },
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("query_string AS queryValue");
    expect(calls[0].sql).toContain("hash_fragment AS hashValue");
    expect(calls[0].sql).toContain("GROUP BY pathname, queryValue, hashValue");
    expect(calls[0].bindings).toEqual([
      ...visitBindings(),
      "us",
      "example.com",
      "/pricing",
      window.startMs,
      window.endExclusiveMs,
      "us",
      "example.com",
      "/pricing",
      15,
    ]);
  });

  it("keeps the combined page and tabs reader read-only for empty and scoped pages", async () => {
    const empty = createD1Env([[]]);
    await expect(
      queryPagesWithTabsFromD1(
        empty.env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        5,
        false,
      ),
    ).resolves.toEqual({
      pages: {
        items: [],
        pagination: {
          limit: 5,
          returned: 0,
          hasMore: false,
          nextCursor: null,
        },
      },
      tabs: { path: [], title: [], hostname: [], entry: [], exit: [] },
    });
    expect(empty.calls).toHaveLength(1);
    expect(empty.calls[0]?.sql).toContain("filtered_visits AS MATERIALIZED");
    expect(empty.calls[0]?.sql).toContain("'' AS queryValue");
    expect(empty.calls[0]?.sql).toContain("'' AS hashValue");

    const filtered = createD1Env([[]]);
    await queryPagesWithTabsFromD1(
      filtered.env,
      siteId,
      window,
      filterFixture({ browser: "Chrome" }),
      5,
      true,
    );
    expect(filtered.calls[0]?.sql).not.toContain("matched_sessions");

    const prepared = prepareScopedQuery("pages", {
      context: siteQueryContext(siteId, "private-dashboard"),
      time: createQueryTime(
        window.startMs,
        window.endExclusiveMs,
        "UTC",
        window.nowMs,
      ),
      filters: filterFixture({ path: "/docs" }),
      scopePreference: "visitor",
    } as never);
    const scoped = createD1Env([
      [
        {
          rowType: "page",
          pathname: "/docs",
          queryValue: "",
          hashValue: "",
          views: 2,
          sessions: 1,
        },
        {
          rowType: "page",
          pathname: "/other",
          queryValue: "",
          hashValue: "",
          views: 1,
          sessions: 1,
        },
      ],
    ]);
    await expect(
      queryPagesWithTabsFromD1(
        scoped.env,
        siteId,
        window,
        prepared.filters!,
        1,
        false,
        {
          views: 3,
          sessions: 2,
          pathname: "/before",
          query: "",
          hash: "",
        },
      ),
    ).resolves.toMatchObject({
      pages: {
        items: [{ pathname: "/docs" }],
        pagination: { limit: 1, returned: 1, hasMore: true },
      },
    });
    expect(scoped.calls).toHaveLength(1);
    expect(scoped.calls[0]?.sql).toContain("scope_raw_visits AS MATERIALIZED");
    expect(scoped.calls[0]?.bindings.length).toBeGreaterThan(3);
  });

  it("keeps combined pages and tabs results identical to the legacy readers", async () => {
    const { env, database, close } = createScopedOverviewSqliteEnv();
    const insert = database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname, title, query_string, hash_fragment
      ) VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, ?, ?, ?, ?)
    `);

    try {
      insert.run(
        "pages-session-1-first",
        siteId,
        "visitor-1",
        "session-1",
        baseMs,
        baseMs,
        "/",
        "example.test",
        "Home",
        "",
        "",
      );
      insert.run(
        "pages-session-1-last",
        siteId,
        "visitor-1",
        "session-1",
        baseMs + 1,
        baseMs + 1,
        "/pricing",
        "example.test",
        "Pricing",
        "",
        "",
      );
      insert.run(
        "pages-session-2",
        siteId,
        "visitor-2",
        "session-2",
        baseMs + 2,
        baseMs + 2,
        "/pricing",
        "example.test",
        "Pricing",
        "",
        "",
      );
      insert.run(
        "pages-outside-window",
        siteId,
        "visitor-outside",
        "session-outside",
        window.endExclusiveMs,
        window.endExclusiveMs,
        "/outside",
        "outside.test",
        "Outside",
        "",
        "",
      );

      const combined = await queryPagesWithTabsFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
        true,
      );
      const legacyPages = await queryPagesPageFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
        true,
      );
      const legacyTabs = await queryPageTabsAggregate(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
      );

      expect(combined.pages).toEqual(legacyPages);
      expect(combined.tabs).toEqual(legacyTabs);
      expect(combined.pages.items).toEqual([
        { pathname: "/pricing", query: "", hash: "", views: 2, sessions: 2 },
        { pathname: "/", query: "", hash: "", views: 1, sessions: 1 },
      ]);
      expect(combined.tabs).toMatchObject({
        path: [
          { value: "/pricing", views: 2, sessions: 2, visitors: 2 },
          { value: "/", views: 1, sessions: 1, visitors: 1 },
        ],
        entry: [
          { value: "/", views: 1, sessions: 1, visitors: 1 },
          { value: "/pricing", views: 1, sessions: 1, visitors: 1 },
        ],
        exit: [{ value: "/pricing", views: 2, sessions: 2, visitors: 2 }],
      });
    } finally {
      close();
    }
  });

  it("keeps deterministic session edges and the first valid visit's visitor in every reader", async () => {
    const { env, database, close } = createScopedOverviewSqliteEnv();
    const insert = database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname, title, query_string, hash_fragment
      ) VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, ?, ?, '', '')
    `);
    try {
      const add = (
        id: string,
        visitor: string,
        session: string,
        at: number,
        path: string,
      ) =>
        insert.run(
          id,
          siteId,
          visitor,
          session,
          at,
          at,
          path,
          "example.test",
          "Page",
        );
      // Blank paths are ignored, tied timestamps use the visit ID, and
      // visitor attribution belongs to the first *valid* pathname.
      add("a-blank", "ignored", "s1", baseMs, "   ");
      add("c-exit", "changed-1", "s1", baseMs + 1, "/exit");
      add("b-entry", "shared", "s1", baseMs + 1, " /entry ");
      add("d-blank", "ignored-late", "s1", baseMs + 2, "");
      add("e-entry", "shared", "s2", baseMs, "/entry");
      add("f-exit", "changed-2", "s2", baseMs + 2, "/exit");
      add("g-empty-session", "ignored", "", baseMs + 1, "/ignored");
      add("h-single", "single", "s3", baseMs + 3, "/single");
      add("i-outside", "outside", "s1", window.endExclusiveMs, "/outside");
      const expected = {
        entry: [
          { value: "/entry", views: 2, sessions: 2, visitors: 1 },
          { value: "/single", views: 1, sessions: 1, visitors: 1 },
        ],
        exit: [
          { value: "/exit", views: 2, sessions: 2, visitors: 1 },
          { value: "/single", views: 1, sessions: 1, visitors: 1 },
        ],
      };
      const tabs = await queryPageTabsAggregate(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
      );
      const combined = await queryPagesWithTabsFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
        false,
      );
      for (const kind of ["entry", "exit"] as const) {
        expect(tabs[kind]).toEqual(expected[kind]);
        expect(combined.tabs[kind]).toEqual(expected[kind]);
        expect(
          await querySessionPathDimensionFromD1(
            env,
            siteId,
            window,
            EMPTY_FILTER_DOCUMENT,
            10,
            kind,
          ),
        ).toEqual(expected[kind]);
        expect(
          (
            await querySessionPathDimensionPageFromD1(
              env,
              siteId,
              window,
              EMPTY_FILTER_DOCUMENT,
              10,
              kind,
            )
          ).items,
        ).toEqual(expected[kind]);
      }
    } finally {
      close();
    }
  });

  it("omits query and hash details when details are disabled", async () => {
    const { env, calls } = createD1Env([[{ pathname: "/docs", views: 3 }]]);

    await expect(
      queryTopPagesFromD1(env, siteId, window, 5, false, EMPTY_FILTER_DOCUMENT),
    ).resolves.toEqual([
      { pathname: "/docs", query: "", hash: "", views: 3, sessions: 0 },
    ]);

    expect(calls[0].sql).toContain("'' AS queryValue");
    expect(calls[0].sql).toContain("'' AS hashValue");
    expect(calls[0].bindings).toEqual([...visitBindings(), 5]);
  });

  it("keeps the combined path tab normalization identical to the legacy reader", async () => {
    const { env, database, close } = createScopedOverviewSqliteEnv();
    const insert = database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname, title, query_string, hash_fragment
      ) VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, ?, ?, ?, ?)
    `);

    try {
      insert.run(
        "pages-trimmed-path",
        siteId,
        "visitor-trimmed",
        "session-trimmed",
        baseMs,
        baseMs,
        " /trimmed ",
        "example.test",
        "Trimmed",
        "",
        "",
      );

      const combined = await queryPagesWithTabsFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
        true,
      );
      const legacy = await queryPageTabsAggregate(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
      );

      expect(combined.tabs).toEqual(legacy);
      expect(combined.tabs.path).toEqual([
        { value: "/trimmed", views: 1, sessions: 1, visitors: 1 },
      ]);
    } finally {
      close();
    }
  });

  it("normalizes sparse rows from the combined pages and tabs reader", async () => {
    const { env } = createD1Env([
      [
        {
          rowType: "page",
          pathname: null,
          queryValue: undefined,
          hashValue: null,
          views: undefined,
          sessions: null,
        },
        {
          rowType: "tab",
          cardType: null,
          value: null,
          views: null,
          sessions: undefined,
          visitors: null,
        },
      ],
    ]);

    await expect(
      queryPagesWithTabsFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        5,
        false,
      ),
    ).resolves.toEqual({
      pages: {
        items: [{ pathname: "", query: "", hash: "", views: 0, sessions: 0 }],
        pagination: {
          limit: 5,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
      tabs: { path: [], title: [], hostname: [], entry: [], exit: [] },
    });
  });

  it("normalizes sparse top page rows", async () => {
    const { env } = createD1Env([
      [
        {
          pathname: null,
          queryValue: undefined,
          hashValue: null,
          views: undefined,
          sessions: null,
        },
      ],
    ]);

    await expect(
      queryTopPagesFromD1(env, siteId, window, 1, true, EMPTY_FILTER_DOCUMENT),
    ).resolves.toEqual([
      { pathname: "", query: "", hash: "", views: 0, sessions: 0 },
    ]);
  });

  it("dedupes page card path filters, applies pagination, and maps aggregate rows", async () => {
    const { env, calls } = createD1Env([
      [
        {
          pathname: "/pricing",
          views: "8",
          sessions: "4",
          visitors: "3",
          entrances: "3",
          bounces: "1",
          totalDuration: "120000",
        },
      ],
    ]);

    await expect(
      queryPageCardMetricsFromD1(
        env,
        siteId,
        window,
        filterFixture({ browser: "Chrome" }),
        {
          pathnames: [" /pricing ", "/pricing", "", "/docs"],
          limit: 10,
          cursor: null,
        },
      ),
    ).resolves.toEqual([
      {
        pathname: "/pricing",
        views: 8,
        sessions: 4,
        visitors: 3,
        entrances: 3,
        bounces: 1,
        totalDuration: 120000,
        durationViews: 0,
      },
    ]);

    expect(calls[0].sql).toContain("sum(entryKind = 2) AS bounces");
    expect(calls[0].sql).toContain("TRIM(COALESCE(pathname, '')) IN (?, ?)");
    expect(calls[0].sql).toContain("LIMIT ?");
    expect(calls[0].sql).toContain("LIMIT 1 OFFSET 1");
    expect(calls[0].bindings).toEqual([
      ...visitBindings(),
      "Chrome",
      window.startMs,
      window.endExclusiveMs,
      "Chrome",
      "/pricing",
      "/docs",
      10,
    ]);
  });

  it("maps sparse page card rows without pagination options", async () => {
    const { env, calls } = createD1Env([
      [
        {
          pathname: null,
          views: undefined,
          sessions: null,
          visitors: undefined,
          bounces: null,
          totalDuration: undefined,
          durationViews: null,
        },
      ],
    ]);

    await expect(
      queryPageCardMetricsFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        undefined,
      ),
    ).resolves.toEqual([
      {
        pathname: "",
        views: 0,
        sessions: 0,
        visitors: 0,
        entrances: 0,
        bounces: 0,
        totalDuration: 0,
        durationViews: 0,
      },
    ]);
    expect(calls[0].sql).not.toContain("LIMIT ? OFFSET ?");
    expect(calls[0].bindings).toEqual(visitBindings());
  });

  it("counts only actual entrances and full-session bounces across window and filter boundaries", async () => {
    const sqlite = createScopedOverviewSqliteEnv();
    const env = { ...sqlite.env, DAILY_SALT_SECRET: "test-secret" };
    const insert = sqlite.database.prepare(`
      INSERT INTO visits (visit_id, site_id, visitor_id, session_id, status,
        started_at, last_activity_at, pathname, hostname, duration_ms)
      VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', 1)
    `);
    try {
      const add = (id: string, session: string, at: number, path: string) =>
        insert.run(id, siteId, session, session, at, at, path);
      add("outside-entry", "a", window.startMs - 1000, "/landing");
      add("inside-followup", "a", window.startMs + 1000, "/inside");
      add("inside-entry", "b", window.startMs + 2000, "/landing");
      add("after-window", "b", window.endExclusiveMs, "/inside");
      add("bounce", "c", window.startMs + 3000, "/landing");
      add("other-entry", "d", window.startMs + 4000, "/elsewhere");
      add("other-followup", "d", window.startMs + 5000, "/inside");
      const rows = await queryPageCardMetricsFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        { pathnames: ["/inside", "/landing"] },
      );
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pathname: "/landing",
            views: 2,
            sessions: 2,
            entrances: 2,
            bounces: 1,
          }),
          expect.objectContaining({
            pathname: "/inside",
            views: 2,
            sessions: 2,
            entrances: 0,
            bounces: 0,
          }),
        ]),
      );
      const input = {
        window,
        filters: EMPTY_FILTER_DOCUMENT,
        interval: "hour" as const,
        sort: { key: "bounceRate" as const, direction: "desc" as const },
      };
      const result = await queryPagesDashboard(env, siteId, {
        ...input,
        page: { limit: 2, cursor: null },
      });
      expect(
        result.items.map((row) => [row.pathname, row.metrics.bounceRate]),
      ).toEqual([
        ["/landing", 0.5],
        ["/elsewhere", 0],
      ]);
      const rest = await queryPagesDashboard(env, siteId, {
        ...input,
        page: { limit: 2, cursor: result.pagination.nextCursor },
      });
      expect(
        rest.items.map((row) => [row.pathname, row.metrics.bounceRate]),
      ).toEqual([["/inside", null]]);
      // Compare with a previous window that contains the true entrance of a
      // session continuing into the current window. An absent entrance is not 0%.
      const comparison = {
        current: {
          time: createQueryTime(
            window.startMs,
            window.endExclusiveMs,
            window.timeZone,
            window.nowMs,
          ),
          filters: EMPTY_FILTER_DOCUMENT,
        },
        reference: {
          time: createQueryTime(
            window.startMs - 60_000,
            window.startMs,
            window.timeZone,
            window.nowMs,
          ),
          filters: EMPTY_FILTER_DOCUMENT,
        },
        metric: "bounceRate" as const,
        sortBy: "change" as const,
        direction: "desc" as const,
      };
      const firstComparison = await queryPagesDashboard(env, siteId, {
        ...input,
        comparison,
        page: { limit: 1, cursor: null },
      });
      expect(firstComparison.items[0]).toMatchObject({
        pathname: "/landing",
        metrics: { entrances: 2, bounceRate: 0.5 },
        reference: { entrances: 1, bounceRate: 0 },
        change: { bounceRate: { absolute: 0.5, relative: null } },
      });
      const remainingComparison = await queryPagesDashboard(env, siteId, {
        ...input,
        comparison,
        page: { limit: 10, cursor: firstComparison.pagination.nextCursor },
      });
      expect(
        remainingComparison.items.map((row) => ({
          path: row.pathname,
          reference: row.reference?.bounceRate,
          change: row.change?.bounceRate,
        })),
      ).toEqual([
        {
          path: "/elsewhere",
          reference: null,
          change: { absolute: null, relative: null },
        },
        {
          path: "/inside",
          reference: null,
          change: { absolute: null, relative: null },
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("materializes page-card visits once while counting complete session entrances and bounces", async () => {
    const database = new DatabaseSync(":memory:");
    for (const migration of [
      "migrations/0008_rebuild_analytics.sql",
      "migrations/0013_add_visit_performance_metrics.sql",
      "migrations/0019_add_user_identity.sql",
    ]) {
      database.exec(readFileSync(migration, "utf8"));
    }
    installVisitSiteIdentityFixture(database);
    installDirectEventFilterTables(database);
    const calls: QueryCall[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...bindings: QueryBinding[]) => {
            const call = { sql, bindings };
            calls.push(call);
            return {
              all: async () => ({
                results: database.prepare(sql).all(...bindings) as D1Row[],
              }),
            };
          },
        }),
      } as unknown as D1Database,
    } as Env;
    const insert = database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname, duration_ms
      ) VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', ?)
    `);

    try {
      insert.run(
        "root-first",
        siteId,
        "visitor-1",
        "session-1",
        baseMs,
        baseMs,
        "/",
        100,
      );
      insert.run(
        "root-last",
        siteId,
        "visitor-1",
        "session-1",
        baseMs + 1,
        baseMs + 1,
        "/",
        200,
      );
      insert.run(
        "pricing-first",
        siteId,
        "visitor-1",
        "session-2",
        baseMs + 2,
        baseMs + 2,
        "/pricing",
        50,
      );
      insert.run(
        "pricing-second",
        siteId,
        "visitor-2",
        "session-3",
        baseMs + 3,
        baseMs + 3,
        "/pricing",
        null,
      );
      insert.run(
        "outside-window",
        siteId,
        "visitor-3",
        "session-4",
        window.endExclusiveMs,
        window.endExclusiveMs,
        "/pricing",
        999,
      );

      await expect(
        queryPageCardMetricsFromD1(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
          undefined,
        ),
      ).resolves.toEqual([
        {
          pathname: "/pricing",
          views: 2,
          sessions: 2,
          visitors: 2,
          entrances: 2,
          bounces: 2,
          totalDuration: 50,
          durationViews: 0,
        },
        {
          pathname: "/",
          views: 2,
          sessions: 1,
          visitors: 1,
          entrances: 1,
          bounces: 0,
          totalDuration: 300,
          durationViews: 0,
        },
      ]);

      expect(calls).toHaveLength(1);
      expect(calls[0]?.sql).toContain("filtered_visits AS MATERIALIZED");
      const plan = database
        .prepare(`EXPLAIN QUERY PLAN ${calls[0]?.sql ?? "SELECT 1"}`)
        .all(...(calls[0]?.bindings ?? [])) as Array<{ detail: string }>;
      expect(
        plan.filter((row) => row.detail.includes("SEARCH visits USING INDEX")),
      ).toHaveLength(1);
      expect(
        plan.some((row) =>
          row.detail.includes("idx_visits_site_pk_started_at"),
        ),
      ).toBe(true);
    } finally {
      database.close();
    }
  });

  it("returns empty title and trend queries without touching D1 when pathnames are empty", async () => {
    const { env, prepare } = createD1Env([]);

    await expect(
      queryPageCardTitlesFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        ["", "  "],
        3,
      ),
    ).resolves.toEqual([]);
    await expect(
      queryPageCardTrendFromD1(
        env,
        siteId,
        window,
        "hour",
        EMPTY_FILTER_DOCUMENT,
        [],
      ),
    ).resolves.toEqual([]);

    expect(prepare).not.toHaveBeenCalled();
  });

  it("maps page card titles and hourly trend buckets with path filters", async () => {
    const { env, calls } = createD1Env([
      [
        { pathname: "/pricing", title: "Pricing", views: "6" },
        { pathname: "/pricing", title: "Plans", views: 2 },
      ],
      [
        { pathname: "/pricing", bucket: "0", views: "3", visitors: "2" },
        { pathname: "/pricing", bucket: 1, views: 5, visitors: 4 },
      ],
    ]);

    await expect(
      queryPageCardTitlesFromD1(
        env,
        siteId,
        window,
        filterFixture({ clientDeviceType: "desktop" }),
        ["/pricing"],
        2,
      ),
    ).resolves.toEqual([
      { pathname: "/pricing", title: "Pricing", views: 6 },
      { pathname: "/pricing", title: "Plans", views: 2 },
    ]);
    await expect(
      queryPageCardTrendFromD1(
        env,
        siteId,
        window,
        "hour",
        filterFixture({ clientDeviceType: "desktop" }),
        ["/pricing"],
      ),
    ).resolves.toEqual([
      {
        pathname: "/pricing",
        bucket: 0,
        timestampMs: Date.UTC(2026, 0, 2, 1),
        views: 3,
        visitors: 2,
      },
      {
        pathname: "/pricing",
        bucket: 1,
        timestampMs: Date.UTC(2026, 0, 2, 2),
        views: 5,
        visitors: 4,
      },
    ]);

    expect(calls[0].bindings).toEqual([
      ...visitBindings(),
      "desktop",
      window.startMs,
      window.endExclusiveMs,
      "desktop",
      "/pricing",
      2,
    ]);
    expect(calls[1].sql).toContain("CASE WHEN startedAt >=");
    expect(calls[1].bindings).toEqual([
      ...visitBindings(),
      "desktop",
      window.startMs,
      window.endExclusiveMs,
      "desktop",
      "/pricing",
    ]);
  });

  it("normalizes sparse page card title and trend rows", async () => {
    const { env } = createD1Env([
      [
        {
          pathname: null,
          title: undefined,
          views: null,
        },
      ],
      [
        {
          pathname: null,
          bucket: null,
          views: undefined,
          visitors: null,
        },
      ],
    ]);

    await expect(
      queryPageCardTitlesFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        ["/pricing"],
        3,
      ),
    ).resolves.toEqual([{ pathname: "", title: "", views: 0 }]);
    await expect(
      queryPageCardTrendFromD1(
        env,
        siteId,
        window,
        "hour",
        EMPTY_FILTER_DOCUMENT,
        ["/pricing"],
      ),
    ).resolves.toEqual([
      {
        pathname: "",
        bucket: 0,
        timestampMs: Date.UTC(2026, 0, 2, 1),
        views: 0,
        visitors: 0,
      },
    ]);
  });

  it("uses final scoped dataset bindings for page card queries", async () => {
    const { env, calls } = createD1Env([
      [{ pathname: "/pricing", title: "Pricing", views: 3 }],
      [{ pathname: "/pricing", bucket: 0, views: 2, visitors: 1 }],
    ]);
    const prepared = prepareScopedQuery("pages", {
      context: siteQueryContext("site-pages", "private-dashboard"),
      time: createQueryTime(
        window.startMs,
        window.endExclusiveMs,
        "UTC",
        window.nowMs,
      ),
      filters: filterFixture({ path: "/pricing" }),
      scopePreference: "visitor",
    } as never);

    await queryPageCardTitlesFromD1(
      env,
      siteId,
      window,
      prepared.filters!,
      ["/pricing"],
      3,
    );
    await queryPageCardTrendFromD1(
      env,
      siteId,
      window,
      "hour",
      prepared.filters!,
      ["/pricing"],
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]?.bindings.length).toBeGreaterThan(3);
    expect(calls[1]?.bindings.length).toBeGreaterThan(3);
    expect(calls[0]?.sql).toContain("scope_final_visits");
    expect(calls[1]?.sql).toContain("scope_final_visits");
  });

  it("uses prepared scoped datasets for top pages and dashboard comparisons", async () => {
    const prepared = prepareScopedQuery("pages", {
      context: siteQueryContext("site-pages", "private-dashboard"),
      time: createQueryTime(
        window.startMs,
        window.endExclusiveMs,
        "UTC",
        window.nowMs,
      ),
      filters: filterFixture({ path: "/pricing" }),
      scopePreference: "visitor",
    } as never);

    const topPages = createD1Env([[]]);
    await queryTopPagesFromD1(
      topPages.env,
      siteId,
      window,
      3,
      false,
      prepared.filters!,
    );
    expect(topPages.calls[0]?.sql).toContain("scope_final_visits");

    const dashboard = createD1Env([
      [
        {
          rowKind: "metric",
          pathname: "/pricing",
          current_views: 4,
          current_sessions: 2,
          current_visitors: 2,
          current_bounces: 1,
          current_total_duration: 2000,
          current_duration_views: 0,
          reference_views: 2,
          reference_sessions: 1,
          reference_visitors: 1,
          reference_bounces: 1,
          reference_total_duration: 1000,
          reference_duration_views: 0,
        },
      ],
      [],
    ]);
    await queryPagesDashboard(dashboard.env, siteId, {
      window,
      filters: prepared.filters!,
      interval: "day",
      page: { limit: 1, cursor: null },
      comparison: {
        current: {
          time: createQueryTime(
            window.startMs,
            window.endExclusiveMs,
            "UTC",
            window.nowMs,
          ),
          filters: prepared.filters!,
        },
        reference: {
          time: createQueryTime(
            window.startMs - 2 * 60 * 60 * 1000,
            window.startMs,
            "UTC",
            window.nowMs,
          ),
          filters: prepared.filters!,
        },
        metric: "views",
        sortBy: "current",
        direction: "desc",
      },
    });
    expect(dashboard.calls[0]?.sql).toContain("current_scope_final_visits");
  });
});
describe("edge paginated page and referrer readers", () => {
  it("returns a signed page cursor and accepts it on the next request", async () => {
    const filters = EMPTY_FILTER_DOCUMENT;
    const first = createD1Env([
      [
        { pathname: "/", queryValue: "", hashValue: "", views: 8, sessions: 5 },
        {
          pathname: "/docs",
          queryValue: "lang=en",
          hashValue: "intro",
          views: 6,
          sessions: 4,
        },
        {
          pathname: "/pricing",
          queryValue: "",
          hashValue: "",
          views: 4,
          sessions: 3,
        },
      ],
    ]);
    const firstPage = await queryPagesPageFromD1(
      first.env,
      siteId,
      window,
      filters,
      2,
      true,
    );

    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.pagination).toMatchObject({
      limit: 2,
      returned: 2,
      hasMore: true,
      nextCursor: expect.any(String),
    });
    expect(first.calls[0].bindings.at(-1)).toBe(3);

    const decoded = await decodePagesCursor(
      first.env,
      siteId,
      window,
      filters,
      true,
      firstPage.pagination.nextCursor,
    );
    expect(decoded).toEqual({
      views: 6,
      sessions: 4,
      pathname: "/docs",
      query: "lang=en",
      hash: "intro",
    });

    const second = createD1Env([
      [
        {
          pathname: "/pricing",
          queryValue: "",
          hashValue: "",
          views: 4,
          sessions: 3,
        },
      ],
    ]);
    await expect(
      queryPagesPageFromD1(
        second.env,
        siteId,
        window,
        filters,
        2,
        true,
        decoded,
        "public-share",
      ),
    ).resolves.toMatchObject({
      items: [{ pathname: "/pricing", views: 4 }],
      pagination: { hasMore: false, nextCursor: null },
    });
    expect(second.calls[0].sql).toContain("query_string AS queryValue");
    expect(second.calls[0].bindings).toContain(6);
  });

  it("paginates referrers with search, alternate sorting, and full URLs", async () => {
    const filters = EMPTY_FILTER_DOCUMENT;
    const first = createD1Env([
      [
        { referrer: "google.com", views: 10, sessions: 7, visitors: 6 },
        { referrer: "news.example", views: 8, sessions: 5, visitors: 4 },
      ],
    ]);
    const firstPage = await queryReferrersPageFromD1(
      first.env,
      siteId,
      window,
      filters,
      1,
      true,
      " News ",
      null,
      undefined,
      "public-share",
      "visitors",
      "asc",
    );

    expect(firstPage.items).toEqual([
      { referrer: "google.com", views: 10, sessions: 7, visitors: 6 },
    ]);
    expect(firstPage.pagination).toMatchObject({
      hasMore: true,
      nextCursor: expect.any(String),
    });
    expect(first.calls[0].sql).toContain("referrer_url");
    expect(first.calls[0].sql).toContain("WHERE LOWER(referrer) LIKE");

    const cursor = await decodeReferrersCursor(
      first.env,
      siteId,
      window,
      filters,
      true,
      " News ",
      firstPage.pagination.nextCursor,
      "public-share",
      "visitors",
      "asc",
    );
    expect(cursor).toEqual({
      primary: 6,
      secondary: 10,
      referrer: "google.com",
    });

    const second = createD1Env([
      [{ referrer: "news.example", views: 8, sessions: 5, visitors: 4 }],
    ]);
    await expect(
      queryReferrersPageFromD1(
        second.env,
        siteId,
        window,
        filters,
        2,
        false,
        undefined,
        cursor,
        undefined,
        "private-dashboard",
        "views",
        "desc",
      ),
    ).resolves.toMatchObject({
      items: [{ referrer: "news.example" }],
      pagination: { hasMore: false },
    });
    expect(second.calls[0].sql).toContain("referrer_host");
    expect(second.calls[0].bindings).toContain(10);
  });

  it("keeps referrer totals independent from the top-N source list", async () => {
    const { env, calls } = createD1Env([
      [
        {
          rowType: "summary",
          referrer: "",
          views: 20,
          directViews: 5,
          uniqueDomains: 3,
          uniqueLinks: 4,
        },
        { rowType: "top", referrer: "google.com", views: 10 },
        { rowType: "top", referrer: "news.example", views: 8 },
      ],
    ]);

    await expect(
      queryReferrerSummaryFromD1(env, siteId, window, EMPTY_FILTER_DOCUMENT, 1),
    ).resolves.toEqual({
      totalViews: 20,
      directViews: 5,
      externalViews: 15,
      uniqueDomains: 3,
      uniqueLinks: 4,
      truncated: true,
      topSources: [{ referrer: "google.com", views: 10 }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].bindings.at(-1)).toBe(2);

    const empty = createD1Env([[]]);
    await expect(
      queryReferrerSummaryFromD1(
        empty.env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        5,
      ),
    ).resolves.toMatchObject({
      totalViews: 0,
      topSources: [],
      truncated: false,
    });
  });

  it("returns an empty dashboard page without loading comparison details", async () => {
    const { env, calls } = createD1Env([[]]);
    await expect(
      queryPagesDashboard(env, siteId, {
        window,
        filters: EMPTY_FILTER_DOCUMENT,
        interval: "day",
        page: { limit: 3, cursor: null },
      }),
    ).resolves.toMatchObject({
      items: [],
      pagination: { limit: 3, returned: 0, hasMore: false, nextCursor: null },
    });
    expect(calls).toHaveLength(1);
  });

  it("keeps the legacy aggregate wrappers and enriches non-empty dashboard pages", async () => {
    const pageRow = {
      pathname: "/docs",
      queryValue: "",
      hashValue: "",
      views: 4,
      sessions: 3,
    };
    await expect(
      queryPagesFromD1(
        createD1Env([[pageRow]]).env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
        false,
      ),
    ).resolves.toEqual([
      { pathname: "/docs", query: "", hash: "", views: 4, sessions: 3 },
    ]);
    await expect(
      queryPagesAggregate(
        createD1Env([[pageRow]]).env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
        false,
      ),
    ).resolves.toHaveLength(1);
    await expect(
      queryPageTabsAggregate(
        createD1Env([
          [{ cardType: "path", value: "/docs", views: 4, sessions: 2 }],
        ]).env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
      ),
    ).resolves.toMatchObject({
      path: [{ value: "/docs", views: 4, sessions: 2 }],
    });
    await expect(
      queryReferrerAggregate(
        createD1Env([[{ referrer: "google.com", views: 4, sessions: 2 }]]).env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
        false,
      ),
    ).resolves.toEqual([
      { referrer: "google.com", views: 4, sessions: 2, visitors: 0 },
    ]);
    await expect(
      queryTopReferrersFromD1(
        createD1Env([[{ referrer: "news.example", views: 3, sessions: 2 }]])
          .env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        10,
        false,
      ),
    ).resolves.toEqual([
      { referrer: "news.example", views: 3, sessions: 2, visitors: 0 },
    ]);

    const dashboard = createD1Env([
      [
        {
          rowKind: "metric",
          pathname: "/docs",
          views: 10,
          sessions: 5,
          visitors: 4,
          bounces: 1,
          totalDuration: 5_000,
          durationViews: 4,
        },
        {
          rowKind: "title",
          pathname: "/docs",
          title: "Docs",
          views: 5,
          rowOrder: 1,
        },
        {
          rowKind: "title",
          pathname: "/docs",
          title: "Docs",
          views: 4,
          rowOrder: 2,
        },
        {
          rowKind: "title",
          pathname: "/docs",
          title: "Reference",
          views: 3,
          rowOrder: 3,
        },
        {
          rowKind: "title",
          pathname: "/docs",
          title: "",
          views: 2,
          rowOrder: 4,
        },
        {
          rowKind: "trend",
          pathname: "/docs",
          bucket: 0,
          views: 5,
          visitors: 3,
          rowOrder: 0,
        },
        {
          rowKind: "other",
          pathname: "/docs",
          bucket: 1,
          views: 1,
          visitors: 1,
          rowOrder: 1,
        },
      ],
      [
        {
          pathname: "/docs",
          views: 8,
          sessions: 4,
          visitors: 3,
          bounces: 2,
          totalDuration: 4_000,
          durationViews: 3,
        },
      ],
    ]);
    await expect(
      queryPagesDashboard(dashboard.env, siteId, {
        window,
        filters: EMPTY_FILTER_DOCUMENT,
        interval: "day",
        page: { limit: 3, cursor: null },
      }),
    ).resolves.toMatchObject({
      items: [
        {
          pathname: "/docs",
          titles: ["Docs", "Reference"],
          trend: [{ views: 5, visitors: 3 }],
        },
      ],
      pagination: { limit: 3, returned: 1, hasMore: false, nextCursor: null },
    });
    expect(dashboard.calls).toHaveLength(2);
  });

  it("decodes a dashboard cursor before loading the next page", async () => {
    const rows = (pathname: string, views: number, sessions: number) => ({
      rowKind: "metric",
      pathname,
      views,
      sessions,
      visitors: views,
      bounces: 0,
      totalDuration: 1_000,
      durationViews: 1,
    });
    const first = createD1Env([
      [rows("/first", 10, 5), rows("/second", 8, 4)],
      [],
    ]);
    const firstPage = await queryPagesDashboard(first.env, siteId, {
      window,
      filters: EMPTY_FILTER_DOCUMENT,
      interval: "day",
      page: { limit: 1, cursor: null },
    });
    expect(firstPage.pagination.nextCursor).toEqual(expect.any(String));

    const second = createD1Env([[rows("/second", 8, 4)], []]);
    await expect(
      queryPagesDashboard(second.env, siteId, {
        window,
        filters: EMPTY_FILTER_DOCUMENT,
        interval: "day",
        page: { limit: 1, cursor: firstPage.pagination.nextCursor },
      }),
    ).resolves.toMatchObject({
      items: [{ pathname: "/second" }],
      pagination: { hasMore: false, nextCursor: null },
    });
    expect(second.calls[0].sql).toContain("pathname > ?");
  });

  it("aggregates current and comparison page rows in one dashboard request", async () => {
    const comparison = {
      current: {
        time: createQueryTime(
          window.startMs,
          window.endExclusiveMs,
          window.timeZone,
          window.nowMs,
        ),
        filters: EMPTY_FILTER_DOCUMENT,
      },
      reference: {
        time: createQueryTime(
          window.startMs - 2 * 60 * 60 * 1000,
          window.startMs,
          window.timeZone,
          window.nowMs,
        ),
        filters: EMPTY_FILTER_DOCUMENT,
      },
      metric: "views" as const,
      sortBy: "current" as const,
      direction: "desc" as const,
    };
    const rows = (
      pathname: string,
      currentViews: number,
      referenceViews: number,
    ) => ({
      rowKind: "metric",
      pathname,
      current_views: currentViews,
      current_sessions: 2,
      current_visitors: 2,
      current_bounces: 1,
      current_total_duration: 4_000,
      current_duration_views: 0,
      reference_views: referenceViews,
      reference_sessions: 1,
      reference_visitors: 1,
      reference_bounces: 1,
      reference_total_duration: 2_000,
      reference_duration_views: 0,
    });
    const first = createD1Env([
      [
        rows("/current", 10, 5),
        rows("/next", 8, 4),
        { rowKind: "title", pathname: "/current", title: "Current", views: 3 },
      ],
    ]);
    const firstPage = await queryPagesDashboard(first.env, siteId, {
      window,
      filters: EMPTY_FILTER_DOCUMENT,
      interval: "day",
      page: { limit: 1, cursor: null },
      comparison,
    });
    expect(firstPage.items[0]).toMatchObject({
      pathname: "/current",
      titles: ["Current"],
      metrics: { views: 10, sessions: 2 },
      reference: { views: 5, sessions: 1 },
      change: {
        views: { absolute: 5, relative: 100 },
      },
    });
    expect(firstPage.pagination).toMatchObject({
      hasMore: true,
      nextCursor: expect.any(String),
    });

    const second = createD1Env([[rows("/next", 8, 4)]]);
    await expect(
      queryPagesDashboard(second.env, siteId, {
        window,
        filters: EMPTY_FILTER_DOCUMENT,
        interval: "day",
        page: { limit: 1, cursor: firstPage.pagination.nextCursor },
        comparison,
      }),
    ).resolves.toMatchObject({
      items: [{ pathname: "/next" }],
      pagination: { hasMore: false, nextCursor: null },
    });
    expect(first.calls).toHaveLength(1);
    expect(first.calls[0].sql).toContain("current_metrics");
    expect(first.calls[0].sql).toContain("reference_metrics");
    expect(second.calls[0].sql).toContain("change_relative");

    const changeComparison = { ...comparison, sortBy: "change" as const };
    const changeFirst = createD1Env([[rows("/a", 10, 5), rows("/b", 8, 4)]]);
    const changeFirstPage = await queryPagesDashboard(changeFirst.env, siteId, {
      window,
      filters: EMPTY_FILTER_DOCUMENT,
      interval: "day",
      page: { limit: 1, cursor: null },
      comparison: changeComparison,
    });
    const changeSecond = createD1Env([[rows("/b", 8, 4)]]);
    await expect(
      queryPagesDashboard(changeSecond.env, siteId, {
        window,
        filters: EMPTY_FILTER_DOCUMENT,
        interval: "day",
        page: {
          limit: 1,
          cursor: changeFirstPage.pagination.nextCursor,
        },
        comparison: changeComparison,
      }),
    ).resolves.toMatchObject({ items: [{ pathname: "/b" }] });
    expect(changeSecond.calls[0].sql).toContain("change_class");
  });

  it("pushes literal page search into both comparison windows without losing reference-only paths", async () => {
    const sqlite = createScopedOverviewSqliteEnv();
    const env = { ...sqlite.env, DAILY_SALT_SECRET: "test-secret" };
    const hour = 60 * 60 * 1000;
    const previous = {
      ...window,
      startMs: window.startMs - 2 * hour,
      endExclusiveMs: window.startMs,
    };
    try {
      const insert = sqlite.database.prepare(`
        INSERT INTO visits (visit_id, site_id, visitor_id, session_id, status,
          started_at, last_activity_at, pathname, hostname, country, duration_ms)
        VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', ?, 20)
      `);
      const add = (id: string, at: number, path: string, country: string) =>
        insert.run(id, siteId, id, id, at, at, path, country);
      add("c1", baseMs + 1, "/keep%_shared", "US");
      add("c2", baseMs + 2, "/keep%_current", "US");
      add("c3", baseMs + 3, "/keepXX", "US");
      add("c4", baseMs + 4, "/keep%_excluded", "CA");
      add("r1", baseMs - hour, "/keep%_shared", "CA");
      add("r2", baseMs - hour + 1, "/keep%_reference", "CA");
      add("r3", baseMs - hour + 2, "/keep%_excluded", "US");
      const time = (w: QueryWindow) =>
        createQueryTime(w.startMs, w.endExclusiveMs, w.timeZone, w.nowMs);
      const current = filterFixture({ country: "US" });
      const reference = filterFixture({ country: "CA" });
      const prepared = (w: QueryWindow, filters: FilterDocument) =>
        prepareScopedQuery("pages", {
          context: siteQueryContext(siteId, "private-dashboard"),
          time: time(w),
          filters,
          scopePreference: "event",
        }).filters!;
      for (const scoped of [false, true]) {
        const f = scoped ? prepared(window, current) : current;
        const r = scoped ? prepared(previous, reference) : reference;
        const input = {
          window,
          filters: f,
          interval: "hour" as const,
          search: "%_",
          comparison: {
            current: { time: time(window), filters: f },
            reference: { time: time(previous), filters: r },
            metric: "views" as const,
            sortBy: "current" as const,
            direction: "desc" as const,
          },
        };
        const result = await queryPagesDashboard(env, siteId, {
          ...input,
          page: { limit: 1, cursor: null },
        });
        expect(result.items).toHaveLength(1);
        expect(result.items[0]).toMatchObject({
          pathname: "/keep%_shared",
          metrics: { views: 1 },
          reference: { views: 1 },
        });
        const rest = await queryPagesDashboard(env, siteId, {
          ...input,
          page: { limit: 10, cursor: result.pagination.nextCursor },
        });
        expect(
          rest.items.map((row) => ({
            path: row.pathname,
            current: row.metrics.views,
            reference: row.reference?.views,
          })),
        ).toEqual([
          { path: "/keep%_current", current: 1, reference: 0 },
          { path: "/keep%_reference", current: 0, reference: 1 },
        ]);
        const direct = await queryPageCardMetricsFromD1(
          env,
          siteId,
          window,
          f,
          { search: "%_", limit: 10 },
        );
        expect(direct.map((row) => row.pathname)).toEqual([
          "/keep%_current",
          "/keep%_shared",
        ]);
      }
    } finally {
      sqlite.close();
    }
  });

  it("reads both periods of a page comparison in one query", async () => {
    const sqlite = createScopedOverviewSqliteEnv();
    const calls: string[] = [];
    const env = {
      ...sqlite.env,
      DAILY_SALT_SECRET: "test-secret",
      DB: {
        prepare(sql: string) {
          calls.push(sql);
          return sqlite.env.DB.prepare(sql);
        },
      } as unknown as D1Database,
    };
    const hour = 60 * 60 * 1000;
    try {
      const insert = sqlite.database.prepare(`
        INSERT INTO visits (visit_id, site_id, visitor_id, session_id, status,
          started_at, last_activity_at, pathname, hostname, country,
          duration_ms, title)
        VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', ?, 20, ?)
      `);
      for (const [id, minute, path, country, title] of [
        ["c1", 1, "/a", "US", "A"],
        ["c2", 2, "/a", "US", "A"],
        ["c3", 65, "/a", "US", "A2"],
        ["c4", 66, "/a", "CA", "Filtered"],
        ["c5", 5, "/b", "US", "B"],
        ["c6", 6, "/b", "US", ""],
        ["c7", 7, "\t/legacy", "US", "Legacy"],
        ["r1", -100, "/a", "US", "Old"],
        ["r2", -10, "/a", "US", "Old"],
        ["r3", -20, "/b", "CA", "Filtered"],
        ["r4", -30, "/gone", "US", "Gone"],
      ] as const) {
        const at = baseMs + minute * 60000;
        insert.run(id, siteId, id, id, at, at, path, country, title);
      }
      const filters = filterFixture({ country: "US" });
      const compare = (
        current: QueryWindow,
        reference: QueryWindow,
        interval: "hour" | "day",
        limit: number,
      ) => {
        const side = (w: QueryWindow) => ({
          time: createQueryTime(
            w.startMs,
            w.endExclusiveMs,
            w.timeZone,
            w.nowMs,
          ),
          filters,
        });
        calls.length = 0;
        return queryPagesDashboard(env, siteId, {
          window: current,
          filters,
          interval,
          page: { limit, cursor: null },
          comparison: {
            current: side(current),
            reference: side(reference),
            metric: "views",
            sortBy: "current",
            direction: "desc",
          },
        });
      };
      const before = (w: QueryWindow, ms: number): QueryWindow => ({
        ...w,
        startMs: w.startMs - ms,
        endExclusiveMs: w.startMs,
      });
      const previous = before(window, 2 * hour);
      const expectDetails = async (
        result: Awaited<ReturnType<typeof compare>>,
        current: QueryWindow,
        reference: QueryWindow,
        interval: "hour" | "day",
      ) => {
        const paths = result.items.map((item) => item.pathname);
        const [now, then] = await Promise.all(
          [current, reference].map((w) =>
            queryPageCardDetailsFromD1(
              env,
              siteId,
              w,
              interval,
              filters,
              paths,
              3,
            ),
          ),
        );
        for (const item of result.items) {
          const trend = (rows: typeof now.trend) =>
            rows
              .filter((row) => row.pathname === item.pathname)
              .map(({ timestampMs, views, visitors }) => ({
                timestampMs,
                views,
                visitors,
              }));
          expect(item.titles).toEqual(
            now.titles
              .filter((row) => row.pathname === item.pathname)
              .map((row) => row.title),
          );
          expect(item.trend).toEqual(trend(now.trend));
          expect(item.referenceTrend).toEqual(trend(then.trend));
        }
      };

      const page = await compare(window, previous, "hour", 2);
      expect(calls).toHaveLength(1);
      expect(page.pagination.hasMore).toBe(true);
      expect(
        page.items.map((item) => [
          item.pathname,
          item.titles,
          item.metrics.views,
          item.reference?.views,
          item.trend.map((row) => row.views),
          item.referenceTrend?.map((row) => row.views),
        ]),
      ).toEqual([
        ["/a", ["A", "A2"], 3, 2, [2, 1], [1, 1]],
        ["/b", ["B"], 2, 0, [2], []],
      ]);
      await expectDetails(page, window, previous, "hour");

      // An address with whitespace that only JavaScript trims keeps the
      // separate readers.
      const legacy = await compare(window, previous, "hour", 10);
      expect(calls).toHaveLength(3);
      expect(legacy.items).toHaveLength(4);
      await expectDetails(legacy, window, previous, "hour");

      // So does a range whose daily buckets would not fit in one statement.
      const long: QueryWindow = {
        ...window,
        startMs: window.endExclusiveMs - 700 * 24 * hour,
        timeZone: "America/New_York",
      };
      const earlier = before(long, 700 * 24 * hour);
      const years = await compare(long, earlier, "day", 2);
      expect(calls).toHaveLength(3);
      expect(Math.max(...calls.map((sql) => sql.length))).toBeLessThan(100_000);
      await expectDetails(years, long, earlier, "day");
    } finally {
      sqlite.close();
    }
  });

  it("reads page rows, titles and trends of every page in one query", async () => {
    const sqlite = createScopedOverviewSqliteEnv();
    const calls: string[] = [];
    const env = {
      ...sqlite.env,
      DAILY_SALT_SECRET: "test-secret",
      DB: {
        prepare(sql: string) {
          calls.push(sql);
          return sqlite.env.DB.prepare(sql);
        },
      } as unknown as D1Database,
    };
    try {
      const insert = sqlite.database.prepare(`
        INSERT INTO visits (visit_id, site_id, visitor_id, session_id, status,
          started_at, last_activity_at, pathname, hostname, country, browser,
          duration_ms, title)
        VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', ?, ?, ?, ?)
      `);
      for (const [
        id,
        visitor,
        session,
        minute,
        path,
        country,
        browser,
        duration,
        title,
      ] of [
        ["a1", "a", "s1", 1, "/a", "US", "Safari", 10, "A"],
        ["a2", "a", "s1", 2, "/a", "CA", "Safari", 20, "A"],
        ["a3", "a", "s2", 65, "/a", "CA", "Safari", 30, "A2"],
        ["b1", "b", "shared", 5, "/b", "CA", "Chrome", 0, "B"],
        ["b2", "b", "shared", 66, "/b", "CA", "Safari", 5, "B2"],
        ["c1", "c", "shared", 7, "/c", "US", "Firefox", 6, "C"],
        ["w1", "w", "", 9, "\t/legacy\t", "US", "Safari", -1, "Legacy"],
        ["x1", "x", "x", 10, "/docs", "CA", "Safari", 10, "Excluded"],
        ["old", "a", "s0", -15, "/a", "US", "Safari", 15, "Old"],
      ] as const) {
        const at = baseMs + minute * 60000;
        insert.run(
          id,
          siteId,
          visitor,
          session,
          at,
          at,
          path,
          country,
          browser,
          duration,
          title,
        );
      }
      const filters = prepareScopedQuery("pages-dashboard", {
        context: siteQueryContext(siteId, "private-dashboard"),
        time: createQueryTime(
          window.startMs,
          window.endExclusiveMs,
          "UTC",
          window.nowMs,
        ),
        filters: parseFilterDsl(
          '(geo.country eq "US" or client.browser eq "Chrome") and not (page.path eq "/docs")',
          analyticsFilterRegistry,
        ),
        scopePreference: "visitor",
      }).filters!;
      for (const limit of [2, 10]) {
        const metrics = await queryPageCardMetricsFromD1(
          env,
          siteId,
          window,
          filters,
          { limit: limit + 1 },
        );
        const paths = metrics.slice(0, limit).map((row) => row.pathname);
        const details = await queryPageCardDetailsFromD1(
          env,
          siteId,
          window,
          "hour",
          filters,
          paths,
          3,
        );
        const before = calls.length;
        const shared = await queryPageCardMetricsAndDetailsFromD1(
          env,
          siteId,
          window,
          "hour",
          filters,
          limit,
        );
        expect(shared).toEqual({ metrics, details });
        expect(calls[before]).toContain("page_rows AS MATERIALIZED");
        expect(calls.length - before).toBe(limit === 2 ? 1 : 2);
        if (limit === 2) {
          expect(
            shared.details.trend.every((row) => paths.includes(row.pathname)),
          ).toBe(true);
        }
      }
      const input = {
        window,
        filters,
        interval: "hour" as const,
        page: { limit: 2, cursor: null },
      };
      calls.length = 0;
      const first = await queryPagesDashboard(env, siteId, input);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain("page_rows AS MATERIALIZED");
      expect(first.pagination.hasMore).toBe(true);
      expect(first.items.map((row) => row.pathname)).toEqual(["/a", "/b"]);
      expect(
        await queryPagesDashboard(env, siteId, {
          ...input,
          sort: { key: "views", direction: "desc" },
        }),
      ).toEqual(first);
      calls.length = 0;
      const second = await queryPagesDashboard(env, siteId, {
        ...input,
        page: { limit: 2, cursor: first.pagination.nextCursor },
      });
      expect(calls[0]).toContain("page_rows AS MATERIALIZED");
      expect(
        second.items.every(
          (row) => !first.items.some((item) => item.pathname === row.pathname),
        ),
      ).toBe(true);
      for (const extra of [
        { search: "/" },
        { sort: { key: "visitors" as const, direction: "desc" as const } },
        { filters: EMPTY_FILTER_DOCUMENT },
      ]) {
        calls.length = 0;
        await queryPagesDashboard(env, siteId, { ...input, ...extra });
        expect(calls[0]).toContain("page_rows AS MATERIALIZED");
      }
      for (const [scopePreference, expression] of [
        [
          "session",
          '(geo.country eq "US" or client.browser eq "Chrome") and not (page.path eq "/docs")',
        ],
        ["visitor", 'geo.country eq "US"'],
        ["session", 'geo.country eq "US"'],
        [
          "event",
          '(geo.country eq "US" or client.browser eq "Chrome") and not (page.path eq "/docs")',
        ],
        ["event", 'geo.country eq "US"'],
        ["visitor", 'client.browser eq "Chrome"'],
      ] as const) {
        const prepared = prepareScopedQuery("pages-dashboard", {
          context: siteQueryContext(siteId, "private-dashboard"),
          time: createQueryTime(
            window.startMs,
            window.endExclusiveMs,
            "UTC",
            window.nowMs,
          ),
          filters: parseFilterDsl(expression, analyticsFilterRegistry),
          scopePreference,
        }).filters!;
        const metrics = await queryPageCardMetricsFromD1(
          env,
          siteId,
          window,
          prepared,
          { limit: 3 },
        );
        const paths = metrics.slice(0, 2).map((row) => row.pathname);
        const details = await queryPageCardDetailsFromD1(
          env,
          siteId,
          window,
          "hour",
          prepared,
          paths,
          3,
        );
        expect(
          await queryPageCardMetricsAndDetailsFromD1(
            env,
            siteId,
            window,
            "hour",
            prepared,
            2,
          ),
        ).toEqual({ metrics, details });
        calls.length = 0;
        const result = await queryPagesDashboard(env, siteId, {
          ...input,
          filters: prepared,
        });
        expect(calls[0]).toContain("page_rows AS MATERIALIZED");
        expect(result.items.map((row) => row.pathname)).toEqual(
          paths.map((path) => path.trim() || "/"),
        );
      }
      for (const options of [
        { sort: "avgDurationMs" as const, direction: "asc" as const },
        { sort: "visitors" as const, search: "/" },
      ]) {
        const metrics = await queryPageCardMetricsFromD1(
          env,
          siteId,
          window,
          filters,
          { ...options, limit: 3 },
        );
        const details = await queryPageCardDetailsFromD1(
          env,
          siteId,
          window,
          "hour",
          filters,
          metrics.slice(0, 2).map((row) => row.pathname),
          3,
        );
        expect(
          await queryPageCardMetricsAndDetailsFromD1(
            env,
            siteId,
            window,
            "hour",
            filters,
            2,
            options,
          ),
        ).toEqual({ metrics, details });
      }
      calls.length = 0;
      const emptyWindow = {
        ...window,
        startMs: window.endExclusiveMs + 1000,
        endExclusiveMs: window.endExclusiveMs + 2000,
      };
      expect(
        await queryPageCardMetricsAndDetailsFromD1(
          env,
          siteId,
          emptyWindow,
          "hour",
          filters,
          2,
        ),
      ).toEqual({ metrics: [], details: { titles: [], trend: [] } });
    } finally {
      sqlite.close();
    }
  });

  it("supports page dashboard metric and comparison ordering variants", async () => {
    const comparisonBase = {
      current: {
        time: createQueryTime(
          window.startMs,
          window.endExclusiveMs,
          window.timeZone,
          window.nowMs,
        ),
        filters: EMPTY_FILTER_DOCUMENT,
      },
      reference: {
        time: createQueryTime(
          window.startMs - 2 * 60 * 60 * 1000,
          window.startMs,
          window.timeZone,
          window.nowMs,
        ),
        filters: EMPTY_FILTER_DOCUMENT,
      },
      direction: "asc" as const,
    };
    const row = {
      rowKind: "metric",
      pathname: "/docs",
      current_views: 10,
      current_sessions: 5,
      current_visitors: 4,
      current_bounces: 1,
      current_total_duration: 5_000,
      current_duration_views: 0,
      reference_views: 8,
      reference_sessions: 4,
      reference_visitors: 3,
      reference_bounces: 2,
      reference_total_duration: 4_000,
      reference_duration_views: 0,
    };
    for (const metric of [
      "views",
      "visitors",
      "sessions",
      "bounceRate",
      "pagesPerSession",
      "avgDurationMs",
    ] as const) {
      for (const sortBy of ["current", "reference", "change"] as const) {
        const { env, calls } = createD1Env([[row]]);
        await queryPagesDashboard(env, siteId, {
          window,
          filters: EMPTY_FILTER_DOCUMENT,
          interval: "day",
          search: "docs",
          page: { limit: 1, cursor: null },
          comparison: { ...comparisonBase, metric, sortBy },
        });
        expect(calls[0].sql.match(/LOWER\(pathname\) LIKE/g)).toHaveLength(2);
        expect(calls).toHaveLength(1);
        // The caps of the details are literals: both filters share the limit
        // of bound values.
        expect(calls[0].bindings.slice(-3)).toEqual(["%docs%", "%docs%", 2]);
      }
    }
    const normalRow = {
      pathname: "/docs",
      views: 3,
      sessions: 2,
      visitors: 2,
      bounces: 1,
      totalDuration: 1_000,
    };
    for (const key of [
      "views",
      "visitors",
      "sessions",
      "bounceRate",
      "pagesPerSession",
      "avgDurationMs",
    ] as const) {
      const cursorRow =
        key === "pagesPerSession" || key === "avgDurationMs"
          ? { ...normalRow, sessions: 0 }
          : normalRow;
      const normal = createD1Env([
        [cursorRow, { ...normalRow, pathname: "/next", views: 2 }],
        [],
        [],
      ]);
      await queryPagesDashboard(normal.env, siteId, {
        window,
        filters: EMPTY_FILTER_DOCUMENT,
        interval: "day",
        search: "docs",
        sort: { key, direction: "asc" },
        page: { limit: 1, cursor: null },
      });
      expect(normal.calls[0].sql).toContain("LOWER(pathname) LIKE");
      expect(normal.calls[0].sql.indexOf("LOWER(pathname) LIKE")).toBeLessThan(
        normal.calls[0].sql.indexOf("path_rollup AS"),
      );
      expect(normal.calls[0].sql).toContain(`ORDER BY pr.${key} asc`);
    }
  });
});
describe("edge pages handlers", () => {
  it("maps pages and all tabs from D1 when includeTabs is enabled", async () => {
    const { env, calls } = createD1Env([
      [
        {
          rowType: "page",
          pathname: "/home",
          queryValue: "x=1",
          hashValue: "",
          views: 7,
          sessions: 2,
          rowRank: 1,
        },
        {
          rowType: "tab",
          cardType: "path",
          value: "/home",
          views: 2,
          sessions: 2,
          visitors: 2,
          rowRank: 1,
        },
        {
          rowType: "tab",
          cardType: "path",
          value: "/pricing",
          views: 1,
          sessions: 1,
          visitors: 1,
          rowRank: 2,
        },
        {
          rowType: "tab",
          cardType: "title",
          value: "Home",
          views: 2,
          sessions: 2,
          visitors: 2,
          rowRank: 1,
        },
        {
          rowType: "tab",
          cardType: "title",
          value: "Pricing",
          views: 1,
          sessions: 1,
          visitors: 1,
          rowRank: 2,
        },
        {
          rowType: "tab",
          cardType: "hostname",
          value: "example.com",
          views: 3,
          sessions: 2,
          visitors: 2,
          rowRank: 1,
        },
        {
          rowType: "tab",
          cardType: "entry",
          value: "/home",
          views: 2,
          sessions: 2,
          visitors: 2,
          rowRank: 1,
        },
        {
          rowType: "tab",
          cardType: "exit",
          value: "/home",
          views: 1,
          sessions: 1,
          visitors: 1,
          rowRank: 1,
        },
        {
          rowType: "tab",
          cardType: "exit",
          value: "/pricing",
          views: 1,
          sessions: 1,
          visitors: 1,
          rowRank: 2,
        },
      ],
    ]);

    const response = await handlePages(
      env,
      siteId,
      url("/pages", {
        from: window.startMs,
        to: window.endExclusiveMs,
        details: true,
        "filter[geo.country]": "US",
        limit: 5,
      }),
      true,
    );

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        items: [
          {
            pathname: "/home",
            query: "x=1",
            hash: "",
            views: 7,
            sessions: 2,
          },
        ],
        pagination: {
          limit: 5,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
      tabs: {
        path: [
          { label: "/home", views: 2, sessions: 2, visitors: 2 },
          { label: "/pricing", views: 1, sessions: 1, visitors: 1 },
        ],
        title: [
          { label: "Home", views: 2, sessions: 2, visitors: 2 },
          { label: "Pricing", views: 1, sessions: 1, visitors: 1 },
        ],
        hostname: [
          { label: "example.com", views: 3, sessions: 2, visitors: 2 },
        ],
        entry: [{ label: "/home", views: 2, sessions: 2, visitors: 2 }],
        exit: [
          { label: "/home", views: 1, sessions: 1, visitors: 1 },
          { label: "/pricing", views: 1, sessions: 1, visitors: 1 },
        ],
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].bindings).toContain("us");
    expect(calls[0].bindings.slice(-2)).toEqual([6, 5]);
    expect(calls[0].sql).toContain("ranked_cards AS");
  });

  it("maps referrer handler rows with full URL mode and filters", async () => {
    const { env, calls } = createD1Env([
      [
        {
          referrer: "https://news.example/post",
          views: "6",
          sessions: "3",
          visitors: "2",
        },
      ],
    ]);

    const response = await handleReferrers(
      env,
      siteId,
      url("/referrers", {
        from: window.startMs,
        to: window.endExclusiveMs,
        fullUrl: true,
        "filter[client.browser]": "Chrome",
        limit: 7,
      }),
    );

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        items: [
          {
            referrer: "https://news.example/post",
            views: 6,
            sessions: 3,
          },
        ],
        pagination: {
          limit: 7,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    expect(calls[0].sql).toContain("entry_label AS referrer");
    expect(calls[0].bindings.slice(-2)).toEqual(["Chrome", 8]);
  });

  it("maps dimension aggregate rows and drops geo filters before querying", async () => {
    const { env, calls } = createD1Env([
      [
        {
          value: "Chrome",
          views: "5",
          sessions: "3",
          visitors: "2",
        },
      ],
    ]);

    const rows = await queryDimensionAggregate(
      env,
      siteId,
      window,
      filterFixture({ device: "desktop" }),
      4,
      "browser",
    );

    expect(mapDimensionRows(rows)).toEqual([
      {
        key: "Chrome",
        label: "Chrome",
        views: 5,
        sessions: 3,
        visitors: 2,
      },
    ]);
    expect(calls[0].sql).toContain("COALESCE(browser, '') AS value");
    expect(calls[0].bindings).toEqual([
      ...visitBindings(),
      "desktop",
      window.startMs,
      window.endExclusiveMs,
      "desktop",
      4,
    ]);
  });

  it("returns an empty dashboard page without loading previous, titles, or trend rows", async () => {
    const { env, calls } = createD1Env([[]]);

    const response = await handlePagesDashboard(
      env,
      siteId,
      url("/pages/dashboard", {
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 4,
        interval: "hour",
      }),
    );

    await expect(response.json()).resolves.toEqual({
      ok: true,
      interval: "hour",
      data: {
        items: [],
        pagination: {
          limit: 4,
          returned: 0,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    expect(calls).toHaveLength(1);
    // One row more than the page, then the page whose details are read.
    expect(calls[0].bindings.join()).toContain(",5,4,");
  });

  it("compiles URL visitor scope before invoking the page dashboard provider", async () => {
    const { env, calls } = createD1Env([[]]);

    const response = await handlePagesDashboard(
      env,
      siteId,
      url("/pages/dashboard", {
        from: window.startMs,
        to: window.endExclusiveMs,
        scope: "visitor",
        "filter[page.path]": "/pricing",
      }),
    );

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("scope_final_visits");
    expect(calls[0].bindings.length).toBeGreaterThan(4);
  });

  it("filters the reference period of the page list like its own period", async () => {
    const sqlite = createScopedOverviewSqliteEnv();
    const env = { ...sqlite.env, DAILY_SALT_SECRET: "test-secret" };
    const length = window.endExclusiveMs - window.startMs;
    try {
      sqlite.database.exec(
        `CREATE TABLE IF NOT EXISTS sites (id TEXT PRIMARY KEY, created_at INTEGER);
         INSERT INTO sites (id, created_at) VALUES ('${siteId}', 0);`,
      );
      const insert = sqlite.database.prepare(`
        INSERT INTO visits (visit_id, site_id, visitor_id, session_id, status,
          started_at, last_activity_at, pathname, hostname, country, duration_ms)
        VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', ?, 20)
      `);
      // The same visits in both periods, so both must give the same numbers.
      for (const start of [window.startMs, window.startMs - length]) {
        for (const [visitor, session, path, country] of [
          ["v1", "s1", "/a", "US"],
          ["v1", "s1", "/b", "CA"],
          ["v1", "s2", "/c", "CA"],
          ["v2", "s3", "/b", "CA"],
        ] as const) {
          const key = `${start}-${session}`;
          const id = `${key}${path}`;
          insert.run(
            id,
            siteId,
            `${start}-${visitor}`,
            key,
            start + 1000,
            start + 1000,
            path,
            country,
          );
        }
      }
      const dsl = (text: string) =>
        Object.fromEntries(
          serializeFilterParams(
            parseFilterDsl(text, analyticsFilterRegistry),
            analyticsFilterRegistry,
          ),
        );
      for (const [params, scope, expected] of [
        [dsl('geo.country eq "US"'), "event", { "/a": 1 }],
        [dsl('geo.country eq "US"'), "session", { "/a": 1, "/b": 1 }],
        [dsl('geo.country eq "US"'), "visitor", { "/a": 1, "/b": 1, "/c": 1 }],
        [dsl("session.views gte 2"), "", { "/a": 1, "/b": 1 }],
        [dsl("count(PAGE) gte 2"), "session", { "/a": 1, "/b": 1 }],
        [dsl("count(PAGE) gte 2"), "visitor", { "/a": 1, "/b": 1, "/c": 1 }],
      ] as const) {
        for (const reference of [
          { compare: "previous" },
          {
            compare: "same",
            ...Object.fromEntries(
              Object.entries(params).map(([key, value]) => [
                key.replace("filter", "compareFilter"),
                value,
              ]),
            ),
          },
        ]) {
          const response = await handlePagesDashboard(
            env,
            siteId,
            url("/pages/dashboard", {
              from: window.startMs,
              to: window.endExclusiveMs,
              ...(scope ? { scope } : {}),
              ...params,
              ...reference,
            }),
          );
          expect(response.status).toBe(200);
          const { data } = (await response.json()) as {
            data: {
              items: Array<{
                pathname: string;
                metrics: { views: number };
                reference: { views: number };
              }>;
            };
          };
          const views = (side: "metrics" | "reference") =>
            Object.fromEntries(
              data.items.map((item) => [item.pathname, item[side].views]),
            );
          expect(views("metrics")).toEqual(expected);
          expect(views("reference")).toEqual(expected);
        }
      }
    } finally {
      sqlite.close();
    }
  });

  it("keeps the chosen scope in both periods of an overview table comparison", async () => {
    const sqlite = createScopedOverviewSqliteEnv();
    const env = { ...sqlite.env, DAILY_SALT_SECRET: "test-secret" };
    const length = window.endExclusiveMs - window.startMs;
    try {
      const insert = sqlite.database.prepare(`
        INSERT INTO visits (visit_id, site_id, visitor_id, session_id, status,
          started_at, last_activity_at, pathname, hostname, browser, duration_ms)
        VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', ?, 20)
      `);
      // The same visits in both periods, so both must give the same numbers.
      for (const start of [window.startMs, window.startMs - length]) {
        for (const [visitor, session, path, browser] of [
          ["v1", "s1", "/a", "Chrome"],
          ["v1", "s1", "/b", "Chrome"],
          ["v1", "s2", "/c", "Edge"],
          ["v2", "s3", "/b", "Edge"],
        ] as const) {
          insert.run(
            `${start}-${session}${path}`,
            siteId,
            `${start}-${visitor}`,
            `${start}-${session}`,
            start + 1000,
            start + 1000,
            path,
            browser,
          );
        }
      }
      const views = async (params: Record<string, string>) => {
        const response = await handleOverviewTabContract(
          env,
          siteId,
          url("/overview/client.browser", {
            from: window.startMs,
            to: window.endExclusiveMs,
            "filter[page.path]": "/a",
            ...params,
          }),
          "client.browser",
        );
        expect(response.status).toBe(200);
        const { data } = (await response.json()) as {
          data: {
            items: Array<{
              label: string;
              views: number;
              reference?: { views: number };
            }>;
          };
        };
        return {
          current: Object.fromEntries(
            data.items.map((item) => [item.label, item.views]),
          ),
          reference: Object.fromEntries(
            data.items.map((item) => [item.label, item.reference?.views]),
          ),
        };
      };
      for (const [scope, expected] of [
        ["event", { Chrome: 1 }],
        ["session", { Chrome: 2 }],
        ["visitor", { Chrome: 2, Edge: 1 }],
      ] as const) {
        expect((await views({ scope })).current).toEqual(expected);
        for (const comparison of [
          { compare: "previous" },
          { compare: "same", "compareFilter[page.path]": "/a" },
        ] as Array<Record<string, string>>)
          expect(await views({ scope, ...comparison })).toEqual({
            current: expected,
            reference: expected,
          });
      }
    } finally {
      sqlite.close();
    }
  });

  it("parses dashboard comparison controls and custom reference filters", async () => {
    const { env, calls } = createD1Env([
      [
        {
          rowKind: "metric",
          pathname: "/docs",
          current_views: 4,
          current_sessions: 2,
          current_visitors: 2,
          current_bounces: 1,
          current_total_duration: 2000,
          current_duration_views: 0,
          reference_views: 2,
          reference_sessions: 1,
          reference_visitors: 1,
          reference_bounces: 1,
          reference_total_duration: 1000,
          reference_duration_views: 0,
        },
      ],
      [],
    ]);
    const response = await handlePagesDashboard(
      env,
      siteId,
      new URL(
        `https://edge.test/pages/dashboard?from=${window.startMs}&to=${window.endExclusiveMs}&limit=1&compare=previous&metric=avgDurationMs&sortBy=reference&direction=asc&search=docs&compareFilter%5Bpage.path%5D=%2Fdocs`,
      ),
    );

    expect(response.status).toBe(200);
    expect(calls[0]?.sql).toContain("current_metrics");
    expect(calls[0]?.sql).toContain("reference_metrics");
    await expect(response.json()).resolves.toMatchObject({
      data: { items: [{ pathname: "/docs", reference: { views: 2 } }] },
    });
  });

  it("rejects invalid dashboard comparison controls before querying D1", async () => {
    const requests = ["sort=invalid", "direction=sideways", "compare=invalid"];
    for (const control of requests) {
      const { env, calls } = createD1Env([]);
      const response = await handlePagesDashboard(
        env,
        siteId,
        new URL(
          `https://edge.test/pages/dashboard?from=${window.startMs}&to=${window.endExclusiveMs}&${control}`,
        ),
      );
      expect(response.status).toBe(400);
      expect(calls).toHaveLength(0);
    }
  });

  it("treats same-period comparison without a reference filter as inactive", async () => {
    const { env, calls } = createD1Env([[]]);
    const response = await handlePagesDashboard(
      env,
      siteId,
      new URL(
        `https://edge.test/pages/dashboard?from=${window.startMs}&to=${window.endExclusiveMs}&compare=same`,
      ),
    );
    expect(response.status).toBe(200);
    expect(calls[0]?.sql).toContain("path_metrics");
    expect(calls[0]?.sql).not.toContain("current_metrics");
  });

  it("rejects invalid dashboard cursors before querying D1", async () => {
    const { env, calls } = createD1Env([]);

    const response = await handlePagesDashboard(
      env,
      siteId,
      url("/pages/dashboard", {
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 24,
        cursor: "invalid-cursor",
      }),
    );

    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("maps dashboard cards, titles, trends, previous changes, and hasMore pagination", async () => {
    const currentRows = [
      {
        pathname: "/pricing",
        views: 10,
        sessions: 5,
        visitors: 4,
        entrances: 5,
        bounces: 1,
        totalDuration: 50000,
      },
      {
        pathname: "/docs",
        views: 4,
        sessions: 2,
        visitors: 2,
        entrances: 2,
        bounces: 2,
        totalDuration: 20000,
      },
      {
        pathname: "/more",
        views: 1,
        sessions: 1,
        visitors: 1,
        entrances: 1,
        bounces: 1,
        totalDuration: 1000,
      },
    ];
    const { env, calls } = createD1Env([
      [
        ...currentRows.map((row) => ({ ...row, rowKind: "metric" })),
        {
          rowKind: "title",
          pathname: "/pricing",
          title: " Pricing ",
          views: 8,
        },
        {
          rowKind: "title",
          pathname: "/pricing",
          title: "Pricing",
          views: 2,
        },
        { rowKind: "title", pathname: "/docs", title: "Docs", views: 4 },
        {
          rowKind: "trend",
          pathname: "/pricing",
          bucket: 0,
          views: 6,
          visitors: 3,
        },
        {
          rowKind: "trend",
          pathname: "/docs",
          bucket: 1,
          views: 4,
          visitors: 2,
        },
      ],
      [
        {
          pathname: "/pricing",
          views: 5,
          sessions: 5,
          visitors: 2,
          entrances: 5,
          bounces: 2,
          totalDuration: 25000,
        },
      ],
    ]);

    const response = await handlePagesDashboard(
      env,
      siteId,
      url("/pages/dashboard", {
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 2,
        interval: "hour",
      }),
    );
    const payload = await response.json();

    expect(payload).toMatchObject({
      ok: true,
      interval: "hour",
      data: {
        items: [
          {
            pathname: "/pricing",
            titles: ["Pricing"],
            metrics: {
              views: 10,
              visitors: 4,
              sessions: 5,
              bounceRate: 0.2,
              pagesPerSession: 2,
              avgDurationMs: 10000,
            },
            changeRates: {
              views: 100,
              visitors: 100,
              sessions: 0,
              bounceRate: -50,
              pagesPerSession: 100,
              avgDurationMs: 100,
            },
            trend: [
              {
                timestampMs: Date.UTC(2026, 0, 2, 1),
                views: 6,
                visitors: 3,
              },
            ],
          },
          {
            pathname: "/docs",
            titles: ["Docs"],
            metrics: {
              views: 4,
              visitors: 2,
              sessions: 2,
              bounceRate: 1,
              pagesPerSession: 2,
              avgDurationMs: 10000,
            },
            changeRates: {
              views: null,
              visitors: null,
              sessions: null,
              bounceRate: null,
              pagesPerSession: null,
              avgDurationMs: null,
            },
            trend: [
              {
                timestampMs: Date.UTC(2026, 0, 2, 2),
                views: 4,
                visitors: 2,
              },
            ],
          },
        ],
        pagination: {
          limit: 2,
          returned: 2,
          hasMore: true,
          nextCursor: expect.any(String),
        },
      },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].bindings.join()).toContain(
      `,${window.endExclusiveMs},3,2,`,
    );
    expect(calls[0].sql).toContain("filtered_visits AS MATERIALIZED");
    expect(calls[1].bindings.slice(-2)).toEqual(["/pricing", "/docs"]);
  });
});
describe("edge overview D1 queries and handlers", () => {
  it("reads the latest filtered site activity without turning an absent value into epoch", async () => {
    const { env, calls } = createD1Env([
      [{ lastActivityAt: 123 }],
      [{ lastActivityAt: null }],
      [{ lastActivityAt: "not-a-time" }],
    ]);
    const filters = filterFixture({ country: "US" });

    await expect(
      queryLatestSiteActivity(env, siteId, window, filters),
    ).resolves.toBe(123);
    await expect(
      queryLatestSiteActivity(env, siteId, window, filters),
    ).resolves.toBeNull();
    await expect(
      queryLatestSiteActivity(env, siteId, window, filters),
    ).resolves.toBeNull();
    expect(calls).toHaveLength(3);
    expect(calls[0]?.sql).toContain("MAX(last_activity_at)");
    expect(calls[0]?.bindings).toEqual([
      ...visitBindings(),
      "us",
      window.startMs,
      window.endExclusiveMs,
      "us",
    ]);
  });

  it("maps overview aggregate fallback values and applies filters", async () => {
    const { env, calls } = createD1Env([[]]);

    await expect(
      queryOverviewFromD1(
        env,
        siteId,
        window,
        filterFixture({
          country: "US",
          clientBrowser: "Chrome",
        }),
      ),
    ).resolves.toEqual({
      views: 0,
      sessions: 0,
      visitors: 0,
      bounces: 0,
      totalDuration: 0,
      durationViews: 0,
    });

    expect(calls[0].sql).toContain("session_rollup AS");
    expect(calls[0].bindings).toEqual([
      ...visitBindings(),
      "Chrome",
      "us",
      window.startMs,
      window.endExclusiveMs,
      "Chrome",
      "us",
      ...visitBindings(), // unfiltered report window for bounce eligibility
    ]);
  });

  it("materializes filtered overview visits once while preserving aggregates", async () => {
    const database = new DatabaseSync(":memory:");
    for (const migration of [
      "migrations/0008_rebuild_analytics.sql",
      "migrations/0013_add_visit_performance_metrics.sql",
      "migrations/0019_add_user_identity.sql",
    ]) {
      database.exec(readFileSync(migration, "utf8"));
    }
    installVisitSiteIdentityFixture(database);
    installDirectEventFilterTables(database);
    const calls: QueryCall[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...bindings: QueryBinding[]) => {
            const call = { sql, bindings };
            calls.push(call);
            return {
              all: async () => ({
                results: database.prepare(sql).all(...bindings) as D1Row[],
              }),
            };
          },
        }),
      } as unknown as D1Database,
    } as Env;
    const insert = database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname, country, browser, duration_ms
      ) VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', ?, ?, ?)
    `);

    try {
      insert.run(
        "first-session-first-visit",
        siteId,
        "visitor-1",
        "session-1",
        baseMs,
        baseMs,
        "/",
        "US",
        "Chrome",
        100,
      );
      insert.run(
        "first-session-second-visit",
        siteId,
        "visitor-1",
        "session-1",
        baseMs + 1,
        baseMs + 1,
        "/docs",
        "US",
        "Chrome",
        null,
      );
      insert.run(
        "second-session-visit",
        siteId,
        "visitor-1",
        "session-2",
        baseMs + 2,
        baseMs + 2,
        "/pricing",
        "US",
        "Chrome",
        50,
      );
      insert.run(
        "excluded-country",
        siteId,
        "visitor-2",
        "session-3",
        baseMs + 3,
        baseMs + 3,
        "/",
        "CA",
        "Chrome",
        999,
      );

      await expect(
        queryOverviewFromD1(
          env,
          siteId,
          window,
          filterFixture({ path: "/docs" }),
        ),
      ).resolves.toEqual({
        views: 2,
        sessions: 1,
        visitors: 1,
        bounces: 0,
        totalDuration: 100,
        durationViews: 1,
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.sql).toContain("filtered_visits AS MATERIALIZED");
      const plan = database
        .prepare(`EXPLAIN QUERY PLAN ${calls[0]?.sql ?? "SELECT 1"}`)
        .all(...(calls[0]?.bindings ?? [])) as Array<{ detail: string }>;
      expect(
        plan.filter((row) => row.detail.includes("SEARCH visits USING INDEX")),
      ).toHaveLength(1);
      expect(
        plan.some((row) =>
          row.detail.includes("idx_visits_site_pk_started_at"),
        ),
      ).toBe(true);
    } finally {
      database.close();
    }
  });

  it("preserves long Overview and page-card buckets against the original CASE", async () => {
    const sqlite = createScopedOverviewSqliteEnv();
    const hour = 3600000;
    const longWindow = {
      ...window,
      endExclusiveMs: baseMs + 48 * hour,
      nowMs: baseMs + 49 * hour,
    };
    const buckets = buildTimeBuckets(longWindow, "hour");
    const columns = [
      "observed_at",
      "started_at",
      "session_started_at",
      "startedAt",
    ];
    const replacements = columns.map(
      (column) =>
        [
          timeBucketCase(buckets, column, { compactUniform: true }).sql,
          timeBucketCase(buckets, column).sql,
        ] as const,
    );
    const calls: string[] = [];
    const actual = {
      ...sqlite.env,
      DB: {
        prepare(sql: string) {
          calls.push(sql);
          return sqlite.env.DB.prepare(sql);
        },
      } as unknown as D1Database,
    };
    const baseline = {
      ...sqlite.env,
      DB: {
        prepare(sql: string) {
          return sqlite.env.DB.prepare(
            replacements.reduce(
              (value, [compact, original]) =>
                value.replaceAll(compact, original),
              sql,
            ),
          );
        },
      } as unknown as D1Database,
    };
    try {
      const insert = sqlite.database.prepare(`
        INSERT INTO visits (visit_id, site_id, visitor_id, session_id, status,
          started_at, last_activity_at, pathname, hostname, duration_ms, title)
        VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', ?, ?)
      `);
      for (let i = 0; i < 98; i++) {
        const at = baseMs + (i * hour) / 2;
        insert.run(
          "compact-" + i,
          siteId,
          "u" + (i % 9),
          "s" + Math.floor(i / 3),
          at,
          at,
          i % 2 ? "/pricing" : "/",
          (i % 7) * 100,
          "title-" + (i % 3),
        );
      }
      const prepared = prepareScopedQuery("trend", {
        context: siteQueryContext(siteId, "private-dashboard"),
        time: createQueryTime(
          longWindow.startMs,
          longWindow.endExclusiveMs,
          "UTC",
          longWindow.nowMs,
        ),
        filters: filterFixture({ path: "/pricing" }),
        scopePreference: "visitor",
      } as never).filters!;
      for (const filters of [EMPTY_FILTER_DOCUMENT, prepared]) {
        const before = calls.length;
        const trend = await queryTrendFromD1(
          actual,
          siteId,
          longWindow,
          "hour",
          filters,
        );
        expect(calls[before]).toMatch(
          /CAST\((observed_at|started_at) AS INTEGER\)/,
        );
        // A scoped session takes its bucket from the observations.
        if (filters === EMPTY_FILTER_DOCUMENT)
          expect(calls[before]).toMatch(
            /CAST\(session_started_at AS INTEGER\)/,
          );
        expect(trend).toEqual(
          await queryTrendFromD1(baseline, siteId, longWindow, "hour", filters),
        );
        const paths = ["/", "/pricing", "/missing"];
        expect(
          await queryPageCardTrendFromD1(
            actual,
            siteId,
            longWindow,
            "hour",
            filters,
            paths,
          ),
        ).toEqual(
          await queryPageCardTrendFromD1(
            baseline,
            siteId,
            longWindow,
            "hour",
            filters,
            paths,
          ),
        );
        expect(calls.at(-1)).toContain("CAST(startedAt AS INTEGER)");
        expect(
          await queryPageCardDetailsFromD1(
            actual,
            siteId,
            longWindow,
            "hour",
            filters,
            paths,
            2,
          ),
        ).toEqual(
          await queryPageCardDetailsFromD1(
            baseline,
            siteId,
            longWindow,
            "hour",
            filters,
            paths,
            2,
          ),
        );
        expect(calls.at(-1)).toContain("CAST(startedAt AS INTEGER)");

        const detailsWithTitles = await queryPageCardDetailsFromD1(
          baseline,
          siteId,
          longWindow,
          "hour",
          filters,
          paths,
          3,
        );
        expect(
          await queryPageCardDetailsFromD1(
            actual,
            siteId,
            longWindow,
            "hour",
            filters,
            paths,
            0,
          ),
        ).toEqual({ titles: [], trend: detailsWithTitles.trend });
        expect(calls.at(-1)).toContain("CAST(startedAt AS INTEGER)");
        expect(calls.at(-1)).not.toContain("title_rollup");
        expect(calls.at(-1)).not.toContain("ranked_titles");
        expect(calls.at(-1)).not.toContain("filtered_visits AS MATERIALIZED");
        const beforeEmpty = calls.length;
        expect(
          await queryPageCardDetailsFromD1(
            actual,
            siteId,
            longWindow,
            "hour",
            filters,
            ["", "  "],
            0,
          ),
        ).toEqual({ titles: [], trend: [] });
        expect(calls.length).toBe(beforeEmpty);
      }
    } finally {
      sqlite.close();
    }
  });

  it("counts event-only Session entities in scoped overview and trend", async () => {
    const sqlite = createScopedOverviewSqliteEnv();
    const eventAt = baseMs + 15 * 60 * 1000;
    try {
      sqlite.database
        .prepare(
          `
          INSERT INTO visits (
            visit_id, site_id, visitor_id, session_id, status, started_at,
            last_activity_at, pathname, hostname
          ) VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test')
        `,
        )
        .run(
          "event-only-visit",
          siteId,
          "event-only-visitor",
          "event-only-session",
          baseMs - 60 * 60 * 1000,
          baseMs - 60 * 60 * 1000,
          "/event-only",
        );
      sqlite.database
        .prepare(
          "INSERT INTO custom_event_names (id, site_id, name, last_seen_at) VALUES (?, ?, ?, ?)",
        )
        .run(1, siteId, "signup", eventAt);
      sqlite.database
        .prepare(
          `
          INSERT INTO custom_events (
            event_pk, event_id, site_id, visit_id, event_name_id, occurred_at,
            received_at, sequence, node_count, value_count
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          1,
          "event-only-event",
          siteId,
          "event-only-visit",
          1,
          eventAt,
          eventAt,
          0,
          0,
          0,
        );

      const prepared = prepareScopedQuery("overview", {
        context: siteQueryContext(siteId, "private-dashboard"),
        time: createQueryTime(
          window.startMs,
          window.endExclusiveMs,
          window.timeZone,
          window.nowMs,
        ),
        filters: {
          version: 1,
          root: {
            kind: "condition",
            target: { kind: "field", field: "event.name" as never },
            operator: "eq",
            value: "signup",
          },
        },
        scopePreference: "session",
      } as never);
      const filters = prepared.filters!;

      await expect(
        queryOverviewFromD1(sqlite.env, siteId, window, filters),
      ).resolves.toMatchObject({
        views: 0,
        sessions: 1,
        visitors: 1,
      });
      await expect(
        queryTrendFromD1(sqlite.env, siteId, window, "hour", filters),
      ).resolves.toEqual([
        expect.objectContaining({
          bucket: 0,
          views: 0,
          sessions: 1,
          visitors: 1,
          bounces: 0,
        }),
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("shares scoped trend observations while preserving cross-bucket sessions and Event-only visitors", async () => {
    const sqlite = createScopedOverviewSqliteEnv();
    const hour = 60 * 60 * 1000;
    try {
      const insert = sqlite.database.prepare(`
        INSERT INTO visits (visit_id, site_id, visitor_id, session_id, status,
          started_at, last_activity_at, pathname, hostname, duration_ms)
        VALUES (?, ?, ?, ?, 'closed', ?, ?, '/', 'example.test', ?)
      `);
      insert.run(
        "historic-shared",
        siteId,
        "u1",
        "s1",
        baseMs - hour,
        baseMs - hour,
        99,
      );
      insert.run(
        "in-window-first",
        siteId,
        "u1",
        "s1",
        baseMs + hour + 100,
        baseMs + hour + 100,
        0,
      );
      insert.run(
        "in-window-second",
        siteId,
        "u1",
        "s1",
        baseMs + hour + 200,
        baseMs + hour + 200,
        -1,
      );
      insert.run(
        "historic-only",
        siteId,
        "u2",
        "s2",
        baseMs - hour,
        baseMs - hour,
        99,
      );
      insert.run(
        "in-window-bounce",
        siteId,
        "u3",
        "s3",
        baseMs + 100,
        baseMs + 100,
        12,
      );
      sqlite.database
        .prepare(
          "INSERT INTO custom_event_names (id, site_id, name, last_seen_at) VALUES (?, ?, ?, ?)",
        )
        .run(1, siteId, "test", baseMs + hour);
      const event = sqlite.database.prepare(`
        INSERT INTO custom_events (event_pk,event_id,site_id,visit_id,event_name_id,
          occurred_at,received_at,sequence,node_count,value_count)
        VALUES (?, ?, ?, ?, 1, ?, ?, 0, 0, 0)
      `);
      event.run(
        1,
        "early-1",
        siteId,
        "historic-shared",
        baseMs + 50,
        baseMs + 50,
      );
      event.run(
        2,
        "early-2",
        siteId,
        "historic-shared",
        baseMs + 60,
        baseMs + 60,
      );
      event.run(
        3,
        "late-only",
        siteId,
        "historic-only",
        baseMs + hour + 50,
        baseMs + hour + 50,
      );
      event.run(
        4,
        "late-repeat",
        siteId,
        "in-window-first",
        baseMs + hour + 150,
        baseMs + hour + 150,
      );
      for (const scope of ["event", "session", "visitor"] as const) {
        const prepared = prepareScopedQuery("trend", {
          context: siteQueryContext(siteId, "private-dashboard"),
          time: createQueryTime(
            window.startMs,
            window.endExclusiveMs,
            window.timeZone,
            window.nowMs,
          ),
          filters: EMPTY_FILTER_DOCUMENT,
          scopePreference: scope,
        });
        expect(
          await queryTrendFromD1(
            sqlite.env,
            siteId,
            window,
            "hour",
            prepared.filters!,
          ),
        ).toEqual([
          {
            bucket: 0,
            timestampMs: baseMs,
            views: 1,
            visitors: 2,
            sessions: 2,
            bounces: 1,
            totalDuration: 12,
            durationViews: 1,
          },
          {
            bucket: 1,
            timestampMs: baseMs + hour,
            views: 2,
            visitors: 2,
            sessions: 1,
            bounces: 0,
            totalDuration: 0,
            durationViews: 1,
          },
        ]);
      }

      // Blank identities, and a visitor who returns in the second hour.
      insert.run(
        "blank-identity",
        siteId,
        "  ",
        " ",
        baseMs + 300,
        baseMs + 300,
        7,
      );
      insert.run(
        "returning",
        siteId,
        "u3",
        "s4",
        baseMs + hour + 300,
        baseMs + hour + 300,
        null,
      );
      const statements: string[] = [];
      const env = {
        ...sqlite.env,
        DB: {
          prepare(sql: string) {
            statements.push(sql);
            return sqlite.env.DB.prepare(sql);
          },
        } as unknown as D1Database,
      };
      for (const scope of ["event", "session", "visitor"] as const) {
        for (const document of [
          filterFixture({ path: "/" }),
          filterFixture({ path: "/missing" }),
        ]) {
          const filters = prepareScopedQuery("overview", {
            context: siteQueryContext(siteId, "private-dashboard"),
            time: createQueryTime(
              window.startMs,
              window.endExclusiveMs,
              window.timeZone,
              window.nowMs,
            ),
            filters: document,
            scopePreference: scope,
          }).filters!;
          const value = await queryOverviewFromD1(env, siteId, window, filters);
          const detailRows = await queryTrendFromD1(
            env,
            siteId,
            window,
            "hour",
            filters,
          );
          if (detailRows.length > 0) {
            // Visitors of the hours do not add up to those of the period.
            expect(value.visitors).toBeLessThan(
              detailRows.reduce((total, row) => total + row.visitors, 0),
            );
          }

          statements.length = 0;
          expect(
            await queryOverviewAggregate(
              env,
              siteId,
              window,
              filters,
              undefined,
              { detailInterval: "hour" },
            ),
          ).toMatchObject({ value, detailRows, diagnosticSource: "raw" });
          expect(statements).toHaveLength(1);
        }
      }
    } finally {
      sqlite.close();
    }
  });

  it("filters overview visits by each session's entry path", async () => {
    const database = new DatabaseSync(":memory:");
    for (const migration of [
      "migrations/0008_rebuild_analytics.sql",
      "migrations/0013_add_visit_performance_metrics.sql",
      "migrations/0019_add_user_identity.sql",
    ]) {
      database.exec(readFileSync(migration, "utf8"));
    }
    installVisitSiteIdentityFixture(database);
    installDirectEventFilterTables(database);
    const calls: QueryCall[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...bindings: QueryBinding[]) => {
            const call = { sql, bindings };
            calls.push(call);
            return {
              all: async () => ({
                results: database.prepare(sql).all(...bindings) as D1Row[],
              }),
            };
          },
        }),
      } as unknown as D1Database,
    } as Env;
    const insert = database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname, duration_ms
      ) VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', ?)
    `);

    try {
      insert.run(
        "matching-entry",
        siteId,
        "visitor-1",
        "matching-session",
        baseMs,
        baseMs,
        "/landing",
        20,
      );
      insert.run(
        "matching-follow-up",
        siteId,
        "visitor-1",
        "matching-session",
        baseMs + 1,
        baseMs + 1,
        "/pricing",
        30,
      );
      insert.run(
        "different-entry",
        siteId,
        "visitor-2",
        "other-session",
        baseMs + 2,
        baseMs + 2,
        "/docs",
        99,
      );
      insert.run(
        "empty-session",
        siteId,
        "visitor-3",
        "",
        baseMs + 3,
        baseMs + 3,
        "/landing",
        999,
      );

      await expect(
        queryOverviewFromD1(
          env,
          siteId,
          window,
          filterFixture({
            entry: "/landing",
            exit: "/pricing",
          }),
        ),
      ).resolves.toEqual({
        views: 2,
        sessions: 1,
        visitors: 1,
        bounces: 0,
        totalDuration: 50,
        durationViews: 2,
      });

      expect(calls).toHaveLength(1);
      const plan = database
        .prepare(`EXPLAIN QUERY PLAN ${calls[0]?.sql ?? "SELECT 1"}`)
        .all(...(calls[0]?.bindings ?? [])) as Array<{ detail: string }>;
      expect(plan.length).toBeGreaterThan(0);
      expect(calls[0]?.sql).toContain("event_filter_source");
    } finally {
      database.close();
    }
  });

  it("splits cohorts by the value of the first visit and groups the rest", async () => {
    const database = new DatabaseSync(":memory:");
    for (const migration of [
      "migrations/0008_rebuild_analytics.sql",
      "migrations/0013_add_visit_performance_metrics.sql",
      "migrations/0019_add_user_identity.sql",
    ]) {
      database.exec(readFileSync(migration, "utf8"));
    }
    installVisitSiteIdentityFixture(database);
    installDirectEventFilterTables(database);
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...bindings: QueryBinding[]) => ({
            all: async () => ({
              results: database.prepare(sql).all(...bindings) as D1Row[],
            }),
          }),
        }),
      } as unknown as D1Database,
    } as Env;
    const insert = database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname, referrer_host
      ) VALUES (?, ?, ?, ?, 'closed', ?, ?, '/', 'example.test', ?)
    `);
    const visit = (visitor: string, hour: number, referrer: string) => {
      const at = baseMs + hour * 60 * 60 * 1000 + 100;
      insert.run(
        `${visitor}-${hour}`,
        siteId,
        visitor,
        `session-${visitor}-${hour}`,
        at,
        at,
        referrer,
      );
    };

    try {
      // The later referrer does not move a visitor to another value.
      visit("a", 0, "search.test");
      visit("a", 1, "social.test");
      visit("b", 0, "search.test");
      visit("c", 0, "");
      for (let index = 0; index < 8; index += 1)
        visit(`tail-${index}`, 0, `tail-${index}.test`);

      const result = await queryRetentionFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        "hour",
        { breakdown: "referrer" },
      );

      expect(result.cohorts).toEqual([
        {
          bucket: baseMs,
          size: 11,
          periods: [
            { index: 0, visitors: 11, rate: 1, lastVisitors: 10 },
            { index: 1, visitors: 1, rate: 1 / 11, lastVisitors: 1 },
          ],
        },
      ]);
      expect(result.segments?.map((segment) => segment.value)).toEqual([
        "search.test",
        "",
        "tail-0.test",
        "tail-1.test",
        "tail-2.test",
        "tail-3.test",
        "tail-4.test",
        "tail-5.test",
        "",
      ]);
      expect(result.segments?.[0]?.cohorts[0]).toMatchObject({
        size: 2,
        periods: [
          { index: 0, visitors: 2 },
          { index: 1, visitors: 1, rate: 0.5 },
        ],
      });
      expect(result.segments?.at(-1)).toMatchObject({
        other: true,
        cohorts: [{ size: 2 }],
      });

      const members = async (
        outcome: "returned" | "notReturned",
        period: number,
        onOrAfter = false,
      ) => {
        const page = await queryVisitorListPageFromD1(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
          {
            limit: 50,
            sort: { key: "lastSeenAt", direction: "desc" },
            analysis: {
              type: "retention",
              granularity: "hour",
              cohort: baseMs,
              period,
              outcome,
              onOrAfter,
            },
          },
        );
        return page.rows.map((row) => row.visitorId).sort();
      };
      await expect(members("returned", 1)).resolves.toEqual(["a"]);
      await expect(members("notReturned", 1)).resolves.toHaveLength(10);
      await expect(members("returned", 0, true)).resolves.toHaveLength(11);
      await expect(members("returned", 2, true)).resolves.toEqual([]);

      expect(onOrAfterRetention(result).cohorts).toEqual([
        {
          bucket: baseMs,
          size: 11,
          periods: [
            { index: 0, visitors: 11, rate: 1 },
            { index: 1, visitors: 1, rate: 1 / 11 },
          ],
        },
      ]);

      database.exec(
        "UPDATE visits SET user_id = 'u1' WHERE visitor_id IN ('a', 'b')",
      );
      for (const filters of [
        EMPTY_FILTER_DOCUMENT,
        filterFixture({ path: "/" }),
      ]) {
        const byUser = await queryRetentionFromD1(
          env,
          siteId,
          window,
          filters,
          "hour",
          { countBy: "user" },
        );
        expect(byUser.cohorts).toMatchObject([
          {
            size: 1,
            periods: [
              { index: 0, visitors: 1 },
              { index: 1, visitors: 1 },
            ],
          },
        ]);
      }
      // The cell lists every visitor of the user it counted.
      const listed = await queryVisitorListPageFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        {
          limit: 10,
          sort: { key: "lastSeenAt", direction: "desc" },
          analysis: {
            type: "retention",
            granularity: "hour",
            cohort: baseMs,
            period: 1,
            outcome: "returned",
            countBy: "user",
          },
        },
      );
      expect(listed.rows.map((row) => row.visitorId).sort()).toEqual([
        "a",
        "b",
      ]);
    } finally {
      database.close();
    }
  });

  it("uses filtered visits to select retention visitors, then counts their later visits", async () => {
    const database = new DatabaseSync(":memory:");
    for (const migration of [
      "migrations/0008_rebuild_analytics.sql",
      "migrations/0013_add_visit_performance_metrics.sql",
      "migrations/0019_add_user_identity.sql",
    ]) {
      database.exec(readFileSync(migration, "utf8"));
    }
    installVisitSiteIdentityFixture(database);
    installDirectEventFilterTables(database);
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...bindings: QueryBinding[]) => ({
            all: async () => ({
              results: database.prepare(sql).all(...bindings) as D1Row[],
            }),
          }),
        }),
      } as unknown as D1Database,
    } as Env;
    const insert = database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname
      ) VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test')
    `);

    try {
      insert.run(
        "retention-match",
        siteId,
        "visitor-match",
        "retention-session",
        baseMs + 100,
        baseMs + 100,
        "/match",
      );
      insert.run(
        "retention-return",
        siteId,
        "visitor-match",
        "retention-session",
        baseMs + 60 * 60 * 1000 + 100,
        baseMs + 60 * 60 * 1000 + 100,
        "/return",
      );
      insert.run(
        "retention-other",
        siteId,
        "visitor-other",
        "other-session",
        baseMs + 100,
        baseMs + 100,
        "/other",
      );

      insert.run(
        "retention-duplicate",
        siteId,
        "visitor-match",
        "retention-session",
        baseMs + 200,
        baseMs + 200,
        "/match",
      );
      insert.run(
        "retention-empty",
        siteId,
        "",
        "empty-session",
        baseMs + 100,
        baseMs + 100,
        "/match",
      );
      await expect(
        queryRetentionFromD1(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
          "hour",
        ),
      ).resolves.toEqual({
        granularity: "hour",
        cohorts: [
          {
            bucket: baseMs,
            size: 2,
            periods: [
              { index: 0, visitors: 2, rate: 1, lastVisitors: 1 },
              { index: 1, visitors: 1, rate: 0.5, lastVisitors: 1 },
            ],
          },
        ],
      });

      await expect(
        queryRetentionFromD1(
          env,
          siteId,
          window,
          filterFixture({ path: "/match" }),
          "hour",
        ),
      ).resolves.toEqual({
        granularity: "hour",
        cohorts: [
          {
            bucket: baseMs,
            size: 1,
            periods: [
              { index: 0, visitors: 1, rate: 1 },
              { index: 1, visitors: 1, rate: 1, lastVisitors: 1 },
            ],
          },
        ],
      });
    } finally {
      database.close();
    }
  });

  it("maps trend rows, bucket timestamps, and filter bindings", async () => {
    const filters: FilterDocument = filterFixture({
      sourceDomain: "Ref.Example",
      clientDeviceType: "mobile",
    });
    const { env, calls } = createD1Env([
      [
        {
          bucket: "0",
          views: "3",
          visitors: "2",
          sessions: "2",
          bounces: "1",
          totalDuration: "6000",
          durationViews: "3",
        },
        {
          bucket: 1,
          views: 4,
          visitors: 3,
          sessions: 2,
          bounces: 0,
          totalDuration: 8000,
          durationViews: 4,
        },
      ],
    ]);

    await expect(
      queryTrendFromD1(env, siteId, window, "hour", filters),
    ).resolves.toEqual([
      {
        bucket: 0,
        timestampMs: Date.UTC(2026, 0, 2, 1),
        views: 3,
        visitors: 2,
        sessions: 2,
        bounces: 1,
        totalDuration: 6000,
        durationViews: 3,
      },
      {
        bucket: 1,
        timestampMs: Date.UTC(2026, 0, 2, 2),
        views: 4,
        visitors: 3,
        sessions: 2,
        bounces: 0,
        totalDuration: 8000,
        durationViews: 4,
      },
    ]);

    expect(calls[0].sql).toContain("visit_bucket_rollup AS");
    expect(calls[0].sql).toContain("session_bucket_rollup AS");
    expect(calls[0].sql).toContain("CASE WHEN observed_at >=");
    expect(calls[0].sql).toContain("scope_entity_observations AS MATERIALIZED");
    expect(calls[0].sql).not.toContain("visitor_bucket_rollup AS");
    expect(calls[0].bindings).toEqual([
      ...visitBindings(),
      "mobile",
      "ref.example",
      window.startMs,
      window.endExclusiveMs,
      "mobile",
      "ref.example",
      ...visitBindings(), // unfiltered report window for bounce eligibility
    ]);
  });

  it("materializes filtered trend visits once while preserving bucket metrics", async () => {
    const database = new DatabaseSync(":memory:");
    for (const migration of [
      "migrations/0008_rebuild_analytics.sql",
      "migrations/0013_add_visit_performance_metrics.sql",
      "migrations/0019_add_user_identity.sql",
    ]) {
      database.exec(readFileSync(migration, "utf8"));
    }
    installVisitSiteIdentityFixture(database);
    installDirectEventFilterTables(database);
    const calls: QueryCall[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...bindings: QueryBinding[]) => {
            const call = { sql, bindings };
            calls.push(call);
            return {
              all: async () => ({
                results: database.prepare(sql).all(...bindings) as D1Row[],
              }),
            };
          },
        }),
      } as unknown as D1Database,
    } as Env;
    const insert = database.prepare(`
      INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname, country, duration_ms
      ) VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, 'example.test', ?, ?)
    `);

    try {
      insert.run(
        "first-hour",
        siteId,
        "visitor-1",
        "session-1",
        baseMs + 100,
        baseMs + 100,
        "/",
        "US",
        100,
      );
      insert.run(
        "second-hour-first",
        siteId,
        "visitor-1",
        "session-2",
        baseMs + 60 * 60 * 1000 + 100,
        baseMs + 60 * 60 * 1000 + 100,
        "/docs",
        "US",
        200,
      );
      insert.run(
        "second-hour-last",
        siteId,
        "visitor-1",
        "session-2",
        baseMs + 60 * 60 * 1000 + 200,
        baseMs + 60 * 60 * 1000 + 200,
        "/pricing",
        "US",
        300,
      );
      insert.run(
        "excluded-country",
        siteId,
        "visitor-2",
        "session-3",
        baseMs + 300,
        baseMs + 300,
        "/",
        "CA",
        999,
      );

      await expect(
        queryTrendFromD1(
          env,
          siteId,
          window,
          "hour",
          filterFixture({ path: "/docs" }),
        ),
      ).resolves.toEqual([
        {
          bucket: 1,
          timestampMs: baseMs + 60 * 60 * 1000,
          views: 2,
          visitors: 1,
          sessions: 1,
          bounces: 0,
          totalDuration: 500,
          durationViews: 2,
        },
      ]);

      expect(calls).toHaveLength(1);
      expect(calls[0]?.sql).toContain("filtered_visits AS MATERIALIZED");
      const plan = database
        .prepare(`EXPLAIN QUERY PLAN ${calls[0]?.sql ?? "SELECT 1"}`)
        .all(...(calls[0]?.bindings ?? [])) as Array<{ detail: string }>;
      expect(
        plan.filter((row) => row.detail.includes("SEARCH visits USING INDEX")),
      ).toHaveLength(1);
      expect(
        plan.some((row) =>
          row.detail.includes("idx_visits_site_pk_started_at"),
        ),
      ).toBe(true);
    } finally {
      database.close();
    }
  });

  it("returns overview metrics with previous change rates and detail trend mapping", async () => {
    const { env, calls } = createD1Env([
      // The current period: one row for each bucket, and its visitors.
      [
        {
          bucket: 0,
          views: 6,
          visitors: 3,
          sessions: 3,
          bounces: 1,
          totalDuration: 30000,
          durationViews: 6,
          periodVisitors: 4,
        },
        {
          bucket: 1,
          views: 4,
          visitors: 2,
          sessions: 2,
          bounces: 0,
          totalDuration: 20000,
          durationViews: 4,
          periodVisitors: 4,
        },
      ],
      [
        {
          views: 5,
          sessions: 5,
          visitors: 2,
          bounces: 2,
          totalDuration: 25000,
          durationViews: 5,
        },
      ],
    ]);

    const response = await handleOverview(
      env,
      siteId,
      url("/overview", {
        from: window.startMs,
        to: window.endExclusiveMs,
        interval: "hour",
        includeChange: true,
        includeDetail: true,
        "filter[page.path]": "/pricing",
      }),
    );

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        views: 10,
        sessions: 5,
        visitors: 4,
        bounces: 1,
        totalDurationMs: 50000,
        avgDurationMs: 10000,
        bounceRate: 0.2,
        approximateVisitors: false,
      },
      previousData: {
        views: 5,
        sessions: 5,
        visitors: 2,
        bounces: 2,
        totalDurationMs: 25000,
        avgDurationMs: 5000,
        bounceRate: 0.4,
        approximateVisitors: false,
      },
      changeRates: {
        views: 100,
        sessions: 0,
        visitors: 100,
        bounces: -50,
        bounceRate: -50,
        avgDurationMs: 100,
      },
      detail: {
        interval: "hour",
        data: [
          {
            bucket: 0,
            timestampMs: Date.UTC(2026, 0, 2, 1),
            views: 6,
            visitors: 3,
            sessions: 3,
            bounces: 1,
            totalDurationMs: 30000,
            avgDurationMs: 10000,
            source: "detail",
          },
          {
            bucket: 1,
            timestampMs: Date.UTC(2026, 0, 2, 2),
            views: 4,
            visitors: 2,
            sessions: 2,
            bounces: 0,
            totalDurationMs: 20000,
            avgDurationMs: 10000,
            source: "detail",
          },
        ],
      },
    });
    expect(response.headers.get("x-insightflare-data-source")).toBe("raw");
    expect(response.headers.get("x-insightflare-d1-rows-read")).toBe(
      "unavailable",
    );
    expect(calls).toHaveLength(2);
    // Both append the unfiltered report window.
    expect(
      calls.map((call) =>
        call.bindings.at(call.sql.includes("bounce_fact") ? -4 : -1),
      ),
    ).toEqual(["/pricing", "/pricing"]);
  });

  it("sends both periods of a filtered overview to D1 in one request", async () => {
    const { env, calls } = createD1Env([]);
    const params = {
      from: window.startMs,
      to: window.endExclusiveMs,
      interval: "hour",
      includeChange: true,
      includeDetail: true,
      "filter[page.path]": "/pricing",
    };
    const batch = vi.spyOn(env.DB, "batch");
    expect(
      (await handleOverview(env, siteId, url("/overview", params))).ok,
    ).toBe(true);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);

    // A refusal leaves nothing behind that was read for no answer.
    calls.length = 0;
    batch.mockRejectedValue(new Error("D1_ERROR: D1 DB is overloaded."));
    expect(
      (await handleOverview(env, siteId, url("/overview", params))).ok,
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("maps trend handler rows without optional overview change payload", async () => {
    const { env, calls } = createD1Env([
      [
        {
          bucket: 0,
          views: 2,
          visitors: 1,
          sessions: 1,
          bounces: 0,
          totalDuration: 3000,
          durationViews: 1,
        },
      ],
    ]);

    const response = await handleTrend(
      env,
      siteId,
      url("/trend", {
        from: window.startMs,
        to: window.endExclusiveMs,
        interval: "hour",
        "filter[referrer.domain]": "Ref.Example",
      }),
    );

    await expect(response.json()).resolves.toEqual({
      ok: true,
      interval: "hour",
      data: [
        {
          bucket: 0,
          timestampMs: Date.UTC(2026, 0, 2, 1),
          views: 2,
          visitors: 1,
          sessions: 1,
          bounces: 0,
          totalDurationMs: 3000,
          avgDurationMs: 3000,
          source: "detail",
        },
      ],
    });
    expect(calls[0].bindings.at(-4)).toBe("ref.example");
    expect(calls[0].bindings.slice(-3)).toEqual(visitBindings());
  });

  it("maps overview page, source, client, and geo tab handlers", async () => {
    const { env, calls } = createD1Env(
      [
        [
          {
            value: "/home",
            views: "1",
            sessions: "1",
            visitors: "1",
          },
        ],
        [
          {
            referrer: "",
            views: "4",
            sessions: "2",
            visitors: "2",
          },
        ],
        [
          {
            value: "organic_search",
            views: "3",
            sessions: "2",
            visitors: "2",
          },
        ],
        [
          {
            value: "1440x900",
            views: "2",
            sessions: "2",
            visitors: "2",
          },
        ],
        [
          {
            value: "US",
            views: "1",
            sessions: "1",
            visitors: "1",
          },
        ],
      ],
      37,
    );

    const pageTab = await handleOverviewTabContract(
      env,
      siteId,
      url("/overview/page-tab", {
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 2,
      }),
      "page.path",
    );
    const sourceTab = await handleOverviewTabContract(
      env,
      siteId,
      url("/overview/source-tab", {
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 3,
      }),
      "source.domain",
    );
    const sourceChannelTab = await handleOverviewTabContract(
      env,
      siteId,
      url("/overview/source-channel-tab", {
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 3,
      }),
      "source.channel",
    );
    const clientTab = await handleOverviewTabContract(
      env,
      siteId,
      url("/overview/client-tab", {
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 3,
      }),
      "client.screenSize",
    );
    const geoTab = await handleOverviewTabContract(
      env,
      siteId,
      url("/overview/geo-tab", {
        from: window.startMs,
        to: window.endExclusiveMs,
        geo: "US::CA::California",
        limit: 3,
      }),
      "geo.country",
    );

    await expect(pageTab.json()).resolves.toEqual({
      ok: true,
      data: {
        items: [{ label: "/home", views: 1, sessions: 1, visitors: 1 }],
        pagination: {
          limit: 2,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    await expect(sourceTab.json()).resolves.toEqual({
      ok: true,
      data: {
        items: [{ label: "", views: 4, sessions: 2, visitors: 2 }],
        pagination: {
          limit: 3,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    await expect(sourceChannelTab.json()).resolves.toEqual({
      ok: true,
      data: {
        items: [
          {
            label: "organic_search",
            views: 3,
            sessions: 2,
            visitors: 2,
          },
        ],
        pagination: {
          limit: 3,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    await expect(clientTab.json()).resolves.toEqual({
      ok: true,
      data: {
        items: [{ label: "1440x900", views: 2, sessions: 2, visitors: 2 }],
        pagination: {
          limit: 3,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    await expect(geoTab.json()).resolves.toEqual({
      ok: true,
      data: {
        items: [
          {
            value: "US",
            label: "US",
            views: 1,
            sessions: 1,
            visitors: 1,
          },
        ],
        pagination: {
          limit: 3,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    expect(calls.map((call) => call.bindings.at(-1))).toEqual([3, 4, 4, 4, 4]);
    expect(calls[2].sql).toContain("dimension_rollup AS");
    for (const call of [calls[0], calls[3], calls[4]]) {
      expect(call.sql).toContain("GROUP BY value");
      expect(call.sql).toContain("TRIM(value) != ''");
    }
  });

  it("routes comparison requests for every dimension tab and validates controls", async () => {
    const comparisonTabs = [
      "page.path",
      "page.query",
      "page.title",
      "page.hostname",
      "page.entry",
      "page.exit",
      "source.domain",
      "source.link",
      "client.browser",
      "client.osVersion",
      "client.deviceType",
      "client.language",
      "client.screenSize",
      "geo.country",
      "geo.region",
      "geo.city",
      "geo.continent",
      "geo.timezone",
      "geo.organization",
    ] as const;
    const { env, calls } = createD1Env(
      comparisonTabs.map((tab) => [
        {
          key: `${tab}-value`,
          current_views: 4,
          current_sessions: 2,
          current_visitors: 2,
          reference_views: 3,
          reference_sessions: 1,
          reference_visitors: 1,
        },
      ]),
    );

    for (const tab of comparisonTabs) {
      const response = await handleOverviewTabContract(
        env,
        siteId,
        url(`/overview/${tab}`, {
          from: window.startMs,
          to: window.endExclusiveMs,
          compare: "previous",
          sort: "visitors",
          sortBy: "change",
          direction: "asc",
          search: "value",
          limit: 1,
        }),
        tab,
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ ok: true });
    }

    expect(calls).toHaveLength(comparisonTabs.length);
    expect(calls.every((call) => call.sql.includes("reference_rollup"))).toBe(
      true,
    );

    const invalidSort = await handleOverviewTabContract(
      env,
      siteId,
      url("/overview/page.path", {
        from: window.startMs,
        to: window.endExclusiveMs,
        sort: "sessions",
      }),
      "page.path",
    );
    expect(invalidSort.status).toBe(400);

    const invalidDirection = await handleOverviewTabContract(
      env,
      siteId,
      url("/overview/page.path", {
        from: window.startMs,
        to: window.endExclusiveMs,
        direction: "sideways",
      }),
      "page.path",
    );
    expect(invalidDirection.status).toBe(400);

    const invalidComparison = await handleOverviewTabContract(
      env,
      siteId,
      url("/overview/page.path", {
        from: window.startMs,
        to: window.endExclusiveMs,
        compare: "future",
      }),
      "page.path",
    );
    expect(invalidComparison.status).toBe(400);
  });

  it("maps filter option branches across page, source, client, geo, and scalar keys", async () => {
    const { env, calls } = createD1Env([
      [
        {
          value: "US",
          views: "5",
          sessions: "3",
          visitors: "2",
        },
      ],
      [
        {
          cardType: "path",
          value: "/home",
          views: 1,
          sessions: 1,
          visitors: 1,
        },
      ],
      [
        {
          referrer: "",
          views: "4",
          sessions: "2",
          visitors: "1",
        },
      ],
      [
        {
          cardType: "screenSize",
          value: "390x844",
          views: 1,
          sessions: 1,
        },
      ],
      [
        {
          cardType: "country",
          value: "US",
          views: 1,
          sessions: 1,
          visitors: 1,
        },
        {
          cardType: "region",
          value: "US::CA::California",
          views: 1,
          sessions: 1,
          visitors: 1,
        },
        {
          cardType: "city",
          value: "US::CA::California::San Francisco",
          views: 1,
          sessions: 1,
          visitors: 1,
        },
      ],
      [],
      [],
      [
        {
          cardType: "organization",
          value: "Example ISP",
          views: 1,
          sessions: 1,
          visitors: 1,
        },
      ],
    ]);

    const scalar = await handleFilterValuesContract(
      env,
      siteId,
      url("/filter-values", {
        filterKey: "geo.country",
        "filter[geo.country]": "US",
        "filter[client.browser]": "Chrome",
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 4,
      }),
    );
    const page = await handleFilterValuesContract(
      env,
      siteId,
      url("/filter-values", {
        filterKey: "page.path",
        "filter[page.path]": "/home",
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 4,
      }),
    );
    const source = await handleFilterValuesContract(
      env,
      siteId,
      url("/filter-values", {
        filterKey: "referrer.domain",
        "filter[referrer.domain]": "__direct__",
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 4,
      }),
    );
    const client = await handleFilterValuesContract(
      env,
      siteId,
      url("/filter-values", {
        filterKey: "client.screenSize",
        "filter[client.screenSize]": "390x844",
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 4,
      }),
    );
    const geo = await handleFilterValuesContract(
      env,
      siteId,
      url("/filter-values", {
        filterKey: "geo.region",
        "filter[geo.country]": "US",
        "filter[geo.region]": "California",
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 4,
      }),
    );
    const geoOrganization = await handleFilterValuesContract(
      env,
      siteId,
      url("/filter-values", {
        filterKey: "geo.organization",
        "filter[geo.organization]": "Example ISP",
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 4,
      }),
    );

    const responses = [
      [scalar, "geo.country"],
      [page, "page.path"],
      [source, "referrer.domain"],
      [client, "client.screenSize"],
      [geo, "geo.region"],
      [geoOrganization, "geo.organization"],
    ] as const;
    for (const [response, field] of responses) {
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        field,
        data: {
          items: expect.any(Array),
          pagination: expect.any(Object),
        },
      });
    }
    expect(calls[0]?.bindings.at(-1)).toBe(5);
    expect(calls.every((call) => call.bindings.at(-1) === 5)).toBe(true);
    expect(calls.flatMap((call) => call.bindings)).toEqual(
      expect.arrayContaining(["us"]),
    );
  });

  it("maps device and browser filter option scalar branches", async () => {
    const { env, calls } = createD1Env([
      [
        {
          value: "desktop",
          views: "6",
          sessions: "4",
          visitors: "3",
        },
      ],
      [
        {
          value: "Chrome",
          views: "5",
          sessions: "3",
          visitors: "2",
        },
      ],
    ]);

    const device = await handleFilterValuesContract(
      env,
      siteId,
      url("/filter-values", {
        filterKey: "client.deviceType",
        "filter[client.deviceType]": "desktop",
        "filter[client.browser]": "Chrome",
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 4,
      }),
    );
    const browser = await handleFilterValuesContract(
      env,
      siteId,
      url("/filter-values", {
        filterKey: "client.browser",
        "filter[client.browser]": "Chrome",
        "filter[geo.country]": "US",
        from: window.startMs,
        to: window.endExclusiveMs,
        limit: 4,
      }),
    );

    await expect(device.json()).resolves.toEqual({
      ok: true,
      field: "client.deviceType",
      data: {
        items: [{ value: "desktop", label: "desktop", occurrences: 6 }],
        pagination: {
          limit: 4,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    await expect(browser.json()).resolves.toEqual({
      ok: true,
      field: "client.browser",
      data: {
        items: [{ value: "Chrome", label: "Chrome", occurrences: 5 }],
        pagination: {
          limit: 4,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    expect(calls[0].sql).toContain("TRIM(COALESCE(device_type, ''))");
    expect(calls[1].sql).toContain("TRIM(COALESCE(browser, ''))");
    expect(calls.map((call) => call.bindings.at(-1))).toEqual([5, 5]);
  });

  it("maps overview geo points with and without applying geo filters", async () => {
    const { env, calls } = createD1Env([
      [
        {
          rowKind: "point",
          latitude: "37.7",
          longitude: "-122.4",
          timestampMs: String(window.startMs),
          country: "US",
          region: "California",
          regionCode: "CA",
          city: "San Francisco",
        },
        {
          rowKind: "count",
          country: "US",
          views: "7",
          sessions: "4",
          visitors: "3",
        },
      ],
      [
        {
          rowKind: "count",
          country: "us",
          regionCode: "ca",
          region: "California",
          city: "San Francisco",
          views: "5",
          sessions: "3",
          visitors: "2",
        },
      ],
    ]);

    const withoutGeo = await handleOverviewGeoPoints(
      env,
      siteId,
      url("/overview/geo-points", {
        from: window.startMs,
        to: window.endExclusiveMs,
        "filter[geo.country]": "US",
        "filter[geo.region]": "California",
        limit: 9,
      }),
    );
    const withGeo = await handleOverviewGeoPoints(
      env,
      siteId,
      url("/overview/geo-points", {
        from: window.startMs,
        to: window.endExclusiveMs,
        "filter[geo.country]": "US",
        "filter[geo.region]": "California",
        applyGeoFilter: true,
        limit: 10,
      }),
    );

    await expect(withoutGeo.json()).resolves.toEqual({
      ok: true,
      data: [
        {
          latitude: 37.7,
          longitude: -122.4,
          timestampMs: window.startMs,
          country: "US",
          region: "California",
          regionCode: "CA",
          city: "San Francisco",
          pointCount: 1,
        },
      ],
      countryCounts: [{ country: "US", views: 7, sessions: 4, visitors: 3 }],
      regionCounts: [],
      cityCounts: [],
    });
    await expect(withGeo.json()).resolves.toEqual({
      ok: true,
      data: [],
      countryCounts: [],
      regionCounts: [],
      cityCounts: [
        {
          value: "US::CA::California::San Francisco",
          label: "San Francisco",
          views: 5,
          sessions: 3,
          visitors: 2,
        },
      ],
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].bindings.at(-1)).toBe(9);
    expect(calls[1].bindings.at(-1)).toBe(10);
    expect(calls[1].bindings).toEqual(
      expect.arrayContaining(["us", "california"]),
    );
  });

  it("rejects invalid overview windows before querying D1", async () => {
    const { env, prepare } = createD1Env([]);

    const response = await handleOverview(
      env,
      siteId,
      new URL("https://edge.test/overview?from=20&to=10"),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { message: "Invalid time window" },
    });
    expect(prepare).not.toHaveBeenCalled();
  });
});
