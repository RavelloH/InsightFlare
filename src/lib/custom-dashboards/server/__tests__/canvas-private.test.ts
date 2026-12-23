// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  type CanvasCardSelection,
  canvasSavedCardBatchRequest,
  canvasSavedCardRequest,
} from "@/lib/custom-dashboards/contract/canvas-http";
import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import {
  buildPrivateCanvasEventRankingCard,
  buildPrivateCanvasObservedCard,
  buildPrivateCanvasVisitCard,
  dashboardConfigV2Schema,
  type DashboardQueryV2,
  migrateDashboardConfigV1,
  privateCanvasConversionCard,
  privateCanvasPreviewCardSchema,
  privateScopedDashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { createCanvasRequestScheduler } from "@/lib/custom-dashboards/query/canvas-query-scheduler";
import type { CanvasScopedExploreSource } from "@/lib/custom-dashboards/server/canvas-host";
import {
  readPrivateCanvasCardData,
  readPrivateCanvasFusedVisitMetricDemandProof,
  readPrivateCanvasMeteredScopedCard,
  readPrivateCanvasMeteredVisitViewsProof,
  readPrivateCanvasPairedDemandProof,
  readPrivateCanvasVisitAlignmentProof,
} from "@/lib/custom-dashboards/server/canvas-private";
import { readCanvasCardData } from "@/lib/custom-dashboards/server/card-data";
import { handleDashboards } from "@/lib/custom-dashboards/server/dashboards";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

const now = Date.parse("2026-12-16T15:00:00Z");
const timeRange = {
  kind: "absolute" as const,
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

function sourceCardConfig(
  source: Extract<DashboardQueryV2, { kind: "fixed" }>["source"],
) {
  const base = config("a");
  const card = base.cards[0]!;
  const query = card.queries[1]!;
  if (query.kind !== "fixed") throw new Error("invalid fixture");
  return dashboardConfigV2Schema.parse({
    ...base,
    cards: [
      {
        ...card,
        queries: [{ ...query, source }],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: query.id, fieldId: "value" }] },
        },
      },
    ],
  });
}

function targetedEventConfig(eventTargets: unknown) {
  const base = config("a");
  const card = base.cards[0]!;
  return dashboardConfigV2Schema.parse({
    ...base,
    cards: [
      {
        ...card,
        queries: [
          {
            id: "explore",
            kind: "explore",
            source: { type: "site", siteId: "a" },
            context: { filterMode: "inherit", comparison: "never" },
            definition: {
              source: "event",
              grain: "event",
              eventTargets,
              measures: [{ id: "events", operation: "count", entity: "event" }],
            },
          },
        ],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "explore", fieldId: "events" }] },
        },
      },
    ],
  });
}

function seedTargetedEventFacts(db: DatabaseSync) {
  db.exec(`INSERT INTO event_names(id,site_pk,name) VALUES
    (12,1,'@purchase'),(23,2,'@purchase'),(34,3,'@purchase'),(56,1,'noise');`);
  const insert = db.prepare(`INSERT INTO events(
    site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,
    properties_json,node_count,payload_bytes
  ) VALUES (?1,?2,?3,?4,?4,?5,?6,?7,?8,?9)`);
  const event = (
    site: number,
    id: string,
    name: number,
    occurredAt: number,
    source: "browser" | "server" | "internal",
    linkedVisit: string | null = null,
  ) => {
    const payload =
      name === -1
        ? JSON.stringify({ orderId: id, amountMinor: 200, currency: "USD" })
        : "{}";
    insert.run(
      site,
      id,
      name,
      occurredAt,
      source,
      linkedVisit,
      payload,
      name === -1 ? 4 : 1,
      Buffer.byteLength(payload),
    );
  };
  const from = now - 60_000;
  db.prepare(
    "UPDATE visits SET started_at=?,last_activity_at=? WHERE visit_id='a0'",
  ).run(from - 3_000, from - 2_000);
  event(1, "same-local", 12, from, "browser", "a0");
  event(1, "standalone-a", 12, now - 1, "server");
  event(1, "system-a", -1, now - 1, "internal");
  event(2, "same-local", 23, now - 2, "server");
  event(2, "system-b1", -1, now - 5, "browser", "hidden-b");
  event(2, "system-b2", -1, now - 3, "server");
  event(2, "system-b3", -1, now - 7, "internal");
  event(3, "foreign-custom", 34, now - 1, "server");
  event(3, "foreign-system", -1, now - 1, "internal");
  event(1, "early", 12, from - 1, "server");
  event(1, "exclusive-custom", 12, now, "server");
  event(2, "exclusive-system", -1, now, "server");
  event(1, "unselected", 56, now - 1, "server");
}

