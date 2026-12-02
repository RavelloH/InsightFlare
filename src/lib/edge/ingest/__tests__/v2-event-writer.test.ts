import { describe, expect, it } from "vitest";

import { D1Harness } from "@/lib/edge/ingest/__tests__/v2-harness";
import { expandCustomEventDataJson } from "@/lib/edge/ingest/custom-event-json";
import type { LegacyEventRecord } from "@/lib/edge/ingest/v2/lines";
import { makeStreamBatchPlan } from "@/lib/edge/ingest/v2/stream-receipt";
import { LegacyEventWriter } from "@/lib/edge/ingest/v2/writers/event-writer";

describe("LogDO LegacyEventWriter", () => {
  it("uses the V1 structured event statement shape and preserves sequence", () => {
    const writer = new LegacyEventWriter();
    const record: LegacyEventRecord = {
      siteId: "site",
      visitId: "visit",
      eventId: "event",
      eventName: "click",
      eventDataJson: '{"button":"buy"}',
      occurredAt: 1_000,
      receivedAt: 2_345,
      sequence: 7,
      userId: "user",
      source: "browser",
      sessionId: null,
      visitorId: null,
    };
    const expanded = expandCustomEventDataJson(record.eventDataJson);
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    const statements = writer.plan(record, {
      sitePk: 1,
      expanded: expanded.data,
    });
    expect(writer.requiresParentVisit).toBe(true);
    expect(writer.estimate(record)).toBe(statements.length);
    const event = statements.find(
      (statement) => statement.tag === "ingest.custom_events.insert",
    );
    expect(statements[0]?.tag).toBe("ingest.custom_events.parent_guard");
    expect(statements[1]?.tag).toBe("ingest.dictionary.name.upsert");
    expect(event?.bindings?.[8]).toBe(7);
    expect(event?.bindings?.[12]).toBe(2);
    expect(event?.sql).toContain("SELECT id FROM custom_event_names");
    expect(statements.map((statement) => statement.tag)).toContain(
      "ingest.custom_event_json_values.insert",
    );
  });

  it("distinguishes an absent parent from an existing duplicate", () => {
    const writer = new LegacyEventWriter();
    expect(
      writer.classifyZeroChanges({ parentExists: false, eventExists: false }),
    ).toBe("waiting_for_visit");
    expect(
      writer.classifyZeroChanges({ parentExists: true, eventExists: true }),
    ).toBe("duplicate");
    expect(
      writer.classifyZeroChanges({ parentExists: true, eventExists: false }),
    ).toBe("unexpected");
  });

  it("creates dictionaries and structured event rows in one atomic D1 batch", async () => {
    const d1 = new D1Harness();
    try {
      d1.db.exec(`
        CREATE TABLE visits(site_pk INTEGER, visit_id TEXT);
        INSERT INTO visits VALUES (1, 'visit');
        CREATE TABLE ingest_streams(site_pk INTEGER PRIMARY KEY, epoch INTEGER, to_seq INTEGER);
        INSERT INTO ingest_streams VALUES (1, 1, 0);
        CREATE TABLE custom_event_names(id INTEGER PRIMARY KEY, site_id TEXT, site_pk INTEGER,
          name TEXT, created_at INTEGER, last_seen_at INTEGER, UNIQUE(site_pk, name));
        CREATE TABLE custom_event_json_keys(id INTEGER PRIMARY KEY, site_id TEXT, site_pk INTEGER,
          "key" TEXT, created_at INTEGER, last_seen_at INTEGER, UNIQUE(site_pk, "key"));
        CREATE TABLE custom_event_json_paths(id INTEGER PRIMARY KEY, site_id TEXT, site_pk INTEGER,
          path TEXT, created_at INTEGER, last_seen_at INTEGER, UNIQUE(site_pk, path));
        CREATE TABLE custom_events(event_pk INTEGER PRIMARY KEY, event_id TEXT UNIQUE,
          site_id TEXT, site_pk INTEGER, visit_id TEXT, event_name_id INTEGER,
          occurred_at INTEGER, received_at INTEGER, sequence INTEGER, node_count INTEGER,
          value_count INTEGER, user_id TEXT, ae_synced_at INTEGER, created_at INTEGER);
        CREATE TABLE custom_event_json_nodes(event_pk INTEGER, node_id INTEGER,
          parent_node_id INTEGER, key_id INTEGER, path_id INTEGER, value_type INTEGER,
          member_order INTEGER, array_index INTEGER, depth INTEGER,
          UNIQUE(event_pk, node_id));
        CREATE TABLE custom_event_json_values(event_pk INTEGER, node_id INTEGER,
          site_id TEXT, site_pk INTEGER, event_name_id INTEGER, path_id INTEGER,
          occurred_at INTEGER, scope_node_id INTEGER, value_type INTEGER,
          string_value TEXT, string_hash TEXT, number_value REAL, boolean_value INTEGER,
          UNIQUE(event_pk, node_id));
      `);
      const writer = new LegacyEventWriter();
      const record: LegacyEventRecord = {
        siteId: "site",
        visitId: "visit",
        eventId: "event",
        eventName: "click",
        eventDataJson: '{"button":"buy"}',
        occurredAt: 1_000,
        receivedAt: 2_345,
        sequence: 0,
        userId: "",
        source: "browser",
        sessionId: null,
        visitorId: null,
      };
      const expanded = expandCustomEventDataJson(record.eventDataJson);
      if (!expanded.ok) throw new Error(expanded.error);
      const plan = writer.plan(record, { sitePk: 1, expanded: expanded.data });
      const fenced = makeStreamBatchPlan({
        sitePk: 1,
        epoch: 1,
        from: 1,
        to: 1,
        business: plan,
      });
      const execute = (batchPlan = fenced) =>
        d1.batch(
          batchPlan.statements.map((statement) =>
            d1
              .prepare(statement.sql)
              .bind(
                ...((statement.bindings ?? []) as Array<
                  string | number | null
                >),
              ),
          ),
        );
      await execute();
      expect(
        d1.db
          .prepare(
            "SELECT event_id, sequence, node_count, value_count FROM custom_events",
          )
          .get(),
      ).toEqual({
        event_id: "event",
        sequence: 0,
        node_count: 2,
        value_count: 1,
      });
      expect(
        d1.db
          .prepare("SELECT name, last_seen_at FROM custom_event_names")
          .get(),
      ).toEqual({ name: "click", last_seen_at: 2 });
      expect(
        d1.db
          .prepare("SELECT count(*) AS n FROM custom_event_json_nodes")
          .get(),
      ).toEqual({ n: 2 });
      expect(
        d1.db
          .prepare("SELECT count(*) AS n FROM custom_event_json_values")
          .get(),
      ).toEqual({ n: 1 });
      await expect(execute()).rejects.toThrow();
      expect(d1.db.prepare("SELECT to_seq FROM ingest_streams").get()).toEqual({
        to_seq: 1,
      });
      expect(
        d1.db.prepare("SELECT last_seen_at FROM custom_event_names").get(),
      ).toEqual({ last_seen_at: 2 });
      d1.db.exec("DELETE FROM visits");
      const missingParent = makeStreamBatchPlan({
        sitePk: 1,
        epoch: 1,
        from: 2,
        to: 2,
        business: writer.plan(
          { ...record, eventId: "event-2", receivedAt: 4_000 },
          { sitePk: 1, expanded: expanded.data },
        ),
      });
      await expect(execute(missingParent)).rejects.toThrow();
      expect(d1.db.prepare("SELECT to_seq FROM ingest_streams").get()).toEqual({
        to_seq: 1,
      });
      expect(
        d1.db.prepare("SELECT last_seen_at FROM custom_event_names").get(),
      ).toEqual({ last_seen_at: 2 });
    } finally {
      d1.close();
    }
  });
});
