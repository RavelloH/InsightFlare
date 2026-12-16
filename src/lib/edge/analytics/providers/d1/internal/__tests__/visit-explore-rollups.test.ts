import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { createD1SiteQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-site-runtime";
import {
  createQueryTime,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { queryOverviewForSitesFromHourlyRollups } from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import { runHourlyAggregation } from "@/lib/edge/scheduled-tasks/hourly-rollup";
import type { Env } from "@/lib/edge/types";

describe("Visit Explore and persisted hourly summaries", () => {
  it("uses bounded raw observations even when a completed UTC hour has a stale summary", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      db.exec(`
        INSERT INTO users(id,email,username,system_role)
          VALUES ('owner','owner@example.test','owner','user');
        INSERT INTO teams(id,name,slug,owner_user_id)
          VALUES ('team','Team','team','owner');
        INSERT INTO sites(id,team_id,name,domain)
          VALUES ('site','team','Website','example.test');
        INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site');
      `);
      const insertVisit = db.prepare(`
        INSERT INTO visits(
          site_pk,site_id,visit_id,visitor_id,session_id,status,started_at,
          last_activity_at,pathname,hostname,duration_ms
        ) VALUES (1,'site',?1,?1,?1,'complete',?2,?2,'/','example.test',?3)
      `);
      const hour = 3_600_000;
      const startMs = Date.UTC(2026, 11, 15);
      const endExclusiveMs = startMs + hour;
      const nowMs = startMs + 24 * hour;
      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
      const env = { DB: createSqliteD1Database(db, trace) } as Env;

      insertVisit.run("original", startMs + 1_000, 1_000);
      expect(await runHourlyAggregation(env, nowMs)).toMatchObject({
        status: "success",
      });
      // A delayed buffered flush can arrive with its original started_at;
      // a lifecycle write can also correct a persisted visit's duration.
      // The ordinary Visit scheduler resumes after its watermark, so neither
      // change invalidates this historical rollup.
      insertVisit.run("late", startMs + 2_000, 3_000);
      db.exec("UPDATE visits SET duration_ms=2000 WHERE visit_id='original'");
      expect(await runHourlyAggregation(env, nowMs + hour)).toMatchObject({
        status: "success",
      });
      const overview = await queryOverviewForSitesFromHourlyRollups(
        env,
        ["site"],
        {
          startMs,
          endExclusiveMs,
          nowMs: nowMs + hour,
          timeZone: "UTC",
        },
      );
      expect(overview?.get("site")).toMatchObject({
        views: 1,
        totalDuration: 1_000,
      });

      trace.preparedSql.length = 0;
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site" });
      expect(
        await runtime.execute("explore", {
          source: "visit",
          grain: "visit",
          context: siteQueryContext("site", "private-dashboard"),
          time: createQueryTime(startMs, endExclusiveMs, "UTC", nowMs + hour),
          measures: [
            { id: "views", operation: "metric", metric: "views" },
            { id: "duration", operation: "metric", metric: "totalDurationMs" },
          ],
        }),
      ).toMatchObject({
        ok: true,
        data: {
          source: "visit",
          rows: [{ measures: { views: 2, duration: 5_000 } }],
        },
        meta: { source: "raw" },
      });
      expect(
        trace.preparedSql.some((sql) =>
          /visit_hourly_(?:aggregation_state|rollups)/.test(sql),
        ),
      ).toBe(false);
    } finally {
      db.close();
    }
  });
});