describe("private V3 typed Event rankings (schema-backed SQLite)", () => {
  it("does not silently narrow an explicit Event ranking after a grant changes, or borrow an exact report for a brushed request", async () => {
    const { db, env, trace } = fixture();
    try {
      seedTargetedEventFacts(db);
      const card = buildPrivateCanvasEventRankingCard(
        "rank",
        "Changes",
        { type: "sites", siteIds: ["b", "a"] },
        "custom:@purchase",
      )!;
      const spec = privateScopedDashboardConfigSchema.parse({
        ...config("a"),
        version: 3,
        cards: [card],
        layout: { baseColumns: 6, items: [{ cardId: card.id, size: "fat" }] },
      });
      const input = {
        config: spec,
        cardId: card.id,
        dashboardTeamId: "t",
        session: session("limited"),
        timeRange,
        nowMs: now,
      };
      const req = () => new Request("https://app.test/saved-rank");
      const facts = () =>
        trace.preparedSql.filter((s) =>
          /\b(?:visits|events|visit_hourly_rollups|event_hourly_rollups)\b/i.test(
            s,
          ),
        );
      // The saved request still asks for both sites. Returning a valid-looking ranking of A alone would be wrong.
      const denied = await readPrivateCanvasMeteredScopedCard(
        req(),
        env,
        input,
      );
      expect(denied).toMatchObject({
        status: "unavailable",
        datasets: [],
        queries: [
          {
            queryId: "event-sites",
            status: "error",
            code: "capability-denied",
          },
        ],
      });
      expect(
        await readPrivateCanvasMeteredScopedCard(req(), env, {
          ...input,
          session: session("outside"),
        }),
      ).toMatchObject({ status: "unavailable", datasets: [] });
      expect(facts()).toHaveLength(0);
      db.exec(
        `UPDATE team_members SET site_ids_json='["a","b"]' WHERE user_id='limited'`,
      );
      const restored = req();
      const ranked = await readPrivateCanvasMeteredScopedCard(
        restored,
        env,
        input,
      );
      const oracle = db
        .prepare(
          `SELECT si.site_id site,count(*) events FROM events e JOIN site_identities si ON si.site_pk=e.site_pk
        JOIN event_names n ON n.id=e.event_name_id AND n.site_pk=e.site_pk
        WHERE si.site_id IN ('a','b') AND n.name='@purchase' AND e.occurred_at>=? AND e.occurred_at<?
        GROUP BY si.site_id ORDER BY events DESC,site ASC`,
        )
        .all(now - 60000, now);
      expect(oracle).toEqual([
        { site: "a", events: 2 },
        { site: "b", events: 1 },
      ]);
      expect(ranked?.datasets[0]?.rows.map((row) => row.values)).toEqual(
        oracle.map(({ site, events }) => ({
          site: { kind: "value", value: site },
          events: { kind: "value", value: events },
        })),
      );
      expect(facts()).toHaveLength(2);
      // A cached whole-window rank is not an admissible exact Event proof for a narrower brush.
      const narrowed = await readPrivateCanvasMeteredScopedCard(restored, env, {
        ...input,
        factBrush: { source: "event", fromMs: now - 100, toMs: now },
      });
      expect(narrowed).toBeNull();
      expect(facts()).toHaveLength(2);
      db.exec(
        `DELETE FROM team_members WHERE user_id='limited' AND team_id='t'`,
      );
      expect(
        await readPrivateCanvasMeteredScopedCard(req(), env, input),
      ).toMatchObject({ status: "unavailable", datasets: [] });
      expect(facts()).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("authors and reloads typed site ranks; single and batch use the same set-based facts as an independent SQL oracle", async () => {
    const { db, env, trace } = fixture();
    try {
      seedTargetedEventFacts(db);
      db.exec(
        `UPDATE team_members SET site_ids_json='["a","b"]' WHERE user_id='limited'`,
      );
      const id = "00000000-0000-4000-8000-000000000034",
        team = { type: "team", teamId: "t" } as const;
      const ordinary = buildPrivateCanvasVisitCard("base", "", team)!;
      const baseline = privateScopedDashboardConfigSchema.parse({
        ...config("a"),
        version: 3,
        cards: [ordinary],
        layout: { baseColumns: 6, items: [{ cardId: "base", size: "cube" }] },
      });
      db.prepare(
        "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES (?,'limited','t','private','Site ranks',?,3,1)",
      ).run(id, JSON.stringify(baseline));
      const prefix = "/api/private/dashboards/" + id;
      const run = (path: string, body?: unknown, who = "limited") =>
        handleDashboards(
          new Request(
            "https://app.test" + path,
            body === undefined
              ? {}
              : { method: "PATCH", body: JSON.stringify(body) },
          ),
          env,
          { session: session(who), dashboardId: id },
        );
      const append = (
        eventKey: string,
        revision: number,
        source: unknown = team,
        who = "limited",
      ) =>
        run(
          prefix + "?configVersion=3&view=add-visit-card",
          {
            metric: "event.count_by_site",
            eventKey,
            expectedRevision: revision,
            title: eventKey,
            source,
          },
          who,
        );
      const facts = () =>
        trace.preparedSql.filter((sql) => /\bFROM\s+"?events\b/i.test(sql))
          .length;
      expect(
        (await append("custom:@purchase", 1, team, "outside")).status,
      ).toBe(404);
      expect((await append("system:@unknown", 1)).status).toBe(400);
      expect(
        (
          await append("custom:@purchase", 1, {
            type: "sites",
            siteIds: ["a", "c"],
          })
        ).status,
      ).toBe(400);
      const custom = await append("custom:@purchase", 1);
      expect(custom.status).toBe(200);
      const customId = ((await custom.json()) as { cardId: string }).cardId;
      const system = await append("system:@purchase", 2);
      expect(system.status).toBe(200);
      const systemId = ((await system.json()) as { cardId: string }).cardId;
      const empty = await append("custom:unknown", 3);
      expect(empty.status).toBe(200);
      const emptyId = ((await empty.json()) as { cardId: string }).cardId;
      expect(facts()).toBe(0);
      const read = (cardId: string, who?: string) => {
        const { params } = canvasSavedCardRequest(
          id,
          cardId,
          { timeRange },
          "3",
        );
        return run(prefix + "?" + new URLSearchParams(params), undefined, who);
      };
      const sql = db.prepare(
        `SELECT s.site_id AS site, COUNT(*) AS events FROM events AS e JOIN site_identities AS s ON e.site_pk=s.site_pk JOIN event_names AS n ON n.id=e.event_name_id WHERE s.site_id IN (SELECT value FROM json_each(?)) AND (n.id<0)=? AND n.name=? AND e.occurred_at>=? AND e.occurred_at<? GROUP BY s.site_id ORDER BY events DESC,s.site_id ASC`,
      );
      const oracle = (sites: string[], sys: boolean, name = "@purchase") =>
        sql
          .all(JSON.stringify(sites), Number(sys), name, now - 60000, now)
          .map(({ site, events }) => ({
            key: [{ kind: "value", value: site }],
            values: {
              site: { kind: "value", value: site },
              events: { kind: "value", value: events },
            },
          }));
      const verify = async (
        cardId: string,
        rows: ReturnType<typeof oracle>,
      ) => {
        const old = facts();
        const res = await read(cardId);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          data: { datasets: [{ metadata: unknown }] };
        };
        expect(body).toMatchObject({
          data: {
            status: "ok",
            referenceDatasets: [],
            datasets: [
              {
                id: "event-sites",
                rows,
                metadata: {
                  grain: "site",
                  factSource: "event",
                  completeness: "complete",
                  provenance: "raw",
                  truncated: false,
                },
              },
            ],
          },
        });
        expect(body.data.datasets[0]).not.toHaveProperty("totals");
        expect(body.data.datasets[0].metadata).not.toHaveProperty("totalBasis");
        expect(facts() - old).toBe(2);
      };
      await verify(customId, oracle(["a", "b"], false));
      await verify(systemId, oracle(["a", "b"], true));
      await verify(emptyId, []);
      const selected = canvasSavedCardBatchRequest(
        id,
        [systemId, customId],
        { timeRange },
        "3",
      );
      const before = facts();
      expect(await (await run(selected)).json()).toMatchObject({
        cards: [
          {
            cardId: systemId,
            data: {
              status: "ok",
              datasets: [{ rows: oracle(["a", "b"], true) }],
            },
          },
          {
            cardId: customId,
            data: {
              status: "ok",
              datasets: [{ rows: oracle(["a", "b"], false) }],
            },
          },
        ],
      });
      expect(facts() - before).toBe(4);
      // The same event ID is local to each site. A tie is ordered by site ID, never the label or insertion order.
      db.exec("DELETE FROM events WHERE event_id='standalone-a'");
      await verify(customId, oracle(["a", "b"], false));
      db.exec(
        `UPDATE team_members SET site_ids_json='["a"]' WHERE user_id='limited'`,
      );
      await verify(customId, oracle(["a"], false));
      db.exec(
        `UPDATE team_members SET site_ids_json='[]' WHERE user_id='limited'`,
      );
      const denied = facts();
      const result = await (await read(customId)).json();
      expect(result).toMatchObject({
        data: { status: "unavailable", datasets: [] },
      });
      expect(facts()).toBe(denied);
      expect((await read(systemId, "outside")).status).toBe(404);
      expect(facts()).toBe(denied);
      const extra = Array.from({ length: 49 }, (_, i) => "rank-extra-" + i);
      const insertSite = db.prepare(
        "INSERT INTO sites(id,team_id,name,domain) VALUES (?1,'t',?1,?2)",
      );
      for (const site of extra) insertSite.run(site, site + ".test");
      db.prepare(
        "UPDATE team_members SET site_ids_json=? WHERE user_id='limited'",
      ).run(JSON.stringify(["a", "b", ...extra]));
      expect(await (await read(customId)).json()).toMatchObject({
        data: { status: "unavailable", datasets: [] },
      });
      expect((await append("custom:@purchase", 4)).status).toBe(422);
      expect(facts()).toBe(denied);
      db.exec(
        `UPDATE team_members SET site_ids_json='["a","b"]' WHERE user_id='limited'`,
      );
      const explicit = await append("custom:@purchase", 4, {
        type: "sites",
        siteIds: ["b", "a"],
      });
      expect(explicit.status).toBe(200);
      const explicitId = ((await explicit.json()) as { cardId: string }).cardId;
      await verify(explicitId, oracle(["a", "b"], false));
      const stored = privateScopedDashboardConfigSchema.parse(
        JSON.parse(
          String(
            db.prepare("SELECT config_json FROM dashboards WHERE id=?").get(id)
              ?.config_json,
          ),
        ),
      );
      const shared = new Request("https://app.test" + prefix);
      const meter = (n: number) =>
        readPrivateCanvasMeteredScopedCard(shared, env, {
          session: session("limited"),
          dashboardTeamId: "t",
          cardId: explicitId,
          config: stored,
          nowMs: now,
          timeRange: {
            ...timeRange,
            from: new Date(now - 60_000 - n).toISOString(),
          },
        });
      const started = facts();
      for (let n = 0; n < 12; n++) expect((await meter(n))?.status).toBe("ok");
      expect(facts() - started).toBe(24);
      expect(await meter(12)).toMatchObject({
        queries: [{ status: "error", code: "query-cost-exceeded" }],
      });
      expect(facts() - started).toBe(24);
      db.exec(
        `UPDATE team_members SET site_ids_json='["a"]' WHERE user_id='limited'`,
      );
      expect((await read(explicitId)).status).toBe(404);
      expect(facts() - started).toBe(24);
      // Author through the same owner endpoint; recover the saved hourly card via ordinary single/batch reads.
      db.exec(
        "UPDATE team_members SET site_ids_json='[\"a\",\"b\"]' WHERE user_id='limited'",
      );
      const hourlyScope = { type: "sites", siteIds: ["a", "b"] };
      const saveHour = (eventKey: string, expectedRevision: number) =>
        run(prefix + "?configVersion=3&view=add-visit-card", {
          metric: "event.count_by_hour",
          title: "Hourly events",
          eventKey,
          expectedRevision,
          source: hourlyScope,
        });
      db.exec(
        "INSERT INTO event_names(id,site_pk,name) VALUES(7100,1,'known-only-a'),(7101,3,'hidden-selector')",
      );
      const beforeSave = facts();
      expect((await saveHour("system:@unknown", 5)).status).toBe(400);
      for (const key of ["custom:hidden-selector", "custom:missing-selector"]) {
        const bad = await saveHour(key, 5);
        expect(bad.status).toBe(400);
        expect(await bad.json()).toMatchObject({
          error: { reason: "unknown_event_target", path: "eventKey" },
        });
      }
      const savedHour = await saveHour("custom:@purchase", 5);
      expect(savedHour.status).toBe(200);
      const hourlyId = ((await savedHour.json()) as { cardId: string }).cardId;
      expect(facts()).toBe(beforeSave);
      const full = {
        ...timeRange,
        from: new Date(now - 3 * 3600_000).toISOString(),
      };
      const getHour = (time: typeof timeRange) =>
        run(
          prefix +
            "?" +
            new URLSearchParams(
              canvasSavedCardRequest(id, hourlyId, { timeRange: time }, "3")
                .params,
            ),
        );
      // Replayed receipt and linked Visit timestamps are not Event clocks.
      db.prepare("UPDATE events SET received_at=? WHERE site_pk=2").run(
        now + 3600_000,
      );
      const sqlHours = db.prepare(
        "SELECT CAST(e.occurred_at/3600000 AS INTEGER)*3600000 AS hour,COUNT(*) AS events FROM events e JOIN event_names n ON n.id=e.event_name_id WHERE e.site_pk IN(1,2) AND n.id>0 AND n.name='@purchase' AND e.occurred_at>=? AND e.occurred_at<? GROUP BY hour ORDER BY hour",
      );
      const hourRows = sqlHours
        .all(Date.parse(full.from), now)
        .map(({ hour, events }) => ({
          key: [{ kind: "value", value: hour }],
          values: {
            hour: { kind: "value", value: hour },
            events: { kind: "value", value: events },
          },
        }));
      expect(hourRows.length).toBe(1);
      const wanted = {
        status: "ok",
        datasets: [
          {
            id: "event-hours",
            rows: hourRows,
            metadata: {
              grain: "hour",
              factSource: "event",
              provenance: "raw",
              completeness: "complete",
              truncated: false,
            },
          },
        ],
      };
      expect(await (await getHour(full)).json()).toMatchObject({
        data: wanted,
      });
      expect(facts() - beforeSave).toBe(2);
      expect(
        await (
          await run(
            canvasSavedCardBatchRequest(
              id,
              [hourlyId],
              { timeRange: full },
              "3",
            ),
          )
        ).json(),
      ).toMatchObject({ cards: [{ cardId: hourlyId, data: wanted }] });
      expect(facts() - beforeSave).toBe(4);
      expect(await (await getHour(timeRange)).json()).toMatchObject({
        data: {
          queries: [
            { status: "error", code: "private_hourly_window_not_supported" },
          ],
        },
      });
      db.exec(
        "UPDATE team_members SET site_ids_json='[\"a\"]' WHERE user_id='limited'",
      );
      expect((await getHour(full)).status).toBe(404);
      expect(facts() - beforeSave).toBe(4);
      db.exec(
        `UPDATE team_members SET site_ids_json='["a","b"]' WHERE user_id='limited'`,
      );
      const known = await saveHour("custom:known-only-a", 6);
      expect(known.status).toBe(200);
      const savedKey = ((await known.json()) as { cardId: string }).cardId;
      const keyedPath =
        prefix +
        "?" +
        new URLSearchParams(
          canvasSavedCardRequest(id, savedKey, { timeRange: full }, "3").params,
        );
      expect(await (await run(keyedPath)).json()).toMatchObject({
        data: { status: "ok", datasets: [{ rows: [] }] },
      });
      // Dictionary changes between owner save and read. No created fact, weights or previous successful empty response may disguise an unknown key.
      db.exec("DELETE FROM event_names WHERE id=7100");
      const factAccess = facts();
      expect(await (await run(keyedPath)).json()).toMatchObject({
        data: { queries: [{ status: "error", code: "unknown_event_target" }] },
      });
      expect(
        await (
          await run(
            canvasSavedCardBatchRequest(
              id,
              [savedKey],
              { timeRange: full },
              "3",
            ),
          )
        ).json(),
      ).toMatchObject({
        cards: [
          {
            cardId: savedKey,
            data: {
              queries: [{ status: "error", code: "unknown_event_target" }],
            },
          },
        ],
      });
      expect(facts()).toBe(factAccess);
    } finally {
      db.close();
    }
  });
});

describe("ordinary V3 batch across independent DAG capabilities (SQLite)", () => {
  it("separates typed Event site ranks, both report-only bands and the three jointly executed Visit scalars", async () => {
    const { db, env, trace } = fixture();
    try {
      seedTargetedEventFacts(db);
      db.exec(
        `UPDATE team_members SET site_ids_json='["a","b"]' WHERE user_id='limited'; UPDATE visits SET session_id='same',visitor_id='same' WHERE site_id IN ('a','b');`,
      );
      db.prepare(
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,duration_ms,device_type,status,last_activity_at,hostname) VALUES (2,'b','extra-visit','other','same','/b',?1,100,'desktop','complete',?1,'demo.test')",
      ).run(now - 10);
      const id = "00000000-0000-4000-8000-000000000035",
        team = { type: "team", teamId: "t" } as const;
      const scalar = (metric: "views" | "sessions" | "visitors") =>
        privateCanvasPreviewCardSchema.parse({
          id: metric,
          title: metric,
          queries: [
            {
              id: "src",
              kind: "explore",
              source: team,
              context: { filterMode: "independent", comparison: "never" },
              definition: {
                source: "visit",
                measures: [{ id: metric, metric, operation: "metric" }],
              },
            },
          ],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "metric",
            presetVersion: 1,
            bindings: { value: [{ datasetId: "src", fieldId: metric }] },
          },
        });
      const rank = buildPrivateCanvasEventRankingCard(
        "rank",
        "Typed event",
        team,
        "custom:@purchase",
      )!;
      const sd = buildPrivateCanvasObservedCard(
        "session-band",
        "Session",
        team,
        "session.observed_views_histogram",
        "table",
        "src",
      )!;
      const vd = buildPrivateCanvasObservedCard(
        "visitor-band",
        "Visitor",
        team,
        "visitor.observed_sessions_histogram",
        "table",
        "src",
      )!;
      // No field re-interpretation: all are normal, separate cards within the same saved dashboard.
      const cards = [
        rank,
        scalar("views"),
        sd,
        scalar("visitors"),
        vd,
        scalar("sessions"),
      ];
      const saved = privateScopedDashboardConfigSchema.parse({
        ...config("a"),
        version: 3,
        cards,
        layout: {
          baseColumns: 6,
          items: cards.map((c) => ({ cardId: c.id, size: "bigCube" })),
        },
      });
      db.prepare(
        "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES (?,'limited','t','private','Mixed',?,3,1)",
      ).run(id, JSON.stringify(saved));
      const path = canvasSavedCardBatchRequest(
        id,
        [
          "rank",
          "views",
          "session-band",
          "visitors",
          "visitor-band",
          "sessions",
        ],
        { timeRange },
        "3",
      );
      const run = (user: string) =>
        handleDashboards(new Request("https://app.test" + path), env, {
          session: session(user),
          dashboardId: id,
        });
      const factSql = () =>
        trace.preparedSql.filter((sql) =>
          /\b(?:visits|events|visit_hourly_rollups|event_hourly_rollups)\b/i.test(
            sql,
          ),
        );
      const cte =
        "WITH v AS (SELECT site_pk,session_id,visitor_id FROM visits WHERE site_id IN ('a','b') AND started_at>=? AND started_at<?) ";
      const counts = db
        .prepare(
          cte +
            "SELECT count(*) AS views, count(DISTINCT json_array(site_pk,session_id)) AS sessions, count(DISTINCT json_array(site_pk,visitor_id)) AS visitors FROM v",
        )
        .get(now - 60_000, now)!;
      expect(counts).toEqual({ views: 4, sessions: 3, visitors: 2 });
      // The two native recipes use different bins: Session starts at one page,
      // Visitor starts at zero distinct observed sessions. Compare named bins,
      // not just an unlabeled numeric vector.
      const bands = (
        inner: string,
        edges: readonly [string, number, number][],
      ) => {
        const rows = db.prepare(cte + inner).all(now - 60_000, now);
        return Object.fromEntries(
          edges.map(([key, min, max]) => [
            key,
            rows.filter(
              (row) =>
                typeof row.n === "number" && row.n >= min && row.n <= max,
            ).length,
          ]),
        );
      };
      const sb = bands(
        "SELECT count(*) AS n FROM v WHERE trim(session_id)<>'' GROUP BY site_pk,session_id",
        [
          ["one", 1, 1],
          ["two", 2, 2],
          ["threeToFive", 3, 5],
          ["sixPlus", 6, Infinity],
        ],
      );
      const vb = bands(
        "SELECT count(DISTINCT CASE WHEN trim(session_id)<>'' THEN session_id END) AS n FROM v WHERE trim(visitor_id)<>'' GROUP BY site_pk,visitor_id",
        [
          ["zero", 0, 0],
          ["one", 1, 1],
          ["two", 2, 2],
          ["threePlus", 3, Infinity],
        ],
      );
      expect(sb).toEqual({ one: 2, two: 1, threeToFive: 0, sixPlus: 0 });
      expect(vb).toEqual({ zero: 0, one: 1, two: 1, threePlus: 0 });
      const expectedEvent = db
        .prepare(
          "SELECT s.site_id AS site,count(*) AS events FROM events e JOIN site_identities s USING(site_pk) JOIN event_names n ON n.id=e.event_name_id WHERE s.site_id IN ('a','b') AND n.id>0 AND n.name='@purchase' AND e.occurred_at>=? AND e.occurred_at<? GROUP BY s.site_id ORDER BY events DESC,s.site_id",
        )
        .all(now - 60_000, now);
      const expectedScalar = (metric: string) => ({
        status: "ok",
        datasets: [
          {
            rows: [
              {
                values: { [metric]: { kind: "value", value: counts[metric] } },
              },
            ],
          },
        ],
      });
      const expectedBands = (
        values: Record<string, number>,
        field: string,
        grain: string,
      ) => ({
        status: "ok",
        datasets: [
          {
            rows: Object.entries(values).map(([band, n]) => ({
              values: {
                band: { kind: "value", value: band },
                [field]: { kind: "value", value: n },
              },
            })),
            metadata: { grain, provider: { basis: "report-only" } },
          },
        ],
      });
      const returned = await run("limited");
      expect(returned.status).toBe(200);
      expect(await returned.json()).toMatchObject({
        cards: [
          {
            cardId: "rank",
            data: {
              status: "ok",
              datasets: [
                {
                  rows: expectedEvent.map(({ site, events }) => ({
                    values: {
                      site: { kind: "value", value: site },
                      events: { kind: "value", value: events },
                    },
                  })),
                  metadata: { grain: "site", factSource: "event" },
                },
              ],
            },
          },
          { cardId: "views", data: expectedScalar("views") },
          {
            cardId: "session-band",
            data: expectedBands(sb, "observedSessions", "fixed-session-band"),
          },
          { cardId: "visitors", data: expectedScalar("visitors") },
          {
            cardId: "visitor-band",
            data: expectedBands(vb, "observedVisitors", "fixed-visitor-band"),
          },
          { cardId: "sessions", data: expectedScalar("sessions") },
        ],
      });
      // One set-based typed Event read (2), one fused Visit triple (2), one statement per observed recipe (2).
      expect(factSql()).toHaveLength(6);
      expect(
        factSql().filter((s) => /AS sessions/.test(s) && /AS visitors/.test(s)),
      ).toHaveLength(1);
      trace.preparedSql.length = 0;
      expect((await run("outside")).status).toBe(404);
      expect(factSql()).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});

describe("private targeted Event scalar (schema-backed SQLite)", () => {
  it("explicitly converts genuine V2 counts without altering targets, and reads only the authorized half-open event set", async () => {
    const { db, env, trace } = fixture();
    try {
      seedTargetedEventFacts(db);
      db.exec(
        `UPDATE team_members SET site_ids_json='["a","b"]' WHERE user_id='limited'`,
      );
      const ids = [
        "00000000-0000-4000-8000-000000000011",
        "00000000-0000-4000-8000-000000000012",
        "00000000-0000-4000-8000-000000000013",
      ] as const;
      const chosen = [
        targetedEventConfig(["custom:@purchase"]),
        targetedEventConfig([{ name: "@purchase", system: true }]),
        targetedEventConfig(["missing"]),
      ] as const;
      const insert = db.prepare(`INSERT INTO dashboards(
        id,owner_user_id,team_id,visibility,name,config_json,config_version,revision
      ) VALUES (?,'limited','t','private','Event scalar',?,2,1)`);
      for (const [i, id] of ids.entries())
        insert.run(id, JSON.stringify(chosen[i]));
      const route = (
        id: string,
        suffix: string,
        who = "limited",
        method = "GET",
        body?: unknown,
      ) =>
        handleDashboards(
          new Request(
            "https://app.test/api/private/dashboards/" + id + suffix,
            {
              method,
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            },
          ),
          env,
          { session: session(who), dashboardId: id },
        );
      const save = (id: string, source: unknown, who = "limited") =>
        route(
          id,
          "?configVersion=3&view=convert-source&cardId=card",
          who,
          "PATCH",
          { expectedRevision: 1, source },
        );
      const read = (
        id: string,
        version: "2" | "3",
        selection: CanvasCardSelection = {},
        who?: string,
      ) => {
        const { params } = canvasSavedCardRequest(
          id,
          "card",
          { timeRange, ...selection },
          version,
        );
        return route(id, "?" + new URLSearchParams(params), who);
      };
      const facts = () =>
        trace.preparedSql.filter((sql) => /\bFROM\s+"?events\b/i.test(sql))
          .length;
      const scalar = (count: number) => ({
        status: "ok",
        queriesExecuted: 1,
        queryLimit: 8,
        referenceDatasets: [],
        datasets: [
          {
            id: "explore",
            totals: { events: { kind: "value", value: count } },
            rows: [{ values: { events: { kind: "value", value: count } } }],
            metadata: {
              provenance: "raw",
              completeness: "complete",
              factSource: "event",
            },
          },
        ],
      });
      const [custom, system, missing] = ids;
      const team = { type: "team", teamId: "t" } as const;
      const explicit = { type: "sites", siteIds: ["b", "a"] };
      for (const [i, count] of [2, 1, 0].entries()) {
        const response = await read(ids[i]!, "2");
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ data: scalar(count) });
      }
      const preConvert = facts();
      expect(preConvert).toBeGreaterThan(0);
      expect((await save(custom, team, "owner")).status).toBe(404);
      expect(
        (await save(custom, { type: "sites", siteIds: ["a", "c"] })).status,
      ).toBe(400);
      expect(
        (await save(custom, { type: "team", teamId: "another" })).status,
      ).toBe(400);
      expect(facts()).toBe(preConvert);
      expect((await save(custom, team)).status).toBe(200);
      expect((await save(system, explicit)).status).toBe(200);
      expect((await save(missing, team)).status).toBe(200);
      expect(facts()).toBe(preConvert);
      const converted = db.prepare(
        "SELECT config_json,config_version,revision FROM dashboards WHERE id=?",
      );
      const afterConvert = ids.map((id) => converted.get(id));
      const sources = [team, { ...explicit, siteIds: ["a", "b"] }, team];
      for (const [i, count] of [3, 4, 0].entries()) {
        const id = ids[i]!;
        const stored = afterConvert[i]!;
        expect(stored).toMatchObject({ config_version: 3, revision: 2 });
        const original = chosen[i]!;
        expect(JSON.parse(String(stored.config_json))).toEqual({
          ...original,
          version: 3,
          cards: original.cards.map((card) => ({
            ...card,
            queries: card.queries.map((query) => ({
              ...query,
              source: sources[i],
            })),
          })),
        });
        const beforeRead = facts();
        const response = await read(id, "3", {
          comparison: "previous",
          reference: { mode: "same", filterDsl: 'event.source eq "internal"' },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toMatchObject({ data: scalar(count) });
        expect(facts() - beforeRead).toBe(2);
      }

      // The same authorized saved dashboard can exercise both typed Event
      // identities and the Visit providers under one internal request quota.
      const customSaved = privateScopedDashboardConfigSchema.parse(
        JSON.parse(String(afterConvert[0]!.config_json)),
      );
      function eventCard(index: number, cardId: string) {
        const scoped = privateScopedDashboardConfigSchema.parse(
          JSON.parse(String(afterConvert[index]!.config_json)),
        ).cards[0]!;
        return {
          ...scoped,
          id: cardId,
          queries: scoped.queries.map((query) => ({ ...query, source: team })),
        };
      }
      const ordinary = buildPrivateCanvasVisitCard("visit", "", team);
      if (!ordinary) throw new Error("Missing canonical Visit Views card");
      const paired = {
        ...ordinary,
        id: "paired",
        queries: ordinary.queries.map((query) => ({
          ...query,
          context: {
            ...query.context,
            filterMode: "inherit",
            comparison: "off",
          },
        })),
      };
      const fixed = sourceCardConfig({ type: "site", siteId: "a" }).cards[0]!
        .queries[0]!;
      // A scoped Event is a standalone scalar card. This separate, legitimate
      // Visit + fixed card exercises both leaf orders on the same dashboard.
      const hybrid = {
        ...ordinary,
        id: "fixed-and-scoped",
        queries: [fixed, ...ordinary.queries],
        visualization: {
          mode: "preset",
          presetId: "metric-list",
          presetVersion: 1,
          bindings: {
            values: [
              { datasetId: fixed.id, fieldId: "value" },
              { datasetId: ordinary.queries[0]!.id, fieldId: "views" },
            ],
          },
        },
      };
      const portfolioCards = [
        hybrid,
        {
          ...hybrid,
          id: "scoped-and-fixed",
          queries: [...hybrid.queries].reverse(),
        },
        eventCard(0, "custom-event"),
        eventCard(1, "system-event"),
        eventCard(2, "missing-event"),
        ordinary,
        paired,
      ];
      const portfolio = privateScopedDashboardConfigSchema.parse({
        ...customSaved,
        layout: {
          ...customSaved.layout,
          items: portfolioCards.map(({ id }) => ({ cardId: id, size: "cube" })),
        },
        cards: portfolioCards,
      });
      const storeFixture = db.prepare(
        "UPDATE dashboards SET config_json=? WHERE id=?",
      );
      storeFixture.run(JSON.stringify(portfolio), custom);
      const request = () =>
        new Request("https://app.test/api/private/dashboards/" + custom);
      const physical = () =>
        trace.preparedSql.filter((sql) =>
          /\b(?:visits|events|visit_hourly_rollups|event_hourly_rollups)\b/i.test(
            sql,
          ),
        ).length;
      const baseInput = {
        config: portfolio,
        session: session("limited"),
        dashboardTeamId: "t",
        timeRange,
        nowMs: now,
      };
      const stagedEvent = (req: Request, cardId: string, range = timeRange) =>
        readPrivateCanvasMeteredScopedCard(req, env, {
          ...baseInput,
          cardId,
          timeRange: range,
        });
      try {
        const originalCard = portfolio.cards.find(
          ({ id }) => id === "custom-event",
        )!;
        const baseline = await readPrivateCanvasCardData(request(), env, {
          ...baseInput,
          card: originalCard,
          allowScopedExplore: true,
        });
        const historical = {
          ...timeRange,
          from: new Date(now - 120_000).toISOString(),
          to: timeRange.from,
        };
        const isolated = request();
        let measured = physical();
        const customCurrent = await stagedEvent(isolated, "custom-event");
        expect(customCurrent).toEqual(baseline);
        expect(customCurrent).toMatchObject(scalar(3));
        expect(physical() - measured).toBe(2);
        measured = physical();
        expect(await stagedEvent(isolated, "custom-event")).toEqual(baseline);
        expect(physical() - measured).toBe(0);
        expect(await stagedEvent(isolated, "system-event")).toMatchObject(
          scalar(4),
        );
        expect(
          await stagedEvent(isolated, "custom-event", historical),
        ).toMatchObject(scalar(1));
        expect(
          await stagedEvent(isolated, "system-event", historical),
        ).toMatchObject(scalar(0));
        expect(await stagedEvent(isolated, "missing-event")).toMatchObject(
          scalar(0),
        );
        expect(physical() - measured).toBe(8);

        const siblings = request();
        for (const id of [hybrid.id, "scoped-and-fixed"]) {
          const card = portfolio.cards.find((entry) => entry.id === id)!;
          const canonical = await readPrivateCanvasCardData(request(), env, {
            ...baseInput,
            card,
            allowScopedExplore: true,
          });
          const result = await readPrivateCanvasMeteredScopedCard(
            siblings,
            env,
            {
              ...baseInput,
              cardId: card.id,
            },
          );
          expect(result).toEqual(canonical);
          expect(result).toMatchObject({ status: "ok", queriesExecuted: 2 });
          expect(result?.queries.map((q) => q.queryId)).toEqual(
            card.queries.map((q) => q.id),
          );
          const totals = Object.fromEntries(
            result!.datasets.map((data) => [data.id, data.totals]),
          );
          expect(totals[fixed.id]).toMatchObject({
            value: { kind: "value", value: 2 },
          });
          expect(totals[ordinary.queries[0]!.id]).toMatchObject({
            views: { kind: "value", value: 3 },
          });
        }
        expect(await stagedEvent(siblings, "custom-event")).toEqual(baseline);
        const mixed = request();
        measured = physical();
        for (let i = 0; i < 11; i++) {
          expect(
            await readPrivateCanvasMeteredVisitViewsProof(mixed, env, {
              ...baseInput,
              cardId: ordinary.id,
              timeRange: {
                ...timeRange,
                from: new Date(now - 60_000 - i * 1000).toISOString(),
              },
            }),
          ).toMatchObject({ status: "ok" });
        }
        expect(physical() - measured).toBe(22);
        expect(
          await readPrivateCanvasPairedDemandProof(mixed, env, {
            ...baseInput,
            cardId: paired.id,
            reference: { mode: "previous" },
          }),
        ).toMatchObject({
          roots: [
            {
              side: "current",
              outcome: { status: "failed", code: "query-cost-exceeded" },
            },
            { side: "reference", outcome: { status: "blocked" } },
          ],
        });
        expect(physical() - measured).toBe(22);
        expect(await stagedEvent(mixed, "custom-event")).toEqual(baseline);
        expect(physical() - measured).toBe(24);
        expect(await stagedEvent(mixed, "custom-event")).toEqual(baseline);
        for (const outcome of [
          await stagedEvent(mixed, "system-event"),
          await stagedEvent(mixed, "custom-event", historical),
          await stagedEvent(mixed, "missing-event"),
        ]) {
          expect(outcome).toMatchObject({
            status: "unavailable",
            queries: [{ status: "error", code: "query-cost-exceeded" }],
            datasets: [],
          });
        }
        expect(
          await readPrivateCanvasMeteredScopedCard(mixed, env, {
            ...baseInput,
            config: {
              ...portfolio,
              defaults: { ...portfolio.defaults, scopePreference: "session" },
            },
            cardId: "custom-event",
          }),
        ).toMatchObject({
          status: "unavailable",
          queries: [
            { status: "error", code: "private_event_count_unfiltered_only" },
          ],
          datasets: [],
        });
        expect(physical() - measured).toBe(24);
        // The first warm-up already populated this exact window, so reuse
        // needs no new scoped fact allowance even after it is exhausted.
        expect(
          await readPrivateCanvasMeteredScopedCard(mixed, env, {
            ...baseInput,
            cardId: hybrid.id,
          }),
        ).toMatchObject({ status: "ok" });
        // A cold window cannot hide an independently authorized site-fixed
        // sibling, or synthesize a scoped zero when the quota is spent.
        expect(
          await readPrivateCanvasMeteredScopedCard(mixed, env, {
            ...baseInput,
            cardId: hybrid.id,
            timeRange: {
              ...timeRange,
              from: new Date(now - 60_345).toISOString(),
            },
          }),
        ).toMatchObject({
          status: "partial",
          queries: [
            { queryId: fixed.id, status: "ok" },
            {
              queryId: ordinary.queries[0]!.id,
              status: "error",
              code: "query-cost-exceeded",
            },
          ],
          datasets: [expect.objectContaining({ id: fixed.id })],
        });
      } finally {
        storeFixture.run(String(afterConvert[0]!.config_json), custom);
      }

      const beforeBlocked = facts();
      expect((await read(custom, "2")).status).toBe(422);
      expect((await read(custom, "3", {}, "owner")).status).toBe(404);
      for (const selection of [
        { filterDsl: 'event.source eq "internal"' },
        { scopePreference: "session" as const },
      ]) {
        const filtered = await read(custom, "3", selection);
        expect(filtered.status).toBe(200);
        expect(await filtered.json()).toMatchObject({
          data: {
            status: "unavailable",
            queries: [
              {
                status: "error",
                code: "private_event_count_unfiltered_only",
                path: "filter",
              },
            ],
            datasets: [],
            referenceDatasets: [],
          },
        });
      }
      db.exec(
        `UPDATE team_members SET site_ids_json='["a"]' WHERE user_id='limited'`,
      );
      expect((await read(system, "3")).status).toBe(404);
      expect(facts()).toBe(beforeBlocked);
      const restricted = await read(custom, "3");
      expect(await restricted.json()).toMatchObject({ data: scalar(2) });
      expect(facts() - beforeBlocked).toBe(2);
      const beforeEmpty = facts();
      db.exec(
        `UPDATE team_members SET site_ids_json='[]' WHERE user_id='limited'`,
      );
      const empty = await read(custom, "3");
      expect(empty.status).toBe(200);
      expect(await empty.json()).toMatchObject({
        data: {
          status: "ok",
          datasets: [{ id: "explore", rows: [] }],
          referenceDatasets: [],
        },
      });
      expect(facts()).toBe(beforeEmpty);
      expect(ids.map((id) => converted.get(id))).toEqual(afterConvert);
    } finally {
      db.close();
    }
  });

  it("leaves all-event rollup-compatible and wider Event queries in V2", async () => {
    const { db, env, trace } = fixture();
    try {
      seedTargetedEventFacts(db);
      const id = "00000000-0000-4000-8000-000000000015";
      const legacy = targetedEventConfig(undefined);
      const chosenHour = Math.floor(now / 3_600_000) - 48;
      db.prepare(
        "INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour) VALUES (1,?)",
      ).run(chosenHour);
      db.prepare(
        `INSERT INTO event_hourly_rollups(
        site_pk,event_name_id,hour_bucket,event_count,count_complete,input_cutoff_ms
      ) VALUES (1,12,?,41,1,?)`,
      ).run(chosenHour, now);
      db.prepare(
        `INSERT INTO dashboards(
        id,owner_user_id,team_id,visibility,name,config_json,config_version,revision
      ) VALUES (?,'owner','t','private','All events',?,2,1)`,
      ).run(id, JSON.stringify(legacy));
      const { path, params } = canvasSavedCardRequest(id, "card", {
        timeRange: {
          kind: "absolute",
          from: new Date(chosenHour * 3_600_000).toISOString(),
          to: new Date((chosenHour + 1) * 3_600_000).toISOString(),
          timeZone: "UTC",
        },
      });
      const run = (suffix: string, init?: RequestInit) =>
        handleDashboards(
          new Request("https://app.test" + path + suffix, init),
          env,
          { session: session("owner"), dashboardId: id },
        );
      const legacyRead = await run("?" + new URLSearchParams(params));
      expect(legacyRead.status).toBe(200);
      expect(await legacyRead.json()).toMatchObject({
        data: {
          status: "ok",
          datasets: [
            {
              totals: { events: { kind: "value", value: 41 } },
              metadata: { provenance: "rollup" },
            },
          ],
        },
      });
      const before = trace.preparedSql.length;
      expect(
        (
          await run("?configVersion=3&view=convert-source&cardId=card", {
            method: "PATCH",
            body: JSON.stringify({
              expectedRevision: 1,
              source: { type: "team", teamId: "t" },
            }),
          })
        ).status,
      ).toBe(400);
      expect(
        trace.preparedSql
          .slice(before)
          .some((sql) =>
            /\b(?:events|event_hourly_rollups|UPDATE)\b/i.test(sql),
          ),
      ).toBe(false);
      const base = targetedEventConfig(["custom:@purchase"]);
      const card = base.cards[0]!;
      const query = card.queries[0]!;
      if (query.kind !== "explore" || query.definition.source !== "event")
        throw new Error("invalid fixture");
      for (const different of [
        { ...query, context: { ...query.context, comparison: "off" } },
        { ...query, context: { ...query.context, comparison: "previous" } },
        {
          ...query,
          context: {
            ...query.context,
            filterDsl: 'event.source eq "internal"',
          },
        },
        {
          ...query,
          definition: {
            ...query.definition,
            grain: "visit",
            measures: [{ id: "events", operation: "count", entity: "visit" }],
          },
        },
        {
          ...query,
          definition: {
            ...query.definition,
            sort: { id: "events", direction: "desc" },
          },
        },
        {
          ...query,
          definition: {
            ...query.definition,
            dimensions: [
              { id: "eventkey", field: { kind: "event", field: "key" } },
            ],
          },
        },
        {
          ...query,
          definition: {
            ...query.definition,
            measures: [{ id: "events", operation: "count", entity: "visitor" }],
          },
        },
      ]) {
        const old = dashboardConfigV2Schema.parse({
          ...base,
          cards: [{ ...card, queries: [different] }],
        });
        expect(privateCanvasConversionCard(old)).toBeNull();
        expect(
          privateCanvasPreviewCardSchema.safeParse({
            ...card,
            queries: [{ ...different, source: { type: "team", teamId: "t" } }],
          }).success,
        ).toBe(false);
      }
      const scoped = {
        ...card,
        queries: [{ ...query, source: { type: "team", teamId: "t" } }],
      };
      expect(privateCanvasPreviewCardSchema.safeParse(scoped).success).toBe(
        true,
      );
      expect(
        dashboardConfigV2Schema.safeParse({ ...base, cards: [scoped] }).success,
      ).toBe(true);
      const request = await run("?configVersion=2&view=data&cardId=card", {
        method: "POST",
        body: JSON.stringify({ draftCard: scoped, timeRange }),
      });
      expect(request.status).toBe(400);
      // The card draft stays closed; the ordinary config preview reads it.
      const preview = await run("?configVersion=2&view=data&cardId=card", {
        method: "POST",
        body: JSON.stringify({
          config: { ...base, cards: [scoped] },
          timeRange,
        }),
      });
      expect(preview.status).toBe(200);
      expect(await preview.json()).toMatchObject({
        data: { status: "ok", queries: [{ status: "ok" }] },
      });
      expect(
        db
          .prepare("SELECT config_version,revision FROM dashboards WHERE id=?")
          .get(id),
      ).toEqual({
        config_version: 2,
        revision: 1,
      });
    } finally {
      db.close();
    }
  });
});

describe("Canvas private real Dashboard data authority", () => {
  it("pools real SQL facts across different card projections per dashboard request, never across selections or revoked access", async () => {
    const { db, env, trace } = fixture();
    try {
      db.exec("UPDATE visits SET pathname='/other' WHERE visit_id='a2'");
      const dashboardId = "00000000-0000-4000-8000-000000000004";
      const base = config("a").cards[0]!;
      const explore = base.queries[0]!;
      const metric = (datasetId: string) => ({
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId, fieldId: "views" }] },
      });
      const saved = dashboardConfigV2Schema.parse({
        version: 2,
        defaults: { comparison: { mode: "off" } },
        layout: {
          baseColumns: 6,
          items: [
            { cardId: "first", size: "cube" },
            { cardId: "second", size: "cube" },
            { cardId: "other", size: "cube" },
          ],
        },
        cards: [
          {
            id: "first",
            queries: [explore],
            transforms: [],
            visualization: metric(explore.id),
          },
          {
            id: "second",
            queries: [{ ...explore, id: "local-query" }],
            transforms: [
              {
                id: "trimmed",
                kind: "filter",
                inputs: ["local-query"],
                params: {
                  mode: "all",
                  predicates: [{ fieldId: "views", operator: "ge", value: 1 }],
                },
              },
            ],
            visualization: metric("trimmed"),
          },
          {
            id: "other",
            queries: [{ ...explore, source: { type: "site", siteId: "b" } }],
            transforms: [],
            visualization: metric(explore.id),
          },
        ],
      });
      db.prepare(
        "INSERT INTO dashboards (id,owner_user_id,team_id,visibility,name,config_json,config_version) VALUES (?,'owner','t','team','Batch fixture',?,2)",
      ).run(dashboardId, JSON.stringify(saved));
      const run = (path: string, who = "limited", method = "GET") =>
        handleDashboards(
          new Request("https://app.test" + path, { method }),
          env,
          {
            session: session(who),
            dashboardId,
          },
        );
      const absolute = {
        timeRange: { ...timeRange, kind: "absolute" as const },
      };
      const single = canvasSavedCardRequest(dashboardId, "first", absolute);
      const factReads = () =>
        trace.preparedSql.filter((statement) =>
          /\bFROM\s+"?visits\b/i.test(statement),
        ).length;
      const before = factReads();
      const response = await run(
        single.path + "?" + new URLSearchParams(single.params),
      );
      expect(response.status).toBe(200);
      const one = factReads() - before;
      expect(one).toBeGreaterThan(0);
      const ids = ["first", "second", "other", "missing"] as const;
      const batchPath = canvasSavedCardBatchRequest(dashboardId, ids, absolute);
      const body = await (await run(batchPath)).json();
      expect(body).toMatchObject({
        cards: [
          {
            cardId: "first",
            data: { status: "ok", datasets: [{ id: "explore" }] },
          },
          {
            cardId: "second",
            data: {
              status: "ok",
              datasets: [{ id: "local-query" }, { id: "trimmed" }],
            },
          },
          {
            cardId: "other",
            data: { status: "unavailable", queriesExecuted: 0, datasets: [] },
          },
          {
            cardId: "missing",
            error: { status: 404, code: "dashboard_not_found" },
          },
        ],
      });
      const firstViews = (value: unknown) =>
        expect.objectContaining({
          cards: expect.arrayContaining([
            expect.objectContaining({
              cardId: "first",
              data: expect.objectContaining({
                datasets: expect.arrayContaining([
                  expect.objectContaining({
                    id: "explore",
                    totals: { views: { kind: "value", value } },
                  }),
                ]),
              }),
            }),
          ]),
        });
      expect(body).toEqual(firstViews(3));
      expect(factReads() - before).toBe(one * 2); // one baseline and one batched fact execution
      const refreshed = await (await run(batchPath)).json();
      expect(refreshed).toEqual(firstViews(3));
      expect(factReads() - before).toBe(one * 3);
      const window = canvasSavedCardBatchRequest(dashboardId, ids, {
        ...absolute,
        timeRange: {
          ...absolute.timeRange,
          from: new Date(now - 1001).toISOString(),
        },
      });
      const moved = await (await run(window)).json();
      expect(moved).toEqual(firstViews(2));
      const filtered = await (
        await run(
          canvasSavedCardBatchRequest(dashboardId, ids, {
            ...absolute,
            filterDsl: 'page.path eq "/a"',
          }),
        )
      ).json();
      expect(filtered).toEqual(firstViews(2));
      expect(factReads() - before).toBe(one * 5);
      const authorized = factReads();
      expect((await run(batchPath, "outside")).status).toBe(404);
      expect((await run(batchPath, "limited", "POST")).status).toBe(400);
      expect((await run(batchPath + "&cardId=first")).status).toBe(400);
      db.exec(
        `UPDATE team_members SET site_ids_json='["b"]' WHERE team_id='t' AND user_id='limited'`,
      );
      const revoked = await (
        await run(
          canvasSavedCardBatchRequest(
            dashboardId,
            ["first", "second"],
            absolute,
          ),
        )
      ).json();
      expect(revoked).toMatchObject({
        cards: [
          {
            cardId: "first",
            data: { status: "unavailable", queriesExecuted: 0, datasets: [] },
          },
          {
            cardId: "second",
            data: { status: "unavailable", queriesExecuted: 0, datasets: [] },
          },
        ],
      });
      expect(factReads()).toBe(authorized);
    } finally {
      db.close();
    }
  });

  it("streams the same authorized batch as NDJSON on request, sharing facts exactly like the JSON batch", async () => {
    const { db, env, trace } = fixture();
    try {
      const dashboardId = "00000000-0000-4000-8000-000000000005";
      const explore = config("a").cards[0]!.queries[0]!;
      const metric = {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: explore.id, fieldId: "views" }] },
      };
      const saved = dashboardConfigV2Schema.parse({
        version: 2,
        defaults: { comparison: { mode: "off" } },
        layout: {
          baseColumns: 6,
          items: [
            { cardId: "first", size: "cube" },
            { cardId: "second", size: "cube" },
          ],
        },
        cards: ["first", "second"].map((id) => ({
          id,
          queries: [explore],
          transforms: [],
          visualization: metric,
        })),
      });
      db.prepare(
        "INSERT INTO dashboards (id,owner_user_id,team_id,visibility,name,config_json,config_version) VALUES (?,'owner','t','team','Stream fixture',?,2)",
      ).run(dashboardId, JSON.stringify(saved));
      const path = canvasSavedCardBatchRequest(
        dashboardId,
        ["first", "second", "missing"],
        { timeRange: { ...timeRange, kind: "absolute" } },
      );
      const run = (accept: string) =>
        handleDashboards(
          new Request("https://app.test" + path, { headers: { accept } }),
          env,
          { session: session("limited"), dashboardId },
        );
      const factReads = () =>
        trace.preparedSql.filter((statement) =>
          /\bFROM\s+"?visits\b/i.test(statement),
        ).length;
      let before = factReads();
      const plain = await run("application/json");
      expect(plain.headers.get("content-type")).toContain("application/json");
      const expected = [
        { cardId: "first", data: { status: "ok" } },
        { cardId: "second", data: { status: "ok" } },
        {
          cardId: "missing",
          error: { status: 404, code: "dashboard_not_found" },
        },
      ];
      expect(await plain.json()).toMatchObject({ cards: expected });
      const jsonReads = factReads() - before;
      expect(jsonReads).toBeGreaterThan(0);

      before = factReads();
      const streamed = await run("application/x-ndjson, application/json");
      expect(streamed.status).toBe(200);
      expect(streamed.headers.get("content-type")).toBe(
        "application/x-ndjson; charset=utf-8",
      );
      expect(streamed.headers.get("cache-control")).toBe("no-store");
      const lines = (await streamed.text())
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.at(-1)).toEqual({ done: true });
      const byId = (
        items: readonly Record<string, unknown>[],
      ): Record<string, unknown>[] =>
        [...items].sort((a, b) =>
          String(a.cardId).localeCompare(String(b.cardId)),
        );
      expect(byId(lines.slice(0, -1))).toMatchObject(byId(expected));
      // One request-scoped scheduler: the shared fact executes once per wave.
      expect(factReads() - before).toBe(jsonReads);
      // Authorization is unchanged: the stream never starts for an outsider.
      const outside = await handleDashboards(
        new Request("https://app.test" + path, {
          headers: { accept: "application/x-ndjson" },
        }),
        env,
        { session: session("outside"), dashboardId },
      );
      expect(outside.status).toBe(404);
      expect(outside.headers.get("content-type")).toContain("application/json");
    } finally {
      db.close();
    }
  });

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

  it("preflights the entire explicit set and isolates cached facts by report window", async () => {
    const { db, env, trace } = fixture();
    try {
      const request = () =>
        new Request("https://app.test/api/private/dashboards/authorised");
      const factReads = () =>
        trace.preparedSql.filter((statement) =>
          /\b(?:visits|visit_hourly_rollups|visit_hourly_aggregation_state|event_hourly_rollups|event_hourly_aggregation_state)\b/i.test(
            statement,
          ),
        ).length;
      const run = (
        req: Request,
        siteIds: string[],
        scheduler?: ReturnType<typeof createCanvasRequestScheduler>,
        window = timeRange,
      ) => {
        const chosen = sourceCardConfig({ type: "sites", siteIds });
        return readPrivateCanvasCardData(req, env, {
          session: session("limited"),
          dashboardTeamId: "t",
          config: chosen,
          card: chosen.cards[0]!,
          nowMs: now,
          timeRange: window,
          scheduler,
        });
      };
      const denied = await run(request(), ["a", "b"]);
      expect(denied).toMatchObject({
        status: "unavailable",
        queriesExecuted: 0,
        queries: [{ status: "error", code: "capability-denied" }],
      });
      expect(factReads()).toBe(0);

      db.exec(
        `UPDATE team_members SET site_ids_json='["a","b"]' WHERE user_id='limited'`,
      );
      const sharedRequest = request();
      const scheduler = createCanvasRequestScheduler({ retainSettled: true });
      const first = await run(sharedRequest, ["b", "a"], scheduler);
      expect(first).toMatchObject({ status: "ok" });
      expect(first.datasets[0]?.totals?.value).toEqual({
        kind: "value",
        value: 4,
      });
      const single = factReads();
      expect(single).toBeGreaterThan(0);

      const reordered = await run(sharedRequest, ["a", "b"], scheduler);
      expect(reordered.datasets[0]?.totals?.value).toEqual({
        kind: "value",
        value: 4,
      });
      expect(factReads()).toBe(single);

      const reference = await run(sharedRequest, ["a", "b"], scheduler, {
        ...timeRange,
        from: new Date(now - 120_000).toISOString(),
        to: new Date(now - 1_001).toISOString(),
      });
      expect(reference.datasets[0]?.totals?.value).toEqual({
        kind: "value",
        value: 1,
      });
      const compared = factReads();
      expect(compared).toBeGreaterThan(single);

      db.exec(
        `UPDATE team_members SET site_ids_json='["a"]' WHERE user_id='limited'`,
      );
      const revoked = await run(request(), ["a", "b"], scheduler);
      expect(revoked).toMatchObject({
        status: "unavailable",
        queriesExecuted: 0,
        queries: [{ status: "error", code: "capability-denied" }],
      });
      expect(factReads()).toBe(compared);
    } finally {
      db.close();
    }
  });

  it("distinguishes a whole team, a restricted or empty member set, and a denied team", async () => {
    const { db, env, trace } = fixture();
    try {
      const chosen = sourceCardConfig({ type: "team", teamId: "t" });
      const run = (userId: string) =>
        readPrivateCanvasCardData(
          new Request("https://app.test/api/private/dashboards/authorised"),
          env,
          {
            session: session(userId),
            dashboardTeamId: "t",
            config: chosen,
            card: chosen.cards[0]!,
            nowMs: now,
            timeRange,
          },
        );
      const whole = await run("owner");
      expect(whole).toMatchObject({ status: "ok", queriesExecuted: 1 });
      expect(whole.datasets[0]?.totals?.value).toEqual({
        kind: "value",
        value: 4,
      });
      const limited = await run("limited");
      expect(limited).toMatchObject({ status: "ok", queriesExecuted: 1 });
      expect(limited.datasets[0]?.totals?.value).toEqual({
        kind: "value",
        value: 3,
      });

      const factReads = trace.preparedSql.filter((statement) =>
        /\bvisits\b/i.test(statement),
      ).length;
      expect(factReads).toBeGreaterThan(0);
      db.exec(
        `UPDATE team_members SET site_ids_json='[]' WHERE user_id='limited'`,
      );
      const empty = await run("limited");
      expect(empty).toMatchObject({ status: "ok", queriesExecuted: 1 });
      expect(empty.datasets[0]?.totals?.value).toEqual({
        kind: "value",
        value: 0,
      });
      const denied = await run("outside");
      expect(denied).toMatchObject({
        status: "unavailable",
        queriesExecuted: 0,
      });
      expect(
        trace.preparedSql.filter((statement) => /\bvisits\b/i.test(statement)),
      ).toHaveLength(factReads);
    } finally {
      db.close();
    }
  });

  it("reads nothing for a dashboard without a team or a card it does not hold", async () => {
    const { db, env, trace } = fixture();
    try {
      const base = config("a");
      const stored = privateScopedDashboardConfigSchema.parse({
        ...base,
        version: 3,
        cards: [
          ...base.cards,
          buildPrivateCanvasVisitCard("team", "", {
            type: "team",
            teamId: "t",
          }),
        ],
        layout: {
          ...base.layout,
          items: [...base.layout.items, { cardId: "team", size: "cube" }],
        },
      });
      const request = () =>
        new Request("https://app.test/", { method: "POST" });
      const input = (dashboardTeamId: string | null, cardId: string) => ({
        session: session("owner"),
        dashboardTeamId,
        config: stored,
        cardId,
        nowMs: now,
        timeRange,
      });
      for (const [team, id] of [
        [null, "card"],
        ["t", "other"],
      ] as const) {
        const target = input(team, id);
        await expect(
          readPrivateCanvasPairedDemandProof(request(), env, target),
        ).resolves.toEqual({ ok: false, code: "demand_pair_unavailable" });
        await expect(
          readPrivateCanvasVisitAlignmentProof(request(), env, target),
        ).resolves.toEqual({ ok: false, code: "scoped_alignment_unavailable" });
        await expect(
          readPrivateCanvasMeteredScopedCard(request(), env, target),
        ).resolves.toBeNull();
      }
      // This card reads one site directly, not a set of sites.
      await expect(
        readPrivateCanvasMeteredScopedCard(request(), env, input("t", "card")),
      ).resolves.toBeNull();
      for (const cardIds of [["card"], ["card", "card", "other"]])
        await expect(
          readPrivateCanvasFusedVisitMetricDemandProof(request(), env, {
            ...input("t", "card"),
            cardIds,
          }),
        ).resolves.toEqual({ ok: false, code: "visit_fusion_incompatible" });
      expect(trace.preparedSql).toEqual([]);
    } finally {
      db.close();
    }
  });
  it("runs a scoped Visit only for the explicitly enabled private preview and exact authorized site set", async () => {
    const { db, env, trace } = fixture();
    try {
      const chosen = config("a");
      const card = chosen.cards[0]!;
      const query = card.queries[0]!;
      if (query.kind !== "explore") throw new Error("invalid fixture");
      const run = (
        source: CanvasScopedExploreSource,
        actor: EdgeSessionClaims,
        dashboardTeamId: string | null,
        enabled = true,
      ) =>
        readPrivateCanvasCardData(
          new Request("https://app.test/api/private/dashboards/authorised", {
            method: "POST",
          }),
          env,
          {
            session: actor,
            dashboardTeamId,
            config: chosen,
            card: privateCanvasPreviewCardSchema.parse({
              ...card,
              queries: [{ ...query, source }],
              visualization: {
                mode: "preset",
                presetId: "metric",
                presetVersion: 1,
                bindings: {
                  value: [{ datasetId: query.id, fieldId: "views" }],
                },
              },
            }),
            ...(enabled ? { allowScopedExplore: true } : {}),
            nowMs: now,
            timeRange,
          },
        );
      const facts = () =>
        trace.preparedSql.filter((statement) =>
          /\b(?:visits|events|visit_hourly_rollups|visit_hourly_aggregation_state|event_hourly_rollups|event_hourly_aggregation_state)\b/i.test(
            statement,
          ),
        ).length;
      const chosenSites = { type: "sites" as const, siteIds: ["b", "a"] };
      const owner = session("owner");
      for (const blocked of [
        await run(chosenSites, owner, "t", false),
        await run(chosenSites, session("limited"), "t"),
        await run(chosenSites, session("limited"), null),
        // One set never joins sites of two teams, not even for an admin.
        await run(
          { type: "sites", siteIds: ["a", "c"] },
          { ...owner, systemRole: "admin" },
          "t",
        ),
        await run(
          { type: "sites", siteIds: ["a", "c"] },
          { ...owner, systemRole: "admin" },
          null,
        ),
      ]) {
        expect(blocked).toMatchObject({
          status: "unavailable",
          queriesExecuted: 0,
          datasets: [],
        });
      }
      expect(facts()).toBe(0);

      // A personal dashboard resolves the set to its one team.
      for (const dashboardTeam of ["t", null]) {
        const selected = await run(chosenSites, owner, dashboardTeam);
        expect(selected).toMatchObject({ status: "ok", queriesExecuted: 1 });
        expect(selected.datasets[0]?.totals?.views).toEqual({
          kind: "value",
          value: 4,
        });
      }
      const team = { type: "team" as const, teamId: "t" };
      const restricted = await run(team, session("limited"), "t");
      expect(restricted).toMatchObject({ status: "ok", queriesExecuted: 1 });
      expect(restricted.datasets[0]?.totals?.views).toEqual({
        kind: "value",
        value: 3,
      });

      const beforeEmpty = facts();
      expect(beforeEmpty).toBeGreaterThan(0);
      db.exec(
        `UPDATE team_members SET site_ids_json='[]' WHERE user_id='limited'`,
      );
      const empty = await run(team, session("limited"), "t");
      expect(empty).toMatchObject({
        status: "ok",
        queriesExecuted: 1,
        datasets: [{ columns: [{ id: "views" }], rows: [] }],
      });
      expect(facts()).toBe(beforeEmpty);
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
  it("reads converted V1 category and geo cards privately without widening REST/MCP dimensions", async () => {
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
              categoryShare: { basis: "all-views", denominator: 1 },
            },
          },
        ],
      });
      const map = await readPrivateCanvasCardData(request, env, {
        ...auth,
        card: config.cards[1]!,
      });
      expect(map).toMatchObject({ status: "ok", queriesExecuted: 1 });
      expect(map.datasets[0]?.rows.length).toBeGreaterThan(0);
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
