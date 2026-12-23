// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { datasetValue } from "@/lib/analytics/dataset";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { parseCanvasFactBrushSelection } from "@/lib/custom-dashboards/query/canvas-fact-brush";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import { readPrivateCanvasCardData } from "@/lib/custom-dashboards/server/canvas-private";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { executeDemoBrowserQuery } from "@/lib/demo/runtime/browser-query";
import type { Env } from "@/lib/edge/types";

const lo = "2026-12-10T16:00:00.000Z";
const hi = "2026-12-16T16:00:00.000Z";
const text = `time(EVENT) gte "${lo}" AND time(EVENT) lt "${hi}"`;
const route = "/api/private/dashboards/00000000-0000-4000-8000-00000000c002";
type Cell = { readonly kind: string; readonly value?: unknown };
type Probe = {
  data: {
    status: string;
    datasets: {
      rows: { values: Record<string, Cell> }[];
      metadata: { window: unknown };
    }[];
  };
};

describe("private Canvas row-local temporal selection without report rebasing", () => {
  it("keeps ordinary filters intact and rejects every non-canonical attempt", () => {
    expect(parseBindingFilter(text)).toBeNull();
    expect(
      parseCanvasFactBrushSelection(`page.path eq "/?q=and" AND (${text})`),
    ).toEqual({
      filterDsl: 'page.path eq "/?q=and"',
      factBrush: {
        source: "event",
        fromMs: Date.parse(lo),
        toMs: Date.parse(hi),
      },
    });
    expect(
      parseCanvasFactBrushSelection("time(first(EVENT)) gte @now-14d"),
    ).toEqual({
      filterDsl: "time(first(EVENT)) gte @now-14d",
    });
    for (const invalid of [
      "time(EVENT) exists",
      `NOT (${text})`,
      `page.path eq "/good" OR (${text})`,
      `time(PAGE) gte "${lo}" AND time(EVENT) lt "${hi}"`,
      `time(EVENT) gte "${hi}" AND time(EVENT) lt "${lo}"`,
      `time(EVENT) gte "${lo}"`,
      `time(EVENT) lte "${lo}" AND time(EVENT) lt "${hi}"`,
      `time(EVENT) gte "${lo}" AND time(EVENT) lt "${hi}" AND time(EVENT) gte "${lo}"`,
    ])
      expect(parseCanvasFactBrushSelection(invalid), invalid).toBeNull();
  });

  it("runs exact captured native Brush DSL via the saved Demo Worker without mutating the dashboard", async () => {
    const nowMs = Date.parse("2026-12-16T21:08:00.000Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(nowMs);
    try {
      const before = await executeDemoBrowserQuery(route + "?configVersion=2");
      const request = (filterDsl: string) =>
        executeDemoBrowserQuery(
          route +
            "?" +
            new URLSearchParams({
              view: "data",
              cardId: "area",
              interval: "day",
              filterDsl,
              comparison: "off",
              timeRange: JSON.stringify({
                kind: "absolute",
                from: "2026-12-09T16:00:00.000Z",
                to: "2026-12-16T21:07:59.999Z",
                timeZone: "Asia/Shanghai",
              }),
            }),
        );
      const all = await request("");
      const brushed = await request(text);
      expect(all.status).toBe(200);
      expect(brushed.status).toBe(200);
      const base = (all.payload as Probe).data.datasets[0]!;
      const current = (brushed.payload as Probe).data.datasets[0]!;
      expect((brushed.payload as Probe).data.status).toBe("ok");
      expect(current.metadata.window).toEqual(base.metadata.window);
      const wanted = base.rows.filter(
        ({ values }) =>
          Number(values.time?.value) >= Date.parse(lo) &&
          Number(values.time?.value) < Date.parse(hi),
      );
      expect(wanted.length).toBeGreaterThan(1);
      expect(wanted.length).toBeLessThan(base.rows.length);
      expect(current.rows).toEqual(wanted);
      expect((await request(`NOT (${text})`)).status).toBe(400);
      expect(await executeDemoBrowserQuery(route + "?configVersion=2")).toEqual(
        before,
      );
    } finally {
      clock.mockRestore();
    }
  });

  it("joins authentic SQLite Event only by occurrence time, Visit only by start, and classifies bounce in the whole report", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      db.exec(`INSERT INTO users(id,email,username,system_role) VALUES ('u','u@example.test','u','user');
        INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','T','t','u');
        INSERT INTO sites(id,team_id,name,domain,created_at) VALUES('p','t','P','p.test',0);
        INSERT INTO site_identities(site_pk,site_id) VALUES (1,'p');
        INSERT INTO event_names(id,site_pk,name) VALUES(101,1,'marker');`);
      const nowMs = Date.parse("2026-12-16T16:00:00Z");
      const start = nowMs - 30 * 60_000;
      const lower = start + 10_000,
        upper = start + 20_000;
      const visit = db.prepare(`INSERT INTO visits
        (site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,duration_ms,device_type,status,last_activity_at,hostname)
        VALUES(1,'p',?1,'s','v','/a',?2,100,'desktop','complete',?2,'p.test')`);
      visit.run("before", lower - 1);
      visit.run("within", lower);
      visit.run("previous-window", start - 1000);
      const event = db.prepare(`INSERT INTO events
        (site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,node_count,payload_bytes)
        VALUES(1,?1,101,?2,?2,'browser','before',1,2)`);
      event.run("select-at-lower-bound", lower);
      event.run("reject-at-exclusive-upper", upper);
      db.prepare(
        `INSERT INTO events
        (site_pk,event_id,event_name_id,occurred_at,received_at,source,node_count,payload_bytes)
        VALUES(1,'prior-event',101,?1,?1,'server',1,2)`,
      ).run(start - 1);
      const config = dashboardConfigV2Schema.parse({
        version: 2,
        defaults: { comparison: { mode: "previous" } },
        layout: {
          baseColumns: 6,
          items: [{ cardId: "card", size: "bigCube" }],
        },
        cards: [
          {
            id: "card",
            queries: [
              {
                kind: "explore",
                id: "visits",
                source: { type: "site", siteId: "p" },
                context: { filterMode: "inherit" },
                definition: {
                  source: "visit",
                  measures: [
                    { id: "views", operation: "metric", metric: "views" },
                    { id: "bounces", operation: "metric", metric: "bounces" },
                  ],
                },
              },
              {
                kind: "explore",
                id: "events",
                source: { type: "site", siteId: "p" },
                context: { filterMode: "inherit" },
                definition: {
                  source: "event",
                  measures: [
                    { id: "events", operation: "count", entity: "event" },
                  ],
                },
              },
              {
                kind: "explore",
                id: "independent",
                source: { type: "site", siteId: "p" },
                context: { filterMode: "independent", comparison: "off" },
                definition: {
                  source: "visit",
                  measures: [
                    { id: "views", operation: "metric", metric: "views" },
                  ],
                },
              },
            ],
            transforms: [],
            visualization: {
              mode: "preset",
              presetId: "metric-list",
              presetVersion: 1,
              bindings: {},
            },
          },
        ],
      });
      const env = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "local-canvas-brush-test",
      } as Env;
      const read = (source: "visit" | "event") =>
        readPrivateCanvasCardData(
          new Request("https://app.test/api/private/dashboards/d"),
          env,
          {
            config,
            card: config.cards[0]!,
            dashboardTeamId: "t",
            session: {
              userId: "u",
              username: "u",
              displayName: "U",
              systemRole: "user",
              exp: 9_999_999_999,
            },
            timeRange: {
              kind: "absolute",
              from: new Date(start).toISOString(),
              to: new Date(nowMs).toISOString(),
              timeZone: "UTC",
            },
            nowMs,
            factBrush: { source, fromMs: lower, toMs: upper },
          },
        );
      const v = await read("visit");
      const e = await read("event");
      const field = (datasets: typeof v.datasets, id: string, column: string) =>
        datasets.find((item) => item.id === id)?.totals?.[column];
      expect(v.status).toBe("ok");
      expect(e.status).toBe("ok");
      expect(field(v.datasets, "visits", "views")).toEqual(datasetValue(1));
      expect(field(v.datasets, "visits", "bounces")).toEqual(datasetValue(0));
      expect(field(v.datasets, "events", "events")).toEqual(datasetValue(2));
      expect(field(v.datasets, "independent", "views")).toEqual(
        datasetValue(2),
      );
      expect(
        e.datasets.find((item) => item.id === "events")?.metadata.window,
      ).toMatchObject({ fromMs: start, toMs: nowMs });
      expect(field(e.datasets, "events", "events")).toEqual(datasetValue(1));
      expect(field(e.datasets, "visits", "views")).toEqual(datasetValue(2));
      expect(
        e.referenceDatasets.find((item) => item.id === "events")?.rows[0]
          ?.values.events,
      ).toEqual(datasetValue(1));
    } finally {
      db.close();
    }
  });
});
