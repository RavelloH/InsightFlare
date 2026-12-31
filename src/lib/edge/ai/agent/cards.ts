import type { AnswerCard } from "@/lib/ai/conversations";
import type { ColumnRef, TypedDataset } from "@/lib/analytics/dataset";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type { VisualIssue } from "@/lib/custom-dashboards/contract/visualization-v2";
import { visualizationDatasets } from "@/lib/custom-dashboards/query/canvas-card-schema";
import { buildCanvasViewModel } from "@/lib/custom-dashboards/query/canvas-view-model";
import { mergeCanvasFixed } from "@/lib/custom-dashboards/server/canvas-fixed";
import {
  principalCanvasExploreExecutor,
  principalCanvasFixedExecutor,
  principalCanvasScopedExploreResolver,
} from "@/lib/custom-dashboards/server/canvas-principal";
import {
  type CanvasCardRead,
  readCanvasCardData,
} from "@/lib/custom-dashboards/server/card-data";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";

import { agentPrincipal, type AgentSite } from "./access";
import { buildCard, type BuiltCard } from "./card-build";
import {
  type CardInterval,
  type CardLookup,
  isObject,
  type Json,
  listOf,
  refuse,
} from "./card-query";
import type { CliPage, CliResults } from "./cli";
import { compareTables } from "./cli";
import { filterHelp } from "./cli-help";
import { round } from "./cli-read";
import { assertShared, usesDetails } from "./details";
import { createLookup, withSystemEvents } from "./lookup";
import {
  type EventProperty,
  findProperty,
  refuseIdentifiers,
  SYSTEM_PROPERTIES,
} from "./properties";
import { type CliRange, CliUsageError, Ranges } from "./ranges";
import { type CliTable, type CliValue, printResult } from "./table";

export const MAX_CARDS = 6;
const MAX_CARD_ROWS = 12;
/** A row of a Durable Object holds 2 MB. */
const MAX_CARD_CHARS = 400_000;
const CARD_ID = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

export interface CardInput {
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
  save: (card: AnswerCard) => void;
}

/** A dataset as a table, like the results of commands. */
function tableOf(
  { columns, rows }: Pick<TypedDataset, "columns" | "rows">,
  interval: CardInterval,
  ranges: Ranges,
  sites: readonly AgentSite[],
): CliTable {
  const shown = columns.filter(
    ({ id, semanticType }) =>
      semanticType !== "display-label" && id !== "canvas-other",
  );
  return {
    columns: shown.map(({ id, role, additivity }) => ({
      name: id,
      key: role === "dimension",
      add: additivity === "additive",
    })),
    rows: rows.map(({ values }) =>
      shown.map(({ id, type }): CliValue => {
        const cell = values[id];
        if (cell?.kind !== "value") return null;
        const { value } = cell;
        if (typeof value === "object")
          return `${round(value.lower)}..${round(value.upper)}`;
        if (typeof value === "boolean") return String(value);
        // An empty name is a visit without a source, a campaign and so on.
        if (typeof value === "string")
          return (
            sites.find((site) => site.id === value)?.name ?? (value || '""')
          );
        return type === "instant"
          ? interval === "hour"
            ? ranges.hourOf(value)
            : ranges.dayOf(value)
          : Math.abs(value) < 0.01
            ? Number(value.toPrecision(3))
            : round(value);
      }),
    ),
  };
}

const issueText = ({ code, suggestion }: VisualIssue) =>
  code === "FIELD_TYPE" && suggestion.includes("partition")
    ? "Its parts have to add up to a whole: use views or events, for all the groups. Sessions and visitors do so only as traffic.sessions or traffic.visitors by one group. Or compare them, e.g. with category-bar or a table."
    : suggestion;

const siteIdsOf = (source: DataSource, sites: readonly AgentSite[]) =>
  source.type === "site"
    ? [source.siteId]
    : source.type === "sites"
      ? [...source.siteIds]
      : sites.filter((s) => s.teamId === source.teamId).map(({ id }) => id);

