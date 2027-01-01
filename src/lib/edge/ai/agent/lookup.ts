import { SYSTEM_EVENTS } from "@insightflare/sdk-core/registry";

import { createDatabaseRuntime } from "@/lib/db";
import type { Env } from "@/lib/edge/types";

import type { AgentSite } from "./access";
import type { SavedDefinition } from "./cli-read";
import { CliUsageError } from "./ranges";

/** Also matches other values, so that nothing is found inside of them. */
const EVENT_CONDITION =
  /"(?:[^"\\]|\\.)*"|(\bevent\.|\$\.)(name|key)\s+(eq|neq|in|notIn)\s+("(?:[^"\\]|\\.)*"|\[(?:[^\]"]|"(?:[^"\\]|\\.)*")*\])/g;
const stringsOf = (text: string) =>
  [...text.matchAll(/"(?:[^"\\]|\\.)*"/g)].map(([quoted]) => {
    try {
      return JSON.parse(quoted) as string;
    } catch {
      // The filter language refuses it as well, with a better message.
      return quoted.slice(1, -1);
    }
  });
/** A selection such as VISITOR { ... } that nothing follows can only mean that. */
const withExists = (condition: string) =>
  condition.replace(
    /"(?:[^"\\]|\\.)*"|\}(?=\s*(?:$|\}|(?:and|or)\b))/gi,
    (part) => (part === "}" ? "} exists" : part),
  );
/**
 * As the filter language has it: orders are system events, which have no name
 * there.
 */
export const withSystemEvents = (condition: string) =>
  withExists(condition).replace(
    EVENT_CONDITION,
    (
      whole,
      owner: string | undefined,
      field: string,
      operator: string,
      value: string,
    ) => {
      if (owner === undefined) return whole;
      const names = stringsOf(value);
      if (field === "key" || !names.some((name) => name.startsWith("@")))
        return whole;
      const keys = names.map((name) =>
        JSON.stringify(`${name.startsWith("@") ? "system" : "custom"}:${name}`),
      );
      return `${owner}key ${operator} ${value.startsWith("[") ? `[${keys.join(", ")}]` : keys[0]!}`;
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

  /** The first ones, or all of them with a limit of -1. */
  const readDefinitions = async (
    siteId: string,
    limit = 100,
  ): Promise<SavedDefinition[]> =>
    (
      await db.all<SavedDefinition>({
        sql: "SELECT id, kind, name, config_json AS configJson, config_version AS configVersion FROM analysis_definitions WHERE site_id = ? AND archived_at IS NULL AND kind IN ('goal', 'funnel') ORDER BY kind DESC, name LIMIT ?",
        bindings: [siteId, limit],
        tag: "ai.agent.definitions",
      })
    ).results;

  /** A name that never occurred would read as a true zero. */
  const checkEventNames = async (siteId: string, condition: string) => {
    const conditions = [...condition.matchAll(EVENT_CONDITION)].filter(
      ([, owner]) => owner !== undefined,
    );
    const system = SYSTEM_EVENTS.map(({ name }) => `system:${name}`);
    const wrong = conditions
      .flatMap(([, , field, , value]) =>
        field === "key" ? stringsOf(value!) : [],
      )
      .find((key) => key.startsWith("system:") && !system.includes(key));
    if (wrong !== undefined)
      throw new CliUsageError(
        `There is no event "${wrong.slice("system:".length)}". Those with an @ are: ${SYSTEM_EVENTS.map(({ name }) => name).join(", ")}.`,
      );
    const names = conditions.flatMap(([, , field, , value]) =>
      field === "name"
        ? stringsOf(value!)
        : stringsOf(value!)
            .filter((key) => key.startsWith("custom:"))
            .map((key) => key.slice("custom:".length)),
    );
    if (names.length === 0) return;
    const read = async (which: string, ...bindings: string[]) =>
      (
        await db.all<{ name: string }>({
          sql: `SELECT name FROM event_names WHERE site_pk = (SELECT site_pk FROM site_identities WHERE site_id = ?) AND ${which}`,
          bindings: [siteId, ...bindings],
          tag: "ai.agent.event_names",
        })
      ).results.map(({ name }) => name);
    const known = await read(
      "name IN (SELECT value FROM json_each(?))",
      JSON.stringify(names),
    );
    const unknown = names.find((name) => !known.includes(name));
    if (unknown === undefined) return;
    const others = await read("name NOT LIKE '@%' ORDER BY name LIMIT 50");
    throw new CliUsageError(
      `No event "${unknown}" was ever recorded on this site. Events: ${
        others.join(", ") || "none"
      }. An order is event.name eq "@purchase".`,
    );
  };

  return { siteOf, readDefinitions, checkEventNames };
}
