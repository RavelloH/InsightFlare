import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";
import { describeMcpError, mcpErrorCode } from "@/lib/mcp/errors";

import { agentPrincipal, type AgentSite } from "./access";
import {
  commandHelp,
  type CommandName,
  DIMENSIONS,
  FILTERED,
  filterErrorHelp,
  filterHelp,
  MAX_FILTERED_VALUES,
  SESSION_FIELDS,
} from "./cli-help";
import {
  fillTimes,
  funnelTable,
  readCommand,
  type ReadInput,
  round,
  type RunQuery,
  type SavedDefinition,
  WIDE,
  wideOf,
} from "./cli-read";
import {
  assertShared,
  isAboutWhole,
  PLACES,
  sharedCondition,
  usesDetails,
} from "./details";
import { createLookup, withSystemEvents } from "./lookup";
import { readNotes } from "./notes";
import type { CallOutcome } from "./outcome";
import { isPropertyName } from "./properties";
import { type CliRange, CliUsageError, Ranges } from "./ranges";
import { conditionOf, readSteps } from "./steps";
import {
  type CliColumn,
  type CliResult,
  type CliTable,
  type CliValue,
  distinctColumns,
  printResult,
} from "./table";

const MAX_COMMANDS = 8;
const MAX_CONCURRENT_QUERIES = 4;
const MAX_SITE_ROWS = 50;
const MAX_TEAMS = 10;
const QUERIES_PER_TEAM = 4;
/**
 * With a filter, each team takes a query and each of its sites two. This many
 * sites fit into one invocation.
 */
const filteredSites = (teams: number, periods: number) =>
  Math.floor(
    ((QUERIES_PER_TEAM * MAX_TEAMS) / periods -
      Math.min(teams, MAX_TEAMS / periods)) /
      2,
  );
const OPTIONS = [
  "site",
  "range",
  "compare",
  "filter",
  "by",
  "and",
  "limit",
  "metric",
  "from",
  "after",
  "before",
  "within",
] as const;
type Option = (typeof OPTIONS)[number];
/** Names that models use for the same breakdown. */
const BY_ALIASES: Readonly<Record<string, string>> = {
  utm_campaign: "campaign",
  referrer: "source",
  path: "page",
  date: "day",
};

/** Where the user was when the question was asked. */
export interface CliPage {
  siteId?: string;
  from: number;
  to: number;
  /** In the filter language of the dashboard. */
  filter?: string;
}

/** The results of a conversation, by number. */
export interface CliResults {
  get(id: string): CliResult | undefined;
  /** Keeps a result and returns its number, e.g. "r3". */
  add(result: CliResult): string;
  ids(): string[];
}

export interface CliInput {
  env: Env;
  userId: string;
  /** What the user may read at this moment. */
  sites: readonly AgentSite[];
  /** Whether an administrator shares event properties, regions and cities. */
  details: boolean;
  page: CliPage;
  timeZone: string;
  now: number;
  signal: AbortSignal;
  results: CliResults;
  /** Commands that did not work before in the same answer. */
  failed?: ReadonlySet<string>;
}

const aliasOf = (value: string | undefined) =>
  value === undefined ? undefined : (BY_ALIASES[value] ?? value);

