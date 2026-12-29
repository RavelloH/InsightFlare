import { createDatabaseRuntime } from "@/lib/db";
import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { Env } from "@/lib/edge/types";

const MAX_NAMED_SITES = 20;
const MAX_VISITS_PER_SITE = 1_000;
const MAX_VISITS = 4_000;
const MAX_EVENTS_PER_SITE = 200;

const VISIT_NAMES = [
  "page",
  "source",
  "country",
  "city",
  "browser",
  "os",
  "language",
  "campaign",
  "utm_source",
  "utm_medium",
] as const;
type VisitName = (typeof VISIT_NAMES)[number];

export interface NamedSite {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
}
/** The most common names come first. */
export type KnownNames = Record<
  /** Events are keys like `custom:signup`. */
  VisitName | "events",
  readonly string[]
>;

export async function readSitesOfTeam(
  env: Pick<Env, "DB">,
  teamId: string,
): Promise<NamedSite[]> {
  const { results } = await createDatabaseRuntime(env.DB).all<{
    id: string;
    name: string;
    domain: string;
  }>({
    sql: `SELECT id, name, domain FROM sites WHERE team_id = ?
      ORDER BY created_at, id`,
    bindings: [teamId],
    tag: "ai.names.sites",
  });
  return results;
}

/**
 * The team is checked again, as a site can be moved to another one meanwhile.
 * Plain rows, as D1 also bills what a statement groups and sorts.
 */
const VISITS_SQL = `
SELECT pathname AS page, referrer_host AS source, country, city, browser, os,
  language, utm_campaign AS campaign, utm_source, utm_medium
FROM visits
WHERE site_pk = (
  SELECT identity.site_pk FROM site_identities AS identity
  JOIN sites ON sites.id = identity.site_id
  WHERE sites.id = ? AND sites.team_id = ?
)
ORDER BY started_at DESC LIMIT ?`;
const EVENTS_SQL = `
SELECT names.name, names.id < 0 AS isSystem
FROM site_identities AS site
JOIN sites ON sites.id = site.site_id
JOIN event_names AS names ON names.owner_scope IN (site.site_pk, 0)
WHERE sites.id = ? AND sites.team_id = ? AND EXISTS (
  SELECT 1 FROM events
  WHERE events.site_pk = site.site_pk AND events.event_name_id = names.id
)
LIMIT ?`;

function byFrequency(values: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const value of values)
    if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([value]) => value);
}

/** Names that recent visits and any events of these sites have. */
export async function readKnownNames(
  env: Pick<Env, "DB">,
  teamId: string,
  sites: readonly NamedSite[],
): Promise<Map<string, KnownNames>> {
  const read = sites.slice(0, MAX_NAMED_SITES);
  if (read.length === 0) return new Map();
  const visits = Math.min(
    MAX_VISITS_PER_SITE,
    Math.floor(MAX_VISITS / read.length),
  );
  const results = await createDatabaseRuntime(env.DB).batch(
    read.flatMap(({ id }) => [
      {
        sql: VISITS_SQL,
        bindings: [id, teamId, visits],
        tag: "ai.names.visits",
      },
      {
        sql: EVENTS_SQL,
        bindings: [id, teamId, MAX_EVENTS_PER_SITE],
        tag: "ai.names.events",
      },
    ]),
  );
  return new Map(
    read.map(({ id }, index) => {
      const rows = (results[index * 2]?.results ?? []) as Record<
        VisitName,
        string
      >[];
      const events = (results[index * 2 + 1]?.results ?? []) as {
        name: string;
        isSystem: number;
      }[];
      const names = Object.fromEntries(
        VISIT_NAMES.map((field) => [
          field,
          byFrequency(rows.map((row) => row[field].trim())),
        ]),
      ) as Record<VisitName, string[]>;
      return [
        id,
        {
          ...names,
          events: events.map(({ name, isSystem }) =>
            eventKey(name, isSystem === 1),
          ),
        },
      ];
    }),
  );
}

/** One list for several sites, in turns, so that no site takes all places. */
export function mergeKnownNames(all: readonly KnownNames[]): KnownNames {
  const merge = (field: keyof KnownNames) => {
    const names = new Set<string>();
    const longest = Math.max(0, ...all.map((item) => item[field].length));
    for (let index = 0; index < longest; index += 1)
      for (const { [field]: list } of all)
        if (list[index]) names.add(list[index]);
    return [...names];
  };
  return Object.fromEntries(
    [...VISIT_NAMES, "events" as const].map((field) => [field, merge(field)]),
  ) as Record<keyof KnownNames, string[]>;
}
