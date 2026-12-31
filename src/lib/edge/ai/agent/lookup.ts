import { createDatabaseRuntime } from "@/lib/db";
import type { Env } from "@/lib/edge/types";

import type { AgentSite } from "./access";
import type { SavedDefinition } from "./cli-read";
import { CliUsageError } from "./ranges";

const EVENT_CONDITION =
  /\bevent\.(name|key)\s+(eq|neq|in|notIn)\s+("(?:[^"\\]|\\.)*"|\[(?:[^\]"]|"(?:[^"\\]|\\.)*")*\])/g;
const stringsOf = (text: string) =>
  [...text.matchAll(/"(?:[^"\\]|\\.)*"/g)].map(([quoted]) => {
    try {
      return JSON.parse(quoted) as string;
    } catch {
      // The filter language refuses it as well, with a better message.
      return quoted.slice(1, -1);
    }
  });
/** Orders are system events, which have no name in the filter language. */
export const withSystemEvents = (condition: string) =>
  condition.replace(
    EVENT_CONDITION,
    (whole, field: string, operator: string, value: string) => {
      const names = stringsOf(value);
      if (field === "key" || !names.some((name) => name.startsWith("@")))
        return whole;
      const keys = names.map((name) =>
        JSON.stringify(`${name.startsWith("@") ? "system" : "custom"}:${name}`),
      );
      return `event.key ${operator} ${value.startsWith("[") ? `[${keys.join(", ")}]` : keys[0]!}`;
    },
  );

/** Finds what the model calls by its name. */
export function createLookup(
  env: Env,
  sites: readonly AgentSite[],
  pageSiteId: string | null | undefined,
) {
  const db = createDatabaseRuntime(env.DB);
  /** By name, domain or id. Without any, the site of the page. */
  const siteOf = (wanted: string | undefined): AgentSite => {
    const list = () =>
      sites
        .slice(0, 30)
        .map((s) => `${s.name} (${s.domain})`)
        .join(", ") + (sites.length > 30 ? ", ..." : "");
    if (sites.length === 0)
      throw new CliUsageError("The user has no access to any site.");
    if (wanted === undefined) {
      if (!pageSiteId && sites.length === 1) return sites[0]!;
      const site = sites.find(({ id }) => id === pageSiteId);
      if (site) return site;
      throw new CliUsageError(
        pageSiteId
          ? `The user can no longer read this site. Sites: ${list()}.`
          : `Name a site with --site. Sites: ${list()}. For all of them use the command sites.`,
      );
    }
    const text = wanted.trim().toLowerCase();
    const exact = sites.filter((s) =>
      [s.id, s.name, s.domain].some((x) => x.trim().toLowerCase() === text),
    );
    const matches =
      exact.length > 0
        ? exact
        : sites.filter((s) => s.domain.toLowerCase().startsWith(`${text}.`));
    if (matches.length === 0)
      throw new CliUsageError(
        `There is no site "${wanted}". Sites: ${list()}. For all of them use the command sites.`,
      );
    if (matches.length > 1) {
      const own = matches.find(({ id }) => id === pageSiteId);
      if (own) return own;
      throw new CliUsageError(
        `Several sites are called "${wanted}". Use the id: ${matches.map((s) => `${s.id} (${s.domain}, ${s.teamName})`).join(", ")}.`,
      );
    }
    return matches[0]!;
  };

  const readDefinitions = async (siteId: string): Promise<SavedDefinition[]> =>
    (
      await db.all<SavedDefinition>({
        sql: "SELECT id, kind, name, config_json AS configJson FROM analysis_definitions WHERE site_id = ? AND archived_at IS NULL AND kind IN ('goal', 'funnel') ORDER BY kind DESC, name LIMIT 100",
        bindings: [siteId],
        tag: "ai.agent.definitions",
      })
    ).results;

  /** A name that never occurred would read as a true zero. */
  const checkEventNames = async (siteId: string, condition: string) => {
    const names = [...condition.matchAll(EVENT_CONDITION)].flatMap(
      ([, field, , value]) =>
        field === "name"
          ? stringsOf(value!)
          : stringsOf(value!)
              .filter((key) => key.startsWith("custom:"))
              .map((key) => key.slice("custom:".length)),
    );
    if (names.length === 0) return;
    const known = (
      await db.all<{ name: string }>({
        sql: "SELECT name FROM event_names WHERE site_pk = (SELECT site_pk FROM site_identities WHERE site_id = ?) ORDER BY name LIMIT 1000",
        bindings: [siteId],
        tag: "ai.agent.event_names",
      })
    ).results.map(({ name }) => name);
    const unknown = names.find((name) => !known.includes(name));
    if (unknown === undefined || known.length === 1000) return;
    throw new CliUsageError(
      `No event "${unknown}" was ever recorded on this site. Events: ${
        known
          .filter((name) => !name.startsWith("@"))
          .slice(0, 50)
          .join(", ") || "none"
      }. An order is event.name eq "@purchase".`,
    );
  };

  return { siteOf, readDefinitions, checkEventNames };
}
