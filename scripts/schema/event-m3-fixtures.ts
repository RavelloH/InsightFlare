import { DatabaseSync } from "node:sqlite";

import { expandCustomEventDataJson } from "@/lib/edge/ingest/custom-event-json";
import { prepareAtomicCustomEventStatements } from "@/lib/edge/ingest/legacy-event-statement-builder";

import { loadMigrations } from "./database";

/** Shared fixtures: a pre-M3 database written by the real legacy encoder. */
type Binding = string | number | null;

export const M3_MIGRATION = "0058_event_m3_foundation.sql";

export function legacyDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of loadMigrations()) {
    if (migration.file >= M3_MIGRATION) break;
    db.exec(migration.sql);
  }
  db.exec(`
    INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'one'), (2, 'two');
    INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status,
      started_at, last_activity_at, pathname, hostname)
    VALUES ('v1', 'one', 1, 'vis1', 's1', 'closed', 1, 1, '/', 'a.test'),
           ('v2', 'two', 2, 'vis2', 's2', 'closed', 1, 1, '/', 'b.test');
  `);
  return db;
}

export function m3Migration(): string {
  const migration = loadMigrations().find((item) => item.file === M3_MIGRATION);
  if (!migration) throw new Error("missing M3 migration");
  return migration.sql;
}

export interface LegacyFixture {
  sitePk: number;
  siteId: string;
  visitId: string;
  eventId: string;
  eventName: string;
  json: string;
  occurredAt: number;
  sequence?: number;
  userId?: string;
}

export function writeLegacyEvent(
  db: DatabaseSync,
  fixture: LegacyFixture,
): void {
  const expanded = expandCustomEventDataJson(fixture.json);
  if (!expanded.ok) throw new Error(expanded.error);
  const statements = prepareAtomicCustomEventStatements(
    {
      eventId: fixture.eventId,
      siteId: fixture.siteId,
      visitId: fixture.visitId,
      eventName: fixture.eventName,
      occurredAt: fixture.occurredAt,
      receivedAt: fixture.occurredAt + 5,
      sequence: fixture.sequence ?? 0,
      userId: fixture.userId ?? "",
      createdAt: Math.floor(fixture.occurredAt / 1000),
    },
    expanded.data,
    fixture.sitePk,
  );
  for (const statement of statements) {
    db.prepare(statement.sql).run(...((statement.bindings ?? []) as Binding[]));
  }
}
