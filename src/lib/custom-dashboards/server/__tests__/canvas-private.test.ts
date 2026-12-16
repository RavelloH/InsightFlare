// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import {
  dashboardConfigV2Schema,
  migrateDashboardConfigV1,
} from "@/lib/custom-dashboards/contract/config-v2";
import { readPrivateCanvasCardData } from "@/lib/custom-dashboards/server/canvas-private";
import { readCanvasCardData } from "@/lib/custom-dashboards/server/card-data";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

const now = Date.parse("2026-12-16T15:00:00Z");
const timeRange = {
  kind: "absolute",
  from: new Date(now - 60_000).toISOString(),
  to: new Date(now).toISOString(),
  timeZone: "UTC",
};
function session(userId: string): EdgeSessionClaims {
  return {
    userId,
    username: userId,
    displayName: userId,
    systemRole: "user",
    exp: 9_999_999_999,
  };
}
function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`INSERT INTO users(id,email,username,system_role) VALUES
    ('owner','owner@example.test','owner','user'),
    ('limited','limited@example.test','limited','user'),
    ('outside','outside@example.test','outside','user');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('t','Team','team','owner'), ('another','Another','another','outside');
    INSERT INTO team_members(team_id,user_id,role,site_ids_json) VALUES ('t','limited','member','["a"]');
    INSERT INTO sites(id,team_id,name,domain) VALUES ('a','t','A','a.test'), ('b','t','B','b.test'), ('c','another','C','c.test');
    INSERT INTO site_identities(site_pk,site_id) VALUES (1,'a'),(2,'b'),(3,'c');`);
  const insert =
    db.prepare(`INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,duration_ms,device_type,status,last_activity_at,hostname)
    VALUES (?1,?2,?3,?3,?3,?4,?5,100,'desktop','complete',?5,'demo.test')`);
  for (let i = 0; i < 3; i++) insert.run(1, "a", "a" + i, "/a", now - 1000 - i);
  insert.run(2, "b", "hidden-b", "/b", now - 1000);
  insert.run(3, "c", "hidden-c", "/c", now - 1000);
  const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
  return {
    db,
    env: {
      DB: createSqliteD1Database(db, trace),
      MAIN_SECRET: "local-canvas-test-only",
    } as Env,
    trace,
  };
}
function config(siteId: string) {
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: { comparison: { mode: "off" } },
    layout: {
      baseColumns: 6,
      items: [{ cardId: "card", size: "bigCube" }],
      overrides: {},
    },
    cards: [
      {
        id: "card",
        queries: [
          {
            id: "explore",
            kind: "explore",
            source: { type: "site", siteId },
            context: { filterMode: "inherit" },
            definition: {
              source: "visit",
              measures: [{ id: "views", operation: "metric", metric: "views" }],
            },
          },
          {
            id: "fixed",
            kind: "fixed",
            source: { type: "site", siteId },
            context: { filterMode: "inherit" },
            definitionId: "traffic.views",
            shape: "scalar",
          },
        ],
        transforms: [],
        visualization: {
          mode: "preset",
          presetId: "metric-list",
          presetVersion: 1,
          bindings: {
            values: [
              { datasetId: "explore", fieldId: "views" },
              { datasetId: "fixed", fieldId: "value" },
            ],
          },
        },
      },
    ],
  });
}

