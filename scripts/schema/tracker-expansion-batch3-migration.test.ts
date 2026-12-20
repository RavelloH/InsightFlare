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
  "0067_seed_tracker_expansion_batch3",
] as const;

const identities = [
  [-116, "#pwa_install_prompt"],
  [-117, "#pwa_install"],
  [-118, "#pwa_launch"],
  [-125, "#print"],
  [-126, "#network_change"],
  [-127, "#file_select"],
] as const;

it("adds only the six third-batch Registry identities to an existing database", () => {
  using db = legacyDatabase();
  writeLegacyEvent(db, {
    sitePk: 1,
    siteId: "one",
    visitId: "v1",
    eventId: "pre-existing",
    eventName: "#print",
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
  for (let i = 0; i < 4; i++) migrate(i);

  const names = () =>
    db
      .prepare(
        "SELECT id, site_pk, name, created_at FROM event_names ORDER BY id DESC",
      )
      .all();
  const facts = () =>
    db.prepare("SELECT * FROM events ORDER BY event_pk").all();
  const existingNames = names();
  db.prepare(
    "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,node_count,payload_bytes) VALUES(1,'pre-existing-media',-110,1,1,'browser',1,2)",
  ).run();
  const existingFacts = facts();
  expect(existingNames).toContainEqual(
    expect.objectContaining({ name: "#print", site_pk: 1 }),
  );
  expect(existingFacts).toHaveLength(2);
  migrate(4);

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
  for (const [id] of identities) write.run("third-batch-" + id, id);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});
