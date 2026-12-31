import type { DatabaseSync } from "node:sqlite";

import { readPlugins } from "@insightflare/sdk-config/plugin-settings";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { describe, expect, it } from "vitest";

import { openPresetDatabase } from "@/lib/custom-dashboards/presets/__tests__/real-data";
import { getOfficialAnalysis } from "@/lib/custom-dashboards/presets/official-analyses";
import { readOfficialAnalysisStatus } from "@/lib/custom-dashboards/server/official-analysis-status";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import type { Env } from "@/lib/edge/types";

const SITE = "site-a";
const HOUR_MS = 3_600_000;
const search = getOfficialAnalysis("site-search")!;
const links = getOfficialAnalysis("links")!;
const commerce = getOfficialAnalysis("commerce")!;

function settings(...selected: readonly TrackerFeature[]) {
  const plugins = readPlugins({});
  for (const key of selected) plugins[key].enabled = true;
  return JSON.stringify({ siteDomain: "a.test", plugins });
}

function useSettings(env: Env, read: () => Promise<string | null>) {
  return { ...env, SITE_SETTINGS_KV: { get: read } } as unknown as Env;
}

function event(db: DatabaseSync, eventNameId: number, at: number, sitePk = 1) {
  const trusted = eventNameId === -1;
  const props = trusted
    ? { orderId: "test", amountMinor: 10_000, currency: "USD" }
    : {};
  const json = JSON.stringify(props);
  db.prepare(
    `INSERT INTO events(event_id,site_pk,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
      VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(
    [eventNameId, at, sitePk].join("-"),
    sitePk,
    eventNameId,
    at,
    at,
    trusted ? "server" : "browser",
    json,
    Object.keys(props).length + 1,
    json.length,
  );
}

describe("official analysis status", () => {
  it("distinguishes inactive, enabled and partial selection from retained history", async () => {
    const { db, env } = openPresetDatabase();
    try {
      let config = settings();
      let reads = 0;
      const configured = useSettings(env, async () => {
        reads++;
        return config;
      });
      await expect(
        readOfficialAnalysisStatus(configured, SITE, search),
      ).resolves.toEqual({
        collection: "off",
        history: "absent",
      });
      config = settings("siteSearch");
      await expect(
        readOfficialAnalysisStatus(configured, SITE, search),
      ).resolves.toEqual({
        collection: "on",
        history: "absent",
      });
      config = settings();
      event(db, -115, 50);
      event(db, -115, 70);
      await expect(
        readOfficialAnalysisStatus(configured, SITE, search),
      ).resolves.toEqual({
        collection: "off",
        history: "present",
        latest: { atMs: 70, precision: "event" },
      });
      config = settings("outbound");
      await expect(
        readOfficialAnalysisStatus(configured, SITE, links),
      ).resolves.toEqual({
        collection: "partial",
        history: "absent",
      });
      expect(reads).toBe(4);
    } finally {
      db.close();
    }
  });

  it("bounds history to indexed tenant and exact event ID lookups in one statement", async () => {
    const { db, env } = openPresetDatabase();
    try {
      db.exec(`INSERT INTO event_names(id,site_pk,name) VALUES
        (21,1,'#site_search'),(22,1,'purchase'),(23,2,'purchase')`);
      event(db, -115, 3_000, 2);
      event(db, 21, 4_000);
      event(db, -1, 5_000);
      event(db, 22, 6_000);
      event(db, 23, 7_000, 2);
      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
      const withTrace = {
        ...useSettings(env, async () => null),
        DB: createSqliteD1Database(db, trace),
      };
      await expect(
        readOfficialAnalysisStatus(withTrace, SITE, search),
      ).resolves.toEqual({
        collection: "unknown",
        history: "absent",
      });
      await expect(
        readOfficialAnalysisStatus(withTrace, SITE, commerce),
      ).resolves.toEqual({
        collection: "unknown",
        history: "present",
        latest: { atMs: 6_000, precision: "event" },
      });
      expect(trace.preparedSql).toHaveLength(2);
      expect(trace.bindings).toHaveLength(2);
      for (let i = 0; i < trace.preparedSql.length; i++) {
        const plan = db
          .prepare("EXPLAIN QUERY PLAN " + trace.preparedSql[i])
          .all(...trace.bindings[i]!)
          .map((row) => String(row.detail));
        expect(
          plan.some((part) => part.includes("idx_events_site_name_time")),
        ).toBe(true);
        expect(
          plan.some((part) =>
            part.startsWith("SEARCH latest USING PRIMARY KEY"),
          ),
        ).toBe(true);
        expect(
          plan.some((part) => /^SCAN (event|latest|rollup|name)\b/.test(part)),
        ).toBe(false);
      }
    } finally {
      db.close();
    }
  });

  it("uses trustworthy retained rollups and keeps dirty or unreadable coverage unknown", async () => {
    const { db, env } = openPresetDatabase();
    try {
      const configured = useSettings(env, async () => {
        throw new Error("KV unavailable");
      });
      db.exec(`INSERT INTO event_hourly_rollups(
        site_pk,event_name_id,hour_bucket,event_count,count_complete,input_cutoff_ms
      ) VALUES (1,-115,5,10,1,21000000)`);
      await expect(
        readOfficialAnalysisStatus(configured, SITE, search),
      ).resolves.toEqual({
        collection: "unknown",
        history: "present",
        latest: { atMs: 5 * HOUR_MS, precision: "hour" },
      });
      db.exec(
        "INSERT INTO event_dirty_hours(site_pk,hour_bucket) VALUES (1,5)",
      );
      await expect(
        readOfficialAnalysisStatus(configured, SITE, search),
      ).resolves.toEqual({
        collection: "unknown",
        history: "unknown",
      });
      event(db, -115, 200);
      await expect(
        readOfficialAnalysisStatus(configured, SITE, search),
      ).resolves.toEqual({
        collection: "unknown",
        history: "present",
      });
      db.close();
      await expect(
        readOfficialAnalysisStatus(configured, SITE, search),
      ).resolves.toEqual({
        collection: "unknown",
        history: "unavailable",
      });
    } finally {
      if (db.isOpen) db.close();
    }
  });
});
