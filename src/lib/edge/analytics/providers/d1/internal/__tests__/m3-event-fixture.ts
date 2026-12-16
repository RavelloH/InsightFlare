import type { DatabaseSync } from "node:sqlite";

/**
 * Minimal M3 Event tables for reader fixtures. Columns, the generated name
 * owner scope and the linked/standalone identity rule mirror migration 0059;
 * constraints unrelated to reads are omitted so fixtures stay small.
 */
export const M3_EVENT_FIXTURE_DDL = `
  CREATE TABLE event_names(
    id INTEGER PRIMARY KEY,
    site_pk INTEGER,
    owner_scope INTEGER GENERATED ALWAYS AS (coalesce(site_pk, 0)) VIRTUAL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE events(
    event_pk INTEGER PRIMARY KEY,
    site_pk INTEGER NOT NULL,
    event_id TEXT NOT NULL,
    event_name_id INTEGER NOT NULL,
    name_owner_scope INTEGER GENERATED ALWAYS AS (CASE WHEN event_name_id < 0 THEN 0 ELSE site_pk END) VIRTUAL,
    occurred_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL DEFAULT 0,
    sequence INTEGER,
    source TEXT NOT NULL DEFAULT 'browser',
    visit_id TEXT,
    session_id TEXT,
    visitor_id TEXT,
    user_id TEXT,
    properties_json TEXT NOT NULL DEFAULT '{}',
    node_count INTEGER NOT NULL DEFAULT 1,
    payload_bytes INTEGER NOT NULL DEFAULT 2,
    UNIQUE(site_pk, event_id),
    CHECK (visit_id IS NULL OR (session_id IS NULL AND visitor_id IS NULL AND user_id IS NULL))
  );
  CREATE INDEX idx_events_site_time ON events(site_pk, occurred_at);
  CREATE INDEX idx_events_site_name_time ON events(site_pk, event_name_id, occurred_at);
  CREATE INDEX idx_events_site_visit_time ON events(site_pk, visit_id, occurred_at) WHERE visit_id IS NOT NULL;
  INSERT INTO event_names(id, site_pk, name) VALUES (-1, NULL, '@purchase'), (-2, NULL, '@refund');
  -- Aggregation state (empty): hybrid readers find no covered hours and read raw.
  CREATE TABLE event_hourly_rollups(
    site_pk INTEGER NOT NULL, event_name_id INTEGER NOT NULL, hour_bucket INTEGER NOT NULL,
    event_count INTEGER NOT NULL, count_complete INTEGER NOT NULL DEFAULT 0,
    field_stats_json TEXT NOT NULL DEFAULT '{}', field_stats_complete INTEGER NOT NULL DEFAULT 0,
    numeric_stats_json TEXT NOT NULL DEFAULT '{}', coverage_json TEXT NOT NULL DEFAULT '{}',
    input_cutoff_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (site_pk, event_name_id, hour_bucket)
  );
  CREATE TABLE event_hourly_aggregation_state(
    site_pk INTEGER PRIMARY KEY, aggregated_until_hour INTEGER
  );
  CREATE TABLE event_dirty_hours(
    site_pk INTEGER NOT NULL, hour_bucket INTEGER NOT NULL, PRIMARY KEY (site_pk, hour_bucket)
  );
`;

export interface FixtureEvent {
  readonly eventPk?: number;
  readonly sitePk: number;
  readonly eventId: string;
  readonly eventNameId: number;
  readonly occurredAt: number;
  readonly receivedAt?: number;
  readonly sequence?: number | null;
  readonly visitId?: string | null;
  readonly sessionId?: string | null;
  readonly visitorId?: string | null;
  readonly userId?: string | null;
  readonly properties?: object;
  readonly source?: string;
}

/** Node count as M3 normalization counts it: root plus every member/element. */
export function fixtureNodeCount(value: unknown): number {
  if (Array.isArray(value)) {
    return 1 + value.reduce<number>((n, item) => n + fixtureNodeCount(item), 0);
  }
  if (value !== null && typeof value === "object") {
    return (
      1 +
      Object.values(value).reduce<number>(
        (n, item) => n + fixtureNodeCount(item),
        0,
      )
    );
  }
  return 1;
}