/** Builds, checks and reads the cards that an answer can show. */
export function createCards(input: CardInput) {
  const { env, userId, sites, details, page, now, signal, results } = input;
  const ranges = new Ranges(now, input.timeZone);
  const principalOfTeam = (teamId: string) =>
    agentPrincipal(userId, teamId, sites, details);
  const eventProperties = new Map<string, Promise<EventProperty[]>>();
  const { siteOf, readDefinitions, checkEventNames } = createLookup(
    env,
    sites,
    page.siteId,
  );

  const sourceOf = (wanted: unknown): DataSource => {
    if (wanted !== "all" && !Array.isArray(wanted))
      return {
        type: "site",
        siteId: siteOf(wanted === undefined ? undefined : String(wanted)).id,
      };
    const chosen =
      wanted === "all"
        ? sites.filter(
            ({ teamId }) =>
              teamId === sites.find(({ id }) => id === page.siteId)?.teamId ||
              !page.siteId,
          )
        : [...new Set(wanted.map((name) => siteOf(String(name))))];
    const teams = new Set(chosen.map(({ teamId }) => teamId));
    if (teams.size > 1)
      refuse(
        "One card reads the sites of one team. Name sites of one team, or make a card for each.",
      );
    const [first] = chosen;
    if (!first) return refuse("There is no site to read.");
    if (chosen.length === 1) return { type: "site", siteId: first.id };
    return wanted === "all"
      ? { type: "team", teamId: first.teamId }
      : { type: "sites", siteIds: chosen.map(({ id }) => id) };
  };
  const lookup: CardLookup = {
    details,
    source: sourceOf,
    async definition(kind, name, source) {
      if (source.type !== "site")
        return refuse(`A ${kind} belongs to one site.`);
      const all = (await readDefinitions(source.siteId)).filter(
        (item) => item.kind === kind,
      );
      const found = all.find((item) => item.name === name || item.id === name);
      return (
        found?.id ??
        refuse(
          `There is no ${kind} "${name}". Saved: ${all.map((item) => `"${item.name}"`).join(", ") || "none"}.${
            kind === "goal"
              ? ' For the share of sessions with an event: data {"id":"done","from":"events","by":"day","measures":["sessions"],"event":"NAME"} and {"id":"all","from":"visits","by":"day","measures":["sessions"]}, steps {"join":"all","on":"day"} and {"formula":"sessions / all_sessions","as":"rate"}.'
              : ""
          }`,
        )
      );
    },
    async filter(text, source) {
      if (text === undefined) {
        // The filter of a page is about its own site.
        return source.type === "site" && source.siteId === page.siteId
          ? (page.filter ?? "")
          : "";
      }
      if (text === "none" || text === "") return "";
      if (typeof text !== "string")
        return refuse(`A filter is a text.\n${filterHelp(details)}`);
      assertShared(details, usesDetails(text));
      const filter = withSystemEvents(text);
      if (source.type === "site") await checkEventNames(source.siteId, filter);
      return filter;
    },
    range: (text) => {
      const { from, to } = ranges.read(text);
      return { from, to };
    },
    async event(name, source) {
      const key = name.startsWith("@") ? `system:${name}` : `custom:${name}`;
      if (source.type === "site")
        await checkEventNames(
          source.siteId,
          `event.key eq ${JSON.stringify(key)}`,
        );
      return key;
    },
    async property(name, event, source, wanted) {
      if (source.type !== "site")
        return refuse("Properties of events are read for one site.");
      const { teamId } = sites.find(({ id }) => id === source.siteId)!;
      const { from, to } =
        typeof wanted === "string"
          ? ranges.read(wanted)
          : ranges.ofPage(page.from, page.to);
      const key = [source.siteId, event, from, to].join(" ");
      const known =
        eventProperties.get(key) ??
        (event.startsWith("@")
          ? Promise.resolve([...SYSTEM_PROPERTIES])
          : toolsFor(
              env,
              principalOfTeam(teamId),
              signal,
              now,
            )("query", {
              type: "events",
              view: "fields",
              subject: { type: "site", id: source.siteId },
              timeRange: {
                kind: "absolute",
                from: new Date(from).toISOString(),
                to: new Date(to).toISOString(),
                timeZone: input.timeZone,
              },
              params: { eventName: event, limit: 100 },
            }).then(
              (result) =>
                (result as { data: { items: EventProperty[] } }).data.items,
            ));
      eventProperties.set(key, known);
      const { path, valueType } = findProperty(name, event, await known);
      return { kind: "property", path, valueType };
    },
  };

  const principalOf = (siteId: string) => {
    const teamId = sites.find(({ id }) => id === siteId)?.teamId;
    return teamId === undefined ? null : principalOfTeam(teamId);
  };
  const executeFixed = principalCanvasFixedExecutor(
    env,
    async ({ type, id }) =>
      type === "site" ? principalOf(id) : principalOfTeam(id),
    now,
  );
  const executeExplore = principalCanvasExploreExecutor(
    env,
    async (siteId) => principalOf(siteId),
    now,
  );
  const resolveScopedExplore = principalCanvasScopedExploreResolver(
    env,
    async (source) =>
      source.type === "team"
        ? principalOfTeam(source.teamId)
        : principalOf(source.siteIds[0]!),
    now,
  );
  const readable = (source: DataSource) => {
    const ids = siteIdsOf(source, sites);
    return ids.length > 0 && ids.every((id) => principalOf(id));
  };

  const read = ({ card, size, interval }: BuiltCard, range: CliRange) =>
    readCanvasCardData(
      {
        defaults: {
          range: { preset: "30d" },
          filterDsl: "",
          scopePreference: "auto",
          comparison: { mode: "off" },
        },
        layout: {
          baseColumns: 6,
          items: [{ cardId: card.id, size }],
          overrides: {},
        },
      },
      card,
      {
        nowMs: now,
        privateDashboard: true,
        visibleOnly: true,
        interval,
        timeRange: {
          kind: "absolute",
          from: new Date(range.from).toISOString(),
          to: new Date(range.to).toISOString(),
          timeZone: input.timeZone,
        },
        signal,
        authorize: async (intent) => {
          const source: DataSource =
            intent.kind === "explore"
              ? { type: "site", siteId: intent.siteId }
              : intent.input.subject.type === "site"
                ? { type: "site", siteId: intent.input.subject.id }
                : { type: "team", teamId: intent.input.subject.id };
          return readable(source) ? [userId, "conversation", source] : null;
        },
        executeFixed,
        mergeFixed: mergeCanvasFixed("api-v1", signal),
        executeExplore,
        resolveScopedExplore: async (source) =>
          readable(source) ? resolveScopedExplore(source) : null,
      },
    );

  /** What the chart is drawn from, as results that run_js can read. */
  const describe = (
    { card, interval }: BuiltCard,
    data: CanvasCardRead,
    range: CliRange,
    siteIds: string[],
  ): string[] => {
    const visual = card.visualization as {
      bindings?: Record<string, ColumnRef[]>;
    };
    const used = [...visualizationDatasets(visual.bindings)];
    return data.datasets
      .filter(({ id }) => used.includes(id))
      .map((dataset) => {
        const before = data.referenceDatasets.find(
          ({ id }) => id === dataset.id,
        );
        const now = tableOf(dataset, interval, ranges, sites);
        // Most hours of a week have little to say.
        if (dataset.columns.some((x) => x.semanticType === "day-of-week"))
          now.rows.sort((a, b) => Number(b[2]) - Number(a[2]));
        const series = dataset.columns.some(({ type }) => type === "instant");
        const inMs = dataset.columns
          .filter(({ unit, type }) => unit === "ms" && type !== "instant")
          .map(({ id }) => id);
        const table = before
          ? compareTables(now, tableOf(before, interval, ranges, sites), {
              series,
              cut: false,
              sort: false,
            })
          : now;
        const result = {
          ...table,
          title: `card ${card.id}${used.length > 1 ? `, ${dataset.id}` : ""}`,
          head: [
            sites
              .filter(({ id }) => siteIds.includes(id))
              .map(({ name }) => name)
              .slice(0, 5)
              .join(", "),
            range.label +
              (before
                ? `, compared with ${ranges.timeOf(2 * range.from - range.to)}..${ranges.timeOf(range.from)}`
                : ""),
          ].join(" | "),
          siteIds,
          more: Boolean(dataset.metadata.truncated),
          notes: inMs.length
            ? [`${inMs.join(", ")}: in ms, 60000 is a minute.`]
            : [],
        };
        return printResult(results.add(result), result, 1, MAX_CARD_ROWS);
      });
  };

  async function make(entry: unknown, id: string): Promise<string> {
    if (!CARD_ID.test(id))
      refuse('A card needs an "id" of letters and digits, e.g. "trend".');
    const spec = entry as Json;
    const built = await buildCard(spec, lookup);
    built.card = { ...built.card, id };
    const range =
      typeof spec.range === "string"
        ? ranges.read(spec.range)
        : ranges.ofPage(page.from, page.to);
    const data = await read(built, range);
    const problems = [
      ...data.queries.flatMap((query) =>
        query.status === "error"
          ? [
              `${query.queryId}: ${query.code}${query.path ? ` (${query.path})` : ""}`,
            ]
          : [],
      ),
      ...data.transformIssues.map(({ issue }) =>
        issue.code === "incomplete_data" && /complete table/.test(issue.message)
          ? "There are too many groups for this step: use a longer interval, a shorter range, or a filter"
          : issue.message,
      ),
    ];
    if (data.status === "unavailable" || problems.length > 0)
      refuse(`Its data cannot be read. ${[...new Set(problems)].join("; ")}`);
    const byProperty = new Set(
      built.card.queries.flatMap((query) =>
        query.kind === "explore"
          ? query.definition.dimensions.flatMap(({ id: field, field: of }) =>
              of.kind === "property" ? [field] : [],
            )
          : [],
      ),
    );
    for (const { columns, rows } of data.datasets) {
      const group = columns.find((column) => byProperty.has(column.id));
      if (group && columns.some((column) => column.id === "events"))
        refuseIdentifiers(
          group.id,
          rows.map(({ values }) => {
            const cell = values.events;
            return cell?.kind === "value" ? Number(cell.value) : 0;
          }),
        );
    }
    // Some charts only show whether they can be drawn once the data is there.
    const { issues } = buildCanvasViewModel(
      built.card.visualization,
      data.datasets,
      data.referenceDatasets,
      built.size,
    );
    if (issues.length > 0 && data.datasets.some(({ rows }) => rows.length > 0))
      refuse(
        `It cannot be drawn. ${[...new Set(issues.map(issueText))].join(" ")}`,
      );
    const siteIds = [
      ...new Set(
        built.card.queries.flatMap(({ source }) => siteIdsOf(source, sites)),
      ),
    ];
    const used = visualizationDatasets(
      (built.card.visualization as { bindings?: Record<string, ColumnRef[]> })
        .bindings,
    );
    const saved: AnswerCard = {
      id,
      card: built.card,
      size: built.size,
      window: {
        from: range.from,
        to: range.to,
        timeZone: input.timeZone,
        interval: built.interval,
      },
      sites: sites
        .filter((site) => siteIds.includes(site.id))
        .map((site) => ({ id: site.id, name: site.name })),
      datasets: data.datasets.filter((dataset) => used.has(dataset.id)),
      reference: data.referenceDatasets.filter(({ id }) => used.has(id)),
    };
    const others = sites.filter(({ id }) => !siteIds.includes(id));
    if (
      built.card.queries.some(({ source }) => source.type === "team") &&
      others.length > 0
    )
      built.notes.push(
        `Sites of other teams are not in it: ${others.map(({ name }) => name).join(", ")}.`,
      );
    if (JSON.stringify(saved).length > MAX_CARD_CHARS)
      refuse(
        "It has too much data to show. Use a shorter range or fewer groups.",
      );
    input.save(saved);
    return [
      `Card ${id} is ready. Show it with [[card:${id}]].`,
      ...built.notes,
      ...describe(built, data, range, siteIds),
    ].join("\n");
  }

  return {
    /** Makes some of the cards. `next` is the one to go on with. */
    async exec(
      cards: unknown,
      { from = 0, count = MAX_CARDS } = {},
    ): Promise<{ text: string; failed: boolean; next?: number }> {
      const list = listOf(cards).filter(isObject);
      if (list.length === 0)
        return { text: 'Error: "cards" is a list of cards.', failed: true };
      const end = Math.min(list.length, MAX_CARDS);
      const to = Math.min(from + count, end);
      // Only when there is nothing to show for it.
      let failed = true;
      const texts: string[] = [];
      for (const entry of list.slice(from, to)) {
        const id = typeof entry.id === "string" ? entry.id : "";
        try {
          texts.push(await make(entry, id));
          failed = false;
        } catch (error) {
          if (signal.aborted || !(error instanceof CliUsageError)) throw error;
          texts.push(`Error: card ${id || "?"} was not made. ${error.message}`);
        }
      }
      if (to < end) return { text: texts.join("\n\n"), failed, next: to };
      if (list.length > MAX_CARDS)
        texts.push(`Only the first ${MAX_CARDS} cards were made.`);
      return { text: texts.join("\n\n"), failed };
    },
  };
}
