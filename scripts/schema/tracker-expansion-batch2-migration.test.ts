import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import {
  legacyDatabase,
  m3Migration,
  writeLegacyEvent,
} from "./event-m3-fixtures";

const stages = [
  "0063_generic_negative_event_ids",
  "0064_seed_not_found_observation",
  "0065_seed_tracker_expansion_batch1",
  "0066_seed_tracker_expansion_batch2",
] as const;

const identities = [
  [-110, "#media_start"],
  [-111, "#media_pause"],
  [-112, "#media_progress"],
  [-113, "#media_end"],
  [-114, "#media_error"],
  [-115, "#site_search"],
  [-121, "#internal_click"],
  [-122, "#contact_click"],
  [-123, "#share"],
  [-124, "#form_field"],
] as const;

it("adds only the ten second-batch Registry identities to an existing database", () => {
  using db = legacyDatabase();
  writeLegacyEvent(db, {
    sitePk: 1,
    siteId: "one",
    visitId: "v1",
    eventId: "pre-existing",
    eventName: "site_search",
    json: "{}",
    occurredAt: 1_700_000_000_000,
  });
  db.exec(m3Migration());
  const migrate = (index: number) =>
    db.exec(
      readFileSync(
        new URL("../../migrations/" + stages[index] + ".sql", import.meta.url),
        "utf8",
      ),
    );
  for (let i = 0; i < 3; i++) migrate(i);

  const names = () =>
    db
      .prepare(
        "SELECT id, site_pk, name, created_at FROM event_names ORDER BY id DESC",
      )
      .all();
  const facts = () =>
    db.prepare("SELECT * FROM events ORDER BY event_pk").all();
  const existingNames = names();
  const existingFacts = facts();
  migrate(3);

  const ids = new Set<number>(identities.map(([id]) => id));
  expect(names().filter((row) => !ids.has(Number(row.id)))).toEqual(
    existingNames,
  );
  expect(names().filter((row) => ids.has(Number(row.id)))).toEqual(
    identities.map(([id, name]) => ({
      id,
      site_pk: null,
      name,
      created_at: 0,
    })),
  );
  expect(facts()).toEqual(existingFacts);
  const write = db.prepare(
    "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,node_count,payload_bytes) VALUES(1, ?, ?, 1, 1, 'browser', 1, 2)",
  );
  for (const [id] of identities) write.run("second-batch-" + id, id);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});