/** Names of events may have brackets and quotes as well. */
const CONDITION =
  /^[\s(]*(?:not\b[\s(]*)?(?:(?:visitor|session|event|page)\s*\{|count\w*\s*\(|(?:\$|[a-z]\w*)\.\S+\s+(?:n?eq|[gl]te?|in|notIn|exists|contains|[a-z]+With|[a-z]*Contains?|matches)\b)/i;
const ORDER = 'event.key eq "system:@purchase"';

const HOUR_MS = 3_600_000;
const MAX_WITHIN_HOURS = 24 * 90;
/** How long a visitor has for all steps, or null for one session. */
function withinOf(value: string | undefined): number | null {
  if (value === undefined) return null;
  const match = /^(\d{1,4})(h|d)$/.exec(value);
  const hours = Number(match?.[1]) * (match?.[2] === "d" ? 24 : 1);
  if (!(hours > 0 && hours <= MAX_WITHIN_HOURS))
    throw new CliUsageError(
      "--within takes a time such as 24h or 7d, up to 90d.",
    );
  return hours * HOUR_MS;
}

const ESTIMATED = "Visitors are estimates.";

/** The help of other tools that share an error is not there for this one. */
const ownWords = (text: string) =>
  text
    .split(/(?<=\.)\s+/)
    .filter((part) => !/get_help|discover|process_filter|query_/.test(part))
    .join(" ");

/** Splits a line like a shell does, with quotes but without anything else. */
export function splitWords(line: string): string[] {
  const words: string[] = [];
  const pattern =
    /\s*(?:'([^']*)'|"((?:[^"\\]|\\.)*)"|((?:[^\s'"]|(?<=\S)['"])+))/gy;
  let end = 0;
  for (let m = pattern.exec(line); m; m = pattern.exec(line)) {
    words.push(m[1] ?? m[2]?.replace(/\\(.)/g, "$1") ?? m[3]!);
    end = pattern.lastIndex;
  }
  if (line.slice(end).trim())
    throw new CliUsageError(`A quote is not closed in: ${line}`);
  return words;
}

function parseLine(line: string) {
  const [name = "", ...rest] = splitWords(line);
  const args: string[] = [];
  const options: Partial<Record<Option, string>> = {};
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (!word.startsWith("--")) {
      args.push(word);
      continue;
    }
    const split = word.indexOf("=");
    const key = word.slice(2, split < 0 ? undefined : split) as Option;
    if (!OPTIONS.includes(key))
      throw new CliUsageError(
        `There is no option --${key}. Options: ${OPTIONS.map((x) => `--${x}`).join(", ")}.`,
      );
    const value = split < 0 ? rest[++i] : word.slice(split + 1);
    if (value === undefined) throw new CliUsageError(`--${key} needs a value.`);
    // Taking the last one would answer another question without a word.
    if (options[key] !== undefined)
      throw new CliUsageError(
        `--${key} is given twice. Use one value, or two commands.`,
      );
    options[key] = value;
  }
  return { name, args, options };
}

/** The commands of a call, one on each line. */
export const commandLines = (commands: string): string[] =>
  commands
    .split("\n")
    .map((line) => line.trim().replace(/^\$\s*/, ""))
    .filter((line) => line && !line.startsWith("#"));

/**
 * The most queries of D1 that a command takes, by what the user can read. The
 * free plan allows 50 in one invocation.
 */
export function queriesOf(
  line: string,
  { teams, sites } = { teams: MAX_TEAMS, sites: Infinity },
): number {
  let command: ReturnType<typeof parseLine>;
  try {
    command = parseLine(line);
  } catch {
    return 0;
  }
  const { name, args, options } = command;
  if (name === "help" || name === "show") return 0;
  const periods = options.compare === undefined ? 1 : 2;
  if (name === "sites")
    return !options.filter || options.filter === "none"
      ? QUERIES_PER_TEAM * Math.min(teams * periods, MAX_TEAMS)
      : Math.min(teams * periods, MAX_TEAMS) +
          2 * periods * Math.min(sites, filteredSites(teams, periods));
  const by = aliasOf(options.by);
  const and = aliasOf(options.and);
  const groups = 1 + 3 * MAX_FILTERED_VALUES;
  let queries = name === "revenue" ? 6 : 4;
  if (by && and && name === "traffic") {
    const together = [DIMENSIONS, SESSION_FIELDS].some(
      (fields) => fields[by] && fields[and],
    );
    // By time, all groups may be too many, and then the largest are read.
    if (!together) queries = groups;
    else if ((by === "day" || and === "day") && (FILTERED[by] || FILTERED[and]))
      queries = 4 + groups;
  } else if (by === "weekday" || by === "hour_of_day") queries = 15;
  else if (
    by &&
    FILTERED[by] &&
    (name === "goal" || name === "speed" || (name === "events" && args.length))
  )
    queries = groups;
  // The rest is for the saved goals and the names of events.
  return 3 + queries * periods;
}

