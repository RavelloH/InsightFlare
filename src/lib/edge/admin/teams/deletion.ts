import {
  compileD1Mutation,
  type CompiledMutation,
  D1_MAX_BOUND_PARAMETERS,
  deleteFrom,
  inList,
  inSubquery,
  schema,
} from "@/lib/db";
import { eventDeletionMutations } from "@/lib/edge/events/deletion";
import { sitePksForSiteIds } from "@/lib/edge/sites/identity-query";

export const MAX_SITE_IDS_PER_D1_QUERY = D1_MAX_BOUND_PARAMETERS;

export function teamDeletionMutations(
  siteIds: readonly string[],
): CompiledMutation[] {
  const chunks: string[][] = [];
  for (
    let index = 0;
    index < siteIds.length;
    index += MAX_SITE_IDS_PER_D1_QUERY
  )
    chunks.push(siteIds.slice(index, index + MAX_SITE_IDS_PER_D1_QUERY));

  const buildForChunk: Array<(chunk: string[]) => CompiledMutation> = [
    (chunk) =>
      compileD1Mutation(
        deleteFrom(schema.visits, (columns) =>
          inSubquery(columns.site_pk, sitePksForSiteIds(chunk)),
        ),
        { tag: "admin.teams.delete_site_settings" },
      ),
    (chunk) =>
      compileD1Mutation(
        deleteFrom(schema.visit_hourly_rollups, (columns) =>
          inSubquery(columns.site_pk, sitePksForSiteIds(chunk)),
        ),
        { tag: "admin.teams.delete_site_settings" },
      ),
    (chunk) =>
      compileD1Mutation(
        deleteFrom(schema.visit_hourly_aggregation_state, (columns) =>
          inSubquery(columns.site_pk, sitePksForSiteIds(chunk)),
        ),
        { tag: "admin.teams.delete_site_settings" },
      ),
    (chunk) =>
      compileD1Mutation(
        deleteFrom(schema.configs, (columns) =>
          inList(
            columns.config_key,
            chunk.map((siteId) => `site:${siteId}`),
          ),
        ),
        { tag: "admin.teams.delete_site_settings" },
      ),
  ];

  // Category-outer like the other tables: every chunk of one table before the next.
  const eventByChunk = chunks.map((chunk) =>
    eventDeletionMutations(chunk, "admin.teams.delete_events"),
  );
  const eventMutations = (eventByChunk[0] ?? []).flatMap((_, index) =>
    eventByChunk.map((mutations) => mutations[index]!),
  );
  return [
    ...eventMutations,
    ...buildForChunk.flatMap((build) => chunks.map(build)),
  ];
}
