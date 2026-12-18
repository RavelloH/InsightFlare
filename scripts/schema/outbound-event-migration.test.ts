import { describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  addEvent,
  emptyCheckpoint,
  serializeCheckpoint,
} from "@/lib/edge/events/aggregation/accumulator";
import {
  HOUR_MS,
  runAggregationStep,
} from "@/lib/edge/events/aggregation/pipeline";
import { runLegacyEventCleanup } from "@/lib/edge/events/legacy-cleanup";
import {
  runLegacyRepair,
  runLegacyVerification,
} from "@/lib/edge/events/legacy-recovery";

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

  it("repairs and verifies still-fenced M3 rows using canonical outbound identity", async () => {
    const { db, migrate } = fixture();
    try {
      db.exec(`CREATE TABLE d1_migrations (name TEXT PRIMARY KEY);
        INSERT INTO d1_migrations VALUES ('0059_event_m3_foundation.sql');`);
      migrate();
      db.exec("DELETE FROM events WHERE event_id='oneoutbound_click'");
      const runtime = createDatabaseRuntime(createSqliteD1Database(db));
      expect(await runLegacyRepair(runtime)).toEqual({
        copied: 1,
        pending: false,
      });
      expect(await runLegacyRepair(runtime)).toEqual({
        copied: 0,
        pending: false,
      });
      await expect(runLegacyVerification(runtime)).resolves.toMatchObject({
        status: "verified",
        pending: false,
      });
      expect(
        db
          .prepare("SELECT verification_cursor FROM event_m3_upgrade_state")
          .get(),
      ).toEqual({ verification_cursor: null });
      expect(
        db
          .prepare(
            "SELECT event_name_id FROM events WHERE event_id='oneoutbound_click'",
          )
          .get(),
      ).toEqual({ event_name_id: -100 });
      const now = 1_800_000_000_000;
      expect(await runLegacyEventCleanup(runtime, now)).toMatchObject({
        status: "waiting",
        reason: "runtime_observation_window",
      });
      let result;
      for (let tick = 1; tick <= 48; tick++) {
        result = await runLegacyEventCleanup(
          runtime,
          now + (tick * HOUR_MS) / 2,
        );
      }
      expect(result).toMatchObject({ status: "dropped" });
      expect(
        await runLegacyEventCleanup(runtime, now + 25 * HOUR_MS),
      ).toMatchObject({ status: "absent" });
    } finally {
      db.close();
    }
  });

  it.each(["compute", "catalog", "publish"])(
    "restarts a stale %s claim and publishes only canonical history",
    async (phase) => {
      const { db, migrate } = fixture();
      try {
        const old = Number(
          db
            .prepare(
              "SELECT id FROM event_names WHERE site_pk=1 AND name='outbound_click'",
            )
            .get()!.id,
        );
        const hour = Math.floor(1_700_000_000_000 / HOUR_MS);
        const checkpoint = emptyCheckpoint();
        addEvent(checkpoint, old, { domain: "external.test" });
        db.prepare(
          `INSERT INTO event_hourly_aggregation_state
        (site_pk,aggregated_until_hour,claim_hour,claim_mode,claim_token,lease_expires_at,phase,step,checkpoint_json)
        VALUES(1,?,?,'repair','prior',9999999999999,?,3,?)`,
        ).run(hour, hour, phase, serializeCheckpoint(checkpoint));
        db.prepare(
          "INSERT INTO event_dirty_hours(site_pk,hour_bucket) VALUES(1,?)",
        ).run(hour);
        migrate();
        migrate();
        expect(
          db
            .prepare(
              "SELECT phase,fact_revision,lease_expires_at,checkpoint_json FROM event_hourly_aggregation_state WHERE site_pk=1",
            )
            .get(),
        ).toEqual({
          phase: "compute",
          fact_revision: 1,
          lease_expires_at: 0,
          checkpoint_json: "{}",
        });
        const ctx = {
          db: createDatabaseRuntime(createSqliteD1Database(db)),
          sitePk: 1,
          now: (hour + 13) * HOUR_MS,
          tokens: new Map<number, string>(),
          newToken: () => "restart",
        };
        const steps = [];
        for (let i = 0; i < 16; i++) {
          const step = await runAggregationStep(ctx);
          steps.push(step);
          if (step === "published") break;
        }
        expect(steps.at(-1)).toBe("published");
        expect(
          db
            .prepare(
              "SELECT event_name_id,event_count FROM event_hourly_rollups WHERE site_pk=1 ORDER BY event_name_id",
            )
            .all(),
        ).toEqual([
          { event_name_id: -100, event_count: 1 },
          expect.objectContaining({ event_count: 1 }),
        ]);
        expect(
          db
            .prepare(
              "SELECT event_name_id FROM event_hourly_rollups WHERE event_name_id=?",
            )
            .get(old),
        ).toBeUndefined();
        expect(db.prepare("SELECT * FROM event_dirty_hours").all()).toEqual([]);
      } finally {
        db.close();
      }
    },
  );

  it.each([true, false])(
    "does not restart an hour with incomplete raw history (entirely expired=%s)",
    (expireAll) => {
      const { db, migrate } = fixture();
      try {
        const hour = Math.floor(1_700_000_000_000 / HOUR_MS);
        db.prepare(
          `INSERT INTO event_hourly_rollups
        (site_pk,event_name_id,hour_bucket,event_count,input_cutoff_ms)
        SELECT 1,id,?,15,1800000000000 FROM event_names
        WHERE site_pk=1 AND name='#outbound_click'`,
        ).run(hour);
        if (expireAll)
          db.exec("DELETE FROM events WHERE event_id='one#outbound_click'");
        db.prepare(
          `INSERT INTO event_hourly_aggregation_state
        (site_pk,aggregated_until_hour,claim_hour,claim_mode,claim_token,lease_expires_at,phase)
        VALUES(1,?,?,'repair','prior',9999999999999,'publish')`,
        ).run(hour, hour);
        expect(migrate).toThrow();
        expect(
          db.prepare("SELECT event_count FROM event_hourly_rollups").get(),
        ).toEqual({ event_count: 15 });
        expect(
          db
            .prepare(
              "SELECT phase,fact_revision FROM event_hourly_aggregation_state WHERE site_pk=1",
            )
            .get(),
        ).toEqual({ phase: "publish", fact_revision: 0 });
      } finally {
        db.close();
      }
    },
  );

  it("retains old outbound rollup when a claim has not read any of its expired facts", () => {
    const { db, migrate } = fixture();
    try {
      const hour = Math.floor(1_700_000_000_000 / HOUR_MS);
      db.prepare(
        `
        INSERT INTO event_hourly_rollups
          (site_pk,event_name_id,hour_bucket,event_count,input_cutoff_ms)
        SELECT 1,id,?,15,1800000000000 FROM event_names
        WHERE site_pk=1 AND name='outbound_click'
      `,
      ).run(hour);
      db.exec(
        "DELETE FROM events WHERE site_pk=1 AND event_name_id IN (SELECT id FROM event_names WHERE site_pk=1 AND name='outbound_click')",
      );
      db.prepare(
        `
        INSERT INTO event_hourly_aggregation_state
          (site_pk,aggregated_until_hour,claim_hour,claim_mode,claim_token,lease_expires_at,phase)
        VALUES(1,?,?,'repair','prior',9999999999999,'compute')
      `,
      ).run(hour, hour);
      expect(
        db
          .prepare(
            "SELECT count(*) AS n FROM events e JOIN event_names n ON n.id=e.event_name_id WHERE e.site_pk=1 AND n.name='outbound_click'",
          )
          .get(),
      ).toEqual({ n: 0 });
      expect(migrate).toThrow();
      expect(
        db.prepare("SELECT event_count FROM event_hourly_rollups").get(),
      ).toEqual({ event_count: 15 });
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
