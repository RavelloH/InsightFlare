import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  queryOverviewAndTrendForSitesFromHourlyRollupsPartial,
  queryOverviewForSitesFromHourlyRollups,
  queryTrendForSitesFromHourlyRollups,
  queryTrendForSitesFromHourlyRollupsPartial,
} from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import { runHourlyAggregation } from "@/lib/edge/scheduled-tasks/hourly-rollup";
import type { Env } from "@/lib/edge/types";
type Binding = string | number | null;
type Row = Record<string, unknown>;
class BoundStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly bindings: Binding[],
  ) {}

  async all<T extends Row>(): Promise<{ results: T[] }> {
    return {
      results: this.db
        .prepare(this.sql)
        .all(...this.bindings)
        .map((row) => ({ ...row }) as T),
    };
  }

  async first<T extends Row>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.bindings);
    return row ? ({ ...row } as T) : null;
  }

  async run(): Promise<{ meta: { changes: number } }> {
    const result = this.db.prepare(this.sql).run(...this.bindings);
    return { meta: { changes: Number(result.changes ?? 0) } };
  }
}
class FakeD1Database {
  readonly db = new DatabaseSync(":memory:");

  prepare(sql: string) {
    return {
      bind: (...bindings: Binding[]) =>
        new BoundStatement(this.db, sql, bindings),
    };
  }

  async batch(statements: BoundStatement[]): Promise<void> {
    for (const statement of statements) {
      await statement.run();
    }
  }

