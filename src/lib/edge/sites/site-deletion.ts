import {
  compileD1Mutation,
  type CompiledMutation,
  deleteFrom,
  eq,
  param,
  schema,
} from "@/lib/db";
import { eventDeletionMutations } from "@/lib/edge/events/deletion";
import { sitePkForSiteId } from "@/lib/edge/sites/identity-query";

/** Legacy custom event copies are removed separately by deleteLegacyEventCopies. */
export function siteDeletionMutations(siteId: string): CompiledMutation[] {
  const sitePk = sitePkForSiteId(siteId);

  return [
    compileD1Mutation(
      deleteFrom(schema.configs, (columns) =>
        eq(columns.config_key, param(`site:${siteId}`)),
      ),
      { tag: "admin.sites.delete_config" },
    ),
    ...eventDeletionMutations([siteId], "admin.sites.delete"),
    compileD1Mutation(
      deleteFrom(schema.visits, (columns) => eq(columns.site_pk, sitePk)),
      { tag: "admin.sites.delete_visits" },
    ),
    compileD1Mutation(
      deleteFrom(schema.visit_hourly_rollups, (columns) =>
        eq(columns.site_pk, sitePk),
      ),
      { tag: "admin.sites.delete_hourly_rollups" },
    ),
    compileD1Mutation(
      deleteFrom(schema.visit_hourly_aggregation_state, (columns) =>
        eq(columns.site_pk, sitePk),
      ),
      { tag: "admin.sites.delete_hourly_aggregation_state" },
    ),
    compileD1Mutation(
      deleteFrom(schema.sites, (columns) => eq(columns.id, param(siteId))),
      { tag: "admin.sites.delete" },
    ),
  ];
}