describe("Canvas private real Dashboard data authority", () => {
  it("uses SQLite D1 fixed and Explore providers for the authorized site, never another tenant", async () => {
    const { db, env, trace } = fixture();
    try {
      const chosen = config("a");
      const request = new Request(
        "https://app.test/api/private/dashboards/authorised",
      );
      const result = await readPrivateCanvasCardData(request, env, {
        session: session("limited"),
        dashboardTeamId: "t",
        config: chosen,
        card: chosen.cards[0]!,
        timeRange,
      });
      expect(result).toMatchObject({ status: "ok", queriesExecuted: 2 });
      expect(
        result.datasets.find(({ id }) => id === "explore")?.totals?.views,
      ).toEqual({ kind: "value", value: 3 });
      expect(
        result.datasets.find(({ id }) => id === "fixed")?.totals?.value,
      ).toEqual({ kind: "value", value: 3 });
      expect(
        trace.preparedSql.some((statement) => /\bvisits\b/.test(statement)),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("keeps all eight real V1 current series when separate comparisons have no budget", async () => {
    const { db, env } = fixture();
    try {
      const hour = 3600000;
      const range = {
        kind: "absolute",
        from: new Date(now - 2 * hour).toISOString(),
        to: new Date(now).toISOString(),
        timeZone: "UTC",
      };
      const insert = db.prepare(
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) VALUES (1,'a',?1,?1,?1,?2,?3,?3,'complete','demo.test')",
      );
      const paths = Array.from({ length: 8 }, (_, index) => "/series-" + index);
      for (const [index, path] of paths.entries()) {
        // Distinct actual current/previous facts make a fake copied reference
        // detectable. The eight filters, not fabricated providers, differ.
        insert.run("current-" + index, path, now - 2_000);
        insert.run("past-a-" + index, path, now - 3 * hour);
        insert.run("past-b-" + index, path, now - 3 * hour + 1_000);
      }
      const request = new Request(
        "https://app.test/api/private/dashboards/authorised",
      );
      for (const explicit of [false, true]) {
        const config = migrateDashboardConfigV1(
          dashboardConfigSchema.parse({
            defaults: { comparison: { mode: explicit ? "off" : "previous" } },
            layout: {
              baseColumns: 6,
              items: [{ cardId: "trends", size: "fat" }],
            },
            cards: [
              {
                id: "trends",
                visualization: {
                  type: "time-series",
                  options: { style: "line" },
                },
                slots: {
                  series: {
                    type: {
                      definitionId: "traffic.views",
                      shape: "time-series",
                    },
                    bindings: paths.map((path, index) => ({
                      id: "series-" + index,
                      source: { type: "site", siteId: "a" },
                      context: {
                        filterMode: "inherit",
                        filterDsl: `page.path eq "${path}"`,
                      },
                    })),
                  },
                },
              },
            ],
          }),
        );
        const result = await readPrivateCanvasCardData(request, env, {
          session: session("limited"),
          dashboardTeamId: "t",
          config,
          card: config.cards[0]!,
          timeRange: range,
          ...(explicit ? { reference: { mode: "previous" as const } } : {}),
        });
        expect(result).toMatchObject({
          status: "partial",
          queriesExecuted: 8,
          queryLimit: 8,
          referenceDatasets: [],
        });
        expect(result.datasets.map(({ id }) => id)).toEqual(
          paths.map((_, index) => "series-" + index),
        );
        for (const dataset of result.datasets) {
          const values = dataset.rows.flatMap((row) => {
            const cell = row.values.value;
            return cell?.kind === "value" && typeof cell.value === "number"
              ? [cell.value]
              : [];
          });
          expect(values.reduce((sum, cell) => sum + cell, 0)).toBe(1);
        }
        expect(result.queries).toMatchObject(
          paths.map(() => ({
            status: "partial",
            referenceReason: "query_budget_exceeded",
          })),
        );
      }
    } finally {
      db.close();
    }
  });

  it("rejects a request for both an unauthorized member site and a mismatched dashboard team before data loads", async () => {
    const { db, env, trace } = fixture();
    try {
      const request = new Request(
        "https://app.test/api/private/dashboards/authorised",
      );
      for (const [siteId, userId] of [
        ["b", "limited"],
        ["c", "outside"],
      ] as const) {
        const chosen = config(siteId);
        const result = await readPrivateCanvasCardData(request, env, {
          session: session(userId),
          dashboardTeamId: "t",
          config: chosen,
          card: chosen.cards[0]!,
          timeRange,
        });
        expect(result).toMatchObject({
          status: "unavailable",
          queriesExecuted: 0,
          datasets: [],
        });
      }
      expect(
        trace.preparedSql.some((statement) =>
          /\bFROM\s+visits\b/i.test(statement),
        ),
      ).toBe(false);
    } finally {
      db.close();
    }
  });
  it("preserves actual V1 category and geo results privately without widening REST/MCP dimensions", async () => {
    const { db, env } = fixture();
    try {
      db.exec(
        "UPDATE visits SET country='US', latitude=37.805, longitude=-122.438 WHERE visit_id='a0'",
      );
      db.exec(
        "UPDATE visits SET country='DE', latitude=52.52, longitude=13.405 WHERE visit_id='a1'",
      );
      const source = { type: "site", siteId: "a" };
      const archived = dashboardConfigSchema.parse({
        defaults: {
          comparison: { mode: "off" },
          filterDsl: 'geo.country eq "US"',
        },
        layout: {
          baseColumns: 6,
          items: [
            { cardId: "pages", size: "bigCube" },
            { cardId: "map", size: "bigCube" },
          ],
        },
        cards: [
          {
            id: "pages",
            visualization: { type: "ranking" },
            slots: {
              items: {
                type: {
                  definitionId: "traffic.views",
                  shape: "category-series",
                  semanticParams: { dimension: "page.path" },
                },
                bindings: [
                  {
                    id: "page-result",
                    source,
                    context: { filterMode: "inherit" },
                  },
                ],
              },
            },
          },
          {
            id: "map",
            visualization: { type: "geo-map" },
            slots: {
              geo: {
                type: { definitionId: "traffic.views", shape: "geo-series" },
                bindings: [
                  {
                    id: "map-result",
                    source,
                    context: { filterMode: "inherit" },
                  },
                ],
              },
            },
          },
        ],
      });
      const config = migrateDashboardConfigV1(archived);
      const request = new Request(
        "https://app.test/api/private/dashboards/authorised",
      );
      const auth = {
        session: session("limited"),
        dashboardTeamId: "t",
        config,
        timeRange,
        nowMs: now,
      };
      const pages = await readPrivateCanvasCardData(request, env, {
        ...auth,
        card: config.cards[0]!,
      });
      expect(pages).toMatchObject({
        status: "ok",
        queriesExecuted: 1,
        datasets: [
          {
            rows: [
              {
                values: {
                  category: { kind: "value", value: "/a" },
                  value: { kind: "value", value: 1 },
                },
              },
            ],
            metadata: {
              legacyCategoryShare: { basis: "all-views", denominator: 1 },
            },
          },
        ],
      });
      const legacyMap = await readPrivateCanvasCardData(request, env, {
        ...auth,
        card: config.cards[1]!,
      });
      expect(legacyMap).toMatchObject({
        status: "ok",
        queriesExecuted: 1,
        datasets: [
          {
            metadata: {
              legacyGeoPoints: {
                points: [
                  expect.objectContaining({
                    latitude: 37.805,
                    longitude: -122.438,
                    country: "US",
                    pointCount: 1,
                  }),
                ],
                // A country-filtered legacy report can return a finer
                // breakdown, not a fabricated country-wide count.
                countryCounts: [],
              },
            },
          },
        ],
      });
      const publicEffect = await readCanvasCardData(config, config.cards[0]!, {
        timeRange,
        nowMs: now,
        authorize: async () => ["test"],
        executeFixed: async () => {
          throw new Error("public path must not call provider");
        },
      });
      expect(publicEffect).toMatchObject({
        status: "unavailable",
        queriesExecuted: 0,
        datasets: [],
      });
    } finally {
      db.close();
    }
  });

  it("finishes a genuinely signed SQLite continuation without widening the site or report window", async () => {
    const { db, env } = fixture();
    try {
      const insert = db.prepare(
        "INSERT INTO visits (site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,duration_ms,device_type,status,last_activity_at,hostname) VALUES(1,'a',?1,?1,?1,?2,?3,100,'desktop','complete',?3,'a.test')",
      );
      for (let i = 0; i < 101; i++)
        insert.run("more-" + i, "/group-" + i, now - 2000 - i);
      const chosen = config("a");
      const card = chosen.cards[0]!;
      const query = card.queries[0]!;
      if (query.kind !== "explore" || query.definition.source !== "visit")
        throw new Error("fixture mismatch");
      query.definition.dimensions = [
        { id: "path", field: { kind: "visit", field: "pathname" } },
      ];
      card.queries = [query];
      const result = await readPrivateCanvasCardData(
        new Request("https://app.test/api/private/dashboards/authorised"),
        env,
        {
          session: session("limited"),
          dashboardTeamId: "t",
          config: chosen,
          card,
          timeRange,
        },
      );
      expect(result).toMatchObject({ status: "ok", queriesExecuted: 2 });
      expect(result.datasets[0]?.rows).toHaveLength(102);
      expect(result.datasets[0]?.totals?.views).toEqual({
        kind: "value",
        value: 104,
      });
    } finally {
      db.close();
    }
  });
});