  close(): void {
    this.db.close();
  }
}
function createEnv() {
  const d1 = new FakeD1Database();
  d1.db.exec(`
    CREATE TABLE site_identities (
      site_pk INTEGER PRIMARY KEY,
      site_id TEXT NOT NULL UNIQUE
    );

    CREATE TABLE sites (
      id TEXT PRIMARY KEY
    );

    CREATE TABLE visits (
      visit_id TEXT PRIMARY KEY,
      site_id TEXT NOT NULL,
      site_pk INTEGER NOT NULL DEFAULT 1,
      visitor_id TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      last_activity_at INTEGER NOT NULL DEFAULT 0,
      ended_at INTEGER,
      finalized_at INTEGER,
      duration_ms INTEGER,
      duration_source TEXT,
      perf_ttfb_ms REAL,
      perf_fcp_ms REAL,
      perf_lcp_ms REAL,
      perf_cls REAL,
      perf_inp_ms REAL
    );

    CREATE TABLE visit_hourly_rollups (
      site_id TEXT NOT NULL,
      site_pk INTEGER NOT NULL DEFAULT 1,
      hour_bucket INTEGER NOT NULL,
      views INTEGER NOT NULL DEFAULT 0,
      sessions INTEGER NOT NULL DEFAULT 0,
      visitors INTEGER NOT NULL DEFAULT 0,
      bounces INTEGER NOT NULL DEFAULT 0,
      duration_ms_sum INTEGER NOT NULL DEFAULT 0,
      duration_ms_count INTEGER NOT NULL DEFAULT 0,
      visitor_set_json TEXT NOT NULL DEFAULT '[]',
      session_counts_json TEXT NOT NULL DEFAULT '[]',
      perf_ttfb_sum REAL NOT NULL DEFAULT 0,
      perf_ttfb_count INTEGER NOT NULL DEFAULT 0,
      perf_fcp_sum REAL NOT NULL DEFAULT 0,
      perf_fcp_count INTEGER NOT NULL DEFAULT 0,
      perf_lcp_sum REAL NOT NULL DEFAULT 0,
      perf_lcp_count INTEGER NOT NULL DEFAULT 0,
      perf_cls_sum REAL NOT NULL DEFAULT 0,
      perf_cls_count INTEGER NOT NULL DEFAULT 0,
      perf_inp_sum REAL NOT NULL DEFAULT 0,
      perf_inp_count INTEGER NOT NULL DEFAULT 0,
      input_cutoff_ms INTEGER NOT NULL,
      aggregated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      schema_version INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (site_pk, hour_bucket)
    );

    CREATE TABLE visit_hourly_aggregation_state (
      site_id TEXT NOT NULL,
      site_pk INTEGER PRIMARY KEY NOT NULL DEFAULT 1,
      aggregated_until_hour INTEGER NOT NULL DEFAULT 0,
      lag_hours INTEGER NOT NULL DEFAULT 12,
      last_run_at INTEGER,
      last_success_at INTEGER,
      last_error TEXT
    );

    CREATE TABLE events (
      event_pk INTEGER PRIMARY KEY,
      site_pk INTEGER NOT NULL,
      occurred_at INTEGER NOT NULL,
      visit_id TEXT,
      session_id TEXT,
      visitor_id TEXT
    );

    CREATE TABLE event_hourly_aggregation_state (
      site_pk INTEGER PRIMARY KEY NOT NULL,
      aggregated_until_hour INTEGER NOT NULL DEFAULT 0,
      last_run_at INTEGER,
      last_success_at INTEGER,
      last_error TEXT
    );

    CREATE TABLE event_dirty_hours (
      site_pk INTEGER NOT NULL,
      hour_bucket INTEGER NOT NULL,
      dirty_since INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (site_pk, hour_bucket)
    );

    CREATE INDEX idx_visits_site_pk_started_at
      ON visits(site_pk, started_at);
    CREATE INDEX idx_visits_open_last_activity
      ON visits(last_activity_at)
      WHERE status = 'open';
    CREATE INDEX idx_visits_open_site_pk_started_at
      ON visits(site_pk, started_at)
      WHERE status = 'open';
    CREATE INDEX idx_visits_active_last_activity
      ON visits(last_activity_at)
      WHERE status IN ('open', 'hidden_pending');
    CREATE INDEX idx_visits_active_site_pk_started_at
      ON visits(site_pk, started_at, status)
      WHERE status IN ('open', 'hidden_pending');
    CREATE INDEX idx_visit_hourly_rollups_site_pk_hour
      ON visit_hourly_rollups(site_pk, hour_bucket);
    CREATE INDEX idx_visit_hourly_aggregation_state_site_pk
      ON visit_hourly_aggregation_state(site_pk);
    CREATE INDEX idx_events_site_time
      ON events(site_pk, occurred_at);

    INSERT INTO site_identities (site_pk, site_id) VALUES (1, 'site-1');
    INSERT INTO sites (id) VALUES ('site-1');
  `);
  return {
    d1,
    env: {
      DB: d1 as unknown as D1Database,
      INGEST_DO: {} as DurableObjectNamespace,
      DAILY_SALT_SECRET: "secret",
    } as Env,
  };
}
function insertVisit(
  d1: FakeD1Database,
  row: {
    visitId: string;
    siteId?: string;
    visitorId?: string;
    sessionId?: string;
    status?: string;
    startedAt: number;
    lastActivityAt?: number;
    durationMs?: number | null;
    sitePk?: number;
  },
): void {
  d1.db
    .prepare(
      `
        INSERT INTO visits (
          visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
          last_activity_at, duration_ms, perf_ttfb_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
    )
    .run(
      row.visitId,
      row.siteId ?? "site-1",
      row.sitePk ?? 1,
      row.visitorId ?? "visitor-1",
      row.sessionId ?? "session-1",
      row.status ?? "closed",
      row.startedAt,
      row.lastActivityAt ?? row.startedAt,
      row.durationMs ?? null,
      100,
    );
}
describe("hourly visit rollups", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("finalizes stale open visits and aggregates them without deleting details", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const oldHour = Math.floor(Date.UTC(2026, 4, 24, 20) / (60 * 60 * 1000));
    insertVisit(d1, {
      visitId: "visit-1",
      visitorId: "visitor-1",
      sessionId: "session-1",
      startedAt: oldHour * 60 * 60 * 1000 + 10_000,
      durationMs: 1000,
    });
    insertVisit(d1, {
      visitId: "visit-2",
      visitorId: "visitor-1",
      sessionId: "session-1",
      startedAt: oldHour * 60 * 60 * 1000 + 20_000,
      durationMs: 2000,
    });
    insertVisit(d1, {
      visitId: "open-visit",
      status: "open",
      startedAt: (oldHour + 1) * 60 * 60 * 1000 + 30_000,
    });
    insertVisit(d1, {
      visitId: "hot-visit",
      startedAt: Date.UTC(2026, 4, 25, 8),
    });

    await runHourlyAggregation(env, scheduledTime);
    await runHourlyAggregation(env, scheduledTime);

    const rollups = d1.db
      .prepare("SELECT * FROM visit_hourly_rollups")
      .all() as Row[];
    expect(rollups).toHaveLength(2);
    expect(rollups[0]).toMatchObject({
      site_id: "site-1",
      site_pk: 1,
      hour_bucket: oldHour,
      views: 2,
      sessions: 1,
      visitors: 1,
      bounces: 0,
      duration_ms_sum: 3000,
      duration_ms_count: 2,
    });
    expect(JSON.parse(String(rollups[0].session_counts_json))).toEqual([
      ["session-1", 2],
    ]);
    const timedOut = d1.db
      .prepare(
        "SELECT status, duration_source FROM visits WHERE visit_id = 'open-visit'",
      )
      .get() as Row;
    expect(timedOut).toEqual({ status: "timeout", duration_source: "timeout" });
    const visits = d1.db
      .prepare("SELECT COUNT(*) AS count FROM visits")
      .get() as { count: number };
    expect(visits.count).toBe(4);
    d1.close();
  });

  it("limits each aggregation run to seven days per site", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const firstHour = Math.floor(Date.UTC(2026, 4, 1, 0) / (60 * 60 * 1000));
    insertVisit(d1, {
      visitId: "first-week-visit",
      startedAt: firstHour * 60 * 60 * 1000,
      durationMs: 1000,
    });
    insertVisit(d1, {
      visitId: "later-visit",
      startedAt: (firstHour + 8 * 24) * 60 * 60 * 1000,
      durationMs: 2000,
    });

    await runHourlyAggregation(env, scheduledTime);

    const state = d1.db
      .prepare("SELECT * FROM visit_hourly_aggregation_state")
      .get() as Row;
    expect(state.site_pk).toBe(1);
    expect(state.aggregated_until_hour).toBe(firstHour + 7 * 24 - 1);
    const rollups = d1.db
      .prepare("SELECT hour_bucket AS hourBucket FROM visit_hourly_rollups")
      .all() as Row[];
    expect(rollups).toEqual([{ hourBucket: firstHour }]);
    d1.close();
  });

  it("does not let stale open visits block the backfill", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const firstHour = Math.floor(Date.UTC(2026, 4, 20, 0) / (60 * 60 * 1000));
    insertVisit(d1, {
      visitId: "closed-before-open",
      startedAt: firstHour * 60 * 60 * 1000,
      durationMs: 1000,
    });
    insertVisit(d1, {
      visitId: "blocking-open",
      status: "open",
      startedAt: (firstHour + 1) * 60 * 60 * 1000,
    });
    insertVisit(d1, {
      visitId: "closed-after-open",
      startedAt: (firstHour + 2) * 60 * 60 * 1000,
      durationMs: 2000,
    });

    await runHourlyAggregation(env, scheduledTime);

    const state = d1.db
      .prepare("SELECT * FROM visit_hourly_aggregation_state")
      .get() as Row;
    const expectedEndHour =
      Math.floor((scheduledTime - 12 * 60 * 60 * 1000) / (60 * 60 * 1000)) - 1;
    expect(state.aggregated_until_hour).toBe(expectedEndHour);
    const rollups = d1.db
      .prepare("SELECT hour_bucket AS hourBucket FROM visit_hourly_rollups")
      .all() as Row[];
    expect(rollups).toEqual([
      { hourBucket: firstHour },
      { hourBucket: firstHour + 1 },
      { hourBucket: firstHour + 2 },
    ]);
    d1.close();
  });

  it("keeps a recently active open visit out of the rollup", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const firstHour = Math.floor(Date.UTC(2026, 4, 20, 0) / (60 * 60 * 1000));
    insertVisit(d1, {
      visitId: "active-open",
      status: "open",
      startedAt: firstHour * 60 * 60 * 1000,
      lastActivityAt: scheduledTime - 60 * 60 * 1000,
    });

    const result = await runHourlyAggregation(env, scheduledTime);

    expect(result.status).toBe("skipped");
    const visit = d1.db
      .prepare("SELECT status FROM visits WHERE visit_id = 'active-open'")
      .get() as Row;
    expect(visit.status).toBe("open");
    const rollups = d1.db
      .prepare("SELECT COUNT(*) AS count FROM visit_hourly_rollups")
      .get() as { count: number };
    expect(rollups.count).toBe(0);
    d1.close();
  });

  it("uses the first closed visit after an initial failure marker", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const firstHour = Math.floor(Date.UTC(2026, 4, 20, 0) / (60 * 60 * 1000));
    insertVisit(d1, {
      visitId: "closed-after-failure",
      startedAt: firstHour * 60 * 60 * 1000,
      durationMs: 1000,
    });
    d1.db
      .prepare(
        `
          INSERT INTO visit_hourly_aggregation_state (
            site_id, aggregated_until_hour, lag_hours, last_run_at, last_error
          ) VALUES ('site-1', 0, 12, 1, 'boom')
        `,
      )
      .run();

    await runHourlyAggregation(env, scheduledTime);

    const state = d1.db
      .prepare("SELECT * FROM visit_hourly_aggregation_state")
      .get() as Row;
    const expectedEndHour =
      Math.floor((scheduledTime - 12 * 60 * 60 * 1000) / (60 * 60 * 1000)) - 1;
    expect(state.aggregated_until_hour).toBe(expectedEndHour);
    const rollups = d1.db
      .prepare("SELECT hour_bucket AS hourBucket FROM visit_hourly_rollups")
      .all() as Row[];
    expect(rollups).toEqual([{ hourBucket: firstHour }]);
    d1.close();
  });

  it("merges rollups with hot details for overview and trend queries", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const coldHourMs = Date.UTC(2026, 4, 24, 20);
    const hotHourMs = Date.UTC(2026, 4, 25, 6);
    insertVisit(d1, {
      visitId: "cold-1",
      visitorId: "visitor-1",
      sessionId: "session-1",
      startedAt: coldHourMs,
      durationMs: 1000,
    });
    insertVisit(d1, {
      visitId: "hot-1",
      visitorId: "visitor-1",
      sessionId: "session-1",
      startedAt: hotHourMs,
      durationMs: 2000,
    });
    insertVisit(d1, {
      visitId: "hot-2",
      visitorId: "visitor-2",
      sessionId: "session-2",
      startedAt: hotHourMs + 1000,
      durationMs: 3000,
    });

    await runHourlyAggregation(env, scheduledTime);

    const window = {
      startMs: coldHourMs,
      endExclusiveMs: hotHourMs + 60 * 60 * 1000,
      nowMs: scheduledTime,
      timeZone: "UTC",
    };
    const overview = await queryOverviewForSitesFromHourlyRollups(
      env,
      ["site-1"],
      window,
    );
    expect(overview?.get("site-1")).toEqual({
      views: 3,
      sessions: 2,
      visitors: 2,
      bounces: 1,
      totalDuration: 6000,
      durationViews: 3,
    });

    const trend = await queryTrendForSitesFromHourlyRollups(
      env,
      ["site-1"],
      window,
      "day",
    );
    expect(trend).toEqual([
      {
        siteId: "site-1",
        bucket: 0,
        timestampMs: Date.UTC(2026, 4, 24),
        views: 1,
        visitors: 1,
        sessions: 1,
        bounces: 0,
        totalDuration: 1000,
        durationViews: 1,
      },
      {
        siteId: "site-1",
        bucket: 1,
        timestampMs: Date.UTC(2026, 4, 25),
        views: 2,
        visitors: 2,
        sessions: 1,
        bounces: 1,
        totalDuration: 5000,
        durationViews: 2,
      },
    ]);
    d1.close();
  });

  it("reads stored hours and both raw edges at once with equal results", async () => {
    const { env, d1 } = createEnv();
    const hour = 60 * 60 * 1000;
    const first = Date.UTC(2026, 4, 24, 20);
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    [first + hour / 2, first + hour, first + 2 * hour, first + 10 * hour].map(
      (startedAt, index) =>
        insertVisit(d1, {
          visitId: "visit-" + index,
          visitorId: "visitor-" + (index % 2),
          sessionId: "session-" + (index % 3),
          startedAt,
          durationMs: 1000 * (index + 1),
        }),
    );
    await runHourlyAggregation(env, scheduledTime);
    const window = {
      startMs: first + hour / 4,
      endExclusiveMs: first + 11 * hour,
      nowMs: scheduledTime,
      timeZone: "UTC",
    };
    let active = 0;
    let most = 0;
    const all = BoundStatement.prototype.all;
    vi.spyOn(BoundStatement.prototype, "all").mockImplementation(
      async function (this: BoundStatement) {
        most = Math.max(most, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return all.call(this) as never;
      },
    );
    const overview = await queryOverviewForSitesFromHourlyRollups(
      env,
      ["site-1"],
      window,
    );
    expect(most).toBe(3);
    most = 0;
    const trend = await queryTrendForSitesFromHourlyRollups(
      env,
      ["site-1"],
      window,
      "day",
    );
    expect(most).toBe(3);
    most = 0;
    const joint = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      env,
      ["site-1"],
      window,
      "day",
    );
    expect(most).toBe(3);
    expect(overview?.get("site-1")).toMatchObject({ views: 4, visitors: 2 });
    expect(joint.overview).toEqual(overview);
    expect([...joint.trend!.values()].flat()).toEqual(trend);
    d1.close();
  });

  it("does not use hourly rollups for lossy trend bucket boundaries", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const coldHourMs = Date.UTC(2026, 4, 24, 20);
    insertVisit(d1, {
      visitId: "cold-1",
      visitorId: "visitor-1",
      sessionId: "session-1",
      startedAt: coldHourMs,
      durationMs: 1000,
    });

    await runHourlyAggregation(env, scheduledTime);

    await expect(
      queryTrendForSitesFromHourlyRollups(
        env,
        ["site-1"],
        {
          startMs: coldHourMs,
          endExclusiveMs: coldHourMs + 60 * 60 * 1000,
          nowMs: scheduledTime,
          timeZone: "UTC",
        },
        "minute",
      ),
    ).resolves.toBeNull();
    await expect(
      queryTrendForSitesFromHourlyRollups(
        env,
        ["site-1"],
        {
          startMs: Date.UTC(2026, 4, 24, 18, 30),
          endExclusiveMs: Date.UTC(2026, 4, 25, 18, 30),
          nowMs: scheduledTime,
          timeZone: "Asia/Kolkata",
        },
        "day",
      ),
    ).resolves.toBeNull();
    d1.close();
  });

  it("aggregates all performance metric columns (fcp, lcp, cls, inp)", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const oldHour = Math.floor(Date.UTC(2026, 4, 24, 20) / (60 * 60 * 1000));
    d1.db
      .prepare(
        `
          INSERT INTO visits (
            visit_id, site_id, visitor_id, session_id, status, started_at,
            duration_ms, perf_ttfb_ms, perf_fcp_ms, perf_lcp_ms, perf_cls, perf_inp_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        "perf-visit",
        "site-1",
        "v1",
        "s1",
        "closed",
        oldHour * 60 * 60 * 1000 + 5000,
        1500,
        100,
        200,
        500,
        0.05,
        80,
      );

    await runHourlyAggregation(env, scheduledTime);

    const rollup = d1.db
      .prepare("SELECT * FROM visit_hourly_rollups WHERE hour_bucket = ?")
      .get(oldHour) as Row;
    expect(rollup).toBeDefined();
    expect(rollup.views).toBe(1);
    expect(rollup.perf_ttfb_sum).toBe(100);
    expect(rollup.perf_ttfb_count).toBe(1);
    expect(rollup.perf_fcp_sum).toBe(200);
    expect(rollup.perf_fcp_count).toBe(1);
    expect(rollup.perf_lcp_sum).toBe(500);
    expect(rollup.perf_lcp_count).toBe(1);
    expect(rollup.perf_cls_sum).toBe(0.05);
    expect(rollup.perf_cls_count).toBe(1);
    expect(rollup.perf_inp_sum).toBe(80);
    expect(rollup.perf_inp_count).toBe(1);
    d1.close();
  });

  it("handles visits with null performance metrics", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const oldHour = Math.floor(Date.UTC(2026, 4, 24, 20) / (60 * 60 * 1000));
    d1.db
      .prepare(
        `
          INSERT INTO visits (
            visit_id, site_id, visitor_id, session_id, status, started_at,
            duration_ms, perf_ttfb_ms, perf_fcp_ms, perf_lcp_ms, perf_cls, perf_inp_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        "null-perf",
        "site-1",
        "v1",
        "s1",
        "closed",
        oldHour * 60 * 60 * 1000 + 5000,
        null,
        null,
        null,
        null,
        null,
        null,
      );

    await runHourlyAggregation(env, scheduledTime);

    const rollup = d1.db
      .prepare("SELECT * FROM visit_hourly_rollups WHERE hour_bucket = ?")
      .get(oldHour) as Row;
    expect(rollup).toBeDefined();
    expect(rollup.perf_ttfb_count).toBe(0);
    expect(rollup.perf_fcp_count).toBe(0);
    expect(rollup.perf_lcp_count).toBe(0);
    expect(rollup.perf_cls_count).toBe(0);
    expect(rollup.perf_inp_count).toBe(0);
    d1.close();
  });

  it("aggregates a site with only a stale open visit", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    // Only an old open visit; the aggregation job must finalize it first.
    insertVisit(d1, {
      visitId: "only-open",
      status: "open",
      startedAt: Date.UTC(2026, 4, 24, 20),
    });

    const result = await runHourlyAggregation(env, scheduledTime);

    expect(result.status).toBe("success");
    const rollups = d1.db
      .prepare("SELECT COUNT(*) AS count FROM visit_hourly_rollups")
      .get() as { count: number };
    expect(rollups.count).toBe(1);
    d1.close();
  });

  it("skips sites already current with aggregation state", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const oldHour = Math.floor(Date.UTC(2026, 4, 24, 20) / (60 * 60 * 1000));
    insertVisit(d1, {
      visitId: "visit-1",
      startedAt: oldHour * 60 * 60 * 1000 + 10_000,
      durationMs: 1000,
    });

    // First run aggregates
    await runHourlyAggregation(env, scheduledTime);
    // Second run should skip (already current)
    const result = await runHourlyAggregation(env, scheduledTime);

    expect(result.status).toBe("skipped");
    d1.close();
  });

  it("logs aggregation via logger", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const oldHour = Math.floor(Date.UTC(2026, 4, 24, 20) / (60 * 60 * 1000));
    insertVisit(d1, {
      visitId: "visit-1",
      startedAt: oldHour * 60 * 60 * 1000 + 10_000,
      durationMs: 1000,
    });

    const logger = {
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
    };
    const result = await runHourlyAggregation(env, scheduledTime, { logger });

    expect(result.status).toBe("success");
    expect(logger.info).toHaveBeenCalledWith(
      "aggregation_candidates",
      expect.any(String),
      expect.any(Object),
    );
    expect(logger.info).toHaveBeenCalledWith(
      "aggregation_summary",
      expect.any(String),
      expect.objectContaining({ status: "success" }),
    );
    d1.close();
  });

  it("skips when cutoff is before epoch", async () => {
    const { env, d1 } = createEnv();
    const logger = {
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
    };
    // scheduledTime = 0 means cutoff is negative
    const result = await runHourlyAggregation(env, 0, { logger });

    expect(result.status).toBe("skipped");
    expect(logger.info).toHaveBeenCalledWith(
      "aggregation_skipped",
      expect.any(String),
      expect.any(Object),
    );
    d1.close();
  });

  it("reports partial status when a site fails", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const oldHour = Math.floor(Date.UTC(2026, 4, 24, 20) / (60 * 60 * 1000));
    insertVisit(d1, {
      visitId: "visit-1",
      startedAt: oldHour * 60 * 60 * 1000 + 10_000,
      durationMs: 1000,
    });

    // Insert a second site
    d1.db
      .prepare(
        "INSERT INTO site_identities (site_pk, site_id) VALUES (2, 'site-2')",
      )
      .run();
    d1.db.prepare("INSERT INTO sites (id) VALUES ('site-2')").run();
    insertVisit(d1, {
      visitId: "visit-2",
      siteId: "site-2",
      sitePk: 2,
      startedAt: oldHour * 60 * 60 * 1000 + 20_000,
      durationMs: 2000,
    });

    // Make batch fail for site-2 by corrupting the DB temporarily
    const originalBatch = d1.batch.bind(d1);
    let callCount = 0;
    d1.batch = async function (statements: BoundStatement[]) {
      callCount++;
      if (callCount === 2) {
        throw new Error("batch failed for testing");
      }
      return originalBatch(statements);
    };

    const logger = {
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
    };
    await runHourlyAggregation(env, scheduledTime, { logger });

    expect(logger.error).toHaveBeenCalledWith(
      "site_aggregation_failed",
      expect.any(String),
      expect.objectContaining({
        error: expect.stringContaining("batch failed"),
      }),
    );
    d1.close();
  });

  it("handles visits with empty visitor and session ids", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const oldHour = Math.floor(Date.UTC(2026, 4, 24, 20) / (60 * 60 * 1000));
    d1.db
      .prepare(
        `
          INSERT INTO visits (
            visit_id, site_id, visitor_id, session_id, status, started_at, duration_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        "empty-ids",
        "site-1",
        "",
        "",
        "closed",
        oldHour * 60 * 60 * 1000 + 5000,
        1000,
      );

    await runHourlyAggregation(env, scheduledTime);

    const rollup = d1.db
      .prepare("SELECT * FROM visit_hourly_rollups WHERE hour_bucket = ?")
      .get(oldHour) as Row;
    expect(rollup).toBeDefined();
    expect(rollup.views).toBe(1);
    expect(rollup.visitors).toBe(0);
    expect(rollup.sessions).toBe(0);
    d1.close();
  });

  it("holds back safeEndHour for an active hidden_pending visit and matches raw D1 totals once finalized", async () => {
    const { env, d1 } = createEnv();
    const hourMs = 60 * 60 * 1000;
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const firstHour = Math.floor(Date.UTC(2026, 4, 24, 18) / hourMs);
    const hiddenHour = firstHour + 1;
    const afterHour = firstHour + 2;

    insertVisit(d1, {
      visitId: "closed-before-hidden",
      visitorId: "visitor-1",
      sessionId: "session-1",
      status: "complete",
      startedAt: firstHour * hourMs + 10_000,
      durationMs: 12_000,
    });
    insertVisit(d1, {
      visitId: "active-hidden-pending",
      visitorId: "visitor-2",
      sessionId: "session-2",
      status: "hidden_pending",
      startedAt: hiddenHour * hourMs + 20_000,
      lastActivityAt: scheduledTime - hourMs,
      durationMs: null,
    });
    insertVisit(d1, {
      visitId: "closed-after-hidden",
      visitorId: "visitor-3",
      sessionId: "session-3",
      status: "complete",
      startedAt: afterHour * hourMs + 30_000,
      durationMs: 8_000,
    });

    const firstRun = await runHourlyAggregation(env, scheduledTime);
    expect(firstRun.status).toBe("success");
    expect(firstRun.summary).toMatchObject({
      staleOpenVisitsFinalized: 0,
      sitesProcessed: 1,
      hoursAggregated: 1,
      rollupRowsWritten: 1,
    });

    const stateAfterFirstRun = d1.db
      .prepare(
        "SELECT aggregated_until_hour FROM visit_hourly_aggregation_state",
      )
      .get() as Row;
    expect(stateAfterFirstRun.aggregated_until_hour).toBe(firstHour);

    const hiddenVisit = d1.db
      .prepare("SELECT status, duration_ms FROM visits WHERE visit_id = ?")
      .get("active-hidden-pending") as Row;
    expect(hiddenVisit).toEqual({
      status: "hidden_pending",
      duration_ms: null,
    });

    const rollupsAfterFirstRun = d1.db
      .prepare(
        "SELECT hour_bucket, duration_ms_sum, duration_ms_count FROM visit_hourly_rollups ORDER BY hour_bucket ASC",
      )
      .all() as Row[];
    expect(rollupsAfterFirstRun).toEqual([
      {
        hour_bucket: firstHour,
        duration_ms_sum: 12_000,
        duration_ms_count: 1,
      },
    ]);

    // Finalize the hidden_pending visit to complete with duration_ms = 45000.
    d1.db
      .prepare(
        `
          UPDATE visits
          SET status = 'complete',
              duration_ms = 45000,
              ended_at = ?,
              finalized_at = ?
          WHERE visit_id = 'active-hidden-pending'
        `,
      )
      .run(scheduledTime, scheduledTime);

    const secondRun = await runHourlyAggregation(env, scheduledTime);
    expect(secondRun.status).toBe("success");

    const hiddenRollup = d1.db
      .prepare(
        "SELECT views, duration_ms_sum, duration_ms_count FROM visit_hourly_rollups WHERE hour_bucket = ?",
      )
      .get(hiddenHour) as Row;
    expect(hiddenRollup).toEqual({
      views: 1,
      duration_ms_sum: 45_000,
      duration_ms_count: 1,
    });

    // Verify rollup-backed overview and trend match raw D1 totals for the hidden_pending hour.
    const hiddenWindow = {
      startMs: hiddenHour * hourMs,
      endExclusiveMs: (hiddenHour + 1) * hourMs,
      nowMs: scheduledTime,
      timeZone: "UTC",
    };
    const rawTotals = d1.db
      .prepare(
        `
          SELECT
            COUNT(*) AS views,
            COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 0 THEN duration_ms ELSE 0 END), 0) AS totalDuration,
            COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 0 THEN 1 ELSE 0 END), 0) AS durationViews
          FROM visits
          WHERE site_pk = 1
            AND started_at >= ?
            AND started_at < ?
        `,
      )
      .get(hiddenWindow.startMs, hiddenWindow.endExclusiveMs) as Row;

    const overview = await queryOverviewForSitesFromHourlyRollups(
      env,
      ["site-1"],
      hiddenWindow,
    );
    expect(overview?.get("site-1")).toMatchObject({
      views: rawTotals.views,
      totalDuration: 45_000,
      durationViews: 1,
    });
    expect(overview?.get("site-1")?.totalDuration).toBe(
      rawTotals.totalDuration,
    );
    expect(overview?.get("site-1")?.durationViews).toBe(
      rawTotals.durationViews,
    );

    const trend = await queryTrendForSitesFromHourlyRollups(
      env,
      ["site-1"],
      hiddenWindow,
      "hour",
    );
    expect(trend).toEqual([
      {
        siteId: "site-1",
        bucket: 0,
        timestampMs: hiddenWindow.startMs,
        views: 1,
        visitors: 1,
        sessions: 1,
        bounces: 1,
        totalDuration: 45_000,
        durationViews: 1,
      },
    ]);
    d1.close();
  });

  it("keeps a site with only an active hidden_pending visit out of the rollup", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const firstHour = Math.floor(Date.UTC(2026, 4, 20, 0) / (60 * 60 * 1000));
    insertVisit(d1, {
      visitId: "only-active-hidden-pending",
      status: "hidden_pending",
      startedAt: firstHour * 60 * 60 * 1000,
      lastActivityAt: scheduledTime - 60 * 60 * 1000,
      durationMs: null,
    });

    const result = await runHourlyAggregation(env, scheduledTime);

    expect(result.status).toBe("skipped");
    expect(result.summary).toMatchObject({
      staleOpenVisitsFinalized: 0,
      sitesSkippedNoClosedVisit: 1,
      rollupRowsWritten: 0,
    });
    const visit = d1.db
      .prepare("SELECT status FROM visits WHERE visit_id = ?")
      .get("only-active-hidden-pending") as Row;
    expect(visit.status).toBe("hidden_pending");
    const rollups = d1.db
      .prepare("SELECT COUNT(*) AS count FROM visit_hourly_rollups")
      .get() as { count: number };
    expect(rollups.count).toBe(0);
    d1.close();
  });

  it("finalizes stale hidden_pending visits to timeout and does not block safeEndHour", async () => {
    const { env, d1 } = createEnv();
    const hourMs = 60 * 60 * 1000;
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const firstHour = Math.floor(Date.UTC(2026, 4, 20, 0) / hourMs);

    insertVisit(d1, {
      visitId: "closed-before-stale-hidden",
      startedAt: firstHour * hourMs,
      durationMs: 1_000,
    });
    insertVisit(d1, {
      visitId: "stale-hidden-pending",
      status: "hidden_pending",
      startedAt: (firstHour + 1) * hourMs,
      lastActivityAt: (firstHour + 1) * hourMs + 5_000,
      durationMs: null,
    });
    insertVisit(d1, {
      visitId: "closed-after-stale-hidden",
      startedAt: (firstHour + 2) * hourMs,
      durationMs: 2_000,
    });

    const result = await runHourlyAggregation(env, scheduledTime);

    expect(result.status).toBe("success");
    expect(result.summary).toMatchObject({
      staleOpenVisitsFinalized: 1,
      sitesProcessed: 1,
      sitesBlockedByOpenVisit: 0,
      rollupRowsWritten: 3,
    });
    const timedOut = d1.db
      .prepare(
        "SELECT status, duration_ms, duration_source, ended_at, finalized_at FROM visits WHERE visit_id = ?",
      )
      .get("stale-hidden-pending") as Row;
    expect(timedOut).toEqual({
      status: "timeout",
      duration_ms: null,
      duration_source: "timeout",
      ended_at: scheduledTime,
      finalized_at: scheduledTime,
    });
    const state = d1.db
      .prepare(
        "SELECT aggregated_until_hour FROM visit_hourly_aggregation_state",
      )
      .get() as Row;
    const expectedEndHour =
      Math.floor((scheduledTime - 12 * hourMs) / hourMs) - 1;
    expect(state.aggregated_until_hour).toBe(expectedEndHour);
    const rollups = d1.db
      .prepare(
        "SELECT hour_bucket AS hourBucket, duration_ms_sum AS durationMsSum, duration_ms_count AS durationMsCount FROM visit_hourly_rollups ORDER BY hour_bucket ASC",
      )
      .all() as Row[];
    expect(rollups).toEqual([
      { hourBucket: firstHour, durationMsSum: 1_000, durationMsCount: 1 },
      { hourBucket: firstHour + 1, durationMsSum: 0, durationMsCount: 0 },
      { hourBucket: firstHour + 2, durationMsSum: 2_000, durationMsCount: 1 },
    ]);
    d1.close();
  });

  it("uses active-visit partial indexes for stale finalization and first-active lookup on representative data", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const schemaSql = readFileSync(
        resolve(process.cwd(), "docs/schema.sql"),
        "utf8",
      );
      db.exec(schemaSql);

      // Seed representative data: 5 sites, 2,500 closed visits, 20 open, 15 hidden_pending.
      db.exec("BEGIN");
      for (let sitePk = 1; sitePk <= 5; sitePk += 1) {
        db.prepare(
          "INSERT INTO site_identities (site_pk, site_id) VALUES (?, ?)",
        ).run(sitePk, `site-${sitePk}`);
      }
      const insert = db.prepare(`
        INSERT INTO visits (
          visit_id, site_id, site_pk, visitor_id, session_id, pathname, hostname,
          status, started_at, last_activity_at, duration_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const base = Date.UTC(2026, 4, 1, 0);
      for (let i = 0; i < 2_500; i += 1) {
        const sitePk = (i % 5) + 1;
        const startedAt = base + i * 60_000;
        insert.run(
          `closed-${i}`,
          `site-${sitePk}`,
          sitePk,
          `v-${i % 250}`,
          `s-${i % 500}`,
          "/",
          "example.com",
          "complete",
          startedAt,
          startedAt + 10_000,
          10_000,
        );
      }
      for (let i = 0; i < 20; i += 1) {
        const sitePk = (i % 5) + 1;
        const startedAt = base + 2_500 * 60_000 + i * 60_000;
        insert.run(
          `open-${i}`,
          `site-${sitePk}`,
          sitePk,
          `vo-${i}`,
          `so-${i}`,
          "/",
          "example.com",
          "open",
          startedAt,
          startedAt + 5_000,
          null,
        );
      }
      for (let i = 0; i < 15; i += 1) {
        const sitePk = (i % 5) + 1;
        const startedAt = base + 2_500 * 60_000 + (20 + i) * 60_000;
        insert.run(
          `hp-${i}`,
          `site-${sitePk}`,
          sitePk,
          `vh-${i}`,
          `sh-${i}`,
          "/",
          "example.com",
          "hidden_pending",
          startedAt,
          startedAt + 5_000,
          null,
        );
      }
      db.exec("COMMIT");

      const staleUpdateSql = `
        UPDATE visits
        SET status = 'timeout',
            last_activity_at = ?,
            ended_at = ?,
            finalized_at = ?,
            duration_ms = NULL,
            duration_source = 'timeout'
        WHERE status IN ('open', 'hidden_pending')
          AND last_activity_at < ?
      `;
      const firstActiveSql = `
        SELECT CAST(started_at / ? AS INTEGER) AS hourBucket
        FROM visits
        WHERE site_pk = ?
          AND status IN ('open', 'hidden_pending')
          AND started_at < ?
        ORDER BY started_at ASC
        LIMIT 1
      `;

      const assertPlans = () => {
        const stalePlan = (
          db.prepare(`EXPLAIN QUERY PLAN ${staleUpdateSql}`).all() as {
            detail: string;
          }[]
        )
          .map((row) => row.detail)
          .join("\n");
        expect(stalePlan).toContain(
          "SEARCH visits USING INDEX idx_visits_active_last_activity",
        );
        expect(stalePlan).not.toContain("SCAN visits");

        const firstActivePlan = (
          db.prepare(`EXPLAIN QUERY PLAN ${firstActiveSql}`).all() as {
            detail: string;
          }[]
        )
          .map((row) => row.detail)
          .join("\n");
        expect(firstActivePlan).toContain(
          "SEARCH visits USING COVERING INDEX idx_visits_active_site_pk_started_at",
        );
      };

      // Verify plans both before and after ANALYZE (fresh D1 vs analyzed D1).
      assertPlans();
      db.exec("ANALYZE");
      assertPlans();
    } finally {
      db.close();
    }
  });

  it("stops between sites and leaves the others for a later run", async () => {
    const { env, d1 } = createEnv();
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    const oldHour = Math.floor(Date.UTC(2026, 4, 24, 20) / (60 * 60 * 1000));
    insertVisit(d1, {
      visitId: "visit-1",
      startedAt: oldHour * 60 * 60 * 1000 + 10_000,
      durationMs: 1000,
    });
    d1.db
      .prepare(
        "INSERT INTO site_identities (site_pk, site_id) VALUES (2, 'site-2')",
      )
      .run();
    d1.db.prepare("INSERT INTO sites (id) VALUES ('site-2')").run();
    insertVisit(d1, {
      visitId: "visit-2",
      siteId: "site-2",
      sitePk: 2,
      startedAt: oldHour * 60 * 60 * 1000 + 20_000,
      durationMs: 2000,
    });
    const shouldStop = vi
      .fn()
      .mockReturnValueOnce(null)
      .mockReturnValue("time_limit");
    const first = await runHourlyAggregation(env, scheduledTime, {
      shouldStop,
    });
    expect(first).toMatchObject({
      stopped: "time_limit",
      summary: { sitesProcessed: 1 },
    });
    const second = await runHourlyAggregation(env, scheduledTime);
    expect(second.stopped).toBeUndefined();
    expect(second.summary).toMatchObject({ sitesProcessed: 1 });
    d1.close();
  });

  it("counts everybody once in totals that go on", async () => {
    const { env, d1 } = createEnv();
    const hour = 60 * 60 * 1000;
    const first = Date.UTC(2026, 4, 24, 20);
    const scheduledTime = Date.UTC(2026, 4, 25, 12);
    ["a", "a", "b", "a"].forEach((visitor, index) =>
      insertVisit(d1, {
        visitId: "visit-" + index,
        visitorId: visitor,
        sessionId: "session-" + index,
        startedAt: first + index * hour,
        durationMs: 1000,
      }),
    );
    await runHourlyAggregation(env, scheduledTime);
    // Everything before, two hours, and one more without any visit.
    const ends = [first + hour, first + 3 * hour, first + 4 * hour];
    const buckets = [...ends, first + 5 * hour].map((endExclusiveMs, at) => ({
      index: at - 1,
      startMs: at === 0 ? 0 : ends[at - 1]!,
      timestampMs: at === 0 ? 0 : ends[at - 1]!,
      endExclusiveMs,
    }));
    const read = async (isCumulative: boolean) =>
      (await queryTrendForSitesFromHourlyRollupsPartial(
        env,
        ["site-1"],
        {
          startMs: 0,
          endExclusiveMs: first + 5 * hour,
          nowMs: scheduledTime,
          timeZone: "UTC",
        },
        buckets,
        undefined,
        isCumulative,
      ))!
        .get("site-1")!
        .map(({ bucket, views, visitors }) => [bucket, views, visitors]);
    expect(await read(true)).toEqual([
      [-1, 1, 1],
      [0, 3, 2],
      [1, 4, 2],
      [2, 4, 2],
    ]);
    expect((await read(false)).slice(0, 3)).toEqual([
      [-1, 1, 1],
      [0, 2, 2],
      [1, 1, 1],
    ]);
    d1.close();
  });

  it("aggregates standalone and visit-linked events into v2 hourly rollups including event-only sites", async () => {
    const { d1, env } = createEnv();
    d1.db.exec(`
      INSERT INTO site_identities (site_pk, site_id) VALUES (2, 'site-event-only');
      INSERT INTO sites (id) VALUES ('site-event-only');
    `);
    const baseHour = 500_000;
    const hourMs = 3_600_000;
    const scheduledTime = (baseHour + 1 + 12) * hourMs;

    // Site 1: 1 visit + 1 standalone server event in baseHour
    insertVisit(d1, {
      visitId: "v-1",
      siteId: "site-1",
      visitorId: "vis-visit",
      sessionId: "sess-visit",
      status: "complete",
      startedAt: baseHour * hourMs + 60_000,
      durationMs: 1500,
    });
    d1.db
      .prepare(
        `INSERT INTO events (site_pk, occurred_at, visit_id, session_id, visitor_id)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(1, baseHour * hourMs + 120_000, null, " sess-srv-1 ", " vis-srv-1 ");

    // Site 2: event-only standalone server identity (0 visits)
    d1.db
      .prepare(
        `INSERT INTO events (site_pk, occurred_at, visit_id, session_id, visitor_id)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(2, baseHour * hourMs + 180_000, null, "sess-only", "vis-only");

    const outcome = await runHourlyAggregation(env, scheduledTime);
    expect(outcome.status).toBe("success");
    expect(outcome.summary).toMatchObject({
      sitesProcessed: 2,
      rollupRowsWritten: 2,
    });

    const site1Row = d1.db
      .prepare(
        "SELECT * FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
      )
      .get(baseHour) as Row;
    expect(site1Row).toMatchObject({
      site_id: "site-1",
      views: 1,
      sessions: 2,
      visitors: 2,
      bounces: 1,
      schema_version: 2,
    });
    expect(JSON.parse(String(site1Row.visitor_set_json)).sort()).toEqual([
      "vis-srv-1",
      "vis-visit",
    ]);
    expect(
      (
        JSON.parse(String(site1Row.session_counts_json)) as Array<
          [string, number]
        >
      ).sort((a, b) => a[0].localeCompare(b[0])),
    ).toEqual([
      ["sess-srv-1", 0],
      ["sess-visit", 1],
    ]);

    const site2Row = d1.db
      .prepare(
        "SELECT * FROM visit_hourly_rollups WHERE site_pk = 2 AND hour_bucket = ?",
      )
      .get(baseHour) as Row;
    expect(site2Row).toMatchObject({
      site_id: "site-event-only",
      views: 0,
      sessions: 1,
      visitors: 1,
      bounces: 0,
      schema_version: 2,
    });
    expect(JSON.parse(String(site2Row.visitor_set_json))).toEqual(["vis-only"]);
    expect(JSON.parse(String(site2Row.session_counts_json))).toEqual([
      ["sess-only", 0],
    ]);

    d1.close();
  });

  it("recomputes only dirty event hours without touching unaffected hours or deleting event_dirty_hours", async () => {
    const { d1, env } = createEnv();
    const hourMs = 60 * 60 * 1000;
    const hourA = 500_000;
    const hourB = hourA + 1;
    const scheduledTime = (hourB + 15) * hourMs;

    d1.db
      .prepare("INSERT INTO site_identities (site_pk, site_id) VALUES (?, ?)")
      .run(2, "site-dirty");
    d1.db.prepare("INSERT INTO sites (id) VALUES (?)").run("site-dirty");

    insertVisit(d1, {
      visitId: "v-a",
      siteId: "site-dirty",
      sitePk: 2,
      visitorId: "vis-a",
      sessionId: "sess-a",
      status: "complete",
      startedAt: hourA * hourMs + 60_000,
      durationMs: 1000,
    });
    insertVisit(d1, {
      visitId: "v-b",
      siteId: "site-dirty",
      sitePk: 2,
      visitorId: "vis-b",
      sessionId: "sess-b",
      status: "complete",
      startedAt: hourB * hourMs + 60_000,
      durationMs: 1000,
    });

    const firstRun = await runHourlyAggregation(env, scheduledTime);
    expect(firstRun.status).toBe("success");
    expect(firstRun.summary?.rollupRowsWritten).toBe(2);

    // Stamp an earlier aggregated_at on hourA so we can prove hourA is untouched.
    d1.db
      .prepare(
        "UPDATE visit_hourly_rollups SET aggregated_at = 12345 WHERE site_pk = 2 AND hour_bucket = ?",
      )
      .run(hourA);

    // Insert a late standalone event into hourB and mark hourB dirty.
    d1.db
      .prepare(
        `INSERT INTO events (site_pk, occurred_at, visit_id, session_id, visitor_id)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(2, hourB * hourMs + 120_000, null, "sess-late", "vis-late");
    d1.db
      .prepare(
        `INSERT INTO event_dirty_hours (site_pk, hour_bucket, dirty_since)
         VALUES (?, ?, ?)`,
      )
      .run(2, hourB, Math.floor(scheduledTime / 1000));

    // Re-running at the same scheduledTime sees the site is already current on
    // visit_hourly_aggregation_state, yet recomputes the dirty hour only.
    const secondRun = await runHourlyAggregation(env, scheduledTime);
    expect(secondRun.status).toBe("success");
    expect(secondRun.summary).toMatchObject({
      sitesProcessed: 1,
      rollupRowsWritten: 1,
    });

    const hourARow = d1.db
      .prepare(
        "SELECT aggregated_at, visitors, sessions FROM visit_hourly_rollups WHERE site_pk = 2 AND hour_bucket = ?",
      )
      .get(hourA) as Row;
    expect(hourARow).toEqual({
      aggregated_at: 12345,
      visitors: 1,
      sessions: 1,
    });

    const hourBRow = d1.db
      .prepare(
        "SELECT visitors, sessions, views, bounces, schema_version FROM visit_hourly_rollups WHERE site_pk = 2 AND hour_bucket = ?",
      )
      .get(hourB) as Row;
    expect(hourBRow).toEqual({
      visitors: 2,
      sessions: 2,
      views: 1,
      bounces: 1,
      schema_version: 2,
    });

    // event_dirty_hours remains owned by event_hourly_rollup.
    const remainingDirty = d1.db
      .prepare("SELECT COUNT(*) AS count FROM event_dirty_hours")
      .get() as Row;
    expect(remainingDirty.count).toBe(1);

    d1.close();
  });

  it("writes schema_version 3 overflow rows with bounded JSON when hourly identity payload exceeds inline byte cap", async () => {
    const { d1, env } = createEnv();
    const hourMs = 60 * 60 * 1000;
    const baseHour = 500_000;
    const scheduledTime = (baseHour + 15) * hourMs;

    d1.db
      .prepare("INSERT INTO site_identities (site_pk, site_id) VALUES (?, ?)")
      .run(2, "site-overflow");
    d1.db.prepare("INSERT INTO sites (id) VALUES (?)").run("site-overflow");

    // 7,500 distinct 64-byte visitor/session IDs exceed the 1,000,000-byte inline cap.
    const insertEvent = d1.db.prepare(
      `INSERT INTO events (site_pk, occurred_at, visit_id, session_id, visitor_id)
       VALUES (?, ?, ?, ?, ?)`,
    );
    d1.db.exec("BEGIN");
    for (let index = 0; index < 7_500; index++) {
      const suffix = String(index).padStart(8, "0");
      insertEvent.run(
        2,
        baseHour * hourMs + (index % 3_500_000),
        null,
        `${"s".repeat(56)}${suffix}`,
        `${"v".repeat(56)}${suffix}`,
      );
    }
    d1.db.exec("COMMIT");

    const outcome = await runHourlyAggregation(env, scheduledTime);
    expect(outcome.status).toBe("success");

    const row = d1.db
      .prepare(
        `SELECT views, visitors, sessions, bounces, schema_version,
                visitor_set_json, session_counts_json,
                LENGTH(CAST(visitor_set_json AS BLOB)) AS visitorBytes,
                LENGTH(CAST(session_counts_json AS BLOB)) AS sessionBytes
         FROM visit_hourly_rollups
         WHERE site_pk = 2 AND hour_bucket = ?`,
      )
      .get(baseHour) as Row;
    expect(row).toEqual({
      views: 0,
      visitors: 7_500,
      sessions: 7_500,
      bounces: 0,
      schema_version: 3,
      visitor_set_json: "[]",
      session_counts_json: "[]",
      visitorBytes: 2,
      sessionBytes: 2,
    });

    d1.close();
  });

  it("clears empty stale schema_version <= 0 placeholders and skips dirty or unsealed hours blocked by open visits", async () => {
    const { d1, env } = createEnv();
    const hourMs = 60 * 60 * 1000;
    const baseHour = 500_000;
    const scheduledTime = (baseHour + 15) * hourMs;

    // Seed site-1 sealed through baseHour + 1 with an empty schema_version=0 placeholder at baseHour
    // and an active open visit at baseHour + 1 that blocks dirty recomputation at baseHour + 1
    // as well as advancing into baseHour + 2.
    d1.db
      .prepare(
        `INSERT INTO visit_hourly_aggregation_state (site_id, site_pk, aggregated_until_hour, lag_hours)
         VALUES (?, ?, ?, 1)`,
      )
      .run("site-1", 1, baseHour + 1);
    d1.db
      .prepare(
        `INSERT INTO visit_hourly_rollups (site_id, site_pk, hour_bucket, input_cutoff_ms, schema_version)
         VALUES (?, ?, ?, 0, 0)`,
      )
      .run("site-1", 1, baseHour);
    d1.db
      .prepare(
        `INSERT INTO event_dirty_hours (site_pk, hour_bucket) VALUES (?, ?)`,
      )
      .run(1, baseHour + 1);
    insertVisit(d1, {
      visitId: "open-visit-blocks-dirty",
      visitorId: "v-open",
      sessionId: "s-open",
      status: "open",
      startedAt: (baseHour + 1) * hourMs + 1_000,
      lastActivityAt: scheduledTime - 5 * 60 * 1000,
      durationMs: null,
    });
    // Also insert a closed visit at baseHour + 2 so startHour <= endHour, blocked by the open visit at baseHour + 1.
    insertVisit(d1, {
      visitId: "closed-visit-after-open",
      visitorId: "v-closed",
      sessionId: "s-closed",
      status: "complete",
      startedAt: (baseHour + 2) * hourMs + 1_000,
      durationMs: 1_000,
    });

    const outcome = await runHourlyAggregation(env, scheduledTime);
    expect(outcome.status).toBe("success");
    expect(outcome.summary?.sitesProcessed).toBe(1);

    // The empty schema_version = 0 placeholder at baseHour was cleaned up (deleted).
    const remainingPlaceholder = d1.db
      .prepare(
        "SELECT COUNT(*) AS count FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
      )
      .get(baseHour) as Row;
    expect(remainingPlaceholder.count).toBe(0);

    // Now run again with only the open visit blocking baseHour + 2 (no safe dirty hours left).
    const blockedRun = await runHourlyAggregation(env, scheduledTime);
    expect(blockedRun.status).toBe("skipped");
    expect(blockedRun.summary?.sitesBlockedByOpenVisit).toBe(1);

    d1.close();
  });
});
