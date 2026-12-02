import { describe, expect, it } from "vitest";

import { D1Harness, DurableSqlHarness, EffectRecorder } from "./v2-harness";

describe("LogDO Node harness", () => {
  it("persists SQLite and Alarm across an instance restart and finalizes cursor counts", async () => {
    const first = new DurableSqlHarness();
    try {
      first.sql
        .exec("CREATE TABLE log (seq INTEGER PRIMARY KEY, value TEXT)")
        .toArray();
      first.sql.exec("INSERT INTO log VALUES (?, ?)", 1, "one").toArray();
      await first.setAlarm(123);
      const next = first.restart();
      const cursor = next.sql.exec("SELECT value FROM log WHERE seq = ?", 1);
      expect(cursor.rowsRead).toBe(0);
      expect(cursor.toArray()).toEqual([{ value: "one" }]);
      expect(cursor.rowsRead).toBe(1);
      expect(next.counters.rowsRead).toBe(1);
      expect(await next.getAlarm()).toBe(123);
      expect(next.alarmWrites).toBe(1);
    } finally {
      first.close();
    }
  });

  it("rolls back a failed DO transaction", () => {
    const storage = new DurableSqlHarness();
    try {
      storage.sql.exec("CREATE TABLE log (seq INTEGER PRIMARY KEY)").toArray();
      expect(() =>
        storage.transactionSync(() => {
          storage.sql.exec("INSERT INTO log VALUES (1)").toArray();
          throw new Error("crash");
        }),
      ).toThrow("crash");
      expect(storage.sql.exec("SELECT * FROM log").toArray()).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("rolls back a failed D1 guard before business SQL", async () => {
    const d1 = new D1Harness();
    try {
      d1.db.exec(
        "CREATE TABLE receipt (seq INTEGER NOT NULL); INSERT INTO receipt VALUES (2)",
      );
      d1.db.exec("CREATE TABLE business (id INTEGER PRIMARY KEY)");
      const batch = [
        d1.prepare(
          "SELECT CASE WHEN EXISTS (SELECT 1 FROM receipt WHERE seq = 1) THEN 1 ELSE json('stream_cas_failed') END",
        ),
        d1.prepare("UPDATE receipt SET seq = 3"),
        d1.prepare("INSERT INTO business VALUES (1)"),
      ];
      await expect(d1.batch(batch)).rejects.toThrow();
      expect(d1.db.prepare("SELECT seq FROM receipt").get()).toEqual({
        seq: 2,
      });
      expect(d1.db.prepare("SELECT * FROM business").all()).toEqual([]);
    } finally {
      d1.close();
    }
  });

  it("can lose a D1 response after an atomic commit", async () => {
    const d1 = new D1Harness();
    try {
      d1.db.exec(
        "CREATE TABLE receipt (seq INTEGER NOT NULL); INSERT INTO receipt VALUES (0)",
      );
      d1.loseResponseAfterCommit = true;
      await expect(
        d1.batch([d1.prepare("UPDATE receipt SET seq = 1")]),
      ).rejects.toThrow("lost D1 response");
      expect(d1.db.prepare("SELECT seq FROM receipt").get()).toEqual({
        seq: 1,
      });
    } finally {
      d1.close();
    }
  });

  it("records AE and WebSocket effects separately", () => {
    const recorder = new EffectRecorder();
    recorder.recordAe({ fact: 1 });
    recorder.recordWebsocket({ type: "event" });
    expect(recorder.ae).toEqual([{ fact: 1 }]);
    expect(recorder.websocket).toEqual([{ type: "event" }]);
  });
});