export function insertFixtureEvent(db: DatabaseSync, event: FixtureEvent) {
  const properties = JSON.stringify(event.properties ?? {});
  db.prepare(
    `INSERT INTO events(event_pk, site_pk, event_id, event_name_id, occurred_at,
      received_at, sequence, source, visit_id, session_id, visitor_id, user_id,
      properties_json, node_count, payload_bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.eventPk ?? null,
    event.sitePk,
    event.eventId,
    event.eventNameId,
    event.occurredAt,
    event.receivedAt ?? event.occurredAt,
    event.sequence ?? null,
    event.source ?? "browser",
    event.visitId ?? null,
    event.sessionId ?? null,
    event.visitorId ?? null,
    event.userId ?? null,
    properties,
    fixtureNodeCount(event.properties ?? {}),
    new TextEncoder().encode(properties).byteLength,
  );
}

export function setFixtureEventProperties(
  db: DatabaseSync,
  eventPk: number,
  properties: object,
) {
  const json = JSON.stringify(properties);
  db.prepare(
    "UPDATE events SET properties_json = ?, node_count = ?, payload_bytes = ? WHERE event_pk = ?",
  ).run(
    json,
    fixtureNodeCount(properties),
    new TextEncoder().encode(json).byteLength,
    eventPk,
  );
}

/**
 * Write-through staging for terse legacy-shaped fixture rows: inserting into
 * fixture_events writes the corresponding M3 events row (site_id and
 * value_count are ignored; readers derive them). Readers never see this table.
 */
export const M3_FIXTURE_STAGING_DDL = `
  CREATE TABLE fixture_events(
    event_pk INTEGER, site_id TEXT, site_pk INTEGER, event_id TEXT,
    visit_id TEXT, event_name_id INTEGER, occurred_at INTEGER,
    received_at INTEGER, sequence INTEGER, node_count INTEGER, value_count INTEGER
  );
  CREATE TRIGGER fixture_events_insert AFTER INSERT ON fixture_events
  BEGIN
    INSERT INTO events(event_pk, site_pk, event_id, event_name_id, occurred_at,
      received_at, sequence, visit_id, node_count)
    VALUES (NEW.event_pk, NEW.site_pk, NEW.event_id, NEW.event_name_id,
      NEW.occurred_at, coalesce(NEW.received_at, NEW.occurred_at), NEW.sequence,
      NEW.visit_id, coalesce(NEW.node_count, 1));
  END;
`;

/**
 * For fixtures that build historical legacy-shaped tables (custom_events /
 * custom_event_names) and insert terse rows into them: mirror every insert,
 * update and delete into the M3 tables that readers actually query. Payload-free
 * rows only. Site is NEW.site_pk, else resolved from NEW.site_id, else 1.
 */
export function installLegacyEventWriteThrough(db: DatabaseSync): void {
  const hasTable = (name: string) =>
    Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
        )
        .get(name),
    );
  if (!hasTable("events")) db.exec(M3_EVENT_FIXTURE_DDL);
  const columns = new Set(
    (
      db.prepare("PRAGMA table_info(custom_events)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name),
  );
  const col = (name: string, fallback: string) =>
    columns.has(name) ? `NEW.${name}` : fallback;
  const site = `coalesce(${col("site_pk", "NULL")}, ${
    columns.has("site_id")
      ? "(SELECT site_pk FROM site_identities WHERE site_id = NEW.site_id)"
      : "NULL"
  }, 1)`;
  db.exec(`
    CREATE TRIGGER fixture_legacy_events_insert AFTER INSERT ON custom_events
    BEGIN
      INSERT OR IGNORE INTO event_names(id, site_pk, name)
        SELECT id, ${site}, name FROM custom_event_names WHERE id = NEW.event_name_id;
      INSERT INTO events(event_pk, site_pk, event_id, event_name_id, occurred_at,
        received_at, sequence, visit_id, node_count)
      VALUES (NEW.event_pk, ${site}, NEW.event_id, NEW.event_name_id,
        NEW.occurred_at, coalesce(${col("received_at", "NULL")}, NEW.occurred_at),
        ${col("sequence", "NULL")}, NEW.visit_id,
        max(coalesce(${col("node_count", "NULL")}, 1), 1));
    END;
    CREATE TRIGGER fixture_legacy_events_update AFTER UPDATE ON custom_events
    BEGIN
      UPDATE events SET site_pk = ${site}, event_id = NEW.event_id,
        event_name_id = NEW.event_name_id, occurred_at = NEW.occurred_at,
        sequence = ${col("sequence", "sequence")}, visit_id = NEW.visit_id
      WHERE event_pk = OLD.event_pk;
      UPDATE event_names SET site_pk = ${site}
      WHERE id = NEW.event_name_id AND site_pk IS NOT NULL;
    END;
    CREATE TRIGGER fixture_legacy_events_delete AFTER DELETE ON custom_events
    BEGIN DELETE FROM events WHERE event_pk = OLD.event_pk; END;
    CREATE TRIGGER fixture_legacy_names_update AFTER UPDATE ON custom_event_names
    BEGIN UPDATE event_names SET name = NEW.name WHERE id = NEW.id; END;
    CREATE TRIGGER fixture_legacy_names_delete AFTER DELETE ON custom_event_names
    BEGIN DELETE FROM event_names WHERE id = OLD.id; END;
  `);
}
