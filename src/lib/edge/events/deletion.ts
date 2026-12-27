import {
  compileD1Mutation,
  type CompiledMutation,
  type DatabaseRuntime,
  deleteFrom,
  inSubquery,
  schema,
} from "@/lib/db";
import { sitePksForSiteIds } from "@/lib/edge/sites/identity-query";

import { LEGACY_EVENT_TABLES } from "./legacy-cleanup";

/**
 * Deletes every Event-family row of the given sites: derived catalog/rollup
 * state first, then facts and the sites' ordinary names. Shared system names
 * (negative ids, no site owner) are never deleted.
 */
export function eventDeletionMutations(
  siteIds: readonly string[],
  tag: string,
): CompiledMutation[] {
  const sites = () => sitePksForSiteIds(siteIds);
  return [
    compileD1Mutation(
      deleteFrom(schema.event_property_value_catalog, (columns) =>
        inSubquery(columns.site_pk, sites()),
      ),
      { tag: `${tag}.event_property_value_catalog` },
    ),
    compileD1Mutation(
      deleteFrom(schema.event_property_definitions, (columns) =>
        inSubquery(columns.site_pk, sites()),
      ),
      { tag: `${tag}.event_property_definitions` },
    ),
    compileD1Mutation(
      deleteFrom(schema.event_property_paths, (columns) =>
        inSubquery(columns.site_pk, sites()),
      ),
      { tag: `${tag}.event_property_paths` },
    ),
    compileD1Mutation(
      deleteFrom(schema.event_hourly_rollups, (columns) =>
        inSubquery(columns.site_pk, sites()),
      ),
      { tag: `${tag}.event_hourly_rollups` },
    ),
    compileD1Mutation(
      deleteFrom(schema.event_dirty_hours, (columns) =>
        inSubquery(columns.site_pk, sites()),
      ),
      { tag: `${tag}.event_dirty_hours` },
    ),
    compileD1Mutation(
      deleteFrom(schema.event_hourly_aggregation_state, (columns) =>
        inSubquery(columns.site_pk, sites()),
      ),
      { tag: `${tag}.event_hourly_aggregation_state` },
    ),
    compileD1Mutation(
      deleteFrom(schema.event_payload_indexes, (columns) =>
        inSubquery(columns.site_pk, sites()),
      ),
      { tag: `${tag}.event_payload_indexes` },
    ),
    compileD1Mutation(
      deleteFrom(schema.revenue_conflicts, (columns) =>
        inSubquery(columns.site_pk, sites()),
      ),
      { tag: `${tag}.revenue_conflicts` },
    ),
    compileD1Mutation(
      deleteFrom(schema.events, (columns) =>
        inSubquery(columns.site_pk, sites()),
      ),
      { tag: `${tag}.events` },
    ),
    compileD1Mutation(
      deleteFrom(schema.event_names, (columns) =>
        inSubquery(columns.site_pk, sites()),
      ),
      { tag: `${tag}.event_names` },
    ),
  ];
}

const LEGACY_DELETE_SQL: Record<(typeof LEGACY_EVENT_TABLES)[number], string> =
  {
    custom_event_json_values:
      "DELETE FROM custom_event_json_values WHERE site_pk = ?",
    custom_event_json_nodes:
      "DELETE FROM custom_event_json_nodes WHERE event_pk IN (SELECT event_pk FROM custom_events WHERE site_pk = ?)",
    custom_events: "DELETE FROM custom_events WHERE site_pk = ?",
    custom_event_json_keys:
      "DELETE FROM custom_event_json_keys WHERE site_pk = ?",
    custom_event_json_paths:
      "DELETE FROM custom_event_json_paths WHERE site_pk = ?",
    custom_event_names: "DELETE FROM custom_event_names WHERE site_pk = ?",
  };

/**
 * Between migration 0059 and the post-deploy cleanup the fenced legacy tables
 * still hold copies of deleted sites' events; remove them too so deletion
 * never depends on the cleanup succeeding. Deletes are not fenced.
 */
export async function deleteLegacyEventCopies(
  db: DatabaseRuntime,
  siteIds: readonly string[],
): Promise<number> {
  if (!siteIds.length) return 0;
  const present = await db.all<{ name: string }>({
    sql: `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (${LEGACY_EVENT_TABLES.map(() => "?").join(",")})`,
    bindings: [...LEGACY_EVENT_TABLES],
    tag: "events.delete_legacy.inspect",
  });
  const names = new Set((present.results ?? []).map((row) => row.name));
  const tables = LEGACY_EVENT_TABLES.filter((table) => names.has(table));
  if (!tables.length) return 0;
  const sitePks: number[] = [];
  for (let offset = 0; offset < siteIds.length; offset += 100) {
    const chunk = siteIds.slice(offset, offset + 100);
    const pks = await db.all<{ site_pk: number }>({
      sql: `SELECT site_pk FROM site_identities WHERE site_id IN (${chunk.map(() => "?").join(",")})`,
      bindings: chunk,
      tag: "events.delete_legacy.sites",
    });
    sitePks.push(...(pks.results ?? []).map((row) => row.site_pk));
  }
  let statements = 0;
  for (const site_pk of sitePks) {
    for (const table of tables) {
      await db.run({
        sql: LEGACY_DELETE_SQL[table],
        bindings: [site_pk],
        tag: `events.delete_legacy.${table}`,
      });
      statements += 1;
    }
  }
  return statements;
}
