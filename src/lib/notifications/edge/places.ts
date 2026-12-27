import {
  compileD1Query,
  createD1DatabaseClient,
  filter,
  inList,
  project,
  scan,
  schema,
} from "@/lib/db";
import type { Env } from "@/lib/edge/types";
import {
  type NotificationPlaces,
  notificationSiteIds,
} from "@/lib/notifications/links";
import type { NotificationMessage } from "@/lib/notifications/message";
import { getProjectSlug } from "@/lib/project-slug";

/** A statement can have 100 parameters. */
const BATCH = 90;

function batches(ids: Iterable<string>): string[][] {
  const all = [...new Set(ids)];
  return Array.from({ length: Math.ceil(all.length / BATCH) }, (_, index) =>
    all.slice(index * BATCH, (index + 1) * BATCH),
  );
}

/** Where the teams and sites of these messages are found now. */
export async function loadNotificationPlaces(
  env: Pick<Env, "DB">,
  messages: readonly Pick<
    NotificationMessage,
    "teamId" | "siteId" | "type" | "data"
  >[],
): Promise<NotificationPlaces> {
  const client = createD1DatabaseClient(env.DB);
  const allTeams = scan(schema.teams);
  const teams = project(allTeams, {
    id: allTeams.columns.id,
    slug: allTeams.columns.slug,
  });
  const allSites = scan(schema.sites);
  const sites = project(allSites, {
    id: allSites.columns.id,
    teamId: allSites.columns.team_id,
    domain: allSites.columns.domain,
    projectSlug: allSites.columns.project_slug,
  });
  const [teamRows, siteRows] = await Promise.all([
    Promise.all(
      batches(messages.map(({ teamId }) => teamId)).map((ids) =>
        client.all(
          compileD1Query(filter(teams, inList(teams.columns.id, ids)), {
            tag: "notifications.teams.places",
          }),
        ),
      ),
    ),
    Promise.all(
      batches(messages.flatMap(notificationSiteIds)).map((ids) =>
        client.all(
          compileD1Query(filter(sites, inList(sites.columns.id, ids)), {
            tag: "notifications.sites.places",
          }),
        ),
      ),
    ),
  ]);
  return {
    teams: Object.fromEntries(
      teamRows.flatMap(({ results }) =>
        results.map(({ id, slug }) => [id, slug] as const),
      ),
    ),
    sites: Object.fromEntries(
      siteRows.flatMap(({ results }) =>
        results.map(
          ({ id, teamId, domain, projectSlug }) =>
            [
              id,
              {
                teamId,
                slug: getProjectSlug({ id: String(id), domain, projectSlug }),
              },
            ] as const,
        ),
      ),
    ),
  };
}