function wholeNumber(
  text: string | undefined,
  option: string,
  fallback: number,
  max: number,
): number {
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1)
    throw new CliUsageError(`--${option} takes a whole number above 0.`);
  return Math.min(value, max);
}

/** The rows of both periods side by side, with the change of each value. */
export function compareTables(
  now: CliTable,
  before: CliTable,
  { series, cut, sort }: { series: boolean; cut: boolean; sort: boolean },
): CliTable {
  const keys = now.columns.filter((column) => column.key).length;
  // Events are columns by day, and each period has its own ones in its own order.
  const measuresOf = (table: CliTable) =>
    table.columns.filter((column) => !column.key);
  const measures = measuresOf(now);
  for (const column of measuresOf(before))
    if (!measures.some(({ name }) => name === column.name))
      measures.push(column);
  const idOf = (row: CliValue[]) => JSON.stringify(row.slice(0, keys));
  // A row that is missing in one period had nothing there, unless that period
  // was cut: then nobody knows.
  const missing = measures.map(({ name, add }) =>
    !cut && (add || ["sessions", "visitors"].includes(name)) ? 0 : null,
  );
  const readerOf = (table: CliTable) => {
    const places = measures.map(({ name }) =>
      table.columns.findIndex((column) => !column.key && column.name === name),
    );
    const hidden = table.columns.some(({ rest }) => rest);
    return (row: CliValue[] | undefined, i: number): CliValue =>
      places[i]! < 0
        ? hidden
          ? null
          : missing[i]!
        : row
          ? row[places[i]!]!
          : missing[i]!;
  };
  const [valueNow, valueBefore] = [readerOf(now), readerOf(before)];
  const join = (
    names: CliValue[],
    a: CliValue[] | undefined,
    b: CliValue[] | undefined,
  ): CliValue[] => [
    ...names,
    ...measures.flatMap(({ name }, i): CliValue[] => {
      const x = valueNow(a, i);
      const y = valueBefore(b, i);
      if (typeof x !== "number" || typeof y !== "number") return [x, y, null];
      const sign = x >= y ? "+" : "";
      if (name.includes("rate"))
        return [x, y, `${sign}${round((x - y) * 100, 2)}pt`];
      if (y === 0) return [x, y, x === 0 ? null : "new"];
      return [x, y, `${sign}${round((x / y - 1) * 100, 1)}%`];
    }),
  ];
  const columns: CliColumn[] = [
    ...now.columns.slice(0, keys),
    ...(series ? [{ name: "previous_day" }] : []),
    ...measures.flatMap((column) => [
      column,
      { name: `${column.name}_before`, add: column.add },
      { name: `${column.name}_change` },
    ]),
  ];
  if (series)
    return {
      columns,
      rows: now.rows.map((row, i) =>
        join(
          [...row.slice(0, keys), before.rows[i]?.[0] ?? null],
          row,
          before.rows[i],
        ),
      ),
    };
  const left = new Map(before.rows.map((row) => [idOf(row), row]));
  const rows = now.rows.map((row) => {
    const other = left.get(idOf(row));
    left.delete(idOf(row));
    return join(row.slice(0, keys), row, other);
  });
  // What disappeared matters as much as what is there.
  for (const row of left.values())
    rows.push(join(row.slice(0, keys), undefined, row));
  if (sort && keys > 0) {
    const size = (row: CliValue[]) =>
      Math.max(Number(row[keys]), Number(row[keys + 1]));
    rows.sort((a, b) => size(b) - size(a));
  }
  return { columns, rows };
}

/** Lets a few queries run at once, so that one call does not flood D1. */
function limitConcurrency(max: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= max) await new Promise<void>((go) => waiting.push(go));
    else running++;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

/**
 * The commands of the model. Each one is a few queries of the core that MCP
 * uses as well, with its validation, its limits and its checks of access.
 */
