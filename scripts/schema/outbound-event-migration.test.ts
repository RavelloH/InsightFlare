import { describe, expect, it } from "vitest";

import { loadMigrations } from "./database";
import { legacyDatabase, writeLegacyEvent } from "./event-m3-fixtures";

function fixture() {
  const db = legacyDatabase();
  for (const [sitePk, siteId, visitId, eventName] of [
    [1, "one", "v1", "outbound_click"],
    [2, "two", "v2", "outbound_click"],
    [1, "one", "v1", "#outbound_click"],
  ] as const) {
    writeLegacyEvent(db, {
      sitePk,
      siteId,
      visitId,
      eventId: siteId + eventName,
      eventName,
      json: '{"domain":"external.test","url":"https://external.test/"}',
      occurredAt: 1_700_000_000_000,
    });
  }
  const migrations = loadMigrations();
  for (const migration of migrations) {
    if (migration.file.startsWith("0063_")) {
      db.exec(`BEGIN;${migration.sql} COMMIT;`);
      break;
    }
    if (migration.file >= "0059_") db.exec(migration.sql);
  }
  const migrate = () => {
    const sql = migrations.find((item) => item.file.startsWith("0064_"))!.sql;
    try {
      db.exec(`BEGIN;${sql} COMMIT;`);
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  };
  return { db, migrate };
}

describe("outbound identity migration", () => {
  it("moves history and rollup-only data without changing unrelated custom names", () => {
    const { db, migrate } = fixture();
    try {
      db.exec(`
        INSERT INTO event_hourly_rollups
          (site_pk,event_name_id,hour_bucket,event_count,input_cutoff_ms,field_stats_json)
        SELECT 1,id,0,15,1,'{"retained":true}' FROM event_names
        WHERE owner_scope=1 AND name='outbound_click';
      `);
      const facts =
        "SELECT event_pk,site_pk,event_id,properties_json FROM events ORDER BY event_pk";
      const before = db.prepare(facts).all();
      migrate();
      migrate();
      expect(db.prepare(facts).all()).toEqual(before);
      expect(
        db
          .prepare(
            "SELECT event_name_id FROM events WHERE event_id IN ('oneoutbound_click','twooutbound_click') ORDER BY site_pk",
          )
          .all(),
      ).toEqual([{ event_name_id: -100 }, { event_name_id: -100 }]);
      expect(
        db
          .prepare(
            "SELECT event_name_id FROM events WHERE event_id='one#outbound_click'",
          )
          .get(),
      ).not.toEqual({ event_name_id: -100 });
      expect(
        db
          .prepare(
            "SELECT event_name_id,event_count,field_stats_json FROM event_hourly_rollups",
          )
          .get(),
      ).toEqual({
        event_name_id: -100,
        event_count: 15,
        field_stats_json: '{"retained":true}',
      });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("rejects overlap instead of summing non-additive history", () => {
    const { db, migrate } = fixture();
    try {
      db.exec(`
        INSERT INTO event_hourly_rollups
          (site_pk,event_name_id,hour_bucket,event_count,input_cutoff_ms)
        SELECT 1,id,0,1,1 FROM event_names
        WHERE (owner_scope=1 AND name='outbound_click') OR id=-100;
      `);
      expect(migrate).toThrow();
      expect(
        db
          .prepare("SELECT count(*) AS n FROM events WHERE event_name_id=-100")
          .get(),
      ).toEqual({ n: 0 });
      expect(
        db.prepare("SELECT count(*) AS n FROM event_hourly_rollups").get(),
      ).toEqual({ n: 2 });
    } finally {
      db.close();
    }
  });
});
