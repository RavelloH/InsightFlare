import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  buildDomainDiscoverySqlPredicate,
  buildUtmMediumSqlPredicate,
} from "@/lib/analytics/traffic-channel-rules";
import {
  buildTrafficChannelCaseSql,
  queryChannelsFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/channels";
import { sessionEntryRollupSql } from "@/lib/edge/analytics/providers/d1/internal/core-dimensions";
import { compileFilterDocument } from "@/lib/edge/analytics/providers/d1/internal/filter-compiler";
import {
  analyticsFilterRegistry,
  normalizeFilterDocument,
} from "@/lib/filter-contract";

describe("channel aggregate query", () => {
  it("attributes filtered observations to the earliest site session visit, preserving visitor identities", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        CREATE TABLE visits (
          site_pk INTEGER, session_id TEXT, visitor_id TEXT, started_at INTEGER,
          pathname TEXT, referrer_host TEXT, referrer_url TEXT,
          utm_source TEXT DEFAULT '', utm_medium TEXT DEFAULT '', utm_campaign TEXT DEFAULT '',
          utm_term TEXT DEFAULT '', utm_content TEXT DEFAULT ''
        );
        CREATE INDEX entry_idx ON visits(site_pk, session_id, started_at);
        INSERT INTO visits(site_pk,session_id,visitor_id,started_at,pathname,referrer_host,referrer_url,utm_medium)
        VALUES
          (1,'s','a',1,'/landing','google.com','https://google.com/',''),
          (1,'s','a',1,'/tie','other.example','https://other.example/',''),
          (1,'s','a',12,'/inside','','',''),
          (1,'s','b',13,'/inside','','',''),
          (1,'direct','c',2,'/landing','','',''),
          (1,'direct','c',14,'/inside','github.com','https://github.com/',''),
          (1,'tagged','d',3,'/landing','','','email'),
          (1,'tagged','d',15,'/inside','','',''),
          (1,'','e',16,'/inside','github.com','https://github.com/',''),
          (1,'','e',17,'/inside','','',''),
          (2,'s','z',0,'/landing','foreign.example','https://foreign.example/','');
      `);
      const source =
        "(SELECT * FROM visits WHERE site_pk = 1 AND started_at >= 10 AND pathname = '/inside')";
      expect(
        db.prepare(sessionEntryRollupSql(source, "referrer_host")).all(),
      ).toEqual([
        { value: "", views: 3, sessions: 2, visitors: 3 },
        { value: "github.com", views: 1, sessions: 0, visitors: 1 },
        { value: "google.com", views: 2, sessions: 1, visitors: 2 },
      ]);
      expect(
        db.prepare(sessionEntryRollupSql(source, "referrer_url")).all(),
      ).toEqual([
        { value: "", views: 3, sessions: 2, visitors: 3 },
        { value: "https://github.com/", views: 1, sessions: 0, visitors: 1 },
        { value: "https://google.com/", views: 2, sessions: 1, visitors: 2 },
      ]);
      const channels = db
        .prepare(sessionEntryRollupSql(source, buildTrafficChannelCaseSql()))
        .all();
      expect(channels).toEqual(
        expect.arrayContaining([
          { value: "organic_search", views: 2, sessions: 1, visitors: 2 },
          { value: "email", views: 1, sessions: 1, visitors: 1 },
          { value: "direct", views: 2, sessions: 1, visitors: 2 },
          { value: "referral", views: 1, sessions: 0, visitors: 1 },
        ]),
      );
      const filter = compileFilterDocument(
        normalizeFilterDocument(
          {
            version: 1,
            root: {
              kind: "condition",
              target: { kind: "field", field: "referrer.domain" },
              operator: "eq",
              value: "google.com",
            },
          },
          analyticsFilterRegistry,
        ),
        { alias: "v", sessionAttribution: true },
      );
      expect(
        db
          .prepare(
            `SELECT visitor_id FROM ${source} v ${filter.clause} ORDER BY visitor_id`,
          )
          .all(...filter.bindings),
      ).toEqual([{ visitor_id: "a" }, { visitor_id: "b" }]);
    } finally {
      db.close();
    }
  });

  it("classifies discovery before tagged and referral traffic using shared SQL", () => {
    const sql = buildTrafficChannelCaseSql();
    const organic = buildDomainDiscoverySqlPredicate("organic_search");
    const social = buildDomainDiscoverySqlPredicate("social");
    const paidSearch = buildUtmMediumSqlPredicate("paid_search");

    expect(sql.indexOf(organic)).toBeGreaterThanOrEqual(0);
    expect(sql.indexOf(social)).toBeGreaterThan(sql.indexOf(organic));
    expect(sql.indexOf(paidSearch)).toBeGreaterThan(sql.indexOf(social));
    expect(sql).toContain("THEN 'campaign'");
    expect(sql).toContain("THEN 'referral'");
    expect(sql).toContain("THEN 'direct'");
  });

  it("uses visit_source/filter bindings and stable metric ordering", async () => {
    const all = vi.fn().mockResolvedValue({
      results: [
        { channel: "organic_search", views: 5, sessions: 3, visitors: 2 },
      ],
      meta: {},
    });
    const bind = vi.fn(() => ({ all }));
    const prepare = vi.fn(() => ({ bind }));
    const env = { DB: { prepare } } as never;

    await expect(
      queryChannelsFromD1(
        env,
        "site-1",
        { startMs: 10, endExclusiveMs: 20, nowMs: 20, timeZone: "UTC" },
        { version: 1, root: null },
        20,
      ),
    ).resolves.toEqual([
      { channel: "organic_search", views: 5, sessions: 3, visitors: 2 },
    ]);

    const sql = String((prepare.mock.calls as unknown[][])[0]?.[0]);
    expect(sql).toContain("FROM visits");
    expect(sql).toContain("filtered_visits");
    expect(sql).toContain("count(DISTINCT CASE WHEN session_id");
    expect(sql).toContain("count(DISTINCT CASE WHEN visitor_id");
    expect(sql).toContain("ORDER BY views DESC, sessions DESC, channel ASC");
    expect(bind).toHaveBeenCalledWith("site-1", 10, 20, 20);
  });
});