export function createCli(input: CliInput) {
  const { env, userId, sites, details, page, now, signal, results } = input;
  const COMMANDS = commandHelp(details);
  const FILTER_HELP = filterHelp(details);
  const FILTER_ERROR_HELP = filterErrorHelp(details);
  const ranges = new Ranges(now, input.timeZone);
  const limited = limitConcurrency(MAX_CONCURRENT_QUERIES);
  const cores = new Map<string, ReturnType<typeof toolsFor>>();
  const coreOf = (teamId: string) => {
    let core = cores.get(teamId);
    if (!core) {
      core = toolsFor(
        env,
        agentPrincipal(userId, teamId, sites, details),
        signal,
        now,
      );
      cores.set(teamId, core);
    }
    return core;
  };
  const queryOf =
    (
      teamId: string,
      subject: { type: "site" | "team"; id: string },
      note: (text: string) => void,
      cut: () => void,
    ): RunQuery =>
    async <T>(
      type: string,
      view: string | undefined,
      params: object | undefined,
      time: { from: number; to: number },
      filter: string | undefined,
      onMore: () => void = cut,
    ) =>
      limited(async () => {
        signal.throwIfAborted();
        const { data, meta } = (await coreOf(teamId)("query", {
          type,
          ...(view ? { view } : {}),
          subject,
          timeRange: {
            kind: "absolute",
            from: new Date(time.from).toISOString(),
            to: new Date(time.to).toISOString(),
            timeZone: input.timeZone,
          },
          ...(filter ? { filter: { type: "dsl", expression: filter } } : {}),
          ...(params ? { params } : {}),
        })) as {
          data: T;
          meta?: { approximateVisitors?: boolean };
        };
        if (meta?.approximateVisitors) note(ESTIMATED);
        const { pagination } = (data ?? {}) as {
          pagination?: { hasMore?: boolean };
        };
        if (pagination?.hasMore) onMore();
        if (data === null) throw new Error("data_unavailable");
        return data;
      });

  const { siteOf, readDefinitions, checkEventNames } = createLookup(
    env,
    sites,
    page.siteId,
  );

  const describeDefinition = ({ kind, name, configJson }: SavedDefinition) => {
    let condition = "";
    try {
      const config = JSON.parse(configJson) as {
        filterDsl?: string;
        steps?: Array<{ filterDsl: string }>;
      };
      condition =
        (config.filterDsl === undefined
          ? undefined
          : sharedCondition(config.filterDsl, details)) ??
        config.steps
          ?.map((step) => sharedCondition(step.filterDsl, details))
          .join("  ->  ") ??
        "";
    } catch {
      // The name still says that it exists.
    }
    return `${kind} "${name}": ${condition}`;
  };

  /** A funnel that is not saved, within one session or some time. */
  const readNewFunnel = async (
    siteId: string,
    conditions: readonly string[],
    time: CliRange,
    filter: string | undefined,
    windowMs: number | null,
  ): Promise<CliTable> => {
    const progressionScope = windowMs === null ? "session" : "visitor";
    return funnelTable(
      conditions,
      await limited(() => {
        // It may have waited for others.
        signal.throwIfAborted();
        return readSteps(
          env,
          siteId,
          time,
          input.timeZone,
          {
            filterDslVersion: 1,
            progressionScope,
            conversionWindowMs: windowMs,
            steps: conditions.map((text, i) => ({
              id: `step-${i + 1}`,
              filterDsl: conditionOf(text, details),
            })),
          },
          filter ? { text: filter, details } : undefined,
        );
      }),
      progressionScope,
    );
  };

  /** Everything the user can read, one query for each team. */
  const readAllSites = async (
    time: CliRange,
    filter: string | undefined,
    note: (text: string) => void,
    cut: () => void,
    periods: number,
  ): Promise<CliTable> => {
    const teams = [...new Set(sites.map(({ teamId }) => teamId))];
    const maxTeams = MAX_TEAMS / periods;
    if (teams.length > maxTeams) cut();
    let left = filteredSites(teams.length, periods);
    const limits = teams.slice(0, maxTeams).map((teamId) => {
      if (!filter) return MAX_SITE_ROWS;
      const size = sites.filter((s) => s.teamId === teamId).length;
      const limit = Math.min(size, left);
      left -= limit;
      if (limit < size) {
        cut();
        note("With a filter not all sites are read. Name others with --site.");
      }
      return limit;
    });
    // Rows are told apart by what they are called.
    const nameOf = (id: string, teamName: string, name: string) =>
      sites.filter((s) => s.teamName === teamName && s.name === name).length > 1
        ? `${name} (${id})`
        : name;
    const parts = await Promise.all(
      teams.slice(0, maxTeams).map(async (teamId, i) => {
        if (limits[i] === 0) return [];
        const { items } = await queryOf(
          teamId,
          { type: "team", id: teamId },
          note,
          cut,
        )<{
          items: Array<{
            siteId: string;
            name: string;
            metrics: Parameters<typeof wideOf>[0];
          }>;
        }>("traffic", "sites", { limit: limits[i] }, time, filter);
        const team = sites.find((s) => s.teamId === teamId)!.teamName;
        return items.map((x): CliValue[] => [
          nameOf(x.siteId, team, x.name),
          ...(teams.length > 1 ? [team] : []),
          ...wideOf(x.metrics),
        ]);
      }),
    );
    return {
      columns: [
        { name: "site", key: true },
        ...(teams.length > 1 ? [{ name: "team", key: true }] : []),
        ...WIDE,
      ],
      rows: parts.flat(),
    };
  };

  async function run(line: string): Promise<CliResult | string> {
    const { name, args, options } = parseLine(line);
    if (name === "help") {
      const [topic = ""] = args;
      if (topic === "filter") return FILTER_HELP;
      return Object.hasOwn(COMMANDS, topic)
        ? COMMANDS[topic as CommandName]
        : [...Object.values(COMMANDS), FILTER_HELP].join("\n");
    }
    if (!Object.hasOwn(COMMANDS, name))
      throw new CliUsageError(
        `There is no command "${name}". Commands: ${Object.keys(COMMANDS).join(", ")}.`,
      );
    const command = name as CommandName;
    if (command === "show") {
      const [id = ""] = args;
      const result = results.get(id);
      if (!result)
        throw new CliUsageError(
          `There is no result "${id}". Results: ${results.ids().join(", ") || "none"}.`,
        );
      if (!canReuse(result, sites))
        throw new CliUsageError(
          `The user can no longer read the site of ${id}.`,
        );
      return printResult(
        id,
        result,
        wholeNumber(options.from, "from", 1, 1_000_000),
        200,
      );
    }
    if (args.length > 1 && command !== "funnel")
      throw new CliUsageError(
        `${command} takes one name. Put a name or condition with spaces into single quotes.`,
      );
    const takesName = ["events", "props", "goal", "funnel", "attribution"];
    if (args.length > 0 && !takesName.includes(command))
      throw new CliUsageError(
        `${command} takes no name, only options such as --by and --filter.`,
      );
    const by =
      command === "attribution" && options.by === "path"
        ? options.by
        : aliasOf(options.by);
    const and = aliasOf(options.and);
    if (
      and !== undefined &&
      command !== "traffic" &&
      !(command === "attribution" && by === "path")
    )
      throw new CliUsageError("Only traffic takes --and. Use --filter here.");
    if (
      command !== "paths" &&
      (options.after !== undefined || options.before !== undefined)
    )
      throw new CliUsageError("Only paths takes --after and --before.");
    if (command === "notes" && (by || options.compare !== undefined))
      throw new CliUsageError("notes takes only --site, --range and --limit.");
    const windowMs = withinOf(options.within);
    if (windowMs !== null && !(command === "funnel" && args.length > 1))
      throw new CliUsageError(
        "Only a funnel of conditions takes --within. A saved one has its own time.",
      );
    if (command === "funnel" && args.length > 1 && by !== undefined)
      throw new CliUsageError("funnel takes no --by. Use --filter for a part.");
    assertShared(
      details,
      [by, and].some((x) => x !== undefined && PLACES.includes(x)),
      isPropertyName(by) || isPropertyName(options.metric),
      usesDetails(options.filter),
      // One argument of a funnel is the name of a saved one.
      (command === "goal" || args.length > 1) && args.some(usesDetails),
    );
    const limit = wholeNumber(options.limit, "limit", 20, 100);
    const everywhere = command === "sites";
    const site = everywhere ? undefined : siteOf(options.site);
    const range =
      options.range === undefined
        ? ranges.ofPage(page.from, page.to)
        : ranges.read(options.range);
    // The filter of a page is about its own site.
    const inherited =
      everywhere ||
      command === "notes" ||
      (site && page.siteId && site.id !== page.siteId)
        ? undefined
        : page.filter;
    const filter =
      options.filter === undefined
        ? inherited
        : options.filter === "none"
          ? undefined
          : withSystemEvents(options.filter);
    const before =
      options.compare === undefined
        ? undefined
        : options.compare === "prev"
          ? ranges.previous(range)
          : options.compare === "prev_month" || options.compare === "prev_year"
            ? ranges.datesBefore(
                range,
                options.compare === "prev_month" ? "month" : "year",
              )
            : ranges.read(options.compare);

    const definitions =
      site && ["goal", "funnel", "attribution"].includes(command)
        ? await readDefinitions(site.id)
        : [];
    if (command === "goal" && args.length === 0)
      return definitions.length > 0
        ? `Saved on ${site!.name}:\n${definitions.map(describeDefinition).join("\n")}`
        : `${site!.name} has no saved goals or funnels. Use goal 'event.name eq "..."' with any condition.`;

    const saved = (name: string, kind?: string) =>
      definitions.some(
        (d) => (d.name === name || d.id === name) && (!kind || d.kind === kind),
      );
    if (command === "goal" && isAboutWhole(filter))
      throw new CliUsageError(
        `goal cannot be read for a part of whole sessions or visitors. Read traffic with that condition and what they reach in one --filter instead, e.g. 'SESSION { $.views gte 3 AND EVENT { $.name eq "signup" } exists } exists'${options.filter === undefined ? ", or use --filter none: the condition is that of the page" : ""}.`,
      );
    /** An event may be given as a condition, which would count as its name. */
    const conversionOf = (name: string) => {
      if (/^@?purchase$/.test(name) || saved(name, "goal")) return name;
      const event =
        /^event\.(?:(?<key>key)|name)\s+eq\s+(?<name>"(?:[^"\\]|\\.)*")$/i.exec(
          name.trim(),
        )?.groups;
      if (event) {
        const { key, name: value } = event;
        const text = JSON.parse(value!) as string;
        // The whole key, as an order or a goal can be called the same.
        const id = key
          ? text
          : `${text.startsWith("@") ? "system" : "custom"}:${text}`;
        return id === "system:@purchase" ? "@purchase" : id;
      }
      if (CONDITION.test(name))
        throw new CliUsageError(
          "attribution takes purchase, the name of an event or of a saved goal, and no other condition. Use --filter for a part of the visits.",
        );
      return `custom:${name}`;
    };
    const names =
      command === "attribution"
        ? args.map(conversionOf)
        : command === "funnel" && args.length > 1
          ? args.map(withSystemEvents)
          : command === "goal" && !saved(args[0]!)
            ? [
                /^@?purchase$/.test(args[0]!)
                  ? ORDER
                  : withSystemEvents(args[0]!),
              ]
            : args;
    if (site)
      await checkEventNames(
        site.id,
        [
          filter,
          ...(command === "goal" || (command === "funnel" && args.length > 1)
            ? names
            : command === "attribution" &&
                names[0] &&
                !/^@?purchase$/.test(names[0]) &&
                !saved(names[0], "goal")
              ? [`event.key eq ${JSON.stringify(names[0])}`]
              : []),
        ].join(" "),
      );

    const notes = new Set<string>();
    let more = false;
    const note = (text: string) => void notes.add(text);
    if (options.compare === "prev" && ranges.isMonth(range))
      note(
        "Compared with as many days just before, not with the calendar month: that is --compare prev_month.",
      );
    const cut = () => {
      more = true;
    };
    const query = site
      ? queryOf(site.teamId, { type: "site", id: site.id }, note, cut)
      : null;
    const read = (
      time: CliRange,
      size: number,
      part: Partial<ReadInput> = {},
    ) =>
      command === "notes" && site
        ? readNotes(env, site.id, time, size, ranges, cut)
        : command === "funnel" && site && args.length > 1
          ? readNewFunnel(site.id, names, time, filter, windowMs)
          : query && site
            ? readCommand(
                {
                  name: command,
                  args: names,
                  options: {
                    by,
                    and,
                    metric: options.metric,
                    after: options.after,
                    before: options.before,
                  },
                  details,
                  site,
                  definitions,
                  filter,
                  ranges,
                  query,
                  note,
                  cut,
                  ...part,
                },
                time,
                size,
              )
            : readAllSites(time, filter, note, cut, before ? 2 : 1);

    // The rows of a day of revenue are one for each currency.
    const interval =
      (by === "day" || by === "hour") &&
      and === undefined &&
      !["retention", "revenue"].includes(command) &&
      !(command === "events" && options.metric)
        ? by
        : null;
    const readRows = async (time: CliRange, size: number) => {
      const rows = await read(time, size);
      return interval ? fillTimes(rows, interval, time, ranges) : rows;
    };

    let table: CliTable;
    const timeKeys = ["day", "hour", "hour_of_day", "weekday"];
    if (before) {
      if (command === "retention")
        throw new CliUsageError(
          "retention has no --compare. Its rows are weeks already.",
        );
      const series = by === "day" || by === "hour";
      if (series && (and !== undefined || command === "revenue"))
        // Several rows of a day have no partner by position.
        throw new CliUsageError(
          "--by day cannot be compared here. Use two commands with their own --range.",
        );
      const [current, old] = await Promise.all([
        readRows(range, 100),
        readRows(before, 100),
      ]);
      const slim = (t: CliTable): CliTable => {
        // Rows with a name show what changed in size; the rates would hide it.
        if (command !== "traffic" || !by) return t;
        const keep = t.columns.map(
          ({ name }) => !["bounce_rate", "avg_session_s"].includes(name),
        );
        return {
          columns: t.columns.filter((_, i) => keep[i]),
          rows: t.rows.map((row) => row.filter((_, i) => keep[i])),
        };
      };
      table = compareTables(slim(current), slim(old), {
        series,
        cut: more,
        sort:
          !["funnel", "speed", "sites", "props"].includes(command) &&
          !timeKeys.includes(by ?? ""),
      });
      if (
        !series &&
        table.rows.length > limit &&
        !timeKeys.includes(by ?? "")
      ) {
        table.rows = table.rows.slice(0, limit);
        more = true;
      }
    } else {
      table = await readRows(range, limit);
      const sessions = table.columns.findIndex((c) => c.name === "sessions");
      if (
        command === "traffic" &&
        by &&
        and === undefined &&
        by !== "hour_of_day" &&
        by !== "weekday"
      ) {
        const whole = await read(range, 1, { options: {} });
        const total = table.columns.map(({ name }, i): CliValue => {
          const at = whole.columns.findIndex((c) => c.name === name);
          return i === 0 ? "TOTAL" : (whole.rows[0]?.[at] ?? null);
        });
        const all = Number(total[sessions]);
        const share = by !== "day" && by !== "hour";
        table = {
          columns: [
            ...table.columns,
            ...(share ? [{ name: "session_share" }] : []),
          ],
          rows: table.rows.map((row) => [
            ...row,
            ...(share
              ? [
                  all
                    ? `${round((Number(row[sessions]) / all) * 100, 1)}%`
                    : null,
                ]
              : []),
          ]),
          total: share ? [...total, null] : total,
        };
      }
    }
    return {
      ...table,
      columns: distinctColumns(table.columns),
      title: line,
      head: [
        site ? site.name : "all sites",
        range.label + (before ? ` compared with ${before.label}` : ""),
        filter ? `filter: ${filter}` : "no filter",
      ].join(" | "),
      range: { from: range.from, to: range.to },
      siteIds: site ? [site.id] : sites.map(({ id }) => id),
      more,
      notes: [...notes],
      meta: {
        version: 1,
        nature: "observed",
        precision: notes.has(ESTIMATED) ? "approximate" : "exact",
        timeZone: input.timeZone,
        readAt: now,
      },
    };
  }

  function explain(error: unknown, line: string): string {
    if (error instanceof CliUsageError) return error.message;
    const { issues, ...described } = describeMcpError(error, "query", {});
    const code = mcpErrorCode(error);
    if (code === "temporarily_unavailable")
      return "The database is overloaded at the moment, which a repetition makes worse. Go on with what you have and say what is missing. Try it once more at the most, for a shorter range.";
    const message = ownWords(described.message) || "This does not work.";
    const recovery = described.recovery && ownWords(described.recovery);
    const details = issues?.length
      ? ` ${JSON.stringify(
          issues.map(({ path, reason, ...others }) => {
            const { suggestion, ...rest } = others as { suggestion?: string };
            const own = suggestion && ownWords(suggestion);
            return {
              // Paths of the query behind the command mean nothing here.
              ...(path[0] === "filter" ? {} : { at: path.at(-1) }),
              reason,
              ...rest,
              ...(own ? { suggestion: own } : {}),
            };
          }),
        )}`
      : "";
    const advice = recovery && recovery !== message ? ` ${recovery}` : "";
    return code === "invalid_filter" || /--filter|^goal/.test(line)
      ? `${message}${details}\nCheck the condition.\n${FILTER_ERROR_HELP}`
      : `${message}${details}${advice}`;
  }

  return {
    /**
     * Runs each line and returns what the model reads. When only some lines
     * should run now, `next` is the one to go on with.
     */
    async exec(
      commands: string,
      { from = 0, count = MAX_COMMANDS } = {},
    ): Promise<{
      text: string;
      failed: number;
      next?: number;
      errors?: CallOutcome["lines"];
    }> {
      const lines = commandLines(commands);
      if (lines.length === 0)
        return { text: "Error: no command. Try help.", failed: 1 };
      const to = Math.min(from + count, MAX_COMMANDS);
      const errors: CallOutcome["lines"] = [];
      const outputs = await Promise.all(
        lines.slice(from, to).map(async (line) => {
          try {
            if (input.failed?.has(line))
              throw new CliUsageError(
                "this was not run, as exactly the same failed before. Change it, or go on without it.",
              );
            const result = await run(line);
            return () =>
              typeof result === "string"
                ? result
                : printResult(results.add(result), result);
          } catch (error) {
            if (signal.aborted) throw error;
            errors.push({
              line,
              retryable:
                !(error instanceof CliUsageError) &&
                mcpErrorCode(error) === "temporarily_unavailable",
            });
            const text = `$ ${line}\nError: ${explain(error, line)}`;
            return () => text;
          }
        }),
      );
      // Numbered in the order of the commands, not of the answers.
      const text = outputs.map((output) => output());
      if (to < Math.min(lines.length, MAX_COMMANDS))
        return {
          text: text.join("\n\n"),
          failed: errors.length,
          errors,
          next: to,
        };
      if (lines.length > MAX_COMMANDS)
        text.push(
          `Only the first ${MAX_COMMANDS} of ${lines.length} commands ran.`,
        );
      return { text: text.join("\n\n"), failed: errors.length, errors };
    },
  };
}

/** Whether every site of a result can still be read. */
export function canReuse(
  result: Pick<CliResult, "siteIds">,
  sites: readonly AgentSite[],
): boolean {
  return result.siteIds.every((id) => sites.some((site) => site.id === id));
}
